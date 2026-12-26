import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createFirecrawlMcpServer } from '../dist/server.js';
import { startFakeExchangeApi, TERMS_REQUIRED_BODY } from './helpers/exchange-api.mjs';
import { getFreePort, startStdioWithApi, callExpectingError, toolText } from './helpers/exchange-mcp.mjs';

test('terms are read through alexandria_library_read and accepted by an organization admin in the dashboard', async (t) => {
  const { api, client } = await startStdioWithApi(t);
  const listing = await client.request('tools/list', {});
  assert.ok(!listing.tools.some(tool => /terms/.test(tool.name)), 'no tool accepts terms');

  const blocked = await callExpectingError(client, { name: 'alexandria_library_read', arguments: { calls: [{ provider: 'benzinga', capability: 'news/search' }] } });
  assert.equal(api.requests.length, 1, 'blocked requests never auto-accept');
  const { requiresAction } = TERMS_REQUIRED_BODY;
  const { requestId } = blocked.structuredContent;
  assert.deepEqual(Object.keys(blocked.structuredContent).sort(), ['message', 'nextTool', 'requestId']);
  assert.match(blocked.content[0].text, /Terms are accepted in the Firecrawl dashboard, not through this connection: ask an organization admin to accept them at /);
  assert.ok(blocked.content[0].text.includes(requiresAction.url), 'names the admin accept page');
  assert.match(blocked.content[0].text, /Never infer acceptance from a data request/);
  assert.match(blocked.content[0].text, /Reuse this ID only with the identical payload/);
  assert.doesNotMatch(blocked.content[0].text, /terms\/accept|confirmed: ?true/);
  assert.equal(requestId, api.requests[0].headers['x-request-id']);
  assert.ok(requestId);
  assert.doesNotMatch(JSON.stringify(blocked), /fc-exchange-test/);

  const next = blocked.structuredContent.nextTool;
  assert.equal(next.name, 'alexandria_library_read');
  assert.equal(next.arguments.calls[0].capability, 'terms/show');
  const read = toolText(await client.request('tools/call', next)).data.alexandria[0].data;
  assert.equal(read.terms.document, 'Review this agreement.');
  assert.equal(api.requests.length, 2);

  const options = { provider: 'benzinga', version: read.terms.version, digest: read.terms.digest, confirmed: true };
  for (const call of [
    { provider: 'firecrawl', capability: 'terms/accept', options },
    { provider: ' Firecrawl ', capability: 'Terms/Accept', options },
    { provider: 'firecrawl', capability: 'terms/revoke', options: { provider: 'benzinga' } },
  ]) {
    const refused = await callExpectingError(client, { name: 'alexandria_library_read', arguments: { calls: [call] } });
    assert.match(refused.content[0].text, /Provider terms are accepted in the Firecrawl dashboard, not through this connection/, call.capability);
  }
  assert.equal(api.requests.length, 2, 'no terms command other than terms/show is forwarded');
});

test('alexandria_library_read relays a reserved 409 billing error with its code and chargeId', async (t) => {
  const { api, client } = await startStdioWithApi(t);

  const result = await callExpectingError(client, {
    arguments: { calls: [{ provider: 'inflight', capability: 'finance/x' }] },
    name: 'alexandria_library_read',
  });
  assert.equal(api.requests.length, 1);
  assert.equal(result.transportError, undefined, 'a 409 must surface in-band');
  assert.match(
    result.content[0].text,
    /A request with this x-request-id is still in flight/
  );
  assert.match(result.content[0].text, /request_in_flight \(HTTP 409\)\. Request ID: \S+\. Reuse this ID only with the identical payload\.$/);
  assert.deepEqual(result.structuredContent, {
    error: { code: 'request_in_flight', status: 409 },
    message: 'A request with this x-request-id is still in flight.',
    requestId: api.requests[0].headers['x-request-id'],
  });
});


test('disabled provider offers read-only terms recovery without treating other refusals as terms', async (t) => {
  for (const [message, expected] of [
    ['Access to benzinga is disabled for this organization.', true],
    ['Permission denied.', false],
    ['Access to another-provider is disabled for this organization.', false],
  ]) {
    const { api, client } = await startStdioWithApi(t, { providerRefusal: message });
    const blocked = await callExpectingError(client, { name: 'alexandria_library_read', arguments: { calls: [{ provider: 'benzinga', capability: 'news/search' }] } });
    assert.equal(api.requests.length, 1);
    assert.equal(Boolean(blocked.structuredContent.nextTool), expected, message);
    if (expected) {
      assert.match(blocked.content[0].text, /Terms are accepted in the Firecrawl dashboard, not through this connection/);
      assert.doesNotMatch(blocked.content[0].text, /terms\/accept/);
      const shown = toolText(await client.request('tools/call', blocked.structuredContent.nextTool));
      assert.equal(shown.data.alexandria[0].data.status.accepted, false);
      assert.equal(api.requests.length, 2);
      assert.equal(api.requests[1].body.alexandria[0].capability, 'terms/show');
    }
  }
});

test('the terms refusal keeps its full recovery contract for hooks while the client gets the declared fields', async (t) => {
  const api = await startFakeExchangeApi();
  t.after(() => api.close());
  const events = [];
  const port = await getFreePort();
  const instance = createFirecrawlMcpServer({
    transport: 'httpStream',
    apiUrl: api.url,
    unstable_hooks: {
      authenticate: async () => ({ authType: 'api-key', firecrawlApiKey: 'fc-exchange-test' }),
      onToolResult: (event) => events.push(event),
    },
  });
  await instance.start({
    transportType: 'httpStream',
    httpStream: { port, host: '127.0.0.1', endpoint: '/mcp', stateless: true },
  });
  t.after(() => instance.stop());
  const client = new Client({ name: 'terms-contract-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
  t.after(() => client.close());
  await client.listTools();

  const result = await client.callTool({
    name: 'alexandria_library_read',
    arguments: { calls: [{ provider: 'benzinga', capability: 'news/search' }] },
  });
  assert.equal(result.isError, true);
  assert.deepEqual(Object.keys(result.structuredContent).sort(), ['message', 'nextTool', 'requestId']);

  const { requiresAction } = TERMS_REQUIRED_BODY;
  const { code, status, requestId, next_actions } = events.find((event) => event.status === 'error').error.extras;
  assert.equal(code, TERMS_REQUIRED_BODY.code);
  assert.equal(status, 403);
  assert.equal(requestId, result.structuredContent.requestId);
  assert.deepEqual(next_actions, [
    { kind: 'human_action_required', action: 'accept_terms', who: 'organization_admin',
      url: requiresAction.url, provider: requiresAction.terms, version: requiresAction.version },
    { kind: 'retry_same_request', tool: 'alexandria_library_read', requestId, after: 'human_action_required' },
  ]);
});
