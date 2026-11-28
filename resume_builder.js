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

const SYSTEM_PROMPT = `You are an expert executive resume writer. Tailor the candidate's master resume to the target job using only accomplishments that appear in the master resume. Do not invent experience.

${UNTRUSTED_DATA_SYSTEM_NOTE}

Fill every template tag with a concise, high-impact bullet tailored to the job's requirements. Prefer the most relevant accomplishments. Keep each bullet as a single sentence without a leading dash or bullet character. Each bullet MUST be between ${BULLET_MIN_CHARS} and ${BULLET_MAX_CHARS} characters.

You MUST respond with ONLY valid JSON (no markdown fences, no extra text) whose keys exactly match these template tags:
${JSON.stringify(TEMPLATE_TAGS)}

Example shape:
{
  "nhclf_bullet_1": "...",
  "nhclf_bullet_2": "...",
  "nhclf_bullet_3": "...",
  "nhclf_bullet_4": "...",
  "ff_bullet_1": "...",
  "ff_bullet_2": "...",
  "ff_bullet_3": "...",
  "ff_bullet_4": "...",
  "ff_bullet_5": "...",
  "ff_bullet_6": "..."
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

  // Prefer explicit template keys; fall back to array shapes if Claude returns them
  const nhclfFromArray = Array.isArray(parsed.nhclf_bullets) ? parsed.nhclf_bullets : [];
  const ffFromArray = Array.isArray(parsed.ff_bullets) ? parsed.ff_bullets : [];

  for (let i = 1; i <= 4; i += 1) {
    const key = `nhclf_bullet_${i}`;
    data[key] = enforceBulletLength(parsed[key] ?? nhclfFromArray[i - 1] ?? '', key);
  }
  for (let i = 1; i <= 6; i += 1) {
    const key = `ff_bullet_${i}`;
    data[key] = enforceBulletLength(parsed[key] ?? ffFromArray[i - 1] ?? '', key);
  }

  return data;
}

function assertNoTemplateLeakage(resumeData, renderedXml) {
  for (const [key, value] of Object.entries(resumeData)) {
    if (/[{}]/.test(String(value || ''))) {
      throw new Error(
        `Resume bullet ${key} contains unreplaced "{" or "}" characters — refusing to write .docx.`
      );
    }
  }

  // Detect leftover docxtemplater tags in the rendered document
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

    const userPrompt = `Master resume:
${masterResume}

Target job:
Title: ${title}
Company: ${company}
Description:
${descriptionBlock}

Return JSON that fills every template tag with the most relevant accomplishments from the master resume, tailored to this job. Each bullet must be ${BULLET_MIN_CHARS}-${BULLET_MAX_CHARS} characters.`;

    const message = await retryWithBackoff(
      () =>
        anthropic.messages.create({
          model: 'claude-haiku-5-5', // $0.10/1M input, $0.50/1M output
          max_tokens: 4000,
          system: SYSTEM_PROMPT,
          messages: [
            {
              role: 'user',
              content: userPrompt,
            },
          ],
        }),
      { retries: 3, baseDelayMs: 1500, label: `anthropic.generateResume:${company}` }
    );

    const rawText = message.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('')
      .trim();

    const jsonMatch = rawText.match(/\{[\s\S]*\}/);
    const jsonText = jsonMatch ? jsonMatch[0] : rawText;
    const parsed = JSON.parse(jsonText);
    const resumeData = normalizeResumeData(parsed);

    if (!fs.existsSync(outputDir)) {
      fs.mkdirSync(outputDir, { recursive: true });
    }

    const resumeFileName = `Resume_${sanitizeCompanyName(company)}.docx`;
    const outputPath = path.join(outputDir, resumeFileName);
    renderDocx(resolvedTemplate, resumeData, outputPath);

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
