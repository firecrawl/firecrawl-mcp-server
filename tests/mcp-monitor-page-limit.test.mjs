// The monitor listings serve at most 100 rows a page: GET /v2/monitor,
// /v2/monitor/:id/checks and /v2/monitor/:id/checks/:checkId refuse a larger
// `limit` with a bare "Bad Request" whose reason sits in `details`. An agent that
// asks for more gets the largest page and a note, and any other refusal keeps
// the API's reason instead of "Bad Request" alone.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createFirecrawlMcpServer } from '../dist/server.js';
import { getFreePort } from './helpers/exchange-mcp.mjs';

// The body api.firecrawl.dev returned for GET /v2/monitor?limit=200 on 23 Dec 2026.
const TOO_BIG = {
  success: false,
  code: 'BAD_REQUEST',
  error: 'Bad Request',
  details: [{ origin: 'number', code: 'too_big', maximum: 100, inclusive: true, path: ['limit'], message: 'Too big: expected number to be <=100' }],
};
const PAGE = { success: true, data: [{ id: 'mon_1', name: 'GOV.UK Japan travel advice', status: 'active' }] };

async function startMonitorApi(t, answer = () => undefined) {
  const requests = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://api');
    requests.push(url);
    const limit = url.searchParams.get('limit');
    const [status, body] = answer(url) ?? (limit !== null && Number(limit) > 100 ? [400, TOO_BIG] : [200, PAGE]);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

async function connect(t, apiUrl) {
  const port = await getFreePort();
  const instance = createFirecrawlMcpServer({
    transport: 'httpStream',
    apiUrl,
    unstable_hooks: { authenticate: async () => ({ authType: 'api-key', firecrawlApiKey: 'fc-test' }) },
  });
  await instance.start({
    transportType: 'httpStream',
    httpStream: { port, host: '127.0.0.1', endpoint: '/mcp', stateless: true },
  });
  t.after(() => instance.stop());
  const client = new Client({ name: 'monitor-page-limit-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
  t.after(() => client.close());
  return client;
}

test('firecrawl_monitor_list reads the largest page for a limit above 100 and says so', async (t) => {
  const api = await startMonitorApi(t);
  const client = await connect(t, api.url);
  const result = await client.callTool({ name: 'firecrawl_monitor_list', arguments: { limit: 200, offset: 0 } });

  assert.notEqual(result.isError, true, JSON.stringify(result));
  assert.equal(api.requests.length, 1);
  assert.equal(api.requests[0].pathname, '/v2/monitor');
  assert.equal(api.requests[0].searchParams.get('limit'), '100');
  assert.equal(api.requests[0].searchParams.get('offset'), '0');
  assert.deepEqual(JSON.parse(result.content[0].text), PAGE);
  assert.deepEqual(result.structuredContent, PAGE);
  assert.equal(
    result.content[1].text,
    "limit 200 is above the Firecrawl API's maximum of 100, so this page was read with limit 100. For the next page, call again with offset=100."
  );
});

test('firecrawl_monitor_list passes a limit of 100 or less, or none, through unchanged', async (t) => {
  const api = await startMonitorApi(t);
  const client = await connect(t, api.url);
  for (const args of [{ limit: 100, offset: 300 }, { limit: 5 }, {}]) {
    const result = await client.callTool({ name: 'firecrawl_monitor_list', arguments: args });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.equal(result.content.length, 1, JSON.stringify(result.content));
  }
  assert.deepEqual(
    api.requests.map((url) => url.search),
    ['?limit=100&offset=300', '?limit=5', '']
  );
});

test('firecrawl_monitor_checks and firecrawl_monitor_check cap their page the same way', async (t) => {
  const api = await startMonitorApi(t);
  const client = await connect(t, api.url);

  const checks = await client.callTool({ name: 'firecrawl_monitor_checks', arguments: { id: 'mon_1', limit: 500, offset: 40 } });
  assert.notEqual(checks.isError, true, JSON.stringify(checks));
  assert.match(checks.content[1].text, /^limit 500 is above .* call again with offset=140\.$/);

  const check = await client.callTool({ name: 'firecrawl_monitor_check', arguments: { id: 'mon_1', checkId: 'chk_1', limit: 101, skip: 20 } });
  assert.notEqual(check.isError, true, JSON.stringify(check));
  assert.match(check.content[1].text, /^limit 101 is above .* call again with skip=120\.$/);

  assert.deepEqual(
    api.requests.map((url) => `${url.pathname}${url.search}`),
    ['/v2/monitor/mon_1/checks?limit=100&offset=40', '/v2/monitor/mon_1/checks/chk_1?limit=100&skip=20']
  );
});

test('a monitor refusal keeps the reason the API gives in details', async (t) => {
  const api = await startMonitorApi(t, () => [400, {
    success: false,
    code: 'BAD_REQUEST',
    error: 'Bad Request',
    details: [
      { code: 'too_big', path: ['offset'], message: 'Too big: expected number to be <=10000' },
      { code: 'custom', path: [], message: 'Something else is wrong' },
    ],
  }]);
  const client = await connect(t, api.url);
  const result = await client.callTool({ name: 'firecrawl_monitor_list', arguments: { limit: 10, offset: 20000 } });

  assert.equal(result.isError, true);
  const message = 'Bad Request: offset: Too big: expected number to be <=10000; Something else is wrong';
  assert.equal(result.content[0].text, `Tool 'firecrawl_monitor_list' execution failed: ${message}`);
  assert.deepEqual(result.structuredContent, {
    success: false,
    error: { code: 'BAD_REQUEST', status: 400, message },
  });
});

test('a monitor refusal without details keeps its message as it was', async (t) => {
  const api = await startMonitorApi(t, () => [404, { success: false, error: 'Monitor not found' }]);
  const client = await connect(t, api.url);
  const result = await client.callTool({ name: 'firecrawl_monitor_get', arguments: { id: 'missing' } });

  assert.equal(result.isError, true);
  assert.equal(result.content[0].text, "Tool 'firecrawl_monitor_get' execution failed: Monitor not found");
});

test('the monitor listings still advertise limit without a maximum', async (t) => {
  const api = await startMonitorApi(t);
  const client = await connect(t, api.url);
  const { tools } = await client.listTools();
  for (const name of ['firecrawl_monitor_list', 'firecrawl_monitor_checks', 'firecrawl_monitor_check']) {
    const limit = tools.find((tool) => tool.name === name)?.inputSchema.properties.limit;
    assert.deepEqual(limit, { type: 'integer', exclusiveMinimum: 0, maximum: 9007199254740991 }, name);
  }
});
