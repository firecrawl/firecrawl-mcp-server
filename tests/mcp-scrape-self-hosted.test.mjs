import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import {
  getFreePort,
  parseSseJson,
  spawnServer,
  startStdio,
  stopChild,
  toolText,
  waitForHealth,
} from './helpers/exchange-mcp.mjs';

// The 400 a self-hosted API answers to a scrape with maxAge, in the shape of
// firecrawl/firecrawl's apps/api/src/index.ts: the top-level error is generic,
// and the refused key is in details, which the SDK adds to the error message.
const MAX_AGE_REFUSAL = {
  success: false,
  code: 'BAD_REQUEST',
  error: 'Unrecognized key in body -- please review the v2 API documentation for request body changes',
  details: [{ code: 'unrecognized_keys', keys: ['maxAge'], path: [], message: 'Unrecognized key: "maxAge"' }],
};

// The advice firecrawl_scrape's description gives on the Firecrawl cloud.
const MAX_AGE_ADVICE = 'Firecrawl may serve recently indexed content; set `maxAge: 0` for a live fetch or a smaller `maxAge` to bound staleness. ';

// A self-hosted API without maxAge in its scrape schema. `refuse` may answer a
// scrape body with another 400, or with a promise of one.
async function startScrapeApi(t, refuse = (body) => ('maxAge' in body ? MAX_AGE_REFUSAL : undefined)) {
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
    if (req.method !== 'POST' || req.url !== '/v2/scrape') return reply(404, { success: false, error: 'Not found' });
    const refusal = await refuse(body);
    if (refusal) return reply(400, refusal);
    return reply(200, { success: true, data: { markdown: '# Page', metadata: { sourceURL: body.url, statusCode: 200 } } });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    scrapes: () => requests.filter((request) => request.url === '/v2/scrape').map((request) => request.body),
  };
}

async function startAgainst(t, apiUrl, apiKey = 'fc-scrape-test') {
  return startStdio(t, {
    CLOUD_SERVICE: 'false',
    FIRECRAWL_API_KEY: apiKey,
    FIRECRAWL_OAUTH_TOKEN: '',
    FIRECRAWL_API_URL: apiUrl,
    FIRECRAWL_CREATOR_ROLLOUT: 'false',
  });
}

async function scrape(client, args) {
  return client.request('tools/call', { name: 'firecrawl_scrape', arguments: { url: 'https://example.com/', ...args } });
}

function scrapeDescription({ tools }) {
  return tools.find((tool) => tool.name === 'firecrawl_scrape').description;
}

async function startHttp(t, env, ports) {
  const child = spawnServer(env);
  t.after(() => stopChild(child));
  for (const port of ports) await waitForHealth(port, child);
}

