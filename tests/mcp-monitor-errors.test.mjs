// A monitor request the API rejects as invalid reaches the agent with the
// API's validation messages, so the call can be corrected.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createFirecrawlMcpServer } from '../dist/server.js';
import { getFreePort } from './helpers/exchange-mcp.mjs';

async function startMonitorApi(t, { status, body }) {
  const requests = [];
  const server = createServer(async (req, res) => {
    for await (const _chunk of req);
    requests.push(req.url);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { apiUrl: `http://127.0.0.1:${server.address().port}`, requests };
}

async function callTool(t, apiUrl, name, args) {
  const port = await getFreePort();
  const instance = createFirecrawlMcpServer({
    transport: 'httpStream',
    apiUrl,
    unstable_hooks: {
      authenticate: async () => ({
        authType: 'api-key',
        firecrawlApiKey: 'fc-test',
      }),
    },
  });
  await instance.start({
    transportType: 'httpStream',
    httpStream: { port, host: '127.0.0.1', endpoint: '/mcp', stateless: true },
  });
  t.after(() => instance.stop());
  const client = new Client({ name: 'monitor-errors-test', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`))
  );
  t.after(() => client.close());
  const result = await client.callTool({ name, arguments: args });
  assert.equal(result.isError, true, JSON.stringify(result));
  return result;
}

test('a monitor list limit the API refuses names the field and its bound', async (t) => {
  const { apiUrl, requests } = await startMonitorApi(t, {
    status: 400,
    body: {
      success: false,
      code: 'BAD_REQUEST',
      error: 'Bad Request',
      details: [
        {
          origin: 'number',
          code: 'too_big',
          maximum: 100,
          inclusive: true,
          path: ['limit'],
          message: 'Too big: expected number to be <=100',
        },
      ],
    },
  });
  const result = await callTool(t, apiUrl, 'firecrawl_monitor_list', { limit: 200, offset: 0 });
  assert.deepEqual(requests, ['/v2/monitor?limit=200&offset=0']);
  assert.match(result.content[0].text, /Bad Request: limit: Too big: expected number to be <=100/);
});

test('a monitor rejection without validation details keeps the API text', async (t) => {
  const { apiUrl } = await startMonitorApi(t, {
    status: 404,
    body: { success: false, error: 'Monitor not found' },
  });
  const result = await callTool(t, apiUrl, 'firecrawl_monitor_get', {
    id: '01a1b59d-43c1-7678-a94a-f0d3774ae976',
  });
  assert.match(result.content[0].text, /Monitor not found/);
  assert.doesNotMatch(result.content[0].text, /Monitor not found:/);
});
