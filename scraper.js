require('dotenv').config();
const { ApifyClient } = require('apify-client');
const { getJobFingerprint } = require('./job_utils.js');
const { scrapeAtsJobs } = require('./ats_scraper.js');
const { retryWithBackoff } = require('./utils.js');

const client = new ApifyClient({
  token: process.env.APIFY_API_TOKEN,
});

// Production mode: full 7-geography coverage
const TEST_MODE = false;

const LOCATIONS = [
  'United States',
  'Canada',
  'United Kingdom',
  'United Arab Emirates',
  'Saudi Arabia',
  'Singapore',
  'India',
];

// Full keyword set for non-US countries (single URL each)
const LINKEDIN_KEYWORDS =
  'Management Consulting OR Corporate Strategy OR Corporate Development OR Investment Banking OR Corporate Banking OR Leveraged Finance OR Debt Capital Markets OR Asset Management OR Private Equity OR Private Credit OR Hedge Fund OR Investment Management OR Wealth Management';

// Split US into 2 boolean groups so the US gets ~2× URL weight (~25–30 listings)
const LINKEDIN_US_KEYWORD_GROUPS = [
  'Investment Banking OR Corporate Banking OR Leveraged Finance OR Debt Capital Markets OR Private Credit OR Private Equity OR Hedge Fund',
  'Management Consulting OR Corporate Strategy OR Corporate Development OR Asset Management OR Investment Management OR Wealth Management',
];

// Google Jobs query focused on high-signal associate-level finance roles
const GOOGLE_JOBS_QUERY =
  '("Private Credit" OR "Leveraged Finance" OR "Debt Capital Markets" OR "Investment Banking" OR "Private Equity" OR "Corporate Strategy") Associate';

// Weighted daily caps after fetch (post-filter safety net)
// US 50 (2×25) + UK 20 + UAE 20 + Canada 15 + SG/IN/SA 5×3 = 120
const LINKEDIN_COUNTRY_CAPS = {
  'United States': 50,
  'United Kingdom': 20,
  'United Arab Emirates': 20,
  Canada: 15,
  Singapore: 5,
  India: 5,
  'Saudi Arabia': 5,
};

// curious_coder only supports a flat limitPerSource per run — split by URL weight
const LINKEDIN_GLOBAL_COUNT = 120;
const LINKEDIN_TIERS = {
  us: { limitPerSource: 25, count: 50 }, // 2 US URLs × 25
  uk: { limitPerSource: 20, count: 20 },
  uae: { limitPerSource: 20, count: 20 },
  canada: { limitPerSource: 15, count: 15 },
  thin: { limitPerSource: 5, count: 15 }, // Singapore / India / Saudi × 5
};

const GOOGLE_JOBS_MAX_ITEMS = 30;
const GOOGLE_JOBS_MAX_PAGINATION = 3;
const GOOGLE_JOBS_MAX_COST_PER_RUN = 0.25;

const COUNTRY_ALIASES = {
  us: 'United States',
  usa: 'United States',
  'u.s.': 'United States',
  'u.s.a.': 'United States',
  'united states': 'United States',
  'united states of america': 'United States',
  america: 'United States',
  can: 'Canada',
  canada: 'Canada',
  uk: 'United Kingdom',
  gb: 'United Kingdom',
  'great britain': 'United Kingdom',
  'united kingdom': 'United Kingdom',
  england: 'United Kingdom',
  scotland: 'United Kingdom',
  wales: 'United Kingdom',
  'northern ireland': 'United Kingdom',
  ae: 'United Arab Emirates',
  uae: 'United Arab Emirates',
  'united arab emirates': 'United Arab Emirates',
  dubai: 'United Arab Emirates',
  'abu dhabi': 'United Arab Emirates',
  ksa: 'Saudi Arabia',
  'saudi arabia': 'Saudi Arabia',
  riyadh: 'Saudi Arabia',
  jeddah: 'Saudi Arabia',
  sg: 'Singapore',
  singapore: 'Singapore',
  india: 'India',
  mumbai: 'India',
  bengaluru: 'India',
  bangalore: 'India',
  delhi: 'India',
  'new delhi': 'India',
  gurgaon: 'India',
  gurugram: 'India',
};

