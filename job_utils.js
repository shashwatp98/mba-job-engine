const COMPANY_SUFFIXES = new Set([
  'inc',
  'incorporated',
  'llc',
  'ltd',
  'limited',
  'corp',
  'corporation',
  'co',
  'company',
  'plc',
  'lp',
  'llp',
  'gmbh',
  'ag',
  'sa',
  'nv',
  'bv',
  'pty',
]);

function normalizeFingerprintPart(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeCompanyName(company) {
  const tokens = normalizeFingerprintPart(company)
    .split(' ')
    .filter(Boolean)
    .filter((token) => !COMPANY_SUFFIXES.has(token));
  return tokens.join(' ').trim();
}

function getJobFingerprint(job) {
  const company = normalizeCompanyName(job.company || job.companyName || '');
  const title = normalizeFingerprintPart(job.title || '');
  const country = normalizeFingerprintPart(job.country || '');
  return [company, title, country].filter(Boolean).join('|');
}

module.exports = { getJobFingerprint };
