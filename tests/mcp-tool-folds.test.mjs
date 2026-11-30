// firecrawl_monitor runs the eight monitor operations through `action`. The
// earlier per-operation tools are unlisted and keep answering, so each action
// must make the same API request and return the same result as the tool it
// replaces in tools/list.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createFirecrawlMcpServer } from '../dist/server.js';
import { getFreePort } from './helpers/exchange-mcp.mjs';

async function startApi(t) {
  const requests = [];
  const api = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    requests.push({ method: req.method, url: req.url, body });
    const listing = req.method === 'GET' && /\/checks(\?|$)|\/monitor(\?|$)/.test(req.url);
    const check = /\/checks\/[^/?]+/.test(req.url);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        success: true,
        data: { method: req.method, url: req.url, body },
        ...(listing || check ? { pagination: { limit: 10 } } : {}),
        ...(check ? { next: 'https://api.example/next' } : {}),
      })
    );
  });
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => api.close(resolve)));
  return { url: `http://127.0.0.1:${api.address().port}`, requests };
}

async function connect(t, apiUrl) {
  const port = await getFreePort();
  const instance = createFirecrawlMcpServer({
    transport: 'httpStream',
    apiUrl,
    unstable_hooks: {
      authenticate: async () => ({ authType: 'api-key', firecrawlApiKey: 'fc-test' }),
    },
  });
  await instance.start({
    transportType: 'httpStream',
    httpStream: { port, host: '127.0.0.1', endpoint: '/mcp', stateless: true },
  });
  t.after(() => instance.stop());
  const client = new Client({ name: 'tool-folds-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
  t.after(() => client.close());
  return client;
}

const MONITOR_CALLS = [
  ['create', { page: 'https://example.com/pricing', goal: 'Track price changes', scheduleText: 'every hour' }],
  ['create', { queries: ['firecrawl release'], goal: 'Track releases', maxResults: 5, includeDomains: ['github.com'] }],
  ['create', { body: { name: 'Advanced', targets: [{ type: 'scrape', urls: ['https://example.com'] }] } }],
  ['list', { limit: 5, offset: 10 }],
  ['get', { id: 'mon_001' }],
  ['update', { id: 'mon_001', status: 'paused', body: { name: 'Renamed' } }],
  ['update', { id: 'mon_001', cron: '0 9 * * 1', timezone: 'Europe/Berlin' }],
  ['delete', { id: 'mon_001' }],
  ['run', { id: 'mon_001' }],
  ['checks', { id: 'mon_001', limit: 3, offset: 1, status: 'completed' }],
  ['check', { id: 'mon_001', checkId: 'chk_9', limit: 20, skip: 40, pageStatus: 'changed' }],
];

test('firecrawl_monitor is listed in place of the eight monitor tools', async (t) => {
  const client = await connect(t, 'http://127.0.0.1:9');
  const { tools } = await client.listTools();
  const names = tools.map((tool) => tool.name);
  assert.ok(names.includes('firecrawl_monitor'));
  for (const name of names) assert.doesNotMatch(name, /^firecrawl_monitor_/);
  const monitor = tools.find((tool) => tool.name === 'firecrawl_monitor');
  assert.deepEqual(monitor.inputSchema.properties.action.enum, [
    'create', 'list', 'get', 'update', 'delete', 'run', 'checks', 'check',
  ]);
  assert.deepEqual(monitor.annotations, {
    title: 'Firecrawl monitors',
    readOnlyHint: false,
    openWorldHint: true,
    destructiveHint: true,
    idempotentHint: false,
  });
});

for (const [action, args] of MONITOR_CALLS) {
  test(`firecrawl_monitor action "${action}" answers as firecrawl_monitor_${action} (${JSON.stringify(args)})`, async (t) => {
    const api = await startApi(t);
    const client = await connect(t, api.url);
    const folded = await client.callTool({ name: 'firecrawl_monitor', arguments: { action, ...args } });
    const earlier = await client.callTool({ name: `firecrawl_monitor_${action}`, arguments: args });
    assert.notEqual(folded.isError, true, JSON.stringify(folded));
    assert.notEqual(earlier.isError, true, JSON.stringify(earlier));
    assert.equal(api.requests.length, 2);
    assert.deepEqual(api.requests[0], api.requests[1]);
    assert.deepEqual(folded.content, earlier.content);
    assert.deepEqual(folded.structuredContent, earlier.structuredContent);
  });
}

test('the earlier monitor tools keep their own argument errors', async (t) => {
  const client = await connect(t, 'http://127.0.0.1:9');
  const result = await client.callTool({ name: 'firecrawl_monitor_create', arguments: { goal: 'Track pricing' } });
  assert.equal(result.isError, true);
  assert.equal(result.content[0].text, 'firecrawl_monitor_create requires either `body`, `page`/`pages`, or `queries`.');
});