const US_STATE_TOKENS = new Set([
  'al', 'alabama', 'ak', 'alaska', 'az', 'arizona', 'ar', 'arkansas',
  'ca', 'california', 'co', 'colorado', 'ct', 'connecticut', 'de', 'delaware',
  'fl', 'florida', 'ga', 'georgia', 'hi', 'hawaii', 'id', 'idaho',
  'il', 'illinois', 'in', 'indiana', 'ia', 'iowa', 'ks', 'kansas',
  'ky', 'kentucky', 'la', 'louisiana', 'me', 'maine', 'md', 'maryland',
  'ma', 'massachusetts', 'mi', 'michigan', 'mn', 'minnesota', 'ms', 'mississippi',
  'mo', 'missouri', 'mt', 'montana', 'ne', 'nebraska', 'nv', 'nevada',
  'nh', 'new hampshire', 'nj', 'new jersey', 'nm', 'new mexico',
  'ny', 'new york', 'nc', 'north carolina', 'nd', 'north dakota',
  'oh', 'ohio', 'ok', 'oklahoma', 'or', 'oregon', 'pa', 'pennsylvania',
  'ri', 'rhode island', 'sc', 'south carolina', 'sd', 'south dakota',
  'tn', 'tennessee', 'tx', 'texas', 'ut', 'utah', 'vt', 'vermont',
  'va', 'virginia', 'wa', 'washington', 'wv', 'west virginia',
  'wi', 'wisconsin', 'wy', 'wyoming', 'dc', 'district of columbia',
  'washington dc', 'washington d.c.',
]);

const CA_PROVINCE_TOKENS = new Set([
  'ab', 'alberta', 'bc', 'british columbia', 'mb', 'manitoba',
  'nb', 'new brunswick', 'nl', 'newfoundland', 'newfoundland and labrador',
  'ns', 'nova scotia', 'nt', 'northwest territories', 'nu', 'nunavut',
  'on', 'ontario', 'pe', 'pei', 'prince edward island',
  'qc', 'quebec', 'québec', 'sk', 'saskatchewan', 'yt', 'yukon',
]);

const TARGET_COUNTRIES = new Set(LOCATIONS);

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (value && typeof value === 'object') {
      const nested = firstString(
        value.name,
        value.title,
        value.text,
        value.url,
        value.href
      );
      if (nested) return nested;
    }
  }
  return '';
}

function stripHtml(value) {
  return String(value || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#39;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenizeLocation(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/\./g, '')
    .split(/[,|/]| - /)
    .map((part) => part.trim())
    .filter(Boolean);
}

function detectCountryFromLocationString(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';

  const lower = raw.toLowerCase();
  const exact = COUNTRY_ALIASES[lower];
  if (exact) return exact;

  const parts = tokenizeLocation(raw);
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const part = parts[i];
    if (US_STATE_TOKENS.has(part)) return 'United States';
    if (CA_PROVINCE_TOKENS.has(part)) return 'Canada';
    if (COUNTRY_ALIASES[part]) return COUNTRY_ALIASES[part];
  }

  if (/\b[A-Z]{2}\s+\d{5}(-\d{4})?\b/i.test(raw) || /,\s*[A-Z]{2}\b/.test(raw)) {
    const stateMatch = raw.match(/,\s*([A-Za-z.]{2,})\b/);
    if (stateMatch) {
      const token = stateMatch[1].replace(/\./g, '').toLowerCase();
      if (US_STATE_TOKENS.has(token)) return 'United States';
      if (CA_PROVINCE_TOKENS.has(token)) return 'Canada';
    }
  }

  if (/\b[A-Z]\d[A-Z]\s?\d[A-Z]\d\b/i.test(raw)) return 'Canada';
  if (/\b[A-Z]{1,2}\d[A-Z\d]?\s?\d[A-Z]{2}\b/i.test(raw)) return 'United Kingdom';

  for (const [alias, country] of Object.entries(COUNTRY_ALIASES)) {
    if (alias.length > 2 && lower.includes(alias)) return country;
  }

  return '';
}