// Sends JSON-RPC requests to one Streamable HTTP endpoint.
function rpc(port, endpoint, headers = {}) {
  return async (method, params = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${endpoint}`, {
      body: JSON.stringify({ id: 1, jsonrpc: '2.0', method, params }),
      headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', ...headers },
      method: 'POST',
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(response.status, 200);
    const message = parseSseJson(await response.text());
    assert.equal(message.error, undefined, `${method}: ${JSON.stringify(message.error)}`);
    return message.result;
  };
}

// The hosted service, full surface and search companion, in front of `api`.
async function startHosted(t, api) {
  const port = await getFreePort();
  const searchPort = await getFreePort();
  await startHttp(t, {
    CLOUD_SERVICE: 'true',
    HTTP_STREAMABLE_SERVER: 'true',
    FASTMCP_ENDPOINT: '/v2/mcp',
    FIRECRAWL_API_KEY: '',
    FIRECRAWL_OAUTH_TOKEN: '',
    FIRECRAWL_API_URL: api.url,
    PORT: String(port),
    FIRECRAWL_MCP_SEARCH_PORT: String(searchPort),
  }, [port, searchPort]);
  const headers = { 'x-api-key': 'fc-hosted-test' };
  return { full: rpc(port, '/v2/mcp', headers), search: rpc(searchPort, '/v2/mcp-search', headers) };
}

test('a self-hosted API that refuses maxAge: the scrape is sent again without it, and later scrapes leave it out', async (t) => {
  for (const apiKey of ['fc-scrape-test', '']) {
    const label = apiKey ? 'with a key' : 'without a key';
    const api = await startScrapeApi(t);
    const { client } = await startAgainst(t, api.url, apiKey);

    const first = await scrape(client, { formats: ['markdown'], maxAge: 0 });
    assert.equal(toolText(first).markdown, '# Page', label);
    assert.equal(api.scrapes().length, 2, label);
    const [refused, retried] = api.scrapes();
    const { maxAge, ...rest } = refused;
    assert.equal(maxAge, 0, label);
    assert.deepEqual(retried, rest, label);

    const second = await scrape(client, { maxAge: 3_600_000 });
    assert.equal(toolText(second).markdown, '# Page', label);
    assert.equal(api.scrapes().length, 3, label);
    assert.equal('maxAge' in api.scrapes()[2], false, label);
  }
});

test('two self-hosted scrapes with maxAge sent at once both fall back without it', async (t) => {
  // Each refusal waits until both scrapes have reached the API, so the second
  // one hears its 400 after the first has already marked maxAge as refused.
  const held = [];
  const api = await startScrapeApi(t, (body) => {
    if (!('maxAge' in body)) return undefined;
    return new Promise((resolve) => {
      held.push(() => resolve(MAX_AGE_REFUSAL));
      if (held.length === 2) for (const release of held) release();
    });
  });
  const { client } = await startAgainst(t, api.url);

  const results = await Promise.all([
    scrape(client, { url: 'https://example.com/a', maxAge: 0 }),
    scrape(client, { url: 'https://example.com/b', maxAge: 60_000 }),
  ]);
  for (const result of results) assert.equal(toolText(result).markdown, '# Page');
  for (const url of ['https://example.com/a', 'https://example.com/b']) {
    const sent = api.scrapes().filter((body) => body.url === url);
    assert.deepEqual(sent.map((body) => 'maxAge' in body), [true, false], url);
  }
});

test('a self-hosted API: a 400 for another reason is not sent again', async (t) => {
  const api = await startScrapeApi(t, () => ({
    success: false,
    code: 'BAD_REQUEST',
    error: 'Bad Request',
    details: [{ code: 'invalid_format', format: 'url', path: ['url'], message: 'Invalid URL' }],
  }));
  const { client } = await startAgainst(t, api.url);

  const result = await scrape(client, { maxAge: 0 });
  assert.equal(result.isError, true, JSON.stringify(result));
  assert.match(result.content[0].text, /Invalid URL/);
  assert.deepEqual(api.scrapes().map((body) => body.maxAge), [0]);
});

test('firecrawl_scrape leaves the maxAge advice out of its description on a self-hosted API, and keeps it on a firecrawl.dev API URL', async (t) => {
  const api = await startScrapeApi(t);
  for (const apiKey of ['fc-scrape-test', '']) {
    const label = apiKey ? 'with a key' : 'without a key';
    const selfHosted = scrapeDescription(await (await startAgainst(t, api.url, apiKey)).client.request('tools/list'));
    const cloud = scrapeDescription(await (await startAgainst(t, 'https://api.firecrawl.dev', apiKey)).client.request('tools/list'));
    assert.ok(cloud.includes(MAX_AGE_ADVICE), label);
    assert.equal(selfHosted, cloud.replace(MAX_AGE_ADVICE, ''), label);
    assert.doesNotMatch(selfHosted, /maxAge/, label);
  }
});

test('the search surface leaves the maxAge advice out on a self-hosted API too', async (t) => {
  const api = await startScrapeApi(t);
  const port = await getFreePort();
  await startHttp(t, {
    CLOUD_SERVICE: 'false',
    HTTP_STREAMABLE_SERVER: 'true',
    FASTMCP_ENDPOINT: '/v2/mcp-search',
    FIRECRAWL_MCP_SEARCH_OAUTH_ONLY: 'true',
    FIRECRAWL_API_KEY: '',
    FIRECRAWL_OAUTH_TOKEN: '',
    FIRECRAWL_API_URL: api.url,
    HOST: '127.0.0.1',
    PORT: String(port),
  }, [port]);

  const description = scrapeDescription(await rpc(port, '/v2/mcp-search')('tools/list'));
  assert.doesNotMatch(description, /maxAge/);
  assert.match(description, /^A successful response does not by itself confirm the page is still current\./m);
});

// The cloud never answers this way, but if it did, the hosted service must not
// change what it sends: each scrape goes once, as built, and the refusal is the
// caller's answer.
test('the hosted service keeps the maxAge advice, sends maxAge as given and does not retry a refusal', async (t) => {
  const api = await startScrapeApi(t);
  const { full, search } = await startHosted(t, api);

  for (const [surface, call] of [['full', full], ['search', search]]) {
    assert.ok(scrapeDescription(await call('tools/list')).includes(MAX_AGE_ADVICE), surface);
  }
  for (const [surface, call] of [['full', full], ['search', search], ['full', full]]) {
    const result = await call('tools/call', { name: 'firecrawl_scrape', arguments: { url: 'https://example.com/', maxAge: 0 } });
    assert.equal(result.isError, true, `${surface}: ${JSON.stringify(result)}`);
    assert.match(result.content[0].text, /unrecognized key\(s\) maxAge/, surface);
  }
  assert.deepEqual(api.scrapes().map((body) => body.maxAge), [0, 0, 0]);
});
