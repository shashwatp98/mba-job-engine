require('dotenv').config();

const fs = require('fs');
const path = require('path');
const { scrapeJobs } = require('./scraper.js');
const { evaluateJob } = require('./llm_filter.js');
const { generateResume } = require('./resume_builder.js');
const {
  addJobToNotion,
  checkIfJobExists,
  fetchAllNotionJobUrls,
} = require('./notion_helper.js');
const { getJobFingerprint } = require('./job_utils.js');
const { sendDailyDigest } = require('./email_digest.js');

const SEEN_JOBS_PATH = path.join(process.cwd(), 'seen_jobs.json');
const SEEN_JOBS_TMP_PATH = path.join(process.cwd(), 'seen_jobs.json.tmp');
const TEMPLATE_PATH = path.join(process.cwd(), 'template.backup.docx');
const BATCH_SIZE = 5;
const SEEN_JOBS_MAX_ENTRIES = 3000;
const SILENT_FAILURE_WEEKDAY_LIMIT = 3;

const REQUIRED_ENV_VARS = [
  'APIFY_API_TOKEN',
  'ANTHROPIC_API_KEY',
  'NOTION_API_KEY',
  'NOTION_DATABASE_ID',
];

/** Shared mutable state for graceful shutdown flush */
let activeSeenJobs = null;
let shuttingDown = false;

function validateEnvironment() {
  const missing = REQUIRED_ENV_VARS.filter((key) => !process.env[key]);
  if (!fs.existsSync(TEMPLATE_PATH)) {
    missing.push(`file:${TEMPLATE_PATH}`);
  }

  if (missing.length === 0) return;

  console.error('Startup validation failed. Missing required configuration:');
  for (const item of missing) {
    console.error(`  - ${item}`);
  }
  console.error('Exiting with code 1 before spending any API credits.');
  process.exit(1);
}

function pruneSeenJobs(seenJobs) {
  if (Array.isArray(seenJobs.urls) && seenJobs.urls.length > SEEN_JOBS_MAX_ENTRIES) {
    seenJobs.urls = seenJobs.urls.slice(-SEEN_JOBS_MAX_ENTRIES);
  }
  if (
    Array.isArray(seenJobs.fingerprints) &&
    seenJobs.fingerprints.length > SEEN_JOBS_MAX_ENTRIES
  ) {
    seenJobs.fingerprints = seenJobs.fingerprints.slice(-SEEN_JOBS_MAX_ENTRIES);
  }
  return seenJobs;
}

function loadSeenJobs() {
  try {
    if (!fs.existsSync(SEEN_JOBS_PATH)) {
      return { urls: [], fingerprints: [], consecutiveZeroRawWeekdays: 0 };
    }
    const raw = JSON.parse(fs.readFileSync(SEEN_JOBS_PATH, 'utf8'));
    return pruneSeenJobs({
      urls: Array.isArray(raw.urls) ? raw.urls : [],
      fingerprints: Array.isArray(raw.fingerprints) ? raw.fingerprints : [],
      consecutiveZeroRawWeekdays: Number(raw.consecutiveZeroRawWeekdays) || 0,
    });
  } catch (error) {
    console.log(`Failed to load seen_jobs.json (${error.message}). Starting fresh.`);
    return { urls: [], fingerprints: [], consecutiveZeroRawWeekdays: 0 };
  }
}

function isWeekdayEt() {
  const day = new Intl.DateTimeFormat('en-US', {
    weekday: 'short',
    timeZone: 'America/New_York',
  }).format(new Date());
  return !['Sat', 'Sun'].includes(day);
}

/** Merge Notion Link URLs into local seen set (immutable second dedupe layer). */
async function mergeNotionUrlsIntoSeen(seenJobs) {
  try {
    const notionUrls = await fetchAllNotionJobUrls();
    let added = 0;
    for (const url of notionUrls) {
      if (url && !seenJobs.urls.includes(url)) {
        seenJobs.urls.push(url);
        added += 1;
      }
    }
    pruneSeenJobs(seenJobs);
    console.log(
      `Notion source-of-truth dedupe: loaded ${notionUrls.length} URL(s), ` +
        `merged ${added} new into seen set.`
    );
  } catch (error) {
    console.log(
      `Notion URL sync skipped (local seen_jobs still active): ${error.message}`
    );
  }
}

