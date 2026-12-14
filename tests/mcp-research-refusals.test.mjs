// A refusal from the research endpoints reaches the agent with the API's own
// message and code, the wait a Retry-After header asks for, and what to do
// next, instead of the HTTP client's bare status line.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createFirecrawlMcpServer } from '../dist/server.js';
import { getFreePort } from './helpers/exchange-mcp.mjs';

const RATE_LIMIT_ERROR =
  'Rate limit exceeded. Please retry after 17s, resets at Sun Dec 13 2026 10:00:17 GMT+0000';
const DAILY_LIMIT_ERROR =
  'Daily Research Index limit reached: your team has used all of its calls today. The limit resets at 00:00 UTC, in 5h 10m.';

async function startResearchApi(t, { status, body, headers = {} }) {
  const requests = [];
  const server = createServer(async (req, res) => {
    for await (const _chunk of req);
    requests.push(req.url);
    res.writeHead(
      status,
      body === undefined
        ? headers
        : { 'content-type': 'application/json', ...headers }
    );
    res.end(body === undefined ? '' : JSON.stringify(body));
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
  const client = new Client({ name: 'research-refusals-test', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`))
  );
  t.after(() => client.close());
  const result = await client.callTool({ name, arguments: args });
  assert.equal(result.isError, true, JSON.stringify(result));
  return result;
}

test('a rate-limit refusal relays the API message and the Retry-After wait', async (t) => {
  const { apiUrl, requests } = await startResearchApi(t, {
    status: 429,
    body: { success: false, error: RATE_LIMIT_ERROR, retry_after_seconds: 17 },
    headers: { 'retry-after': '17' },
  });
  const result = await callTool(t, apiUrl, 'firecrawl_research_search_papers', {
    query: 'attention',
  });
  assert.equal(
    result.content[0].text,
    `Tool 'firecrawl_research_search_papers' execution failed: ${RATE_LIMIT_ERROR} (HTTP 429) Retry after 17 seconds. Do not call firecrawl_research_search_papers again before then: calls in the meantime are refused the same way. Continue with other sources, or tell the user the limit was reached.`
  );
  assert.equal(requests.length, 1);
});

test('a daily limit refusal relays the API message, its code and the Retry-After wait', async (t) => {
  const { apiUrl, requests } = await startResearchApi(t, {
    status: 429,
    body: {
      success: false,
      code: 'INDEX_DAILY_LIMIT',
      error: DAILY_LIMIT_ERROR,
    },
    headers: { 'retry-after': '18600' },
  });
  const result = await callTool(t, apiUrl, 'firecrawl_research_inspect_paper', {
    paperId: 'arxiv:1706.03762',
  });
  assert.equal(
    result.content[0].text,
    `Tool 'firecrawl_research_inspect_paper' execution failed: ${DAILY_LIMIT_ERROR} (HTTP 429, INDEX_DAILY_LIMIT) Retry after 18600 seconds. Do not call firecrawl_research_inspect_paper again before then: calls in the meantime are refused the same way. Continue with other sources, or tell the user the limit was reached.`
  );
  assert.equal(requests.length, 1);
});

test('a server error relays the API message without rate-limit guidance', async (t) => {
  const { apiUrl, requests } = await startResearchApi(t, {
    status: 500,
    body: { success: false, error: 'internal error' },
  });
  const result = await callTool(t, apiUrl, 'firecrawl_research_read_paper', {
    paperId: 'arxiv:1706.03762',
    question: 'What is the model architecture?',
  });
  assert.equal(
    result.content[0].text,
    "Tool 'firecrawl_research_read_paper' execution failed: internal error (HTTP 500)"
  );
  assert.equal(requests.length, 1);
});
