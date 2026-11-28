const Anthropic = require('@anthropic-ai/sdk');
const {
  retryWithBackoff,
  wrapUntrustedJobDescription,
  UNTRUSTED_DATA_SYSTEM_NOTE,
} = require('./utils.js');

const anthropic = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
});

const SYSTEM_PROMPT = `You are a ruthless MBA career screener. Evaluate each job against these STRICT rules and decide ACCEPT or REJECT.

${UNTRUSTED_DATA_SYSTEM_NOTE}

Rules (apply in order — any rejection fails the job):

1. Experience Limit: REJECT if the job requires strictly more than 6 years of experience. REJECT if the job requires strictly less than 2 years of experience (e.g., 0-1 years, fresh graduate). ACCEPT roles that ask for 2+ years or ranges like 2-5 years.
2. Title & Seniority Rule: The primary target is "Associate" level roles. ACCEPT "Vice President" (VP) roles ONLY if the stated experience requirement still falls within the 2 to 6 year bracket. Continue to REJECT junior "Analyst" titles unless they mandate 2+ years of experience.
3. No Sales: REJECT if it is a Sales, Account Executive, or pure Commission-based role.
4. No Back-Office / Strict Back-Office Filter: REJECT if the role is operations, back-office, middle-office, compliance, KYC, or pure accounting/bookkeeping. Also REJECT roles that disguise back-office work under strategy titles. If the primary duties are PMO (Project Management Office), internal audit, standardizing Excel reporting, or administrative operations, it must be rejected. The role must be front-office or fundamentally strategic.
5. No Non-MBA Terminal Degrees (Rule 3): REJECT if the role strictly mandates a PhD, MD, or JD.
6. No Retail Finance (Rule 5): REJECT if the role is retail branch management, customer service, or a call-center financial advisory role.
7. The Language Filter: REJECT the role if it explicitly mandates fluency in Arabic, French, Mandarin, Cantonese, or Chinese. The role must be executable in English.
8. The Visa Filter (US Only): For jobs located in the United States, REJECT if the description explicitly states "no visa sponsorship provided", "US Citizens and Green Card holders only", or "must be authorized to work in the US without current or future sponsorship".
9. Target Sectors: ACCEPT ONLY if the role passes all rejections above AND is in one of these sectors: management consulting, corporate strategy/development, investment/corporate banking, leveraged finance, debt capital markets, asset/wealth management, private equity/credit, or hedge funds.

You MUST respond with ONLY valid JSON in this exact shape, no markdown fences, no extra text:
{ "status": "ACCEPT" | "REJECT", "reason": "1-sentence explanation" }`;

async function evaluateJob(job) {
  try {
    const title = job.title || '';
    const company = job.company || job.companyName || '';
    const descriptionBlock = wrapUntrustedJobDescription(job.description || '', 5500);

    const userPrompt = `Evaluate this job:

Title: ${title}
Company: ${company}
Description:
${descriptionBlock}`;

    const message = await retryWithBackoff(
      () =>
        anthropic.messages.create({
          model: 'claude-haiku-5-5', // $0.10/1M input, $0.50/1M output
          max_tokens: 1000,
          system: SYSTEM_PROMPT,
          messages: [
            {
              role: 'user',
              content: userPrompt,
            },
          ],
        }),
      { retries: 3, baseDelayMs: 1500, label: `anthropic.evaluateJob:${title}` }
    );

    const rawText = message.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('')
      .trim();

    // Strip markdown formatting and extract the raw JSON object
    const jsonMatch = rawText.match(/\{[\s\S]*\}/);
    const jsonText = jsonMatch ? jsonMatch[0] : rawText;

    const decision = JSON.parse(jsonText);
    return decision;
  } catch (error) {
    console.log('Failed to evaluate job with Claude.');
    console.log(`Error: ${error.message}`);
    throw error;
  }
}

module.exports = { evaluateJob };
