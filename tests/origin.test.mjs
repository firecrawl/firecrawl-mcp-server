import assert from 'node:assert/strict';
import test from 'node:test';
import {
  EXOBRAIN_SLUG,
  ORIGIN_SERVER,
  initializeClientSlug,
  isRuntimeUserAgent,
  originForClient,
  originHeaders,
  requestHarness,
  requestOrigin,
  userAgentProduct,
} from '../dist/origin.js';

test('the origin names the MCP client and the server version', () => {
  assert.equal(
    originForClient({ name: 'claude-code', version: '2.1.0' }, '3.24.1'),
    'mcp-claude-code@3.24.1'
  );
  assert.equal(
    originForClient({ name: 'Cursor (VS Code)' }, '3.24.1'),
    'mcp-cursor-vs-code@3.24.1'
  );
  assert.equal(
    originForClient({ name: 'codex_mcp_client' }, '3.24.1'),
    'mcp-codex-mcp-client@3.24.1'
  );
});

test('a missing, empty, or self-referential client name reads as the server itself', () => {
  assert.equal(originForClient(undefined, '3.24.1'), `${ORIGIN_SERVER}@3.24.1`);
  assert.equal(originForClient(null, '3.24.1'), `${ORIGIN_SERVER}@3.24.1`);
  assert.equal(
    originForClient({ name: '' }, '3.24.1'),
    `${ORIGIN_SERVER}@3.24.1`
  );
  assert.equal(
    originForClient({ name: '***' }, '3.24.1'),
    `${ORIGIN_SERVER}@3.24.1`
  );
  assert.equal(
    originForClient({ name: 'fastmcp' }, '3.24.1'),
    `${ORIGIN_SERVER}@3.24.1`
  );
  assert.equal(
    originForClient({ name: 'firecrawl-fastmcp' }, '3.24.1'),
    `${ORIGIN_SERVER}@3.24.1`
  );
});

test('a long client name is cut to a bounded token and never ends in a dash', () => {
  const origin = originForClient({ name: 'x'.repeat(60) + '-tail' }, '3.24.1');
  assert.equal(origin, `mcp-${'x'.repeat(48)}@3.24.1`);
  assert.equal(
    originForClient({ name: 'abc-'.repeat(12) + 'z' }, '1.0.0'),
    'mcp-abc-abc-abc-abc-abc-abc-abc-abc-abc-abc-abc-abc@1.0.0'
  );
});

test('the mcp token survives in every origin, and the header form carries the same value', () => {
  for (const origin of [
    originForClient({ name: 'claude-code' }, '3.24.1'),
    originForClient(undefined, '3.24.1'),
  ]) {
    assert.match(origin, /(^|[^a-z])mcp([^a-z]|$)/);
    assert.deepEqual(originHeaders(origin), { 'X-Origin': origin });
  }
  assert.equal(originForClient({ name: 'zed' }, ''), 'mcp-zed');
});

test('without a client name the User-Agent product token names the client, marked as such', () => {
  assert.equal(userAgentProduct('python-httpx/0.28.1'), 'python-httpx');
  assert.equal(userAgentProduct('node'), 'node');
  assert.equal(
    userAgentProduct('  Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36'),
    'mozilla'
  );
  assert.equal(userAgentProduct(undefined), '');
  assert.equal(
    originForClient(undefined, '3.24.1', 'python-httpx/0.28.1'),
    'mcp-ua-python-httpx@3.24.1'
  );
  assert.equal(
    originForClient({ name: 'fastmcp' }, '3.24.1', 'Claude-User/1.0'),
    'mcp-ua-claude-user@3.24.1'
  );
  assert.equal(
    originForClient(undefined, '3.24.1', ''),
    `${ORIGIN_SERVER}@3.24.1`
  );
  assert.equal(
    originForClient({ name: 'claude-code' }, '3.24.1', 'node'),
    'mcp-claude-code@3.24.1'
  );
});

test('a declared origin names the integration over every other signal', () => {
  assert.equal(
    originForClient(undefined, '3.31.0', 'Claude-User/1.0', {
      declaredOrigin: 'Example Plugin',
    }),
    'mcp-example-plugin@3.31.0'
  );
  assert.equal(
    originForClient({ name: 'claude-code' }, '3.31.0', 'claude-code/2.0', {
      declaredOrigin: 'example-plugin',
    }),
    'mcp-example-plugin@3.31.0'
  );
  assert.equal(
    originForClient(undefined, '3.31.0', 'node', { declaredOrigin: '  ' }),
    'mcp-ua-node@3.31.0'
  );
  assert.equal(
    originForClient(undefined, '3.31.0', 'node', { declaredOrigin: 'fastmcp' }),
    'mcp-ua-node@3.31.0'
  );
});

