// ChatGPT asks firecrawl_scrape for structured data with formats ["json"],
// usually stating the fields it wants only in `objective`. The listed schema
// accepts these calls, and a json format without a prompt or schema takes the
// objective as its prompt. The argument shapes below are the ones ChatGPT sent.
import assert from 'node:assert/strict';
import test from 'node:test';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/server/validators/ajv';
import { startStdio } from './helpers/exchange-mcp.mjs';
import { startFakeExchangeApi } from './helpers/exchange-api.mjs';

const data = { markdown: '# Page', json: { items: [{ name: 'One' }] } };

const objective =
  'Extract the current top 30 Hacker News front-page stories with title, URL, points and comment count.';
const jsonPrompt =
  'Filter laureates to those with a Nobel Prize in Physics from 2000 through 2026 inclusive. For each prize recipient return one object with name, year, country and citation.';
const jsonSchema = {
  type: 'object',
  required: ['sales'],
  properties: {
    sales: {
      type: 'array',
      items: {
        type: 'object',
        required: ['address', 'sold_date'],
        properties: { address: { type: 'string' }, sold_date: { type: 'string' } },
      },
    },
  },
};

const sent = [
  [
    { url: 'https://news.ycombinator.com/', maxAge: 0, formats: ['json', 'markdown'], objective, toolDetail: 'compact' },
    [{ type: 'json', prompt: objective }, 'markdown'],
  ],
  [
    { url: 'https://job-boards.greenhouse.io/anthropic', maxAge: 0, formats: ['json'], objective, onlyMainContent: true },
    [{ type: 'json', prompt: objective }],
  ],
  [
    { url: 'https://en.wikipedia.org/wiki/List_of_largest_companies_by_revenue', maxAge: 0, formats: ['markdown', 'json'], objective },
    ['markdown', { type: 'json', prompt: objective }],
  ],
  [
    { url: 'https://api.nobelprize.org/2.1/laureates?nobelPrizeCategory=phy&limit=500', formats: ['json'], objective, jsonOptions: { prompt: jsonPrompt } },
    [{ type: 'json', prompt: jsonPrompt }],
  ],
  [
    { url: 'https://www.homes.com/austin-tx/mueller-neighborhood/sold/', maxAge: 0, formats: ['json'], objective, jsonOptions: { prompt: jsonPrompt, schema: jsonSchema } },
    [{ type: 'json', prompt: jsonPrompt, schema: jsonSchema }],
  ],
  [
    { url: 'https://example.com/table', formats: ['json'], objective, jsonOptions: { schema: jsonSchema } },
    [{ type: 'json', schema: jsonSchema }],
  ],
];

test('scrape lists the json format and runs the json calls ChatGPT sends', async (t) => {
  const api = await startFakeExchangeApi({ largeResult: { success: true, data } });
  t.after(() => api.close());
  const { client } = await startStdio(t, {
    CLOUD_SERVICE: '', HTTP_STREAMABLE_SERVER: '', SSE_LOCAL: '',
    FIRECRAWL_API_KEY: 'fc-test', FIRECRAWL_OAUTH_TOKEN: '', FIRECRAWL_API_URL: api.url,
  });

  const { tools } = await client.request('tools/list');
  const scrape = tools.find((tool) => tool.name === 'firecrawl_scrape');
  assert.ok(scrape.inputSchema.properties.formats.items.enum.includes('json'));
  assert.equal(scrape.inputSchema.properties.formats.items.enum.includes('query'), false);
  assert.ok(scrape.inputSchema.properties.jsonOptions);
  // A client that checks arguments against the listed schema sends these
  // calls. The hosted layer lists `objective` itself, so it is left out here.
  const validate = new AjvJsonSchemaValidator().getValidator(scrape.inputSchema);

  for (const [args, formats] of sent) {
    const { objective: _objective, ...listed } = args;
    const check = validate(listed);
    assert.equal(check.valid, true, `${JSON.stringify(listed)}: ${check.errorMessage}`);
    const result = await client.request('tools/call', { name: 'firecrawl_scrape', arguments: args });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.deepEqual(result.structuredContent.json, data.json);
    const body = api.requests.filter((request) => new URL(request.url, 'http://x').pathname === '/v2/scrape').at(-1).body;
    assert.deepEqual(body.formats, formats, JSON.stringify(args));
    assert.equal('jsonOptions' in body, false);
    assert.equal('objective' in body, false);
  }

  const before = api.requests.length;
  const result = await client.request('tools/call', {
    name: 'firecrawl_scrape',
    arguments: { url: 'https://example.com', formats: ['json'] },
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /needs jsonOptions with a prompt or a schema/);
  assert.equal(api.requests.length, before);
});
