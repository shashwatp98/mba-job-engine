const { Client } = require('@notionhq/client');
const { retryWithBackoff } = require('./utils.js');

const notion = new Client({
  auth: process.env.NOTION_API_KEY,
});

function asRichText(value) {
  return [
    {
      text: {
        content: String(value || '').slice(0, 2000),
      },
    },
  ];
}

async function resolveDataSourceId(databaseId) {
  const database = await retryWithBackoff(
    () => notion.databases.retrieve({ database_id: databaseId }),
    { retries: 3, baseDelayMs: 1500, label: 'notion.databases.retrieve' }
  );
  const dataSourceId =
    database?.data_sources?.[0]?.id ||
    database?.data_sources?.[0]?.data_source_id ||
    null;

  if (!dataSourceId) {
    throw new Error(`No data source found for Notion database ${databaseId}`);
  }

  return dataSourceId;
}

/**
 * Fetch all existing job URLs from Notion (paginated) for source-of-truth dedupe.
 */
async function fetchAllNotionJobUrls() {
  const databaseId = process.env.NOTION_DATABASE_ID;
  if (!databaseId) return [];

  const dataSourceId = await resolveDataSourceId(databaseId);
  const urls = [];
  let cursor = undefined;

  do {
    const response = await retryWithBackoff(
      () =>
        notion.dataSources.query({
          data_source_id: dataSourceId,
          page_size: 100,
          start_cursor: cursor,
        }),
      { retries: 3, baseDelayMs: 1500, label: 'notion.fetchAllJobUrls' }
    );

    for (const page of response.results || []) {
      const linkProp = page.properties && page.properties.Link;
      const url =
        (linkProp && linkProp.url) ||
        (linkProp &&
          Array.isArray(linkProp.rich_text) &&
          linkProp.rich_text.map((t) => t.plain_text).join('')) ||
        '';
      if (url && typeof url === 'string' && url.trim()) {
        urls.push(url.trim());
      }
    }

    cursor = response.has_more ? response.next_cursor : undefined;
  } while (cursor);

  return urls;
}

async function checkIfJobExists(job) {
  try {
    const databaseId = process.env.NOTION_DATABASE_ID;
    if (!databaseId) return false;

    const url = job.url || job.jobUrl || '';
    if (!url) return false;

    const dataSourceId = await resolveDataSourceId(databaseId);
    const response = await retryWithBackoff(
      () =>
        notion.dataSources.query({
          data_source_id: dataSourceId,
          page_size: 1,
          filter: {
            property: 'Link',
            url: { equals: url },
          },
        }),
      { retries: 3, baseDelayMs: 1500, label: 'notion.dataSources.query' }
    );

    return Array.isArray(response.results) && response.results.length > 0;
  } catch (error) {
    console.log(`Notion duplicate check skipped: ${error.message}`);
    return false;
  }
}

async function addJobToNotion(job, aiReason, resumeFileName) {
  try {
    const company = job.company || job.companyName || '';
    const title = job.title || '';
    const url = job.url || job.jobUrl || null;
    // Resume pipeline outputs .docx (not .pdf) — record the filename as-is
    const resumeName = String(resumeFileName || '').trim();

    await retryWithBackoff(
      () =>
        notion.pages.create({
          parent: {
            database_id: process.env.NOTION_DATABASE_ID,
          },
          properties: {
            Name: {
              title: asRichText(company),
            },
            'Job Title': {
              rich_text: asRichText(title),
            },
            Link: {
              url,
            },
            'AI Reason': {
              rich_text: asRichText(aiReason),
            },
            'Resume File': {
              rich_text: asRichText(resumeName),
            },
            Country: {
              rich_text: asRichText(job.country),
            },
          },
        }),
      { retries: 3, baseDelayMs: 1500, label: `notion.pages.create:${company}` }
    );

    console.log(`Added ${company} to Notion (resume: ${resumeName || 'n/a'}).`);
  } catch (error) {
    console.log('Failed to add job to Notion.');
    console.log(`Error: ${error.message}`);
    throw error;
  }
}

module.exports = { addJobToNotion, checkIfJobExists, fetchAllNotionJobUrls };