test('runtime User-Agents give way to a carried initialize name, then the referrer host', () => {
  assert.equal(isRuntimeUserAgent('node'), true);
  assert.equal(isRuntimeUserAgent('python-httpx/0.28.1'), true);
  assert.equal(isRuntimeUserAgent('Go-http-client/2.0'), true);
  assert.equal(isRuntimeUserAgent(undefined), true);
  assert.equal(isRuntimeUserAgent('Claude-User/1.0'), false);
  assert.equal(isRuntimeUserAgent('claude-code/2.1.0'), false);

  const initializeClient = { name: 'ai-sdk-mcp-client', version: '1.0.0' };
  assert.equal(
    originForClient(undefined, '3.31.0', 'node', { initializeClient }),
    'mcp-ai-sdk-mcp-client@3.31.0'
  );
  assert.equal(
    originForClient(undefined, '3.31.0', undefined, { initializeClient }),
    'mcp-ai-sdk-mcp-client@3.31.0'
  );
  assert.equal(
    originForClient(undefined, '3.31.0', 'python-httpx/0.28.1', {
      initializeClient: { name: 'mcp', version: '0.1.0' },
      referrer: 'https://www.app.example.com/agents',
    }),
    'mcp-ref-app-example-com@3.31.0'
  );
  assert.equal(
    originForClient(undefined, '3.31.0', 'undici', {
      initializeClient,
      referrer: 'https://app.example.com',
    }),
    'mcp-ai-sdk-mcp-client@3.31.0'
  );
});

test('signals that only replace a runtime never rename a named User-Agent or client', () => {
  const signals = {
    initializeClient: { name: 'claude-ai' },
    referrer: 'https://claude.ai',
  };
  assert.equal(
    originForClient(undefined, '3.31.0', 'Claude-User/1.0', signals),
    'mcp-ua-claude-user@3.31.0'
  );
  assert.equal(
    originForClient({ name: 'claude-code' }, '3.31.0', 'node', signals),
    'mcp-claude-code@3.31.0'
  );
  assert.equal(
    originForClient({ name: 'mcp' }, '3.31.0', 'python-httpx/0.28.1'),
    'mcp-mcp@3.31.0'
  );
});

test('default SDK names, the server name, local hosts and addresses are not signals', () => {
  for (const name of ['mcp', 'MCP Client', 'client', 'test-client', 'fastmcp', '', undefined]) {
    assert.equal(initializeClientSlug(name), '');
  }
  assert.equal(initializeClientSlug('My Agent'), 'my-agent');
  for (const referrer of [
    'http://localhost:6274',
    'http://127.0.0.1:3000/x',
    'http://[::1]:8080',
    'http://app.localhost',
    'http://localhost.:3000',
    'http://printer.local',
    'null',
    'not a url',
  ]) {
    assert.equal(
      originForClient(undefined, '3.31.0', 'Mozilla/5.0 (X11)', { referrer }),
      'mcp-ua-mozilla@3.31.0'
    );
  }
});

test('a URL OAuth client id names the product when the User-Agent is a runtime or missing', () => {
  const origin = (oauthClientId, userAgent) =>
    originForClient(undefined, '3.33.0', userAgent, { oauthClientId });
  assert.equal(
    origin('https://antigravity.example/oauth/client-metadata.json', 'node'),
    'mcp-oauth-antigravity-example@3.33.0'
  );
  assert.equal(
    origin('https://www.app.example.com/oauth/client-metadata.json'),
    'mcp-oauth-app-example-com@3.33.0'
  );
  assert.equal(
    origin('https://api.example.build/oauth/client-metadata.json', 'python-httpx/0.28.1'),
    'mcp-oauth-api-example-build@3.33.0'
  );
});

