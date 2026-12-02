// firecrawl_search no longer lists the query format in scrapeOptions. A client
// that still sends it gets the query answer as before. Other tools'
// scrapeOptions keep listing the query format.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { startStdio } from './helpers/exchange-mcp.mjs';

async function startRecordingApi(t) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    requests.push({ url: req.url, body: raw.length > 0 ? JSON.parse(raw.toString('utf8')) : undefined });
    const json = (payload) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (req.method === 'POST' && req.url === '/v2/search') {
      return json({ success: true, data: { web: [{ url: 'https://example.com/paper', title: 'Paper', answer: 'Vaswani et al.' }] }, creditsUsed: 0, id: 'search-1' });
    }
    if (req.method === 'POST' && req.url === '/v2/crawl') {
      return json({ success: true, id: 'crawl-1' });
    }
    if (req.method === 'GET' && req.url === '/v2/crawl/crawl-1') {
      return json({ success: true, status: 'completed', completed: 1, total: 1, data: [{ markdown: '# Page' }], next: null });
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ success: false, error: `Unhandled ${req.method} ${req.url}` }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    lastBody: (url) => requests.filter((request) => request.url === url).at(-1)?.body,
  };
}

test('search lists no query format in scrapeOptions and still honours one when sent', async (t) => {
  const api = await startRecordingApi(t);
  const { client } = await startStdio(t, {
    CLOUD_SERVICE: 'false',
    FIRECRAWL_API_KEY: 'fc-local-test',
    FIRECRAWL_API_URL: api.url,
  });

  const { tools } = await client.request('tools/list');
  const search = tools.find((tool) => tool.name === 'firecrawl_search');
  const scrapeOptions = search.inputSchema.properties.scrapeOptions;
  assert.equal('queryOptions' in scrapeOptions.properties, false);
  assert.equal(scrapeOptions.properties.formats.items.enum.includes('query'), false);
  assert.ok(scrapeOptions.properties.formats.items.enum.includes('markdown'));
  const crawl = tools.find((tool) => tool.name === 'firecrawl_crawl');
  assert.ok(crawl.inputSchema.properties.scrapeOptions.properties.queryOptions);

  for (const [scrapeOptions, formats] of [
    [{ formats: ['query'], queryOptions: { prompt: 'Who wrote it?' } }, [{ type: 'query', prompt: 'Who wrote it?', mode: 'freeform' }]],
    [{ formats: ['markdown', 'query'], queryOptions: { prompt: 'Who wrote it?', mode: 'directQuote' } }, ['markdown', { type: 'query', prompt: 'Who wrote it?', mode: 'directQuote' }]],
    [{ formats: ['query', 'links'], queryOptions: { prompt: 'Who wrote it?' } }, [{ type: 'query', prompt: 'Who wrote it?', mode: 'freeform' }, 'links']],
    [{ formats: ['query'], queryOptions: JSON.stringify({ prompt: 'Who wrote it?', mode: 'directQuote' }) }, [{ type: 'query', prompt: 'Who wrote it?', mode: 'directQuote' }]],
    [{ formats: ['links'] }, ['links']],
  ]) {
    const result = await client.request('tools/call', {
      name: 'firecrawl_search',
      arguments: { query: 'attention is all you need', scrapeOptions },
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    const body = api.lastBody('/v2/search');
    assert.deepEqual(body.scrapeOptions.formats, formats, JSON.stringify(scrapeOptions));
    assert.equal('queryOptions' in body.scrapeOptions, false);
    if (formats.some((format) => format.type === 'query')) {
      assert.ok(JSON.stringify(result.content).includes('Vaswani et al.'), JSON.stringify(result));
    }
  }

  const result = await client.request('tools/call', {
    name: 'firecrawl_crawl',
    arguments: { url: 'https://example.com', limit: 1, scrapeOptions: { formats: ['query'], queryOptions: { prompt: 'Who wrote it?' } } },
  });
  assert.notEqual(result.isError, true, JSON.stringify(result));
  assert.deepEqual(api.lastBody('/v2/crawl').scrapeOptions.formats, [{ type: 'query', prompt: 'Who wrote it?', mode: 'freeform' }]);
});