/**
 * Dead-man's switch: on Mon–Fri, 0 raw scraped jobs across all sources increments
 * consecutiveZeroRawWeekdays; 3 consecutive weekday zeros → hard fail for Actions alerts.
 */
function updateSilentFailureCounter(seenJobs, sourceCounts) {
  const rawTotal =
    Number(sourceCounts.linkedin || 0) +
    Number(sourceCounts.google || 0) +
    Number(sourceCounts.ats || 0);

  if (!isWeekdayEt()) {
    console.log(
      `Weekend run — silent-failure counter unchanged ` +
        `(consecutiveZeroRawWeekdays=${seenJobs.consecutiveZeroRawWeekdays || 0}).`
    );
    return { rawTotal, tripped: false };
  }

  if (rawTotal === 0) {
    seenJobs.consecutiveZeroRawWeekdays =
      (Number(seenJobs.consecutiveZeroRawWeekdays) || 0) + 1;
  } else {
    seenJobs.consecutiveZeroRawWeekdays = 0;
  }

  const count = seenJobs.consecutiveZeroRawWeekdays || 0;
  console.log(
    `Silent-failure counter (weekdays with 0 raw jobs): ${count}/${SILENT_FAILURE_WEEKDAY_LIMIT} ` +
      `(rawTotal today=${rawTotal}).`
  );

  if (count >= SILENT_FAILURE_WEEKDAY_LIMIT) {
    console.error(
      `SILENT_SCRAPER_FAILURE: ${count} consecutive weekdays with 0 raw jobs ` +
        `across LinkedIn + Google Jobs + Direct ATS.`
    );
    return { rawTotal, tripped: true };
  }

  return { rawTotal, tripped: false };
}

/** Atomic write: tmp file then rename so SIGINT can't leave corrupt JSON */
function saveSeenJobs(seenJobs) {
  pruneSeenJobs(seenJobs);
  const payload = JSON.stringify(seenJobs, null, 2);
  fs.writeFileSync(SEEN_JOBS_TMP_PATH, payload);
  fs.renameSync(SEEN_JOBS_TMP_PATH, SEEN_JOBS_PATH);
}

function markJobAsSeen(seenJobs, job, { persist = true } = {}) {
  const url = String(job.url || '').trim();
  const fingerprint = getJobFingerprint(job);
  let changed = false;

  if (url && !seenJobs.urls.includes(url)) {
    seenJobs.urls.push(url);
    changed = true;
  }
  if (fingerprint && !seenJobs.fingerprints.includes(fingerprint)) {
    seenJobs.fingerprints.push(fingerprint);
    changed = true;
  }

  if (changed && persist) {
    saveSeenJobs(seenJobs);
  }
  return changed;
}

function isSeenLocally(seenJobs, job) {
  const url = String(job.url || '').trim();
  const fingerprint = getJobFingerprint(job);
  return (
    (url && seenJobs.urls.includes(url)) ||
    (fingerprint && seenJobs.fingerprints.includes(fingerprint))
  );
}

/** Adjacent high-fit titles that should reach Claude (Latent Opportunity path) */
const LATENT_TITLE_ALLOW_PATTERNS = [
  /capital solutions/i,
  /special situations/i,
  /structured credit/i,
  /strategic finance/i,
  /portfolio strategy/i,
  /corporate finance/i,
  /principal investments?/i,
  /credit risk/i,
  /quantitative macro/i,
  /macro strategist/i,
  /\bmacro\b.*\bstrateg/i,
];

function isLatentOpportunityTitle(title) {
  const t = String(title || '');
  return LATENT_TITLE_ALLOW_PATTERNS.some((pattern) => pattern.test(t));
}