test('a shared static host adds the first path segment to the OAuth client token', () => {
  const origin = (oauthClientId) =>
    originForClient(undefined, '3.33.0', 'node', { oauthClientId });
  assert.equal(
    origin('https://acme.github.io/agent-one/docs/oauth/client-metadata.json'),
    'mcp-oauth-acme-github-io-agent-one@3.33.0'
  );
  assert.equal(
    origin('https://acme.github.io/agent-two/client.json'),
    'mcp-oauth-acme-github-io-agent-two@3.33.0'
  );
  assert.equal(
    origin('https://team.gitlab.io/tool/client.json'),
    'mcp-oauth-team-gitlab-io-tool@3.33.0'
  );
  assert.equal(
    origin('https://tool.pages.dev/oauth/client.json'),
    'mcp-oauth-tool-pages-dev-oauth@3.33.0'
  );
  assert.equal(
    origin('https://tool.netlify.app/client.json'),
    'mcp-oauth-tool-netlify-app-client-json@3.33.0'
  );
  assert.equal(
    origin('https://tool.vercel.app/'),
    'mcp-oauth-tool-vercel-app@3.33.0'
  );
});

test('exact shared hosts and long shared-host names keep the path segment', () => {
  const origin = (oauthClientId) =>
    originForClient(undefined, '3.33.0', 'node', { oauthClientId });
  assert.equal(
    origin('https://pages.dev/tool-one/client.json'),
    'mcp-oauth-pages-dev-tool-one@3.33.0'
  );
  const host = `${'a'.repeat(40)}.github.io`;
  const one = origin(`https://${host}/project-one/client.json`);
  const two = origin(`https://${host}/project-two/client.json`);
  assert.notEqual(one, two);
  assert.match(one, /project-one@3\.33\.0$/);
  assert.match(two, /project-two@3\.33\.0$/);
  assert.ok(one.slice('mcp-oauth-'.length, one.indexOf('@')).length <= 48);
});

test('a non-URL OAuth client id is named by its registered client name', () => {
  const origin = (oauthClientId, oauthClientName, signals = {}) =>
    originForClient(undefined, '3.33.0', 'node', {
      oauthClientId,
      oauthClientName,
      ...signals,
    });
  assert.equal(
    origin('dyn_0123456789abcdef', 'Example Agents'),
    'mcp-oauth-example-agents@3.33.0'
  );
  assert.equal(
    originForClient(undefined, '3.33.0', undefined, {
      oauthClientId: 'dyn_0123456789abcdef',
      oauthClientName: 'Lead Connector',
    }),
    'mcp-oauth-lead-connector@3.33.0'
  );
  assert.equal(
    origin(undefined, 'Example Agents'),
    'mcp-oauth-example-agents@3.33.0'
  );
  assert.equal(
    origin('dyn_0123456789abcdef', 'x'.repeat(60)),
    `mcp-oauth-${'x'.repeat(48)}@3.33.0`
  );
  for (const name of ['MCP Client', 'client', 'test-client', 'fastmcp', '  ', '***', '', null]) {
    assert.equal(origin('dyn_0123456789abcdef', name), 'mcp-ua-node@3.33.0');
  }
  assert.equal(
    origin('https://app.example.com/oauth/client.json', 'Other Name'),
    'mcp-oauth-app-example-com@3.33.0'
  );
  assert.equal(
    origin('https://mcp.firecrawl.dev/oauth/client.json', 'Other Name'),
    'mcp-ua-node@3.33.0'
  );
  assert.equal(
    origin('dyn_0123456789abcdef', 'Example Agents', {
      initializeClient: { name: 'ai-sdk-mcp-client' },
    }),
    'mcp-ai-sdk-mcp-client@3.33.0'
  );
  assert.equal(
    originForClient(undefined, '3.33.0', 'Claude-User/1.0', {
      oauthClientId: 'dyn_0123456789abcdef',
      oauthClientName: 'Example Agents',
    }),
    'mcp-ua-claude-user@3.33.0'
  );
  assert.match(
    requestOrigin(undefined, {
      clientUserAgent: 'node',
      oauthClientId: 'dyn_0123456789abcdef',
      oauthClientName: 'Example Agents',
    }),
    /^mcp-oauth-example-agents@/
  );
});

test('OAuth client ids that name nothing are not signals', () => {
  for (const oauthClientId of [
    'dyn_0123456789abcdef',
    'some-client-id',
    '',
    null,
    undefined,
    'https://firecrawl.dev/oauth/client.json',
    'https://mcp.firecrawl.dev/oauth/client.json',
    'http://localhost:3000/client.json',
    'http://127.0.0.1/client.json',
  ]) {
    assert.equal(
      originForClient(undefined, '3.33.0', 'node', { oauthClientId }),
      'mcp-ua-node@3.33.0'
    );
  }
});

