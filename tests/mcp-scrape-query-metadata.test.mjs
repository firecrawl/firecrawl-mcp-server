import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createFirecrawlMcpServer } from '../dist/server.js';
import { getFreePort } from './helpers/exchange-mcp.mjs';
import { startFakeExchangeApi } from './helpers/exchange-api.mjs';

const metadata = {
  title: 'Release notes',
  description: 'What changed in each release',
  'og:title': 'Release notes',
  ogTitle: 'Release notes',
  'twitter:title': 'Release notes',
  'og:description': 'What changed in each release',
  ogDescription: 'What changed in each release',
  'og:image': 'https://example.com/card.png?utm_source=example',
  ogImage: 'https://example.com/card.png?utm_source=example',
  'twitter:image': 'https://example.com/card.png?utm_source=example',
  favicon: 'https://example.com/favicon.ico',
  viewport: 'width=device-width, initial-scale=1',
  'google-site-verification': 'abc123',
  generator: 'Static site',
  language: 'en',
  ogUrl: 'https://example.com/releases',
  'og:url': 'https://example.com/releases',
  'article:modified_time': '2026-11-02T10:00:00Z',
  modifiedTime: '2026-11-02T10:00:00Z',
  sourceURL: 'https://example.com/releases',
  url: 'https://example.com/releases',
  statusCode: 200,
  contentType: 'text/html; charset=utf-8',
  proxyUsed: 'basic',
  cacheState: 'hit',
  cachedAt: '2026-11-30T10:00:00.000Z',
  creditsUsed: 5,
  concurrencyLimited: false,
  scrapeId: 'scrape-1',
};

for (const mode of ['http-key', 'http-keyless']) {
  test(`scrape query results keep the metadata that identifies and dates the page (${mode})`, async (t) => {
    const data = { answer: '3.4.1', markdown: '# Release notes', metadata };
    const apiOptions = { largeResult: { success: true, data } };
    const api = await startFakeExchangeApi(apiOptions);
    t.after(() => api.close());
    const port = await getFreePort();
    const server = createFirecrawlMcpServer({
      transport: 'httpStream', apiUrl: api.url, safeMode: true,
      unstable_hooks: { authenticate: async () => mode === 'http-keyless'
        ? { authType: 'keyless' }
        : { authType: 'api-key', firecrawlApiKey: 'fc-test' } },
    });
    await server.start({
      transportType: 'httpStream',
      httpStream: { port, host: '127.0.0.1', endpoint: '/mcp', stateless: true },
    });
    t.after(() => server.stop());
    const client = new Client({ name: 'scrape-query-metadata', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
    t.after(() => client.close());
    const call = (options) => client.callTool({
      name: 'firecrawl_scrape', arguments: { url: 'https://example.com/releases', ...options },
    });

    const query = await call({ formats: ['query'], queryOptions: { prompt: 'Latest version?' } });
    assert.notEqual(query.isError, true, JSON.stringify(query));
    const expected = {
      url: 'https://example.com/releases',
      statusCode: 200,
      title: 'Release notes',
      description: 'What changed in each release',
      modifiedTime: '2026-11-02T10:00:00Z',
      cachedAt: '2026-11-30T10:00:00.000Z',
      scrapeId: 'scrape-1',
    };
    assert.deepEqual(query.structuredContent.metadata, expected);
    assert.deepEqual(JSON.parse(query.content[0].text).metadata, expected);
    assert.equal(query.structuredContent.answer, '3.4.1');

    for (const options of [{}, { formats: ['markdown'] }, { formats: ['summary', 'links'] }]) {
      const page = await call(options);
      assert.notEqual(page.isError, true, JSON.stringify(page));
      assert.deepEqual(page.structuredContent.metadata, metadata);
      assert.deepEqual(JSON.parse(page.content[0].text), data);
    }

    apiOptions.largeResult = {
      success: true,
      data: { ...data, metadata: { ...metadata, sourceURL: 'https://example.com/old', ogUrl: 'https://example.com/canonical' } },
    };
    const moved = await call({ formats: ['markdown', 'query'], queryOptions: { prompt: 'Latest version?' } });
    assert.notEqual(moved.isError, true, JSON.stringify(moved));
    assert.equal(moved.structuredContent.markdown, '# Release notes');
    assert.equal(moved.structuredContent.metadata.sourceURL, 'https://example.com/old');
    assert.equal(moved.structuredContent.metadata.ogUrl, 'https://example.com/canonical');
    assert.equal('ogImage' in moved.structuredContent.metadata, false);
  });
}
