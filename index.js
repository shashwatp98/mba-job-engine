require('dotenv').config();

const fs = require('fs');
const path = require('path');
const { scrapeJobs } = require('./scraper.js');
const { evaluateJob } = require('./ai_bouncer.js');
const { generateResume } = require('./resume_builder.js');
const { addJobToNotion, checkIfJobExists } = require('./notion_helper.js');
const { getJobFingerprint } = require('./job_utils.js');

const SEEN_JOBS_PATH = path.join(process.cwd(), 'seen_jobs.json');
const BATCH_SIZE = 5;

function loadSeenJobs() {
  try {
    if (!fs.existsSync(SEEN_JOBS_PATH)) {
      return { urls: [], fingerprints: [] };
    }
    const raw = JSON.parse(fs.readFileSync(SEEN_JOBS_PATH, 'utf8'));
    return {
      urls: Array.isArray(raw.urls) ? raw.urls : [],
      fingerprints: Array.isArray(raw.fingerprints) ? raw.fingerprints : [],
    };
  } catch (error) {
    console.log(`Failed to load seen_jobs.json (${error.message}). Starting fresh.`);
    return { urls: [], fingerprints: [] };
  }
}

function saveSeenJobs(seenJobs) {
  fs.writeFileSync(SEEN_JOBS_PATH, JSON.stringify(seenJobs, null, 2));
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

/** $0 local heuristic — skip obvious non-target titles before Claude */
function isNonTargetTitle(title) {
  const t = String(title || '').toLowerCase();
  if (!t.trim()) return false;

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

async function processJob(job, seenJobs, readyResumesDir) {
  const title = job.title || 'Unknown title';
  const company = job.companyName || job.company || 'Unknown company';
  const country = job.country || 'Unknown country';
  const fingerprint = getJobFingerprint(job);

  if (isSeenLocally(seenJobs, job) || (await checkIfJobExists(job))) {
    console.log(`Duplicate job skipped: ${title} @ ${company} (${country})`);
    console.log(`Fingerprint: ${fingerprint || 'n/a'}`);
    markJobAsSeen(seenJobs, job, { persist: false });
    return { status: 'skipped' };
  }

  if (isNonTargetTitle(title)) {
    console.log(`Pre-filter skipped (non-target title): ${title} @ ${company} (${country})`);
    markJobAsSeen(seenJobs, job, { persist: false });
    return { status: 'skipped' };
  }

  let decision;
  try {
    decision = await evaluateJob(job);
  } catch (error) {
    console.log(`AI evaluation failed for ${title} @ ${company}: ${error.message}`);
    markJobAsSeen(seenJobs, job, { persist: false });
    return { status: 'skipped' };
  }

  markJobAsSeen(seenJobs, job, { persist: false });

  console.log('----------------------------------------');
  console.log(`Job Title: ${title}`);
  console.log(`Company Name: ${company}`);
  console.log(`Country: ${country}`);
  console.log(`AI Decision: ${decision.status}`);
  console.log(`AI Reason: ${decision.reason}`);

  if (decision.status !== 'ACCEPT') {
    return { status: 'skipped' };
  }

  let resumeFileName = '';
  try {
    resumeFileName = await generateResume(
      job,
      './master_resume.md',
      './template.backup.docx',
      readyResumesDir
    );
    console.log(
      `A tailored .docx resume was successfully generated for ${company}: ${resumeFileName}`
    );
  } catch (error) {
    console.log(`Resume generation failed for ${company}; still logging to Notion.`);
    console.log(`Error: ${error.message}`);
    resumeFileName = 'RESUME_GENERATION_FAILED';
  }

  try {
    await addJobToNotion({ ...job, country }, decision.reason, resumeFileName);
  } catch (error) {
    console.log(`Notion logging failed for ${company}.`);
    console.log(`Error: ${error.message}`);
  }

  return { status: 'accepted' };
}

async function runEngine() {
  const readyResumesDir = path.join(process.cwd(), 'Ready_Resumes');
  if (!fs.existsSync(readyResumesDir)) {
    fs.mkdirSync(readyResumesDir);
    console.log('Created Ready_Resumes folder.');
  }

  const seenJobs = loadSeenJobs();
  console.log(
    `Loaded seen history: ${seenJobs.urls.length} URL(s), ` +
      `${seenJobs.fingerprints.length} fingerprint(s).`
  );

  const jobs = await scrapeJobs();
  const unseenJobs = jobs.filter((job) => !isSeenLocally(seenJobs, job));
  const total = unseenJobs.length;
  console.log(
    `Scraped ${jobs.length} unique job(s); ${total} unseen. ` +
      `Evaluating in batches of ${BATCH_SIZE}...`
  );

  let accepted = 0;
  let skipped = 0;
  let current = 0;
  const startedAt = Date.now();

  for (let i = 0; i < unseenJobs.length; i += BATCH_SIZE) {
    const batch = unseenJobs.slice(i, i + BATCH_SIZE);

    const results = await Promise.all(
      batch.map((job) => processJob(job, seenJobs, readyResumesDir))
    );

    for (const result of results) {
      current += 1;
      if (result.status === 'accepted') accepted += 1;
      else skipped += 1;
    }

    saveSeenJobs(seenJobs);
    console.log(
      formatProgress({ current, total, accepted, skipped, startedAt })
    );
  }

  console.log(
    `Done. ${formatProgress({ current, total, accepted, skipped, startedAt })}`
  );
}

runEngine();
