import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { isFirecrawlCloudApiUrl, postSearchWithFallback } from '../dist/server.js';
import { startStdio, toolText } from './helpers/exchange-mcp.mjs';

// The top-level keys of firecrawl/firecrawl's searchRequestSchemaBase
// (apps/api/src/controllers/v2/types.ts, main on 2026-12-10), a z.strictObject.
const SELF_HOSTED_SEARCH_KEYS = new Set([
  'query', 'limit', 'tbs', 'filter', 'sources', 'categories', 'includeDomains',
  'excludeDomains', 'lang', 'safe', 'country', 'location', 'origin',
  'integration', 'timeout', 'ignoreInvalidURLs', 'asyncScraping', 'scrapeOptions',
]);
const SELF_HOSTED_SOURCES = ['web', 'images', 'news'];

// The 400 a self-hosted API answers, in the shape published in issue #471:
// the top-level error says only "Invalid request body", and the refused
// fields are in details.
function selfHostedRefusal(body) {
  const details = [];
  const badSources = (body.sources ?? [])
    .map((source, index) => [typeof source === 'string' ? source : source?.type, index])
    .filter(([type]) => !SELF_HOSTED_SOURCES.includes(type));
  if (badSources.length) {
    details.push({
      code: 'invalid_union',
      errors: [badSources.map(([, index]) => ({
        code: 'invalid_value',
        values: SELF_HOSTED_SOURCES,
        path: [index],
        message: 'Invalid option: expected one of "web"|"images"|"news"',
      }))],
      path: ['sources'],
      message: 'Invalid input',
    });
  }
  const unknown = Object.keys(body).filter((key) => !SELF_HOSTED_SEARCH_KEYS.has(key));
  if (unknown.length) {
    details.push({
      code: 'unrecognized_keys',
      keys: unknown,
      path: [],
      message: `Unrecognized keys: ${unknown.map((key) => `"${key}"`).join(', ')}`,
    });
  }
  if (body.limit > 100) {
    details.push({ code: 'too_big', maximum: 100, path: ['limit'], message: 'Too big' });
  }
  return details.length ? { success: false, error: 'Invalid request body', details } : undefined;
}

