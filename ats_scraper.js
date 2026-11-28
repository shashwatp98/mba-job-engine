/**
 * Prong 3 — $0 Direct ATS buy-side & boutique fetcher
 * Queries public Greenhouse and Lever JSON boards with native fetch() (no Apify credits).
 */

const { retryWithBackoff } = require('./utils.js');

// Verified LIVE public board slugs (probed 2026-11-26).
// Note: apollo / aresmanagement / blueowl / golubcapital / perellweinberg /
// moelis / evercore / oaktreecapital / lazard / centerviewpartners /
// hayfin / harbourvest are NOT public Greenhouse/Lever boards (404).
const GREENHOUSE_SLUGS = [
  'point72',
  'janestreet',
  'aqr',
  'williamblair',
  'generalatlantic',
  'bridgewater89',
  'jumptrading',
  'lincolninternational',
  'schonfeld',
  'exoduspoint',
  'aquaticcapitalmanagement',
  'grahamcapitalmanagement',
  'capstoneinvestmentadvisors',
  'bracebridgecapital',
  'icapitalnetwork',
  'bertramcapitalmanagement',
  'arielinvestments',
  'clearviewhealthcarepartners',
  'pdtpartners',
];

// Lever US + EU finance-adjacent boards (EU uses api.eu.lever.co)
const LEVER_BOARDS = [
  { slug: 'wealthfront', region: 'us' },
  { slug: 'callan', region: 'us' },
  { slug: 'fundrise', region: 'us' },
  { slug: 'wisdomtree', region: 'us' },
  { slug: 'pnlfin', region: 'eu' },
];

// Investing / front-office indicators (Associate/VP alone is too broad at boards like icapitalnetwork)
const TITLE_INVESTING_KEYWORDS = [
  'investment',
  'banking',
  'credit',
  'capital markets',
  'private equity',
  'private credit',
  'm&a',
  'm & a',
  'mergers',
  'strategy',
  'corporate development',
  'portfolio',
  'leveraged finance',
  'debt capital markets',
  'hedge fund',
  'asset management',
  'wealth management',
];

const EXCLUDE_TITLE_KEYWORDS = [
  'intern',
  'internship',
  'summer analyst',
  'summer associate',
  'executive assistant',
  'administrative assistant',
  'receptionist',
  // Fintech / ops / product noise that otherwise matches "Associate"
  'software',
  'engineer',
  'engineering',
  'product manager',
  'product owner',
  'operations',
  'account manager',
  'customer success',
  'marketing',
  'actuarial',
  'technical accounting',
  'accounting operations',
  'human resources',
  'recruiter',
  'data engineer',
  'devops',
  'fullstack',
  'full stack',
  'frontend',
  'backend',
];

// Target geos + Remote/Global
const TARGET_GEOGRAPHY_KEYWORDS = [
  'united states',
  'usa',
  'u.s.',
  'america',
  'canada',
  'united kingdom',
  'uk',
  'england',
  'london',
  'united arab emirates',
  'uae',
  'dubai',
  'abu dhabi',
  'saudi arabia',
  'riyadh',
  'jeddah',
  'singapore',
  'india',
  'mumbai',
  'delhi',
  'bengaluru',
  'bangalore',
  'gurugram',
  'gurgaon',
  'new york',
  'chicago',
  'boston',
  'san francisco',
  'los angeles',
  'houston',
  'dallas',
  'toronto',
  'remote',
  'global',
  'worldwide',
  'multiple locations',
  'flexible',
];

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

function includesAny(haystack, needles) {
  const text = String(haystack || '').toLowerCase();
  return needles.some((needle) => {
    if (needle === 'vp') {
      return /\bvp\b/i.test(text) || text.includes('vice president');
    }
    return text.includes(needle);
  });
}

function titleMatchesTarget(title) {
  if (!title) return false;
  if (includesAny(title, EXCLUDE_TITLE_KEYWORDS)) return false;

  // Require an investing/front-office indicator (Associate/VP alone is not enough).
  return includesAny(title, TITLE_INVESTING_KEYWORDS);
}

function locationMatchesTarget(locationText) {
  if (!locationText || !String(locationText).trim()) {
    // Missing location — keep (many ATS boards omit it)
    return true;
  }
  return includesAny(locationText, TARGET_GEOGRAPHY_KEYWORDS);
}

function detectCountryFromText(value, fallback = '') {
  const text = String(value || '').toLowerCase();
  if (!text) return fallback;

  if (text.includes('remote') || text.includes('global') || text.includes('worldwide')) {
    return fallback || 'United States';
  }
  if (
    text.includes('united states') ||
    text.includes('usa') ||
    /\b(ny|nj|ca|il|tx|ma|ct|dc|wa|fl)\b/.test(text) ||
    text.includes('new york') ||
    text.includes('chicago') ||
    text.includes('boston') ||
    text.includes('san francisco')
  ) {
    return 'United States';
  }
  if (text.includes('canada') || text.includes('toronto') || text.includes('montreal') || /\b(on|bc|qc|ab)\b/.test(text)) {
    return 'Canada';
  }
  if (text.includes('united kingdom') || text.includes('london') || text.includes('england') || /\buk\b/.test(text)) {
    return 'United Kingdom';
  }
  if (text.includes('united arab emirates') || text.includes('uae') || text.includes('dubai') || text.includes('abu dhabi')) {
    return 'United Arab Emirates';
  }
  if (text.includes('saudi') || text.includes('riyadh') || text.includes('jeddah')) {
    return 'Saudi Arabia';
  }
  if (text.includes('singapore')) return 'Singapore';
  if (
    text.includes('india') ||
    text.includes('mumbai') ||
    text.includes('delhi') ||
    text.includes('bengaluru') ||
    text.includes('bangalore') ||
    text.includes('gurugram') ||
    text.includes('gurgaon')
  ) {
    return 'India';
  }

  return fallback;
}

