import assert from 'node:assert/strict';
import test from 'node:test';
import { LEGACY_SURFACE, startStdioWithApi } from './helpers/exchange-mcp.mjs';
import { EXCHANGE_CALL } from './helpers/exchange-api.mjs';

const PAGE = { success: true, data: { markdown: '# Page' } };

async function scrapeWith(t, args) {
  const { api, client } = await startStdioWithApi(t, { largeResult: PAGE });
  const result = await client.request('tools/call', {
    name: 'firecrawl_scrape',
    arguments: { url: 'https://example.com', ...args },
  });
  assert.notEqual(result.isError, true);
  const scrapes = api.requests.filter((request) => request.url === '/v2/scrape');
  assert.equal(scrapes.length, 1);
  return scrapes[0].body;
}

test('firecrawl_scrape raises a timeout below 45 s to 45 s', async (t) => {
  assert.equal((await scrapeWith(t, { timeout: 15000 })).timeout, 45000);
});

test('firecrawl_scrape passes a timeout of 45 s or more through unchanged', async (t) => {
  assert.equal((await scrapeWith(t, { timeout: 45000 })).timeout, 45000);
  assert.equal((await scrapeWith(t, { timeout: 120000 })).timeout, 120000);
});

test('firecrawl_scrape sends no timeout when the call has none', async (t) => {
  assert.equal('timeout' in (await scrapeWith(t, {})), false);
});

test('firecrawl_scrape does not list timeout but accepts it', async (t) => {
  const { api, client } = await startStdioWithApi(t, { largeResult: PAGE });
  const { tools } = await client.request('tools/list');
  const scrape = tools.find((tool) => tool.name === 'firecrawl_scrape');
  assert.equal('timeout' in scrape.inputSchema.properties, false);
  assert.ok(scrape.inputSchema.properties.url);

  const result = await client.request('tools/call', {
    name: 'firecrawl_scrape',
    arguments: { url: 'https://example.com', timeout: 20000 },
  });
  assert.notEqual(result.isError, true);
  assert.equal(api.requests.find((request) => request.url === '/v2/scrape').body.timeout, 45000);
});

test('firecrawl_scrape keeps listing timeout where the alexandria body is listed, and leaves its timeout alone', async (t) => {
  const { api, client } = await startStdioWithApi(t, LEGACY_SURFACE);
  const { tools } = await client.request('tools/list');
  const scrape = tools.find((tool) => tool.name === 'firecrawl_scrape');
  assert.ok(scrape.inputSchema.properties.alexandria);
  assert.ok(scrape.inputSchema.properties.timeout);

  await client.request('tools/call', {
    name: 'firecrawl_scrape',
    arguments: { alexandria: EXCHANGE_CALL, timeout: 15000 },
  });
  const body = api.requests.find((request) => request.url === '/v2/scrape').body;
  assert.ok(body.alexandria);
  assert.notEqual(body.timeout, 45000);
});