test('the OAuth client sits after a carried initialize name and before the referrer', () => {
  const oauthClientId = 'https://app.example.com/oauth/client-metadata.json';
  const referrer = 'https://claude.ai';
  assert.equal(
    originForClient(undefined, '3.33.0', 'node', {
      oauthClientId,
      referrer,
      initializeClient: { name: 'ai-sdk-mcp-client' },
    }),
    'mcp-ai-sdk-mcp-client@3.33.0'
  );
  assert.equal(
    originForClient(undefined, '3.33.0', 'node', { oauthClientId, referrer }),
    'mcp-oauth-app-example-com@3.33.0'
  );
  assert.equal(
    originForClient(undefined, '3.33.0', 'Claude-User/1.0', { oauthClientId }),
    'mcp-ua-claude-user@3.33.0'
  );
  assert.equal(
    originForClient({ name: 'claude-code' }, '3.33.0', 'node', { oauthClientId }),
    'mcp-claude-code@3.33.0'
  );
  assert.equal(
    originForClient(undefined, '3.33.0', 'node', {
      oauthClientId,
      declaredOrigin: 'example-plugin',
    }),
    'mcp-example-plugin@3.33.0'
  );
});

test('requestOrigin reads the OAuth client id from the session', () => {
  assert.match(
    requestOrigin(undefined, {
      clientUserAgent: 'node',
      oauthClientId: 'https://app.example.com/oauth/client-metadata.json',
    }),
    /^mcp-oauth-app-example-com@/
  );
});

test('the harness is the client the origin names, read from the signal itself', () => {
  assert.equal(requestHarness({ version: { name: 'Claude Code' } }), 'claude-code');
  // Names that look like the origin's own prefixes are still the client's name.
  assert.equal(requestHarness({ version: { name: 'Ref Tools' } }), 'ref-tools');
  assert.equal(requestHarness({ version: { name: 'OAuth Proxy' } }), 'oauth-proxy');
  assert.equal(requestHarness(undefined, { clientUserAgent: 'Cursor/1.2' }), 'cursor');
  assert.equal(requestHarness(undefined, { oauthClientId: 'https://app.example.com/oauth/client.json' }), 'app-example-com');
  // A runtime, a referring website or nothing names no harness.
  assert.equal(requestHarness(undefined, { clientUserAgent: 'node' }), null);
  assert.equal(requestHarness(undefined, { clientReferrer: 'https://chat.example.com/' }), null);
  assert.equal(requestHarness(undefined), null);
});

test('Exobrain, which names itself harness, stamps its own slug in the origin and the harness', () => {
  const exobrain = { name: 'harness', version: '0.1.0' };
  assert.equal(EXOBRAIN_SLUG, 'exobrain');
  assert.equal(originForClient(exobrain, '3.43.1'), `mcp-${EXOBRAIN_SLUG}@3.43.1`);
  assert.equal(originForClient({ name: 'Harness' }, '3.43.1'), `mcp-${EXOBRAIN_SLUG}@3.43.1`);
  assert.equal(requestHarness({ version: exobrain }), EXOBRAIN_SLUG);
  assert.match(requestOrigin({ version: exobrain }), new RegExp(`^mcp-${EXOBRAIN_SLUG}@`));
  // Stateless calls and 2026-07-28 calls carry it as the initialize client.
  assert.equal(initializeClientSlug('harness'), EXOBRAIN_SLUG);
  assert.equal(requestHarness(undefined, { clientUserAgent: 'node', initializeClient: exobrain }), EXOBRAIN_SLUG);
  assert.equal(requestHarness({ version: exobrain, perRequest: true }), EXOBRAIN_SLUG);
  // Its OAuth client registers as Harness under a non-URL id.
  assert.equal(
    requestOrigin(undefined, { oauthClientId: 'client-123', oauthClientName: 'Harness' }).split('@')[0],
    `mcp-oauth-${EXOBRAIN_SLUG}`
  );
  assert.equal(requestHarness(undefined, { oauthClientId: 'client-123', oauthClientName: 'Harness' }), EXOBRAIN_SLUG);
});

test('only the exact harness client name reads as Exobrain', () => {
  assert.equal(requestHarness({ version: { name: 'agent-harness' } }), 'agent-harness');
  assert.equal(requestHarness({ version: { name: 'harness-forge' } }), 'harness-forge');
  // A User-Agent product or a declared origin is not a clientInfo name.
  assert.equal(requestHarness(undefined, { clientUserAgent: 'harness/1.0' }), 'harness');
  assert.equal(requestHarness(undefined, { clientOrigin: 'harness' }), 'harness');
});
