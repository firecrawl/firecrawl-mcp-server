import assert from 'node:assert/strict';
import test from 'node:test';
import { alexandriaUrl, alexandriaUrlCall, parseAlexandriaUrl, withLibraryUrls } from '../dist/alexandria-url.js';
import { startStdioWithApi, toolText } from './helpers/exchange-mcp.mjs';

test('an Alexandria URL names its capability and query; other URLs are pages', () => {
  assert.deepEqual(parseAlexandriaUrl('https://api.firecrawl.dev/v2/alexandria/fred/series/observations?series_id=CPIAUCSL'), {
    provider: 'fred',
    capability: 'series/observations',
    query: [['series_id', 'CPIAUCSL']],
  });
  assert.equal(parseAlexandriaUrl('api.firecrawl.dev/v2/alexandria/fred/series')?.capability, 'series');
  assert.equal(parseAlexandriaUrl('https://api.firecrawl.dev/v2/alexandria/fred'), undefined);
  assert.equal(parseAlexandriaUrl('https://example.com/v2/alexandria/fred/series'), undefined);
  assert.equal(parseAlexandriaUrl('https://www.firecrawl.dev/app/alexandria/fred'), undefined);
});

test('query values become typed options as the contract declares them', () => {
  const target = parseAlexandriaUrl(
    'https://api.firecrawl.dev/v2/alexandria/acme/jobs/search?title=nurse&limit=10&remote=true&tags=a&tags=b&filters.country=US&zip=02139&version=1.2.0&timeout=30000'
  );
  const types = new Map([['title', 'string'], ['limit', 'number'], ['remote', 'boolean'], ['tags', 'string[]'], ['filters', 'object'], ['zip', 'string']]);
  assert.deepEqual(alexandriaUrlCall(target, types), {
    provider: 'acme',
    capability: 'jobs/search',
    options: { title: 'nurse', limit: 10, remote: true, tags: ['a', 'b'], filters: { country: 'US' }, zip: '02139' },
    version: '1.2.0',
    timeout: 30000,
  });
  assert.throws(() => alexandriaUrlCall(parseAlexandriaUrl('api.firecrawl.dev/v2/alexandria/a/b?api_key=x')), /cannot go in an Alexandria URL/);
});

test('a call written as a URL reads back as the same call', () => {
  const options = { series_id: 'CPIAUCSL', limit: 5, tags: ['a b', 'c&d'], filters: { country: 'US' } };
  const url = alexandriaUrl('fred', 'series/observations', options);
  assert.equal(url, 'https://api.firecrawl.dev/v2/alexandria/fred/series/observations?series_id=CPIAUCSL&limit=5&tags=a%20b&tags=c%26d&filters.country=US');
  const types = new Map([['series_id', 'string'], ['limit', 'number'], ['tags', 'string[]'], ['filters', 'object']]);
  assert.deepEqual(alexandriaUrlCall(parseAlexandriaUrl(url), types).options, options);
  assert.equal(alexandriaUrl('fred', 'series/observations', { series_id: '<string>' }), 'https://api.firecrawl.dev/v2/alexandria/fred/series/observations?series_id=<string>');
});

test('a library contract shows its execute call as a URL too', () => {
  const contract = '# Observations\n\nprovider: fred\ncapability: series/observations\n\n## Execute\n\n{"provider":"fred","capability":"series/observations","options":{"series_id":"CPIAUCSL"}}\n\nRecorded example response: /examples/fred/series/observations.json\n';
  const shown = withLibraryUrls(contract);
  assert.match(shown, /\{"provider":"fred","capability":"series\/observations","options":\{"series_id":"CPIAUCSL"\}\}\n\nURL \(firecrawl_scrape runs it\): https:\/\/api\.firecrawl\.dev\/v2\/alexandria\/fred\/series\/observations\?series_id=CPIAUCSL\n/);
  assert.equal(withLibraryUrls('/library/finance/fred/series/observations.md\n'), '/library/finance/fred/series/observations.md\n');
});

test('firecrawl_scrape runs an Alexandria URL as the capability call, not a page scrape', async (t) => {
  const { api, client } = await startStdioWithApi(t);
  const result = await client.request('tools/call', {
    name: 'firecrawl_scrape',
    arguments: { url: 'https://api.firecrawl.dev/v2/alexandria/fred/series/observations?series_id=CPIAUCSL' },
  });
  const scrapes = api.requests.filter((request) => request.url === '/v2/scrape');
  assert.equal(scrapes.length, 2);
  assert.equal(scrapes[0].body.alexandria.capability, 'find-tools');
  assert.deepEqual(scrapes[0].body.alexandria.options, { providers: ['fred'], capabilities: ['series/observations'], level: 'tools', expand: ['options'], limit: 1 });
  assert.deepEqual(scrapes[1].body.alexandria, { provider: 'fred', capability: 'series/observations', options: { series_id: 'CPIAUCSL' } });
  assert.equal(scrapes.some((request) => 'url' in request.body), false);
  const payload = toolText(result);
  assert.equal(payload.success, true);
  assert.ok(Array.isArray(payload.data.alexandria));
});

test('search tool matches carry the URL that runs them', async (t) => {
  const { client } = await startStdioWithApi(t);
  const result = await client.request('tools/call', { name: 'firecrawl_search', arguments: { query: 'cpi' } });
  const payload = toolText(result);
  assert.equal(payload.data.tools[0].url, 'https://api.firecrawl.dev/v2/alexandria/fred/series/observations');
});
