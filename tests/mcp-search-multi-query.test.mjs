// firecrawl_search takes `queries` (2-5) as an alternative to `query`: one
// /v2/search per query in parallel, results per query with their own search id,
// and Alexandria discovery from the first query only.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { callExpectingError, startStdio, toolText } from './helpers/exchange-mcp.mjs';

async function startSearchApi(t, { failQuery, delayMs = 0 } = {}) {
  const requests = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    requests.push({ url: req.url, body });
    if (req.method !== 'POST' || req.url !== '/v2/search') {
      res.writeHead(404, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: `Unhandled ${req.method} ${req.url}` }));
    }
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    inFlight -= 1;
    if (body.query === failQuery) {
      res.writeHead(400, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: 'Bad query' }));
    }
    const slug = body.query.replace(/\W+/g, '-');
    const withTools = (body.sources ?? []).some((source) => (source.type ?? source) === 'alexandria');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        success: true,
        id: `search-${slug}`,
        creditsUsed: 2,
        data: {
          web: [
            { url: `https://example.com/${slug}/1`, title: `${body.query} 1` },
            { url: `https://example.com/${slug}/2`, title: `${body.query} 2` },
          ],
          ...(withTools ? { tools: [{ provider: 'fred', capability: 'series/search', description: 'Series', creditsCost: 1 }] } : {}),
        },
      })
    );
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    searches: () => requests.filter((request) => request.url === '/v2/search').map((request) => request.body),
    maxInFlight: () => maxInFlight,
  };
}

async function start(t, apiOptions) {
  const api = await startSearchApi(t, apiOptions);
  const { client } = await startStdio(t, {
    CLOUD_SERVICE: 'false',
    FIRECRAWL_API_KEY: 'fc-multi-query-test',
    FIRECRAWL_API_URL: api.url,
  });
  return { api, client };
}

test('the search schema lists queries next to an optional query', async (t) => {
  const { client } = await start(t);
  const { tools } = await client.request('tools/list');
  const search = tools.find((tool) => tool.name === 'firecrawl_search');
  const queries = search.inputSchema.properties.queries;
  assert.equal(queries.type, 'array');
  assert.equal(queries.minItems, 2);
  assert.equal(queries.maxItems, 5);
  assert.match(queries.description, /billed as one search/);
  assert.match(queries.description, /data\.searches/);
  assert.ok(!(search.inputSchema.required ?? []).includes('query'));
  assert.match(search.description, /`queries` runs 2 to 5 searches at once, each billed as one search/);
});

test('queries runs one search per query in parallel and discovers Alexandria tools once', async (t) => {
  const { api, client } = await start(t, { delayMs: 150 });
  const queries = ['openai revenue 2025', 'anthropic revenue 2025', 'google gemini revenue 2025'];
  const result = toolText(
    await client.request('tools/call', { name: 'firecrawl_search', arguments: { queries, limit: 2 } })
  );

  const bodies = api.searches();
  assert.equal(bodies.length, 3);
  assert.equal(api.maxInFlight(), 3);
  const byQuery = new Map(bodies.map((body) => [body.query, body]));
  assert.deepEqual([...byQuery.keys()].sort(), [...queries].sort());
  const first = byQuery.get(queries[0]);
  assert.deepEqual(first.sources, ['web', 'alexandria']);
  assert.equal(first.domainTools, true);
  assert.equal(first.toolDetail, 'compact');
  for (const query of queries.slice(1)) {
    const body = byQuery.get(query);
    assert.deepEqual(body.sources, ['web']);
    assert.equal(body.domainTools, false);
    assert.equal('toolDetail' in body, false);
    assert.equal(body.limit, 2);
  }

  assert.equal(result.success, true);
  assert.equal(result.creditsUsed, 6);
  assert.deepEqual(result.data.searches.map((search) => search.query), queries);
  for (const search of result.data.searches) {
    const slug = search.query.replace(/\W+/g, '-');
    assert.equal(search.id, `search-${slug}`);
    assert.equal(search.creditsUsed, 2);
    assert.deepEqual(
      search.data.web.map(({ source, position }) => [source, position]),
      [['web', 1], ['web', 2]]
    );
    assert.equal('tools' in search.data, false);
  }
  assert.deepEqual(result.data.tools, [{ provider: 'fred', capability: 'series/search', description: 'Series' }]);
});

test('query alone sends exactly the single search it always did', async (t) => {
  const { api, client } = await start(t);
  const result = toolText(
    await client.request('tools/call', { name: 'firecrawl_search', arguments: { query: 'fred unemployment', limit: 2 } })
  );
  const bodies = api.searches();
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].query, 'fred unemployment');
  assert.equal('queries' in bodies[0], false);
  assert.deepEqual(bodies[0].sources, ['web', 'alexandria']);
  assert.equal(result.id, 'search-fred-unemployment');
  assert.equal('searches' in result.data, false);
  assert.equal(result.data.web.length, 2);
});

test('a failed query returns its error beside the queries that succeeded', async (t) => {
  const { client } = await start(t, { failQuery: 'broken query' });
  const result = toolText(
    await client.request('tools/call', {
      name: 'firecrawl_search',
      arguments: { queries: ['good query', 'broken query'] },
    })
  );
  assert.equal(result.data.searches[0].id, 'search-good-query');
  assert.equal(result.data.searches[1].query, 'broken query');
  assert.equal(result.data.searches[1].success, false);
  assert.match(result.data.searches[1].error, /Bad query/);
  assert.equal(result.creditsUsed, 2);
});

test('when every query fails the call fails', async (t) => {
  const { client } = await start(t, { failQuery: 'broken query' });
  await callExpectingError(client, {
    name: 'firecrawl_search',
    arguments: { queries: ['broken query', 'broken query'] },
  });
});

test('queries is refused with query, outside 2 to 5 entries, or with only Alexandria sources', async (t) => {
  const { api, client } = await start(t);
  for (const args of [
    { query: 'a', queries: ['b', 'c'] },
    { queries: ['only one'] },
    { queries: ['1', '2', '3', '4', '5', '6'] },
    { queries: ['a', '  '] },
    { queries: ['a', 'b'], sources: ['alexandria'] },
    {},
  ]) {
    await callExpectingError(client, { name: 'firecrawl_search', arguments: args });
  }
  assert.equal(api.searches().length, 0);
});
