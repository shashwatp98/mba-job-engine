const fs = require('fs');
const path = require('path');
const { Resend } = require('resend');

const FROM_ADDRESS = 'MBA Job Engine <onboarding@resend.dev>';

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

function buildAcceptedHtml(acceptedJobs) {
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

  return `<div style="font-family:Arial,sans-serif;">
<p>${acceptedJobs.length} new role(s) matched today.</p>
${sections}
</div>`;
}

function buildEmptyHtml(uniqueListingsScanned) {
  return `<div style="font-family:Arial,sans-serif;">
<p>0 new roles matched today across ${Number(uniqueListingsScanned) || 0} unique listings scanned.</p>
<p>MBA Job Engine completed successfully.</p>
</div>`;
}

function collectResumeAttachments(acceptedJobs, resumesDir) {
  const attachments = [];
  const seen = new Set();

  for (const job of acceptedJobs) {
    const filename = String(job.resumeFileName || '').trim();
    if (!filename || filename === 'RESUME_GENERATION_FAILED') continue;
    if (seen.has(filename)) continue;

    const filePath = path.isAbsolute(filename)
      ? filename
      : path.join(resumesDir, filename);
    if (!fs.existsSync(filePath)) {
      console.log(`Email digest: resume attachment missing (${path.basename(filePath)}).`);
      continue;
    }

    seen.add(filename);
    attachments.push({
      filename: path.basename(filePath),
      content: fs.readFileSync(filePath),
    });
  }

  return attachments;
}

/**
 * Send the daily digest via Resend.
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

  const html =
    count > 0
      ? buildAcceptedHtml(acceptedJobs)
      : buildEmptyHtml(uniqueListingsScanned);

  const payload = {
    from: FROM_ADDRESS,
    to: [notifyEmail],
    subject,
    html,
  };

  if (count > 0) {
    const attachments = collectResumeAttachments(acceptedJobs, resumesDir);
    if (attachments.length > 0) {
      payload.attachments = attachments;
    }
  }

  const { data, error } = await resend.emails.send(payload);
  if (error) {
    throw new Error(error.message || String(error));
  }

  console.log(
    `Email digest sent (${count} accepted role(s); message id: ${data && data.id ? data.id : 'n/a'}).`
  );
  return { skipped: false, id: data && data.id };
}

module.exports = { sendDailyDigest };
