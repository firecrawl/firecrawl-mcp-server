import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { startStdio } from './helpers/exchange-mcp.mjs';

const CALLS = [
  ['firecrawl_research_search_papers', { query: 'attention' }],
  ['firecrawl_research_inspect_paper', { paperId: 'arxiv:1706.03762' }],
  ['firecrawl_research_read_paper', { paperId: 'arxiv:1706.03762', question: 'What is the finding?' }],
  ['firecrawl_research_lookup_protein', { protein: 'P05771' }],
  ['firecrawl_developer_search', { query: 'express middleware' }],
  ['firecrawl_gov_search', { query: 'copyright' }],
];

async function startApi(t, answer) {
  const server = createServer((req, res) => {
    req.resume();
    answer(req, res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

test('index tools explain that a self-hosted API does not have their index', async (t) => {
  // What Express answers for a route that does not exist.
  const url = await startApi(t, (req, res) => {
    res.writeHead(404, { 'content-type': 'text/html' });
    res.end(`<pre>Cannot GET ${req.url}</pre>`);
  });
  const { client } = await startStdio(t, { FIRECRAWL_API_URL: url, FIRECRAWL_API_KEY: 'fc-test' });
  for (const [name, args] of CALLS) {
    const result = await client.request('tools/call', { name, arguments: args });
    assert.equal(result.isError, true, name);
    assert.match(result.content[0].text, /does not have this index.*Use firecrawl_search instead/, name);
  }
});

test('a 404 the API explains keeps its own message', async (t) => {
  const url = await startApi(t, (_req, res) => {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ success: false, code: 'NOT_FOUND', error: 'protein index is offline' }));
  });
  const { client } = await startStdio(t, { FIRECRAWL_API_URL: url, FIRECRAWL_API_KEY: 'fc-test' });
  const result = await client.request('tools/call', {
    name: 'firecrawl_research_lookup_protein',
    arguments: { protein: 'P05771' },
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /protein index is offline \(HTTP 404, NOT_FOUND\)/);
});
