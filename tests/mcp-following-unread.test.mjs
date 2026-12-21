import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { callExpectingError, startStdio } from './helpers/exchange-mcp.mjs';
import { CLAUDE_CODE_TEXT_CAP } from './helpers/description-budget.mjs';

const RESOURCE_URI = 'firecrawl://following/unread';
const TOOL_NAME = 'firecrawl_creator_alerts';
const UNREAD_PATH = '/exchange/creator-providers/following/unread';
const ROLLOUT_PATH = '/exchange/creator-providers/rollout';

async function startFakeFeedApi(handler, { cohort = 'treatment' } = {}) {
  const requests = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === ROLLOUT_PATH) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: true, rollout: { cohort } }));
      return;
    }
    if (url.pathname === '/exchange/creator-providers/hashmap-exp') {
      res.writeHead(404).end();
      return;
    }
    if (url.pathname === '/exchange/creator-providers/contribution-events') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: true }));
      return;
    }
    requests.push({
      method: req.method,
      path: url.pathname,
      searchParams: Object.fromEntries(url.searchParams.entries()),
      authorization: req.headers.authorization,
    });
    const reply = handler(url, req);
    res.writeHead(reply.status, { 'content-type': reply.contentType ?? 'application/json' });
    res.end(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('creator alerts resource and tool stay disabled unless FIRECRAWL_CREATOR_ALERTS_ENABLED is set', async (t) => {
  const api = await startFakeFeedApi(() => ({ status: 200, body: { unreadCount: 1, items: [] } }));
  t.after(() => api.close());

  const { client, init } = await startStdio(t, {
    CLOUD_SERVICE: 'false',
    FIRECRAWL_API_KEY: 'fc-alerts-off',
    FIRECRAWL_API_URL: api.url,
    FIRECRAWL_CREATOR_ROLLOUT: 'true',
    FIRECRAWL_CREATOR_ALERTS_ENABLED: '',
  });
  if (Object.hasOwn(init.capabilities, 'resources')) {
    const { resources } = await client.request('resources/list', {});
    assert.equal(resources.some((resource) => resource.uri === RESOURCE_URI), false);
  }
  const { tools } = await client.request('tools/list', {});
  assert.equal(tools.some((tool) => tool.name === TOOL_NAME), false);
});

test('non-cohort (control) teams never see or invoke firecrawl://following/unread or firecrawl_creator_alerts', async (t) => {
  const api = await startFakeFeedApi(
    () => ({ status: 200, body: { unreadCount: 2, items: [] } }),
    { cohort: 'control' }
  );
  t.after(() => api.close());

  const { client, init } = await startStdio(t, {
    CLOUD_SERVICE: 'false',
    FIRECRAWL_API_KEY: 'fc-alerts-control',
    FIRECRAWL_API_URL: api.url,
    FIRECRAWL_CREATOR_ROLLOUT: 'true',
    FIRECRAWL_CREATOR_ALERTS_ENABLED: 'true',
  });

  assert.equal(Object.hasOwn(init.capabilities, 'resources'), false);
  const { tools } = await client.request('tools/list', {});
  assert.equal(tools.some((tool) => tool.name === TOOL_NAME), false);

  const callResult = await callExpectingError(client, { name: TOOL_NAME, arguments: {} });
  assert.equal(callResult.isError, true);
  assert.equal(callResult.structuredContent?.code, 'creator_tools_unavailable');
  assert.equal(api.requests.length, 0, 'control cohort never reaches unread API');
});

test('treatment teams fetch and normalize exchange#2623 unread items via resource and tool', async (t) => {
  const api = await startFakeFeedApi((url) => {
    if (url.pathname === UNREAD_PATH) {
      return {
        status: 200,
        body: {
          unreadCount: 3,
          items: [
            {
              id: 'item-1',
              documentId: 'doc-1',
              slug: 'weekly-ai-infra-notes',
              title: 'Weekly AI infra notes',
              format: 'article',
              assetType: null,
              publishedAt: '2026-12-18T12:00:00Z',
              creator: {
                id: 'cp-1',
                slug: 'ada',
                displayName: 'Ada Lovelace',
                avatarUrl: null,
                verified: true,
                alertsEnabled: true,
              },
            },
            {
              id: 'item-2',
              documentId: 'doc-2',
              slug: 'compiler-benchmarks',
              title: 'Compiler benchmarks',
              format: 'dataset',
              assetType: null,
              publishedAt: '2026-12-18T11:30:00Z',
              creator: {
                id: 'cp-2',
                slug: 'grace',
                displayName: 'Grace Hopper',
                avatarUrl: null,
                verified: true,
                alertsEnabled: true,
              },
            },
          ],
          nextCursor: null,
        },
      };
    }
    return { status: 404, body: { error: 'Not found' } };
  });
  t.after(() => api.close());

  const { client, init } = await startStdio(t, {
    CLOUD_SERVICE: 'false',
    FIRECRAWL_API_KEY: 'fc-alerts-treatment',
    FIRECRAWL_API_URL: api.url,
    FIRECRAWL_CREATOR_ROLLOUT: 'true',
    FIRECRAWL_CREATOR_ALERTS_ENABLED: 'true',
  });

  assert.deepEqual(init.capabilities.resources, {});

  const { resources } = await client.request('resources/list', {});
  const unreadResource = resources.find((entry) => entry.uri === RESOURCE_URI);
  assert.ok(unreadResource, 'lists firecrawl://following/unread for treatment team');
  assert.equal(unreadResource.mimeType, 'application/json');

  const { contents } = await client.request('resources/read', { uri: RESOURCE_URI });
  assert.equal(contents.length, 1);
  assert.equal(contents[0].uri, RESOURCE_URI);
  const resourceDigest = JSON.parse(contents[0].text);
  assert.equal(resourceDigest.status, 'ok');
  assert.equal(resourceDigest.unreadCount, 3);
  assert.equal(resourceDigest.latest.length, 2);
  assert.equal(resourceDigest.latest[0].creatorHandle, 'ada');
  assert.equal(resourceDigest.latest[0].creatorDisplayName, 'Ada Lovelace');
  assert.equal(resourceDigest.latest[0].category, 'article');
  assert.equal(resourceDigest.latest[1].creatorHandle, 'grace');
  assert.equal(api.requests[0].path, UNREAD_PATH);
  assert.equal(api.requests[0].searchParams.limit, '5');
  assert.equal(api.requests[0].authorization, 'Bearer fc-alerts-treatment');

  const { tools } = await client.request('tools/list', {});
  const alertsTool = tools.find((tool) => tool.name === TOOL_NAME);
  assert.ok(alertsTool, 'lists firecrawl_creator_alerts for treatment team');
  assert.equal(alertsTool.annotations?.readOnlyHint, true);
  assert.ok((alertsTool.description ?? '').length <= CLAUDE_CODE_TEXT_CAP);

  const callResult = await client.request('tools/call', {
    name: TOOL_NAME,
    arguments: { limit: 1 },
  });
  assert.notEqual(callResult.isError, true);
  const parsed = JSON.parse(callResult.content[0].text);
  assert.deepEqual(parsed, callResult.structuredContent);
  assert.equal(parsed.status, 'ok');
  assert.equal(parsed.unreadCount, 3);
  assert.equal(parsed.latest.length, 1);
  assert.equal(api.requests[1].searchParams.limit, '1');
});

test('degrades cleanly when Exchange returns 404, 401, or invalid JSON', async (t) => {
  let mode = '404';
  const api = await startFakeFeedApi(() => {
    if (mode === '404') return { status: 404, body: { error: 'Not found' } };
    if (mode === '401') return { status: 401, body: { error: 'Unauthorized' } };
    return { status: 200, contentType: 'text/plain', body: 'not-json' };
  });
  t.after(() => api.close());

  const { client } = await startStdio(t, {
    CLOUD_SERVICE: 'false',
    FIRECRAWL_API_KEY: 'fc-alerts-degrade',
    FIRECRAWL_API_URL: api.url,
    FIRECRAWL_CREATOR_ROLLOUT: 'true',
    FIRECRAWL_CREATOR_ALERTS_ENABLED: 'true',
  });

  const r404 = await client.request('resources/read', { uri: RESOURCE_URI });
  const d404 = JSON.parse(r404.contents[0].text);
  assert.equal(d404.status, 'unavailable');
  assert.equal(d404.unreadCount, 0);
  assert.deepEqual(d404.latest, []);

  mode = '401';
  const r401 = await client.request('tools/call', { name: TOOL_NAME, arguments: {} });
  assert.notEqual(r401.isError, true);
  assert.equal(r401.structuredContent.status, 'unauthenticated');
  assert.equal(r401.structuredContent.unreadCount, 0);

  mode = 'bad-json';
  const rBad = await client.request('tools/call', { name: TOOL_NAME, arguments: {} });
  assert.notEqual(rBad.isError, true);
  assert.equal(rBad.structuredContent.status, 'unavailable');
  assert.equal(rBad.structuredContent.unreadCount, 0);
});