function slugToCompanyName(slug) {
  return String(slug || '')
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();
}

async function fetchJson(url) {
  return retryWithBackoff(
    async () => {
      const response = await fetch(url, {
        headers: {
          Accept: 'application/json',
          'User-Agent': 'mba-job-engine/1.0',
        },
        signal: AbortSignal.timeout(12000),
      });
      if (!response.ok) {
        const error = new Error(`HTTP ${response.status} for ${url}`);
        error.status = response.status;
        throw error;
      }
      return response.json();
    },
    { retries: 3, baseDelayMs: 1500, label: `ats.fetch:${url}` }
  );
}

async function scrapeGreenhouseBoard(slug) {
  try {
    const data = await fetchJson(
      `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(slug)}/jobs?content=true`
    );
    const jobs = Array.isArray(data.jobs) ? data.jobs : [];
    console.log(`Greenhouse [${slug}]: ${jobs.length} raw job(s) before filtering`);
    const companyFallback = slugToCompanyName(slug);

    const kept = jobs
      .map((job) => {
        const title = job.title || '';
        const locationText =
          (job.location && job.location.name) ||
          (Array.isArray(job.offices) && job.offices.map((o) => o.name).join(', ')) ||
          '';
        const description = stripHtml(job.content || job.description || '');
        const url = job.absolute_url || job.url || '';
        const company =
          (job.company && (job.company.name || job.company)) || companyFallback;

        if (!titleMatchesTarget(title) || !locationMatchesTarget(locationText)) {
          return null;
        }

        return {
          title,
          company,
          description,
          url,
          source: 'Direct ATS',
          country: detectCountryFromText(locationText, 'United States'),
        };
      })
      .filter(Boolean);

    console.log(`Greenhouse [${slug}]: ${kept.length} job(s) after filtering`);
    return { rawCount: jobs.length, jobs: kept };
  } catch (error) {
    console.log(`Greenhouse [${slug}]: skipped (${error.message})`);
    return { rawCount: 0, jobs: [] };
  }
}

function leverApiBase(region) {
  return region === 'eu'
    ? 'https://api.eu.lever.co/v0/postings'
    : 'https://api.lever.co/v0/postings';
}

async function scrapeLeverBoard(board) {
  const slug = typeof board === 'string' ? board : board.slug;
  const region = typeof board === 'string' ? 'us' : board.region || 'us';

  try {
    const data = await fetchJson(
      `${leverApiBase(region)}/${encodeURIComponent(slug)}?mode=json`
    );
    const jobs = Array.isArray(data) ? data : [];
    console.log(`Lever [${slug}/${region}]: ${jobs.length} raw job(s) before filtering`);
    const companyFallback = slugToCompanyName(slug);

    const kept = jobs
      .map((job) => {
        const title = job.text || job.title || '';
        const locationText =
          (job.categories && job.categories.location) ||
          job.location ||
          '';
        const description = stripHtml(
          (job.descriptionPlain || '') +
            ' ' +
            (job.description || '') +
            ' ' +
            (job.additional || '')
        );
        const url = job.hostedUrl || job.applyUrl || job.url || '';
        const company = job.company || companyFallback;

        if (!titleMatchesTarget(title) || !locationMatchesTarget(locationText)) {
          return null;
        }

        return {
          title,
          company,
          description,
          url,
          source: 'Direct ATS',
          country: detectCountryFromText(locationText, 'United States'),
        };
      })
      .filter(Boolean);

    console.log(`Lever [${slug}/${region}]: ${kept.length} job(s) after filtering`);
    return { rawCount: jobs.length, jobs: kept };
  } catch (error) {
    console.log(`Lever [${slug}/${region}]: skipped (${error.message})`);
    return { rawCount: 0, jobs: [] };
  }
}

async function scrapeAtsJobs() {
  console.log('Starting Direct ATS scraper (Greenhouse + Lever, $0 Apify credits)...');
  console.log(`Greenhouse slugs: ${GREENHOUSE_SLUGS.join(', ')}`);
  console.log(
    `Lever boards: ${LEVER_BOARDS.map((b) => `${b.slug}(${b.region})`).join(', ')}`
  );

  const greenhouseResults = await Promise.all(
    GREENHOUSE_SLUGS.map((slug) => scrapeGreenhouseBoard(slug))
  );
  const leverResults = await Promise.all(
    LEVER_BOARDS.map((board) => scrapeLeverBoard(board))
  );

  const allResults = [...greenhouseResults, ...leverResults];
  const rawTotal = allResults.reduce((sum, r) => sum + r.rawCount, 0);
  const jobs = allResults.flatMap((r) => r.jobs);

  console.log(
    `Direct ATS totals: ${rawTotal} raw job(s) fetched before filtering → ${jobs.length} kept after title/location filters.`
  );
  return jobs;
}

module.exports = {
  scrapeAtsJobs,
  GREENHOUSE_SLUGS,
  LEVER_BOARDS,
};
