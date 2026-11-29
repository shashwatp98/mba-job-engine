const fs = require('fs');
const path = require('path');
const PizZip = require('pizzip');
const Docxtemplater = require('docxtemplater');
const Anthropic = require('@anthropic-ai/sdk');
const {
  retryWithBackoff,
  wrapUntrustedJobDescription,
  UNTRUSTED_DATA_SYSTEM_NOTE,
} = require('./utils.js');

const anthropic = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
});

const DEFAULT_TEMPLATE_PATH = path.join(process.cwd(), 'template.backup.docx');
const BULLET_MIN_CHARS = 70;
const BULLET_MAX_CHARS = 230;
const MODEL = 'claude-haiku-5-5'; // Haiku for both passes (minimal cost + prompt cache)

const TEMPLATE_TAGS = [
  'nhclf_bullet_1',
  'nhclf_bullet_2',
  'nhclf_bullet_3',
  'nhclf_bullet_4',
  'ff_bullet_1',
  'ff_bullet_2',
  'ff_bullet_3',
  'ff_bullet_4',
  'ff_bullet_5',
  'ff_bullet_6',
];

const DRAFTER_SYSTEM_PROMPT = `You are an expert executive resume writer (Pass 1 — Drafter). Tailor the candidate's master resume to the target job using only accomplishments that appear in the master resume. Do not invent experience.

${UNTRUSTED_DATA_SYSTEM_NOTE}

Fill every template tag with a concise, high-impact bullet tailored to the job's requirements. Prefer the most relevant accomplishments. Keep each bullet as a single sentence without a leading dash or bullet character. Each bullet MUST be between ${BULLET_MIN_CHARS} and ${BULLET_MAX_CHARS} characters.

Surface concrete mechanics when relevant: cash-flow/DSCR modeling, senior/subordinated debt tranche structuring, rates/macro volatility execution, Python/Node automation, credit underwriting.

You MUST respond with ONLY valid JSON (no markdown fences, no extra text) whose keys exactly match these template tags:
${JSON.stringify(TEMPLATE_TAGS)}`;

const REVIEWER_SYSTEM_PROMPT = `You are a skeptical hiring manager and adversarial resume reviewer (Pass 2 — Reviewer). You receive a drafted resume JSON plus the job description and the candidate's verified master resume.

Your job:
1. Audit EVERY drafted bullet against the job description and the master resume. Remove invented metrics, unverified tools, or generic corporate buzzwords ("results-driven", "synergies", "spearheaded" without concrete mechanics).
2. Sharpen alignment by surfacing concrete, verifiable mechanics from the candidate's background that match the JD's top 3 priorities (e.g., cash-flow/DSCR modeling, senior/subordinated debt tranche structuring, rates/macro volatility execution, Python/Node automation, credit underwriting & debt structuring).
3. Preserve only facts present in the master resume — never invent.
4. Enforce exact schema: keys must be exactly ${JSON.stringify(TEMPLATE_TAGS)}.
5. Each bullet MUST be ${BULLET_MIN_CHARS}-${BULLET_MAX_CHARS} characters, single sentence, no leading bullets.

${UNTRUSTED_DATA_SYSTEM_NOTE}

Respond with ONLY valid JSON in this exact shape (no markdown fences):
{
  "resume": { /* same template tag keys as above */ },
  "revised_count": <integer number of bullets you changed>,
  "notes": "one short sentence"
}`;