function extractCountry(job, fallbackCountry = '') {
  const candidates = [
    job.country,
    job.countryName,
    job.country_name,
    job.jobCountry,
    job.locationParsed && job.locationParsed.country,
    job.jobLocation && job.jobLocation.country,
    job.location && job.location.country,
    job.jobLocation && job.jobLocation.displayName,
    job.location,
    job.search_location,
    job.searchLocation,
    job.scrapingInfo && job.scrapingInfo.location,
    fallbackCountry,
  ];

  for (const candidate of candidates) {
    const mapped = detectCountryFromLocationString(
      typeof candidate === 'string' ? candidate : firstString(candidate)
    );
    if (mapped && TARGET_COUNTRIES.has(mapped)) return mapped;
  }

  if (fallbackCountry && TARGET_COUNTRIES.has(fallbackCountry)) {
    return fallbackCountry;
  }

  return '';
}

function normalizeJobData(job, source, fallbackCountry = '') {
  const description = firstString(
    job.descriptionText,
    job.description,
    job.descriptionPlain,
    job.jobDescription,
    job.job_description,
    job.summary
  ) || stripHtml(job.descriptionHtml || job.description_html || '');

  return {
    title: firstString(
      job.title,
      job.positionName,
      job.position,
      job.jobTitle,
      job.job_title,
      job.normalizedTitle
    ),
    company: firstString(
      job.companyName,
      job.company,
      job.company_name,
      job.fullCompanyName,
      job.employer,
      job.employerName
    ),
    description,
    url: firstString(
      job.link,
      job.jobUrl,
      job.job_url,
      job.url,
      job.applyUrl,
      job.apply_url,
      job.share_link
    ),
    source: String(source || ''),
    country: extractCountry(job, fallbackCountry),
  };
}

async function fetchDatasetItems(datasetId, maxItems = Infinity) {
  const items = [];
  const pageSize = 1000;
  let offset = 0;

  while (items.length < maxItems) {
    const page = await client.dataset(datasetId).listItems({
      limit: Math.min(pageSize, maxItems - items.length),
      offset,
    });
    items.push(...page.items);
    if (page.items.length < pageSize) break;
    offset += pageSize;
  }

  return items.slice(0, maxItems === Infinity ? undefined : maxItems);
}

function buildLinkedInUrl(location, keywords) {
  const params = new URLSearchParams({
    keywords,
    location,
    f_TPR: 'r86400', // past 24 hours (daily production window)
    f_E: '4', // Mid-Senior / Associate-leaning (may be ignored by LinkedIn AI search)
  });
  return `https://www.linkedin.com/jobs/search/?${params.toString()}`;
}

function buildLinkedInSearchTiers() {
  const usTier = {
    name: 'us',
    ...LINKEDIN_TIERS.us,
    targets: LINKEDIN_US_KEYWORD_GROUPS.map((keywords) => ({
      country: 'United States',
      url: buildLinkedInUrl('United States', keywords),
    })),
  };

  if (TEST_MODE) return [usTier];

  const thinCountries = ['Singapore', 'India', 'Saudi Arabia'];

  return [
    usTier,
    {
      name: 'uk',
      ...LINKEDIN_TIERS.uk,
      targets: [
        {
          country: 'United Kingdom',
          url: buildLinkedInUrl('United Kingdom', LINKEDIN_KEYWORDS),
        },
      ],
    },
    {
      name: 'uae',
      ...LINKEDIN_TIERS.uae,
      targets: [
        {
          country: 'United Arab Emirates',
          url: buildLinkedInUrl('United Arab Emirates', LINKEDIN_KEYWORDS),
        },
      ],
    },
    {
      name: 'canada',
      ...LINKEDIN_TIERS.canada,
      targets: [
        {
          country: 'Canada',
          url: buildLinkedInUrl('Canada', LINKEDIN_KEYWORDS),
        },
      ],
    },
    {
      name: 'thin',
      ...LINKEDIN_TIERS.thin,
      targets: thinCountries.map((location) => ({
        country: location,
        url: buildLinkedInUrl(location, LINKEDIN_KEYWORDS),
      })),
    },
  ];
}