/** $0 local heuristic — skip obvious non-target titles before Claude */
function isNonTargetTitle(title) {
  const t = String(title || '').toLowerCase();
  if (!t.trim()) return false;

  // Let transferable-skills / latent-opportunity titles through to llm_filter
  if (isLatentOpportunityTitle(title)) {
    return false;
  }

  // Standalone Analyst titles — keep Senior Analyst, Analyst/Associate, or any Associate
  if (/\banalyst\b/i.test(t)) {
    const analystAllowed =
      /\bsenior\s+analyst\b/i.test(t) ||
      /analyst\s*\/\s*associate/i.test(t) ||
      /\bassociate\b/i.test(t);
    if (!analystAllowed) return true;
  }

  const rejectPatterns = [
    /\bintern(ship)?\b/i,
    /\bsummer\b/i,
    /\bcampus\b/i,
    /\bmanaging director\b/i,
    /\bexecutive director\b/i,
    /\bpartner\b/i,
    /\boperations\b/i,
    /\bcompliance\b/i,
    /\blegal\b/i,
    /\bcounsel\b/i,
    /\btax\b/i,
    /\baudit\b/i,
    /\baccounting\b/i,
    /\bsales\b/i,
    /\baccount executive\b/i,
    /\bbusiness development representative\b/i,
    /\bsoftware engineer\b/i,
    /\bdata engineer\b/i,
    /\bhuman resources\b/i,
    /\brecruiter\b/i,
  ];

  return rejectPatterns.some((pattern) => pattern.test(t));
}

function formatProgress({ current, total, accepted, skipped, startedAt }) {
  const pct = total === 0 ? 100 : Math.round((current / total) * 100);
  const elapsedMs = Date.now() - startedAt;
  const perJobMs = current > 0 ? elapsedMs / current : 0;
  const remaining = Math.max(total - current, 0);
  const etaMin = perJobMs > 0 ? Math.max(1, Math.ceil((remaining * perJobMs) / 60000)) : '?';
  return `[${current}/${total} | ${pct}% | Accepted: ${accepted} | Skipped: ${skipped} | ETA: ${etaMin}m]`;
}

function formatDuration(ms) {
  const totalSec = Math.round(ms / 1000);
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return min > 0 ? `${min}m ${sec}s` : `${sec}s`;
}

function printRunSummary(stats) {
  console.log('');
  console.log('========== MBA JOB ENGINE RUN SUMMARY ==========');
  console.log(`Total execution time:        ${formatDuration(stats.elapsedMs)}`);
  console.log(`LinkedIn raw jobs:           ${stats.sourceCounts.linkedin}`);
  console.log(`Google Jobs raw jobs:        ${stats.sourceCounts.google}`);
  console.log(`Direct ATS raw jobs:         ${stats.sourceCounts.ats}`);
  console.log(`Unique after dedupe:         ${stats.sourceCounts.unique}`);
  console.log(`Unseen jobs evaluated:       ${stats.evaluated}`);
  console.log(`Local title pre-filter skips:${stats.prefilterSkips}`);
  console.log(`AI rejections:               ${stats.aiRejects}`);
  console.log(`AI acceptances:              ${stats.aiAccepts}`);
  console.log(`Notion sync successes:       ${stats.notionSuccesses}`);
  console.log(`Notion sync failures:        ${stats.notionFailures}`);
  console.log(`Recoverable errors:          ${stats.recoverableErrors.length}`);
  if (stats.recoverableErrors.length > 0) {
    for (const err of stats.recoverableErrors.slice(0, 20)) {
      console.log(`  - ${err}`);
    }
    if (stats.recoverableErrors.length > 20) {
      console.log(`  ... and ${stats.recoverableErrors.length - 20} more`);
    }
  }
  console.log('================================================');
}