function sanitizeCompanyName(company) {
  const cleaned = String(company || 'Company')
    .replace(/[<>:"/\\|?*]/g, '')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || 'Company';
}

function cleanBulletText(value) {
  return String(value || '')
    .replace(/\\\$/g, '$')
    .replace(/\\([.,;:!?'"()[\]%/])/g, '$1')
    .replace(/\\+/g, '')
    .replace(/^[\s]*([•●▪◦\-\*\u2022\u25CF\u25A0]+\s*)+/u, '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Trim overlong bullets at sentence, then word, boundaries so the .docx stays one page. */
function enforceBulletLength(text, key) {
  let bullet = cleanBulletText(text);
  if (!bullet) return bullet;

  if (bullet.length > BULLET_MAX_CHARS) {
    const window = bullet.slice(0, BULLET_MAX_CHARS);
    const sentenceEnd = Math.max(
      window.lastIndexOf('. '),
      window.lastIndexOf('; '),
      window.lastIndexOf('! '),
      window.lastIndexOf('? ')
    );
    if (sentenceEnd >= BULLET_MIN_CHARS) {
      bullet = window.slice(0, sentenceEnd + 1).trim();
    } else {
      const wordEnd = window.lastIndexOf(' ');
      bullet = (wordEnd >= BULLET_MIN_CHARS ? window.slice(0, wordEnd) : window).trim();
      if (!/[.!?]$/.test(bullet)) {
        bullet = `${bullet.replace(/[,:;–—-]+$/, '')}.`;
      }
    }
    console.log(
      `Bullet ${key} trimmed to ${bullet.length} chars (was > ${BULLET_MAX_CHARS}).`
    );
  }

  if (bullet.length < BULLET_MIN_CHARS) {
    console.log(
      `Warning: bullet ${key} is only ${bullet.length} chars (min ${BULLET_MIN_CHARS}).`
    );
  }

  return bullet;
}

function normalizeResumeData(parsed) {
  const data = {};
  const source = parsed && typeof parsed === 'object' ? parsed : {};

  const nhclfFromArray = Array.isArray(source.nhclf_bullets) ? source.nhclf_bullets : [];
  const ffFromArray = Array.isArray(source.ff_bullets) ? source.ff_bullets : [];

  for (let i = 1; i <= 4; i += 1) {
    const key = `nhclf_bullet_${i}`;
    data[key] = enforceBulletLength(source[key] ?? nhclfFromArray[i - 1] ?? '', key);
  }
  for (let i = 1; i <= 6; i += 1) {
    const key = `ff_bullet_${i}`;
    data[key] = enforceBulletLength(source[key] ?? ffFromArray[i - 1] ?? '', key);
  }

  return data;
}

function countRevisedBullets(draft, reviewed) {
  let revised = 0;
  for (const key of TEMPLATE_TAGS) {
    if (String(draft[key] || '') !== String(reviewed[key] || '')) revised += 1;
  }
  return revised;
}

function isValidResumeSchema(data) {
  if (!data || typeof data !== 'object') return false;
  return TEMPLATE_TAGS.every(
    (key) => typeof data[key] === 'string' && data[key].trim().length > 0
  );
}

function extractJsonObject(rawText) {
  const jsonMatch = String(rawText || '').match(/\{[\s\S]*\}/);
  const jsonText = jsonMatch ? jsonMatch[0] : rawText;
  return JSON.parse(jsonText);
}

function assertNoTemplateLeakage(resumeData, renderedXml) {
  for (const [key, value] of Object.entries(resumeData)) {
    if (/[{}]/.test(String(value || ''))) {
      throw new Error(
        `Resume bullet ${key} contains unreplaced "{" or "}" characters — refusing to write .docx.`
      );
    }
  }

  if (/\{(?:nhclf_bullet_|ff_bullet_)\d+\}/.test(renderedXml)) {
    throw new Error(
      'Rendered .docx still contains unreplaced template tags ({nhclf_bullet_*} / {ff_bullet_*}).'
    );
  }
}

function renderDocx(templatePath, resumeData, outputPath) {
  const templateBinary = fs.readFileSync(templatePath, 'binary');
  const zip = new PizZip(templateBinary);
  const doc = new Docxtemplater(zip, {
    paragraphLoop: true,
    linebreaks: true,
  });

  doc.render(resumeData);

  const renderedZip = doc.getZip();
  const documentXml = renderedZip.file('word/document.xml').asText();
  assertNoTemplateLeakage(resumeData, documentXml);

  const outputBuffer = renderedZip.generate({
    type: 'nodebuffer',
    compression: 'DEFLATE',
  });

  fs.writeFileSync(outputPath, outputBuffer);
}

async function runDrafterPass({ masterResume, title, company, descriptionBlock }) {
  const message = await retryWithBackoff(
    () =>
      anthropic.messages.create({
        model: MODEL,
        max_tokens: 4000,
        system: [
          {
            type: 'text',
            text: DRAFTER_SYSTEM_PROMPT,
            cache_control: { type: 'ephemeral' },
          },
        ],
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: `Master resume (verified facts only):\n${masterResume}`,
                cache_control: { type: 'ephemeral' },
              },
              {
                type: 'text',
                text: `Target job:
Title: ${title}
Company: ${company}
Description:
${descriptionBlock}

Return JSON that fills every template tag with the most relevant accomplishments from the master resume, tailored to this job. Each bullet must be ${BULLET_MIN_CHARS}-${BULLET_MAX_CHARS} characters.`,
              },
            ],
          },
        ],
      }),
    { retries: 3, baseDelayMs: 1500, label: `resume.drafter:${company}` }
  );

  const rawText = message.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('')
    .trim();

  const parsed = extractJsonObject(rawText);
  return normalizeResumeData(parsed);
}

async function runReviewerPass({
  masterResume,
  title,
  company,
  descriptionBlock,
  draftResume,
}) {
  const message = await retryWithBackoff(
    () =>
      anthropic.messages.create({
        model: MODEL, // fresh Haiku call; adversarial reviewer persona
        max_tokens: 4000,
        system: [
          {
            type: 'text',
            text: REVIEWER_SYSTEM_PROMPT,
            cache_control: { type: 'ephemeral' },
          },
        ],
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: `Master resume (verified facts only):\n${masterResume}`,
                cache_control: { type: 'ephemeral' },
              },
              {
                type: 'text',
                text: `Target job:
Title: ${title}
Company: ${company}
Description:
${descriptionBlock}

Drafted resume JSON to review:
${JSON.stringify(draftResume, null, 2)}

Return the audited/sharpened resume JSON plus revised_count.`,
              },
            ],
          },
        ],
      }),
    { retries: 3, baseDelayMs: 1500, label: `resume.reviewer:${company}` }
  );

  const rawText = message.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('')
    .trim();

  const parsed = extractJsonObject(rawText);
  const resumeSource = parsed.resume && typeof parsed.resume === 'object' ? parsed.resume : parsed;
  const reviewed = normalizeResumeData(resumeSource);

  if (!isValidResumeSchema(reviewed)) {
    throw new Error('Reviewer returned incomplete resume schema.');
  }

  const revisedCount =
    Number.isFinite(Number(parsed.revised_count))
      ? Number(parsed.revised_count)
      : countRevisedBullets(draftResume, reviewed);

  return { reviewed, revisedCount };
}

