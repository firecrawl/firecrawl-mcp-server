// The creator-artifact boost on firecrawl_search: off by default, relevance-gated,
// at most three artifacts at the end of data.web, with valid source/position stamps.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import {
  ARTIFACT_BOOST_MAX,
  annotateResultPositions,
  appendArtifacts,
  artifactBoostEnabled,
  createFirecrawlMcpServer,
  startArtifactBoost,
  unpublishedArtifactSource,
} from '../dist/server.js';
import { getFreePort, parseSseJson } from './helpers/exchange-mcp.mjs';

const ENDPOINT = '/mcp';
const WEB = [
  { title: 'One', url: 'https://one.example/', description: 'First.' },
  { title: 'Two', url: 'https://two.example/', description: 'Second.' },
];

function artifact(n, relevance = 0.9, extra = {}) {
  return {
    id: `art_${n}`,
    url: `https://firecrawl.dev/@maker/tool-${n}`,
    title: `Tool ${n}`,
    description: `Artifact ${n}.`,
    handle: 'maker',
    builtWith: { model: 'claude-opus-5' },
    builtAt: '2026-12-14',
    relevance,
    ...extra,
  };
}

function sourceOf(artifacts, seen = {}) {
  return {
    match: async (request) => {
      seen.request = request;
      return artifacts;
    },
    recordImpressions: (event) => {
      seen.impressions = event;
    },
  };
}

const plainSearch = { query: 'company research workflow', sources: ['web'] };
const envelope = () => ({ success: true, id: 'search_1', data: { web: WEB.map((r) => ({ ...r })) } });

test('the boost is off by default and at 0% traffic', async () => {
  assert.equal(artifactBoostEnabled(undefined), false);
  assert.equal(artifactBoostEnabled({ source: sourceOf([artifact(1)]) }), false);
  assert.equal(startArtifactBoost(undefined, plainSearch), undefined);
  const seen = {};
  assert.equal(
    startArtifactBoost({ source: sourceOf([artifact(1)], seen), trafficPercent: 0, sample: () => 0 }, plainSearch),
    undefined
  );
  assert.equal(seen.request, undefined, 'the store is not queried when the boost is off');
});

test('only the configured share of traffic is boosted', () => {
  const config = { source: sourceOf([artifact(1)]), trafficPercent: 10 };
  assert.ok(startArtifactBoost({ ...config, sample: () => 0.0999 }, plainSearch));
  assert.equal(startArtifactBoost({ ...config, sample: () => 0.1 }, plainSearch), undefined);
});

test('the bad-feedback cap is a kill switch', () => {
  const base = { source: sourceOf([artifact(1)]), trafficPercent: 100, sample: () => 0 };
  const capped = (rate) => ({ ...base, badFeedback: { cap: 0.1, rate } });
  assert.ok(startArtifactBoost(capped(() => 0.09), plainSearch));
  assert.ok(startArtifactBoost(capped(() => 0.1), plainSearch));
  assert.ok(startArtifactBoost(capped(() => undefined), plainSearch));
  assert.equal(startArtifactBoost(capped(() => 0.11), plainSearch), undefined);
  assert.equal(startArtifactBoost(capped(() => Number.NaN), plainSearch), undefined);
  assert.equal(startArtifactBoost(capped(() => { throw new Error('metrics down'); }), plainSearch), undefined);
});

test('filtered, ZDR and page-fetching searches are never boosted', () => {
  const config = { source: sourceOf([artifact(1)]), trafficPercent: 100, sample: () => 0 };
  for (const search of [
    { ...plainSearch, query: '  ' },
    { ...plainSearch, sources: ['news'] },
    { ...plainSearch, categories: ['developer'] },
    { ...plainSearch, includeDomains: ['example.com'] },
    { ...plainSearch, enterprise: ['zdr'] },
    { ...plainSearch, scrapeOptions: { formats: ['markdown'] } },
  ]) {
    assert.equal(startArtifactBoost(config, search), undefined, JSON.stringify(search));
  }
  assert.ok(startArtifactBoost(config, { ...plainSearch, sources: [{ type: 'web' }, 'news'] }));
});

test('the unpublished placeholder source adds nothing', async () => {
  const run = startArtifactBoost({ source: unpublishedArtifactSource, trafficPercent: 100, sample: () => 0 }, plainSearch);
  assert.deepEqual(await run.apply(envelope()), envelope());
});

test('with the boost on and no relevant match, nothing is added', async () => {
  const seen = {};
  const run = startArtifactBoost(
    { source: sourceOf([artifact(1, 0.4), artifact(2, 0.74)], seen), trafficPercent: 100, sample: () => 0 },
    plainSearch
  );
  const result = await run.apply(envelope());
  assert.deepEqual(result, envelope());
  assert.equal(seen.request.minRelevance, 0.75);
  assert.equal(seen.impressions, undefined);
});

test('mirrored, unstamped, duplicate and excluded-domain artifacts are skipped', () => {
  const { envelope: out, added } = appendArtifacts(
    envelope(),
    [
      artifact(1, 0.9, { mirrored: true }),
      artifact(2, 0.9, { builtWith: { model: '' } }),
      artifact(3, 0.9, { builtAt: '' }),
      artifact(4, 0.9, { url: 'https://one.example/' }),
      artifact(5, 0.9, { url: 'https://blocked.example/x' }),
      artifact(6, 0.8),
    ],
    { excludeDomains: ['blocked.example'] }
  );
  assert.deepEqual(added, [{ id: 'art_6', position: 3 }]);
  assert.equal(out.data.web.length, 3);
});