async function processJob(job, seenJobs, readyResumesDir, stats) {
  const title = job.title || 'Unknown title';
  const company = job.companyName || job.company || 'Unknown company';
  const country = job.country || 'Unknown country';
  const fingerprint = getJobFingerprint(job);

  if (isSeenLocally(seenJobs, job) || (await checkIfJobExists(job))) {
    console.log(`Duplicate job skipped: ${title} @ ${company} (${country})`);
    console.log(`Fingerprint: ${fingerprint || 'n/a'}`);
    markJobAsSeen(seenJobs, job, { persist: false });
    return { status: 'duplicate' };
  }

  if (isNonTargetTitle(title)) {
    console.log(`Pre-filter skipped (non-target title): ${title} @ ${company} (${country})`);
    markJobAsSeen(seenJobs, job, { persist: false });
    stats.prefilterSkips += 1;
    return { status: 'prefilter' };
  }

  let decision;
  try {
    decision = await evaluateJob(job);
  } catch (error) {
    console.log(`AI evaluation failed for ${title} @ ${company}: ${error.message}`);
    markJobAsSeen(seenJobs, job, { persist: false });
    stats.recoverableErrors.push(`AI evaluate failed: ${title} @ ${company}: ${error.message}`);
    return { status: 'error' };
  }

  markJobAsSeen(seenJobs, job, { persist: false });
  stats.evaluated += 1;

  console.log('----------------------------------------');
  console.log(`Job Title: ${title}`);
  console.log(`Company Name: ${company}`);
  console.log(`Country: ${country}`);
  console.log(`AI Decision: ${decision.status}`);
  console.log(`AI Reason: ${decision.reason}`);

  if (decision.status !== 'ACCEPT') {
    stats.aiRejects += 1;
    return { status: 'rejected' };
  }

  stats.aiAccepts += 1;

  let resumeFileName = '';
  let resumePath = '';
  try {
    resumeFileName = await generateResume(
      job,
      './master_resume.md',
      './template.backup.docx',
      readyResumesDir
    );
    resumePath = path.join(readyResumesDir, resumeFileName);
    console.log(
      `A tailored .docx resume was successfully generated for ${company}: ${resumeFileName}`
    );
  } catch (error) {
    console.log(`Resume generation failed for ${company}; still logging to Notion.`);
    console.log(`Error: ${error.message}`);
    resumeFileName = 'RESUME_GENERATION_FAILED';
    resumePath = '';
    stats.recoverableErrors.push(`Resume failed: ${company}: ${error.message}`);
  }

  try {
    await addJobToNotion({ ...job, country }, decision.reason, resumeFileName);
    stats.notionSuccesses += 1;
  } catch (error) {
    console.log(`Notion logging failed for ${company}.`);
    console.log(`Error: ${error.message}`);
    stats.notionFailures += 1;
    stats.recoverableErrors.push(`Notion failed: ${company}: ${error.message}`);
  }

  return {
    status: 'accepted',
    acceptedJob: {
      title,
      company,
      country,
      source: job.source || '',
      url: job.url || job.jobUrl || '',
      aiReason: decision.reason || '',
      resumeFileName,
      resumeFilename: resumeFileName,
      resumePath,
    },
  };
}

