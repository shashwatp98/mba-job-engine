const fs = require('fs');
const path = require('path');
const { Resend } = require('resend');
const { retryWithBackoff } = require('./utils.js');

const FROM_ADDRESS = 'MBA Job Engine <onboarding@resend.dev>';
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024; // 25 MB hard cap
const ATTACHMENT_LIMIT_NOTE =
  'Additional resumes exceeded the 25 MB email attachment limit — remaining .docx resumes are available in the GitHub Actions Ready_Resumes artifact and Notion.';

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatDateYmd(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

function groupByCountry(acceptedJobs) {
  const groups = new Map();
  for (const job of acceptedJobs) {
    const country = job.country || 'Unknown';
    if (!groups.has(country)) groups.set(country, []);
    groups.get(country).push(job);
  }
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b));
}

function buildAcceptedHtml(acceptedJobs, { attachmentLimitHit = false } = {}) {
  const sections = groupByCountry(acceptedJobs)
    .map(([country, jobs]) => {
      const rows = jobs
        .map((job) => {
          const applyUrl = job.url || '';
          const applyCell = applyUrl
            ? `<a href="${escapeHtml(applyUrl)}">Apply</a>`
            : '—';
          return `<tr>
  <td>${escapeHtml(job.company || '')}</td>
  <td>${escapeHtml(job.title || '')}</td>
  <td>${escapeHtml(job.source || '')}</td>
  <td>${escapeHtml(job.aiReason || '')}</td>
  <td>${applyCell}</td>
</tr>`;
        })
        .join('\n');

      return `<h2>${escapeHtml(country)}</h2>
<table border="1" cellpadding="8" cellspacing="0" style="border-collapse:collapse;width:100%;font-family:Arial,sans-serif;font-size:14px;">
  <thead>
    <tr>
      <th align="left">Company</th>
      <th align="left">Role Title</th>
      <th align="left">Source</th>
      <th align="left">AI Match Summary</th>
      <th align="left">Apply Link</th>
    </tr>
  </thead>
  <tbody>
${rows}
  </tbody>
</table>`;
    })
    .join('\n<br/>\n');

  const limitNote = attachmentLimitHit
    ? `<p style="color:#b00020;font-weight:bold;">${escapeHtml(ATTACHMENT_LIMIT_NOTE)}</p>`
    : '';

  return `<div style="font-family:Arial,sans-serif;">
<p>${acceptedJobs.length} new role(s) matched today.</p>
${limitNote}
${sections}
</div>`;
}

function buildEmptyHtml(uniqueListingsScanned) {
  return `<div style="font-family:Arial,sans-serif;">
<p>0 new roles matched today across ${Number(uniqueListingsScanned) || 0} unique listings scanned.</p>
<p>MBA Job Engine completed successfully.</p>
</div>`;
}

function resolveResumePath(job, resumesDir) {
  if (job.resumePath && typeof job.resumePath === 'string' && job.resumePath.trim()) {
    return job.resumePath.trim();
  }

  const filename = String(
    job.resumeFilename || job.resumeFileName || ''
  ).trim();
  if (!filename || filename === 'RESUME_GENERATION_FAILED') return '';

  if (path.isAbsolute(filename)) return filename;
  return path.join(resumesDir, path.basename(filename));
}

/**
 * Attach only this run's acceptedJobs .docx files (never scan Ready_Resumes/),
 * capped at 25 MB after Math.ceil(bytes * 1.34) base64 overhead.
 */
function collectResumeAttachments(acceptedJobs, resumesDir) {
  const attachments = [];
  const seen = new Set();
  let cumulativeEncodedBytes = 0;
  let attachmentLimitHit = false;

  for (const job of acceptedJobs) {
    const filePath = resolveResumePath(job, resumesDir);
    if (!filePath) continue;
    if (seen.has(filePath)) continue;
    if (!fs.existsSync(filePath)) {
      console.log(
        `Email digest: resume attachment missing (${path.basename(filePath)}).`
      );
      continue;
    }

    const content = fs.readFileSync(filePath);
    const encodedBytes = Math.ceil(content.length * 1.34);
    if (cumulativeEncodedBytes + encodedBytes > MAX_ATTACHMENT_BYTES) {
      attachmentLimitHit = true;
      console.log(
        `Email digest: stopping attachments at ${attachments.length} file(s) — ` +
          `${path.basename(filePath)} would exceed 25 MB cap.`
      );
      break;
    }

    seen.add(filePath);
    cumulativeEncodedBytes += encodedBytes;
    attachments.push({
      filename: path.basename(filePath),
      content,
    });
  }

  console.log(
    `Email digest attachments: ${attachments.length} file(s), ` +
      `~${Math.round(cumulativeEncodedBytes / (1024 * 1024))} MB encoded` +
      (attachmentLimitHit ? ' (cap hit)' : '')
  );

  return { attachments, attachmentLimitHit };
}

/**
 * Send the daily digest via Resend.
 * Never logs NOTIFY_EMAIL or RESEND_API_KEY.
 * @param {{ acceptedJobs: Array, uniqueListingsScanned: number, resumesDir?: string }} opts
 */
async function sendDailyDigest({
  acceptedJobs = [],
  uniqueListingsScanned = 0,
  resumesDir = path.join(process.cwd(), 'Ready_Resumes'),
} = {}) {
  const apiKey = process.env.RESEND_API_KEY;
  const notifyEmail = process.env.NOTIFY_EMAIL;

  if (!apiKey || !notifyEmail) {
    console.log('Email digest skipped: mail secrets not configured.');
    return { skipped: true };
  }

  const resend = new Resend(apiKey);
  const count = acceptedJobs.length;
  const dateStamp = formatDateYmd();
  const subject = `MBA Job Engine: ${count} New Role(s) — ${dateStamp}`;

  let attachments = [];
  let attachmentLimitHit = false;

  if (count > 0) {
    ({ attachments, attachmentLimitHit } = collectResumeAttachments(
      acceptedJobs,
      resumesDir
    ));
  }

  const html =
    count > 0
      ? buildAcceptedHtml(acceptedJobs, { attachmentLimitHit })
      : buildEmptyHtml(uniqueListingsScanned);

  const payload = {
    from: FROM_ADDRESS,
    to: [notifyEmail],
    subject,
    html,
  };

  if (attachments.length > 0) {
    payload.attachments = attachments;
  }

  const response = await retryWithBackoff(
    async () => {
      const result = await resend.emails.send(payload);
      if (result?.error) {
        throw new Error(result.error.message || JSON.stringify(result.error));
      }
      return result;
    },
    { retries: 3, baseDelayMs: 1500, label: 'resend.emails.send' }
  );

  console.log(
    `Email digest sent (${count} accepted role(s); message id: ${
      response.data && response.data.id ? response.data.id : 'n/a'
    }).`
  );
  return {
    skipped: false,
    id: response.data && response.data.id,
    attachmentLimitHit,
  };
}

module.exports = { sendDailyDigest };
