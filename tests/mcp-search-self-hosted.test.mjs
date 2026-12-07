// A self-hosted firecrawl/firecrawl API validates /v2/search with a strict
// schema: it has no toolDetail or domainTools field and no alexandria source,
// and answers 400 to any of them. firecrawl_search adds those for the cloud, so
// against such an API it sends the search again without them, and leaves them
// out of later searches.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { startStdio } from './helpers/exchange-mcp.mjs';

const CLOUD_ONLY_KEYS = ['toolDetail', 'domainTools'];

async function startStrictSelfHostedApi(t) {
  const searches = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const json = (status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (req.method !== 'POST' || req.url !== '/v2/search') {
      return json(404, { success: false, error: `Unhandled ${req.method} ${req.url}` });
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    searches.push(body);
    const details = [];
    const unknown = CLOUD_ONLY_KEYS.filter((key) => key in body);
    if (unknown.length > 0) {
      details.push({
        code: 'unrecognized_keys',
        keys: unknown,
        path: [],
        message: `Unrecognized key: ${unknown.map((key) => `"${key}"`).join(', ')}`,
      });
    }
    (body.sources ?? []).forEach((source, index) => {
      const type = typeof source === 'string' ? source : source?.type;
      if (!['web', 'images', 'news'].includes(type)) {
        details.push({ code: 'invalid_value', path: ['sources', index], message: 'Invalid option' });
      }
    });
    if (details.length > 0) {
      return json(400, { success: false, error: 'Invalid request body', details });
    }
    return json(200, {
      success: true,
      data: { web: [{ url: 'https://example.com/', title: 'Example', description: 'Self-hosted result' }] },
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { url: `http://127.0.0.1:${server.address().port}`, searches };
}

async function search(client, query) {
  const result = await client.request('tools/call', {
    name: 'firecrawl_search',
    arguments: { query, limit: 1 },
  });
  assert.notEqual(result.isError, true, JSON.stringify(result));
  assert.ok(JSON.stringify(result.content).includes('Self-hosted result'), JSON.stringify(result));
}

for (const [label, apiKey] of [
  ['without an API key', undefined],
  ['with an API key', 'fc-self-hosted-test'],
]) {
  test(`search works against a strict self-hosted API ${label}`, async (t) => {
    const api = await startStrictSelfHostedApi(t);
    const { client } = await startStdio(t, {
      CLOUD_SERVICE: 'false',
      FIRECRAWL_API_URL: api.url,
      // Empty values keep a key from the developer's or runner's environment
      // out of the keyless case.
      FIRECRAWL_API_KEY: apiKey ?? '',
      FIRECRAWL_OAUTH_TOKEN: '',
    });

    await search(client, 'first query');
    const [refused, retried] = api.searches;
    assert.equal(api.searches.length, 2, JSON.stringify(api.searches));
    assert.equal(refused.toolDetail, 'compact');
    if (apiKey) {
      // With a key the first request asks for Alexandria and its domain tools.
      assert.deepEqual(refused.sources, ['web', 'alexandria']);
      assert.equal(refused.domainTools, true);
    } else {
      assert.deepEqual(refused.sources, ['web']);
    }
    for (const key of CLOUD_ONLY_KEYS) assert.equal(key in retried, false, JSON.stringify(retried));
    assert.deepEqual(retried.sources, ['web']);
    assert.equal(retried.query, 'first query');

    // Later searches leave the refused fields out from the start.
    await search(client, 'second query');
    assert.equal(api.searches.length, 3, JSON.stringify(api.searches));
    const later = api.searches[2];
    for (const key of CLOUD_ONLY_KEYS) assert.equal(key in later, false, JSON.stringify(later));
    assert.deepEqual(later.sources, ['web']);
    assert.equal(later.query, 'second query');
  });
}

test('a 400 for another reason is not retried', async (t) => {
  let calls = 0;
  const server = createServer(async (req, res) => {
    for await (const _ of req);
    calls += 1;
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      success: false,
      error: 'Invalid request body',
      details: [{ code: 'too_big', path: ['limit'], message: 'Too big' }],
    }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { client } = await startStdio(t, {
    CLOUD_SERVICE: 'false',
    FIRECRAWL_API_URL: `http://127.0.0.1:${server.address().port}`,
  });

  const result = await client.request('tools/call', {
    name: 'firecrawl_search',
    arguments: { query: 'x', limit: 1 },
  });
  assert.equal(result.isError, true, JSON.stringify(result));
  assert.equal(calls, 1);
});

test('a refused source the caller chose is not taken for the added alexandria source', async (t) => {
  let calls = 0;
  const server = createServer(async (req, res) => {
    for await (const _ of req);
    calls += 1;
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      success: false,
      error: 'Invalid request body',
      details: [{ code: 'invalid_value', path: ['sources', 0], message: 'Invalid option' }],
    }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { client } = await startStdio(t, {
    CLOUD_SERVICE: 'false',
    FIRECRAWL_API_URL: `http://127.0.0.1:${server.address().port}`,
    FIRECRAWL_API_KEY: 'fc-self-hosted-test',
  });

  const result = await client.request('tools/call', {
    name: 'firecrawl_search',
    arguments: { query: 'x', limit: 1 },
  });
  assert.equal(result.isError, true, JSON.stringify(result));
  assert.equal(calls, 1);
});