function installShutdownHandlers() {
  const flushAndExit = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\nReceived ${signal}. Flushing seen_jobs.json before exit...`);
    try {
      if (activeSeenJobs) {
        saveSeenJobs(activeSeenJobs);
        console.log('seen_jobs.json flushed successfully.');
      }
    } catch (error) {
      console.error(`Failed to flush seen_jobs.json: ${error.message}`);
    }
    process.exit(signal === 'SIGINT' ? 130 : 143);
  };

  process.on('SIGINT', () => flushAndExit('SIGINT'));
  process.on('SIGTERM', () => flushAndExit('SIGTERM'));
}

async function runEngine() {
  validateEnvironment();
  installShutdownHandlers();

  const startedAt = Date.now();
  const readyResumesDir = path.join(process.cwd(), 'Ready_Resumes');
  if (!fs.existsSync(readyResumesDir)) {
    fs.mkdirSync(readyResumesDir);
    console.log('Created Ready_Resumes folder.');
  } else {
    // Per-run isolation — only this run's .docx files should be emailed / uploaded
    let cleared = 0;
    for (const name of fs.readdirSync(readyResumesDir)) {
      if (!name.toLowerCase().endsWith('.docx')) continue;
      // Skip Word lock files
      if (name.startsWith('~$')) continue;
      try {
        fs.unlinkSync(path.join(readyResumesDir, name));
        cleared += 1;
      } catch (error) {
        console.log(`Could not clear stale resume ${name}: ${error.message}`);
      }
    }
    if (cleared > 0) {
      console.log(`Cleared ${cleared} stale .docx file(s) from Ready_Resumes/.`);
    }
  }

  const seenJobs = loadSeenJobs();
  activeSeenJobs = seenJobs;
  console.log(
    `Loaded seen history: ${seenJobs.urls.length} URL(s), ` +
      `${seenJobs.fingerprints.length} fingerprint(s) (capped at ${SEEN_JOBS_MAX_ENTRIES}).`
  );

  await mergeNotionUrlsIntoSeen(seenJobs);
  saveSeenJobs(seenJobs);

  const stats = {
    elapsedMs: 0,
    sourceCounts: { linkedin: 0, google: 0, ats: 0, unique: 0 },
    evaluated: 0,
    prefilterSkips: 0,
    aiRejects: 0,
    aiAccepts: 0,
    notionSuccesses: 0,
    notionFailures: 0,
    recoverableErrors: [],
  };

  let scrapeResult;
  try {
    scrapeResult = await scrapeJobs();
  } catch (error) {
    console.error(`Fatal scrape failure: ${error.message}`);
    stats.recoverableErrors.push(`Fatal scrape: ${error.message}`);
    // Treat total scrape crash as zero-raw for the dead-man's switch
    const silent = updateSilentFailureCounter(seenJobs, {
      linkedin: 0,
      google: 0,
      ats: 0,
    });
    stats.elapsedMs = Date.now() - startedAt;
    printRunSummary(stats);
    saveSeenJobs(seenJobs);
    process.exit(1);
  }

  const jobs = scrapeResult.jobs || [];
  stats.sourceCounts = scrapeResult.sourceCounts || stats.sourceCounts;
  if (Array.isArray(scrapeResult.sourceErrors)) {
    stats.recoverableErrors.push(...scrapeResult.sourceErrors);
  }

  const silent = updateSilentFailureCounter(seenJobs, stats.sourceCounts);
  saveSeenJobs(seenJobs);
  if (silent.tripped) {
    stats.elapsedMs = Date.now() - startedAt;
    printRunSummary(stats);
    process.exit(1);
  }

  const unseenJobs = jobs.filter((job) => !isSeenLocally(seenJobs, job));
  const total = unseenJobs.length;
  console.log(
    `Scraped ${jobs.length} unique job(s); ${total} unseen. ` +
      `Evaluating in batches of ${BATCH_SIZE}...`
  );

  let accepted = 0;
  let skipped = 0;
  let current = 0;
  const acceptedJobs = [];

  for (let i = 0; i < unseenJobs.length; i += BATCH_SIZE) {
    if (shuttingDown) break;

    const batch = unseenJobs.slice(i, i + BATCH_SIZE);
    const results = await Promise.all(
      batch.map((job) => processJob(job, seenJobs, readyResumesDir, stats))
    );

    for (const result of results) {
      current += 1;
      if (result.status === 'accepted') {
        accepted += 1;
        if (result.acceptedJob) acceptedJobs.push(result.acceptedJob);
      } else {
        skipped += 1;
      }
    }

    saveSeenJobs(seenJobs);
    console.log(formatProgress({ current, total, accepted, skipped, startedAt }));
  }

  pruneSeenJobs(seenJobs);
  saveSeenJobs(seenJobs);

  try {
    await sendDailyDigest({
      acceptedJobs,
      uniqueListingsScanned: stats.sourceCounts.unique || jobs.length,
      resumesDir: readyResumesDir,
    });
  } catch (error) {
    console.log(`Email digest failed: ${error.message}`);
    stats.recoverableErrors.push(`Email digest failed: ${error.message}`);
  }

  stats.elapsedMs = Date.now() - startedAt;
  printRunSummary(stats);
  console.log(`Done. ${formatProgress({ current, total, accepted, skipped, startedAt })}`);
}

runEngine().catch((error) => {
  console.error(`Unhandled engine failure: ${error.message}`);
  try {
    if (activeSeenJobs) saveSeenJobs(activeSeenJobs);
  } catch (_) {
    // ignore flush errors on fatal path
  }
  process.exit(1);
});