/** Enforce per-country LinkedIn volume caps after the global Apify pull */
function applyLinkedInCountryCaps(jobs) {
  const counts = Object.create(null);
  const capped = [];

  for (const job of jobs) {
    const country = job.country || '';
    const cap = LINKEDIN_COUNTRY_CAPS[country];
    if (cap == null) {
      capped.push(job);
      continue;
    }
    counts[country] = counts[country] || 0;
    if (counts[country] >= cap) continue;
    counts[country] += 1;
    capped.push(job);
  }

  console.log(
    'LinkedIn country caps applied:',
    Object.entries(LINKEDIN_COUNTRY_CAPS)
      .map(([country, cap]) => `${country}=${counts[country] || 0}/${cap}`)
      .join(', ')
  );

  return capped;
}

function dedupeJobs(jobs) {
  const seen = new Set();
  const unique = [];

  for (const job of jobs) {
    const urlKey = String(job.url || '').trim().toLowerCase();
    const fingerprint = getJobFingerprint(job);
    const isDuplicate =
      (urlKey && seen.has(`url:${urlKey}`)) ||
      (fingerprint && seen.has(`fp:${fingerprint}`));

    if (isDuplicate) continue;

    if (urlKey) seen.add(`url:${urlKey}`);
    if (fingerprint) seen.add(`fp:${fingerprint}`);
    unique.push(job);
  }

  return unique;
}

async function scrapeLinkedInTier(tier) {
  const urls = tier.targets.map((t) => t.url);
  console.log(
    `LinkedIn tier [${tier.name}] limitPerSource=${tier.limitPerSource} count=${tier.count} URLs:`,
    urls
  );

  const input = {
    urls,
    count: tier.count,
    limitPerSource: tier.limitPerSource,
    scrapeCompany: false,
    autoConvertToAiSearch: true,
  };

  const run = await retryWithBackoff(
    () =>
      client.actor('curious_coder/linkedin-jobs-scraper').call(input, {
        maxItems: tier.count,
      }),
    { retries: 3, baseDelayMs: 2000, label: `apify.linkedin.${tier.name}` }
  );

  console.log(`LinkedIn tier [${tier.name}] finished (run ID: ${run.id}).`);
  const items = await fetchDatasetItems(run.defaultDatasetId, tier.count);
  const urlToCountry = new Map(tier.targets.map((t) => [t.url, t.country]));

  return items.map((item) => {
    const inputUrl = firstString(item.inputUrl, item.searchUrl, item.sourceUrl);
    const fallbackCountry = urlToCountry.get(inputUrl) || '';
    return normalizeJobData(item, 'LinkedIn', fallbackCountry);
  });
}

/** Prong 1 — URL-native LinkedIn via curious_coder/linkedin-jobs-scraper */
async function scrapeLinkedIn() {
  console.log(`Starting LinkedIn scraper (curious_coder)... TEST_MODE=${TEST_MODE}`);

  // Three concurrent runs so India/SG/SA aren't starved by a single global cap
  const tiers = buildLinkedInSearchTiers();
  const tierResults = await Promise.all(
    tiers.map(async (tier) => {
      try {
        return await scrapeLinkedInTier(tier);
      } catch (error) {
        console.log(`LinkedIn tier [${tier.name}] failed: ${error.message}`);
        return [];
      }
    })
  );

  const jobs = tierResults.flat().slice(0, LINKEDIN_GLOBAL_COUNT);
  const cappedJobs = applyLinkedInCountryCaps(jobs);
  console.log(
    `Fetched ${jobs.length} LinkedIn job(s) across ${tiers.length} tier(s); ` +
      `${cappedJobs.length} after weighted country caps (global count ${LINKEDIN_GLOBAL_COUNT}).`
  );
  return cappedJobs;
}

