// A refusal from the Government Index endpoint reaches the agent with the
// API's own message and code, the wait a Retry-After header asks for, and what
// to do next. A 400 keeps the text it had before.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createFirecrawlMcpServer } from '../dist/server.js';
import { getFreePort } from './helpers/exchange-mcp.mjs';

const DAILY_LIMIT_ERROR =
  'Daily Government Index limit reached: your team has used 1,000 of its 1,000 calls today. The limit resets at 00:00 UTC, in 5h 10m. Upgrade to Scale or Enterprise for unlimited Government Index calls: https://www.firecrawl.dev/pricing';

async function startGovApi(t, { status, body, headers = {} }) {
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

async function callGovSearch(t, apiUrl) {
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
  const client = new Client({ name: 'gov-refusals-test', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`))
  );
  t.after(() => client.close());
  const result = await client.callTool({
    name: 'firecrawl_gov_search',
    arguments: { query: 'clean air act' },
  });
  assert.equal(result.isError, true, JSON.stringify(result));
  return result.content[0].text;
}

test('a daily limit refusal relays the API message, its code and the Retry-After wait', async (t) => {
  const { apiUrl, requests } = await startGovApi(t, {
    status: 429,
    body: {
      success: false,
      code: 'INDEX_DAILY_LIMIT',
      error: DAILY_LIMIT_ERROR,
    },
    headers: { 'retry-after': '18600' },
  });
  const text = await callGovSearch(t, apiUrl);
  assert.equal(
    text,
    `Tool 'firecrawl_gov_search' execution failed: ${DAILY_LIMIT_ERROR} (HTTP 429, INDEX_DAILY_LIMIT) Retry after 18600 seconds. Do not call firecrawl_gov_search again before then: calls in the meantime are refused the same way. Continue with other sources, or tell the user the limit was reached.`
  );
  assert.equal(requests.length, 1);
});

test('a 429 without Retry-After relays the API message and says not to keep calling', async (t) => {
  const error =
    'Government Index rate limit reached: your team can make 100 calls a minute across every endpoint that queries the index.';
  const { apiUrl, requests } = await startGovApi(t, {
    status: 429,
    body: { success: false, error },
  });
  const text = await callGovSearch(t, apiUrl);
  assert.equal(
    text,
    `Tool 'firecrawl_gov_search' execution failed: ${error} (HTTP 429) Do not keep calling firecrawl_gov_search: calls are refused the same way until the limit resets. Continue with other sources, or tell the user the limit was reached.`
  );
  assert.doesNotMatch(text, /Retry after/);
  assert.equal(requests.length, 1);
});

test('a 504 with no body says the search timed out upstream and is not retried automatically', async (t) => {
  const { apiUrl, requests } = await startGovApi(t, { status: 504 });
  const text = await callGovSearch(t, apiUrl);
  assert.equal(
    text,
    "Tool 'firecrawl_gov_search' execution failed: The Government Index search timed out upstream. (HTTP 504) One later retry of the same search is reasonable; if it times out again, continue with other sources."
  );
  assert.equal(requests.length, 1);
});

test('a 400 keeps the API message as the whole tool error', async (t) => {
  const error = 'jurisdiction must be "us" or "us-" plus a state code';
  const { apiUrl } = await startGovApi(t, {
    status: 400,
    body: { success: false, error },
  });
  const text = await callGovSearch(t, apiUrl);
  assert.equal(text, error);
});
