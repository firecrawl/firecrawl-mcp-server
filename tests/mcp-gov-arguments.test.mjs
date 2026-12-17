// firecrawl_gov_search drops session fields agents carry between Firecrawl
// tools (conversationId, objective) and maps limit to k when k is unset,
// while keeping strict validation for conflicts, bad values, and unknown keys.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createFirecrawlMcpServer } from '../dist/server.js';
import { getFreePort } from './helpers/exchange-mcp.mjs';

async function startGovApi(t) {
  const requests = [];
  const server = createServer(async (req, res) => {
    for await (const _chunk of req);
    requests.push(req.url);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        success: true,
        data: {
          gov: [
            {
              position: 1,
              title: '42 U.S.C. § 7401',
              url: 'https://www.law.cornell.edu/uscode/text/42/7401',
              jurisdiction: 'us',
              description: 'Clean Air Act findings and declaration of purpose.',
            },
          ],
        },
      })
    );
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { apiUrl: `http://127.0.0.1:${server.address().port}`, requests };
}

async function connect(t, apiUrl) {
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
  const client = new Client({ name: 'gov-arguments-test', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`))
  );
  t.after(() => client.close());
  return client;
}

test('drops conversationId and objective and maps limit to k when k is unset', async (t) => {
  const { apiUrl, requests } = await startGovApi(t);
  const client = await connect(t, apiUrl);

  const sessionOnly = await client.callTool({
    name: 'firecrawl_gov_search',
    arguments: {
      query: 'clean air act',
      conversationId: 'conv-123',
      objective: 'check federal emissions rules',
    },
  });
  assert.notEqual(sessionOnly.isError, true, JSON.stringify(sessionOnly));
  const qs0 = new URL(requests[0], 'http://localhost').searchParams;
  assert.equal(qs0.get('query'), 'clean air act');
  assert.equal(qs0.get('conversationId'), null);
  assert.equal(qs0.get('objective'), null);
  assert.equal(qs0.get('k'), null);
  assert.equal(qs0.get('limit'), null);

  const withLimit = await client.callTool({
    name: 'firecrawl_gov_search',
    arguments: {
      query: 'clean air act',
      limit: 5,
      conversationId: 'conv-123',
      objective: 'check federal emissions rules',
    },
  });
  assert.notEqual(withLimit.isError, true, JSON.stringify(withLimit));
  const qs1 = new URL(requests[1], 'http://localhost').searchParams;
  assert.equal(qs1.get('query'), 'clean air act');
  assert.equal(qs1.get('k'), '5');
  assert.equal(qs1.get('limit'), null);
  assert.equal(qs1.get('conversationId'), null);
  assert.equal(qs1.get('objective'), null);

  const withStringLimit = await client.callTool({
    name: 'firecrawl_gov_search',
    arguments: {
      query: 'clean air act',
      limit: '5',
    },
  });
  assert.notEqual(withStringLimit.isError, true, JSON.stringify(withStringLimit));
  const qs2 = new URL(requests[2], 'http://localhost').searchParams;
  assert.equal(qs2.get('k'), '5');
  assert.equal(qs2.get('limit'), null);

  const withNullLimit = await client.callTool({
    name: 'firecrawl_gov_search',
    arguments: {
      query: 'clean air act',
      limit: null,
    },
  });
  assert.notEqual(withNullLimit.isError, true, JSON.stringify(withNullLimit));
  const qs3 = new URL(requests[3], 'http://localhost').searchParams;
  assert.equal(qs3.get('k'), null);
  assert.equal(qs3.get('limit'), null);

  assert.equal(requests.length, 4);
});

test('still rejects out-of-range limit, conflicting k + limit, and unknown keys', async (t) => {
  const { apiUrl, requests } = await startGovApi(t);
  const client = await connect(t, apiUrl);

  for (const args of [
    { query: 'clean air act', limit: 101 },
    { query: 'clean air act', limit: 0 },
    { query: 'clean air act', limit: 'five' },
    { query: 'clean air act', k: 3, limit: 5 },
    { query: 'clean air act', foo: 'bar' },
  ]) {
    await assert.rejects(
      () => client.callTool({ name: 'firecrawl_gov_search', arguments: args }),
      /parameter validation failed/
    );
  }

  assert.equal(requests.length, 0);
});