/** Prong 2 — Aggregated Google Jobs (captures eFC, Glassdoor, Indeed, direct boards) */
async function scrapeGoogleJobs() {
  console.log(`Starting Google Jobs scraper (johnvc) — single batched run... TEST_MODE=${TEST_MODE}`);

  // Primary geos weighted first; India / Singapore / Saudi included lightly at the end
  const geoClause = TEST_MODE
    ? 'United States'
    : '(("United States" OR Canada OR "United Kingdom" OR UAE) OR India OR Singapore OR "Saudi Arabia")';

  const input = {
    query: `${GOOGLE_JOBS_QUERY} ${geoClause}`,
    // Bias pagination toward the US while still allowing other geos in the query
    location: 'United States',
    country: 'us',
    language: 'en',
    // johnvc accepts: any | 24h | 3d | 7d | 30d — daily cron uses last 24 hours
    posted_within: '24h',
    num_results: GOOGLE_JOBS_MAX_ITEMS,
    max_pagination: GOOGLE_JOBS_MAX_PAGINATION,
    cleanup_results: true,
  };

  // johnvc requires >= ~$0.09005 minimum per run — clear the floor with maxCost
  const run = await retryWithBackoff(
    () =>
      client.actor('johnvc/google-jobs-scraper').call(input, {
        maxItems: GOOGLE_JOBS_MAX_ITEMS,
        maxTotalChargeUsd: GOOGLE_JOBS_MAX_COST_PER_RUN,
      }),
    { retries: 3, baseDelayMs: 2000, label: 'apify.googleJobs' }
  );

  console.log(`Google Jobs run finished (run ID: ${run.id}). Fetching dataset items...`);
  const items = await fetchDatasetItems(run.defaultDatasetId, GOOGLE_JOBS_MAX_ITEMS);

  const jobs = items.map((item) =>
    normalizeJobData(
      {
        ...item,
        title: item.title || item.job_title,
        companyName: item.company_name || item.companyName || item.company,
        descriptionText:
          item.description ||
          item.description_text ||
          item.snippet ||
          item.descriptionText,
        link: item.apply_link || item.share_link || item.link || item.url || item.job_url,
        location: item.location || item.search_location || '',
      },
      'Google Jobs',
      extractCountry(item, '')
    )
  );

  console.log(`Fetched ${jobs.length} Google Jobs listing(s) from single batched run.`);
  return jobs;
}

async function scrapeJobs() {
  const sourceErrors = [];
  console.log(
    'Running 3-prong production scrape: LinkedIn + Google Jobs + Direct ATS ' +
      `(TEST_MODE=${TEST_MODE})...`
  );

  // Independent isolation — one source failing must not block the others
  const [linkedinJobs, googleJobs, atsJobs] = await Promise.all([
    (async () => {
      try {
        return await scrapeLinkedIn();
      } catch (error) {
        console.log('LinkedIn scrape failed.');
        console.log(`Error: ${error.message}`);
        sourceErrors.push(`LinkedIn: ${error.message}`);
        return [];
      }
    })(),
    (async () => {
      try {
        return await scrapeGoogleJobs();
      } catch (error) {
        console.log('Google Jobs scrape failed.');
        console.log(`Error: ${error.message}`);
        sourceErrors.push(`Google Jobs: ${error.message}`);
        return [];
      }
    })(),
    (async () => {
      try {
        return await scrapeAtsJobs();
      } catch (error) {
        console.log('Direct ATS scrape failed.');
        console.log(`Error: ${error.message}`);
        sourceErrors.push(`Direct ATS: ${error.message}`);
        return [];
      }
    })(),
  ]);

  const combinedJobs = [...linkedinJobs, ...googleJobs, ...atsJobs];
  const jobs = dedupeJobs(combinedJobs);
  const sourceCounts = {
    linkedin: linkedinJobs.length,
    google: googleJobs.length,
    ats: atsJobs.length,
    combined: combinedJobs.length,
    unique: jobs.length,
  };

  console.log(
    `Successfully fetched ${combinedJobs.length} normalized job(s); ` +
      `${jobs.length} unique after in-run fingerprint + URL deduplication.`
  );

  return { jobs, sourceCounts, sourceErrors };
}

module.exports = {
  scrapeJobs,
  normalizeJobData,
  getJobFingerprint,
  detectCountryFromLocationString,
};

if (require.main === module) {
  scrapeJobs()
    .then((result) => console.log(JSON.stringify(result, null, 2)))
    .catch(console.error);
}