// A self-hosted API, or with `acceptsCloudFields` a local API that passes
// search on to the cloud, like Firecrawl Local.
async function startSearchApi(t, { acceptsCloudFields = false } = {}) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    requests.push({ url: req.url, body });
    const reply = (status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (req.url !== '/v2/search') return reply(404, { success: false, error: 'Not found' });
    const refusal = acceptsCloudFields ? undefined : selfHostedRefusal(body);
    if (refusal) return reply(400, refusal);
    return reply(200, {
      success: true,
      data: { web: [{ title: 'Result', url: 'https://example.com/', description: 'A result.' }] },
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

async function startAgainst(t, api, apiKey = 'fc-self-hosted-test') {
  return startStdio(t, {
    CLOUD_SERVICE: 'false',
    FIRECRAWL_API_KEY: apiKey,
    FIRECRAWL_OAUTH_TOKEN: '',
    FIRECRAWL_API_URL: api.url,
  });
}

async function search(client, args) {
  return client.request('tools/call', { name: 'firecrawl_search', arguments: { query: 'proxmox lxc', ...args } });
}

test('a self-hosted API with a key: the search is sent again without the cloud-only fields, and later searches leave them out', async (t) => {
  const api = await startSearchApi(t);
  const { client } = await startAgainst(t, api);

  const first = await search(client, { limit: 2 });
  assert.equal(toolText(first).data.web[0].url, 'https://example.com/');
  assert.equal(api.requests.length, 2);
  const [refused, retried] = api.requests.map((request) => request.body);
  assert.deepEqual(refused.sources, ['web', 'alexandria']);
  assert.equal(refused.toolDetail, 'compact');
  assert.equal(refused.domainTools, true);
  assert.deepEqual(retried.sources, ['web']);
  for (const field of ['toolDetail', 'domainTools', 'enrichment']) {
    assert.equal(field in retried, false, field);
  }
  assert.equal(retried.limit, 2);

  const second = await search(client, { sources: ['news'] });
  assert.notEqual(second.isError, true, JSON.stringify(second));
  assert.equal(api.requests.length, 3);
  const body = api.requests[2].body;
  assert.deepEqual(body.sources, ['news']);
  assert.equal('toolDetail' in body, false);
  assert.equal('domainTools' in body, false);
});

test('a self-hosted API without a key: toolDetail alone is refused and the search is sent again without it', async (t) => {
  const api = await startSearchApi(t);
  const { client } = await startAgainst(t, api, '');

  const result = await search(client, {});
  assert.notEqual(result.isError, true, JSON.stringify(result));
  assert.equal(api.requests.length, 2);
  assert.deepEqual(api.requests[0].body.sources, ['web']);
  assert.equal(api.requests[0].body.toolDetail, 'compact');
  assert.deepEqual(api.requests[1].body.sources, ['web']);
  assert.equal('toolDetail' in api.requests[1].body, false);
});

test('a self-hosted API: enrichment is a cloud-only field too', async (t) => {
  const api = await startSearchApi(t);
  const { client } = await startAgainst(t, api);

  for (const args of [{ enrichment: true }, { ultraSearch: false }]) {
    const before = api.requests.length;
    const result = await search(client, args);
    assert.notEqual(result.isError, true, JSON.stringify(result));
    const last = api.requests.at(-1).body;
    assert.equal('enrichment' in last, false, JSON.stringify(args));
    assert.ok(api.requests.length - before <= 2);
  }
  assert.equal(api.requests[0].body.enrichment, true);
});

test('a self-hosted API: an alexandria source the caller chose gets the API\'s refusal', async (t) => {
  const api = await startSearchApi(t);
  const { client } = await startAgainst(t, api);

  const result = await search(client, { sources: ['web', 'alexandria'] });
  assert.equal(result.isError, true, JSON.stringify(result));
  // The refusal also named toolDetail and domainTools, so the search went once
  // more without them, on the caller's own sources, and the API refused that.
  assert.equal(api.requests.length, 2);
  assert.deepEqual(api.requests[1].body.sources, ['web', 'alexandria']);
  assert.equal('toolDetail' in api.requests[1].body, false);
});

test('a self-hosted API: a 400 for another reason is not sent again', async () => {
  const refusing = (data) => {
    const posted = [];
    const client = {
      http: {
        post: async (path, sent) => {
          posted.push(sent);
          const error = new Error('Invalid request body');
          error.response = { status: 400, data };
          throw error;
        },
      },
    };
    return { client, posted };
  };
  const tooBig = refusing({
    success: false,
    error: 'Invalid request body',
    details: [{ code: 'too_big', maximum: 100, path: ['limit'], message: 'Too big' }],
  });
  await assert.rejects(
    postSearchWithFallback(tooBig.client, { query: 'q', limit: 500 }, false, ['web'], { selfHostedApi: true, refused: false })
  );
  assert.equal(tooBig.posted.length, 1);

  // Only the caller's own alexandria source refused, with no cloud-only field.
  const body = { query: 'q', sources: ['alexandria'] };
  const callerSource = refusing(selfHostedRefusal(body));
  const state = { selfHostedApi: true, refused: false };
  await assert.rejects(postSearchWithFallback(callerSource.client, body, false, ['alexandria'], state));
  assert.equal(callerSource.posted.length, 1);
  assert.equal(state.refused, false);
});

test('a local API that takes the cloud fields, like Firecrawl Local, keeps getting them', async (t) => {
  const api = await startSearchApi(t, { acceptsCloudFields: true });
  const { client } = await startAgainst(t, api);

  for (let i = 0; i < 2; i++) {
    const result = await search(client, { enrichment: true });
    assert.notEqual(result.isError, true, JSON.stringify(result));
  }
  assert.equal(api.requests.length, 2);
  for (const { body } of api.requests) {
    assert.deepEqual(body.sources, ['web', 'alexandria']);
    assert.equal(body.toolDetail, 'compact');
    assert.equal(body.domainTools, true);
    assert.equal(body.enrichment, true);
  }
});

test('the Firecrawl cloud is an unset API URL or a firecrawl.dev host', () => {
  for (const url of [undefined, '', '  ', 'https://api.firecrawl.dev', 'https://api.firecrawl.dev/', 'https://firecrawl.dev', 'https://staging.api.firecrawl.dev/v2', 'HTTPS://API.FIRECRAWL.DEV']) {
    assert.equal(isFirecrawlCloudApiUrl(url), true, String(url));
  }
  for (const url of ['http://localhost:3002', 'http://127.0.0.1:3002', 'https://firecrawl.example.com', 'https://notfirecrawl.dev', 'https://firecrawl.dev.example.com', 'not a url']) {
    assert.equal(isFirecrawlCloudApiUrl(url), false, url);
  }
});

// The cloud never answers this way, but if it did, a cloud server must not
// change what it sends: the request goes once, as built.
test('a cloud server sends the search as built, and does not retry a 400', async () => {
  const body = { query: 'q', sources: ['web', 'alexandria'], toolDetail: 'compact', domainTools: true, enrichment: true };
  for (const apiUrl of [undefined, 'https://api.firecrawl.dev']) {
    const posted = [];
    const client = {
      http: {
        post: async (path, sent) => {
          posted.push(sent);
          const error = new Error('Invalid request body');
          error.response = { status: 400, data: selfHostedRefusal(sent) };
          throw error;
        },
      },
    };
    const state = { selfHostedApi: !isFirecrawlCloudApiUrl(apiUrl), refused: false };
    await assert.rejects(postSearchWithFallback(client, body, true, ['web'], state));
    assert.deepEqual(posted, [body], String(apiUrl));
    assert.equal(state.refused, false);
  }
});

test('a top-level "Unrecognized key(s)" message without details is not taken for the self-hosted refusal', async () => {
  const posted = [];
  const client = {
    http: {
      post: async (path, sent) => {
        posted.push(sent);
        const error = new Error('bad');
        error.response = { status: 400, data: { success: false, error: "Unrecognized key(s) in object: 'toolDetail'" } };
        throw error;
      },
    },
  };
  const state = { selfHostedApi: true, refused: false };
  await assert.rejects(postSearchWithFallback(client, { query: 'q', toolDetail: 'compact' }, false, ['web'], state));
  assert.equal(posted.length, 1);
});