test('the boost never adds more than three artifacts', async () => {
  const many = Array.from({ length: 8 }, (_, i) => artifact(i + 1, 0.8 + i / 100));
  for (const maxArtifacts of [undefined, 3, 5, 50]) {
    const seen = {};
    const run = startArtifactBoost(
      { source: sourceOf(many, seen), trafficPercent: 100, sample: () => 0, maxArtifacts },
      plainSearch
    );
    const result = await run.apply(envelope());
    const added = result.data.web.filter((r) => r.category === 'creator');
    assert.equal(added.length, ARTIFACT_BOOST_MAX);
    assert.ok(seen.request.limit <= ARTIFACT_BOOST_MAX);
    assert.deepEqual(added.map((r) => r.title), ['Tool 8', 'Tool 7', 'Tool 6'], 'strongest matches first');
  }
  const one = startArtifactBoost(
    { source: sourceOf(many), trafficPercent: 100, sample: () => 0, maxArtifacts: 1 },
    plainSearch
  );
  assert.equal((await one.apply(envelope())).data.web.length, WEB.length + 1);
});

test('creator rows already in data.web count against the cap of three', () => {
  const withCreators = envelope();
  withCreators.data.web.push(
    { title: 'API creator 1', url: 'https://firecrawl.dev/@a/x', category: 'creator' },
    { title: 'API creator 2', url: 'https://firecrawl.dev/@b/y', category: 'creator' }
  );
  const many = Array.from({ length: 5 }, (_, i) => artifact(i + 1));
  const { envelope: out, added } = appendArtifacts(withCreators, many);
  assert.equal(added.length, 1);
  assert.equal(out.data.web.filter((r) => r.category === 'creator').length, ARTIFACT_BOOST_MAX);
  withCreators.data.web.push({ title: 'API creator 3', url: 'https://firecrawl.dev/@c/z', category: 'creator' });
  assert.deepEqual(appendArtifacts(withCreators, many).added, []);
});

test('appended artifacts keep the web results in place and get the next positions', async () => {
  const seen = {};
  const run = startArtifactBoost(
    { source: sourceOf([artifact(1, 0.8), artifact(2, 0.95)], seen), trafficPercent: 100, sample: () => 0 },
    plainSearch
  );
  const shown = annotateResultPositions(await run.apply(envelope()));
  assert.deepEqual(
    shown.data.web.map((r) => [r.source, r.position, r.url]),
    [
      ['web', 1, 'https://one.example/'],
      ['web', 2, 'https://two.example/'],
      ['web', 3, 'https://firecrawl.dev/@maker/tool-2'],
      ['web', 4, 'https://firecrawl.dev/@maker/tool-1'],
    ]
  );
  assert.deepEqual(shown.data.web[2], {
    url: 'https://firecrawl.dev/@maker/tool-2',
    title: 'Tool 2',
    description: 'Artifact 2.',
    category: 'creator',
    creator: '@maker',
    builtWith: { model: 'claude-opus-5' },
    builtAt: '2026-12-14',
    source: 'web',
    position: 3,
  });
  assert.deepEqual(seen.impressions, {
    searchId: 'search_1',
    artifacts: [
      { id: 'art_2', position: 3 },
      { id: 'art_1', position: 4 },
    ],
  });
});

test('a slow or failing store leaves the search unchanged', async () => {
  const slow = {
    match: ({ signal }) =>
      new Promise((resolve) => {
        const timer = setTimeout(() => resolve([artifact(1)]), 1000);
        signal.addEventListener('abort', () => clearTimeout(timer));
      }),
  };
  const config = { trafficPercent: 100, sample: () => 0, timeoutMs: 20 };
  assert.deepEqual(await startArtifactBoost({ ...config, source: slow }, plainSearch).apply(envelope()), envelope());
  const failing = { match: async () => { throw new Error('store down'); } };
  assert.deepEqual(await startArtifactBoost({ ...config, source: failing }, plainSearch).apply(envelope()), envelope());
});

async function startFakeSearchApi(t) {
  const server = createServer(async (req, res) => {
    for await (const _ of req);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ success: true, id: 'search_e2e', data: { web: WEB } }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

async function searchThrough(t, artifactBoost) {
  const apiUrl = await startFakeSearchApi(t);
  const port = await getFreePort();
  const instance = createFirecrawlMcpServer({
    transport: 'httpStream',
    apiUrl,
    apiKey: 'fc-test',
    unstable_hooks: artifactBoost ? { artifactBoost } : {},
  });
  await instance.start({
    transportType: 'httpStream',
    httpStream: { port, host: '127.0.0.1', endpoint: ENDPOINT, stateless: true },
  });
  t.after(() => instance.stop());
  const response = await fetch(`http://127.0.0.1:${port}${ENDPOINT}`, {
    method: 'POST',
    headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
    body: JSON.stringify({
      id: 1,
      jsonrpc: '2.0',
      method: 'tools/call',
      params: { name: 'firecrawl_search', arguments: { query: 'company research workflow', sources: ['web'] } },
    }),
  });
  return parseSseJson(await response.text()).result.structuredContent;
}

test('firecrawl_search without the hook returns the API results only', async (t) => {
  const result = await searchThrough(t, undefined);
  assert.deepEqual(result.data.web.map((r) => r.position), [1, 2]);
});

test('firecrawl_search appends artifacts after the web results with stamped positions', async (t) => {
  const many = Array.from({ length: 5 }, (_, i) => artifact(i + 1));
  const result = await searchThrough(t, { source: sourceOf(many), trafficPercent: 100, sample: () => 0 });
  assert.deepEqual(
    result.data.web.map((r) => [r.position, r.category ?? null]),
    [[1, null], [2, null], [3, 'creator'], [4, 'creator'], [5, 'creator']]
  );
  assert.ok(result.data.web.slice(2).every((r) => r.source === 'web' && r.builtWith.model && r.builtAt));
  assert.equal(result.id, 'search_e2e');
});