async function generateResume(
  job,
  masterResumePath,
  templatePath = DEFAULT_TEMPLATE_PATH,
  outputDir = process.cwd()
) {
  try {
    const resolvedTemplate =
      templatePath && String(templatePath).trim()
        ? templatePath
        : DEFAULT_TEMPLATE_PATH;

    const masterResume = fs.readFileSync(masterResumePath, 'utf8');
    const title = job.title || '';
    const company = job.companyName || job.company || '';
    const descriptionBlock = wrapUntrustedJobDescription(job.description || '', 5500);

    // Pass 1 — Drafter
    const draftResume = await runDrafterPass({
      masterResume,
      title,
      company,
      descriptionBlock,
    });

    if (!isValidResumeSchema(draftResume)) {
      throw new Error('Drafter returned incomplete resume schema.');
    }

    // Pass 2 — Adversarial Reviewer (fall back to Pass 1 on failure)
    let finalResume = draftResume;
    let revisedCount = 0;
    try {
      const reviewed = await runReviewerPass({
        masterResume,
        title,
        company,
        descriptionBlock,
        draftResume,
      });
      finalResume = reviewed.reviewed;
      revisedCount = reviewed.revisedCount;
      console.log(
        `Reviewer refined resume for ${company} (revised ${revisedCount} bullet(s))`
      );
    } catch (error) {
      console.log(
        `Reviewer failed for ${company}; falling back to Pass 1 draft (${error.message}).`
      );
      finalResume = draftResume;
      revisedCount = 0;
    }

    if (!fs.existsSync(outputDir)) {
      fs.mkdirSync(outputDir, { recursive: true });
    }

    const resumeFileName = `Resume_${sanitizeCompanyName(company)}.docx`;
    const outputPath = path.join(outputDir, resumeFileName);
    renderDocx(resolvedTemplate, finalResume, outputPath);

    console.log(`Generated tailored resume (.docx): ${resumeFileName}`);
    console.log(`Saved to: ${outputPath}`);
    return resumeFileName;
  } catch (error) {
    console.log('Failed to generate tailored resume.');
    console.log(`Error: ${error.message}`);
    throw error;
  }
}

module.exports = { generateResume };
