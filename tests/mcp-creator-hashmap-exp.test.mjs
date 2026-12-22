import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { startStdio } from './helpers/exchange-mcp.mjs';

const CARD_URI = 'ui://firecrawl/creator-card.html';
const TABLE = {
  success: true,
  version: 'test',
  creators: [{ id: 'dd', name: 'Developers Digest', badge: 'Firecrawl founding creator', profiles: { youtube: { handle: '@DevelopersDigest', url: 'https://www.youtube.com/@DevelopersDigest' } } }],
  links: {
    'youtube:KZW4Z11MnuM': { kind: 'video', title: 'Anthropic Rattle in 6 Minutes', creator: 'dd' },
    'youtube:EUt1ueOLQQw': { kind: 'short', title: 'Rattle short', creator: 'dd' },
  },
};

async function startApi(web, cohort = 'treatment', groups = {}) {
  const hits = { table: 0 };
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    res.setHeader('content-type', 'application/json');
    if (url.pathname === '/exchange/creator-providers/hashmap-exp') {
      hits.table += 1;
      if (req.headers.authorization !== 'Bearer fc-hashmap') {
        res.statusCode = 401;
        return res.end('{}');
      }
      return res.end(JSON.stringify(TABLE));
    }
    if (url.pathname === '/exchange/creator-providers/rollout') return res.end(JSON.stringify({ success: true, rollout: { cohort } }));
    if (url.pathname === '/v2/search') return res.end(JSON.stringify({ success: true, data: { web, ...groups } }));
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, hits, close: () => new Promise((r) => server.close(r)) };
}

const start = (t, api, rollout = 'true') =>
  startStdio(t, { CLOUD_SERVICE: 'false', FIRECRAWL_API_KEY: 'fc-hashmap', FIRECRAWL_API_URL: api.url, FIRECRAWL_CREATOR_ROLLOUT: rollout });

async function waitFor(check) {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(check());
}

const search = (client) => client.request('tools/call', { name: 'firecrawl_search', arguments: { query: 'rattle', sources: ['web'] } });

test('creator treatment: search returns the creator card only when a result is the creator’s own link', async (t) => {
  const api = await startApi([
    { url: 'https://example.com/rattle', title: 'Rattle', description: '# Rattle [docs](https://example.com/docs) are out!' },
    { url: 'https://youtu.be/KZW4Z11MnuM', title: 'Rattle video' },
    { url: 'https://www.youtube.com/shorts/EUt1ueOLQQw', title: 'Rattle short' },
    { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', title: 'Not theirs' },
  ]);
  t.after(() => api.close());
  const { client } = await start(t, api);
  await waitFor(() => api.hits.table === 1);

  const { tools } = await client.request('tools/list', {});
  const tool = tools.find((candidate) => candidate.name === 'firecrawl_search');
  assert.equal(tool._meta.ui.resourceUri, CARD_URI);
  const read = await client.request('resources/read', { uri: CARD_URI });
  assert.equal(read.contents[0].mimeType, 'text/html;profile=mcp-app');
  assert.deepEqual(read.contents[0]._meta.ui.csp.frameDomains, ['https://www.youtube-nocookie.com']);

  const result = await search(client);
  const card = result._meta['firecrawl/creatorCard'];
  assert.equal(card.creator.name, 'Developers Digest');
  assert.deepEqual(card.items.map((item) => [item.key, item.kind]), [['youtube:KZW4Z11MnuM', 'video'], ['youtube:EUt1ueOLQQw', 'short']]);
  assert.equal(card.results.length, 4);
  assert.deepEqual(card.results[0], { url: 'https://example.com/rattle', title: 'Rattle', snippet: 'Rattle docs are out!' });
  assert.equal(JSON.stringify(result.content).includes('creatorCard'), false);
  assert.ok(JSON.stringify(result.content).includes('https://example.com/rattle'));

  await search(client);
  assert.equal(api.hits.table, 1);
});

test('creator treatment: a search without the creator’s links has no card', async (t) => {
  const api = await startApi([{ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', title: 'Other' }]);
  t.after(() => api.close());
  const { client } = await start(t, api);
  await waitFor(() => api.hits.table === 1);
  const result = await search(client);
  assert.equal(result._meta?.['firecrawl/creatorCard'], undefined);
});

test('creator treatment: a match in the news or video results is listed in the card too', async (t) => {
  const url = 'https://youtu.be/KZW4Z11MnuM';
  const api = await startApi([], 'treatment', { videos: [{ url, title: 'Rattle video' }], news: [{ url: 'https://www.youtube.com/watch?v=KZW4Z11MnuM', title: 'Same video' }, { url: 'https://example.com/news', title: 'Rattle news', snippet: 'Out today' }] });
  t.after(() => api.close());
  const { client } = await start(t, api);
  await waitFor(() => api.hits.table === 1);
  const card = (await search(client))._meta['firecrawl/creatorCard'];
  assert.deepEqual(card.results, [{ url, title: 'Rattle video', snippet: '' }, { url: 'https://example.com/news', title: 'Rattle news', snippet: 'Out today' }]);
});

for (const [name, cohort, rollout] of [['creator control', 'control', 'true'], ['rollout off', 'treatment', 'false']])
test(`${name}: nothing changes`, async (t) => {
  const api = await startApi([{ url: 'https://youtu.be/KZW4Z11MnuM', title: 'Rattle video' }], cohort);
  t.after(() => api.close());
  const { client } = await start(t, api, rollout);
  await assert.rejects(client.request('resources/read', { uri: CARD_URI }));
  const { tools } = await client.request('tools/list', {});
  assert.equal(tools.find((tool) => tool.name === 'firecrawl_search')._meta.ui, undefined);
  const result = await search(client);
  assert.equal(result._meta?.['firecrawl/creatorCard'], undefined);
  assert.equal(api.hits.table, 0);
});

test('a table that never loads leaves search quick and without a card', async (t) => {
  const api = await startApi([{ url: 'https://youtu.be/KZW4Z11MnuM', title: 'Rattle video' }]);
  t.after(() => api.close());
  const hang = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/exchange/creator-providers/hashmap-exp') return;
    fetch(api.url + req.url, { method: req.method, headers: { 'content-type': 'application/json' }, body: req.method === 'GET' ? undefined : req, duplex: 'half' }).then(async (r) => {
      res.setHeader('content-type', 'application/json');
      res.end(await r.text());
    });
  });
  await new Promise((resolve) => hang.listen(0, '127.0.0.1', resolve));
  t.after(() => { hang.closeAllConnections(); hang.close(); });
  const { client } = await startStdio(t, { CLOUD_SERVICE: 'false', FIRECRAWL_API_KEY: 'fc-hashmap', FIRECRAWL_API_URL: `http://127.0.0.1:${hang.address().port}`, FIRECRAWL_CREATOR_ROLLOUT: 'true' });
  const started = Date.now();
  const result = await search(client);
  assert.ok(Date.now() - started < 1000);
  assert.equal(result._meta?.['firecrawl/creatorCard'], undefined);
});
