// Authentication and request validation on the HTTP transports and stdio:
// both HTTP endpoints answer an authentication failure with 401, the Host
// header is checked before credentials, IPv6 hosts work, WWW-Authenticate
// stays a valid single-line header, and stdio refuses to start when
// authentication fails.
import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { createFirecrawlMcpServer } from '../dist/server.js';
import { getFreePort, spawnServer, stopChild, waitForHealth } from './helpers/exchange-mcp.mjs';

const ENDPOINT = '/mcp';
const RESOURCE = 'https://mcp.example.test';
const INITIALIZE = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'http-auth', version: '1.0.0' },
  },
});
const STREAM_HEADERS = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
};

function authenticate(calls = []) {
  return async (request) => {
    calls.push(request?.headers?.host);
    const mode = request?.headers['x-test-auth'];
    if (mode === 'throw') throw new Error('Firecrawl credentials required');
    if (mode === 'throw-multiline') throw new Error('first line\r\nsecond "line" \u00e9\\');
    if (mode === 'rejected') return { authenticated: false, error: 'Token revoked' };
    return { authType: 'api-key', firecrawlApiKey: 'fc-test' };
  };
}

async function start(t, { host = '127.0.0.1', calls } = {}) {
  const port = await getFreePort();
  const instance = createFirecrawlMcpServer({
    transport: 'httpStream',
    apiKey: 'fc-test',
    unstable_hooks: {
      authenticate: authenticate(calls),
      oauth: {
        protectedResource: { resource: RESOURCE, authorizationServers: [RESOURCE] },
      },
    },
  });
  await instance.start({
    transportType: 'httpStream',
    httpStream: { port, host, endpoint: ENDPOINT, stateless: true },
  });
  t.after(() => instance.stop());
  return port;
}

function send(port, method, path, headers = {}, body, connectHost = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const request = http.request(
      { host: connectHost, port, method, path, headers, setHost: !('host' in headers) },
      (response) => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => (text += chunk));
        response.on('end', () =>
          resolve({ status: response.statusCode, headers: response.headers, body: text })
        );
      }
    );
    request.on('error', reject);
    request.end(body);
  });
}

function openSse(port, headers = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request(
      { host: '127.0.0.1', port, method: 'GET', path: '/sse', headers, setHost: !('host' in headers) },
      (response) => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => (text += chunk));
        response.on('end', () =>
          resolve({ status: response.statusCode, headers: response.headers, body: text })
        );
        if (response.statusCode === 200) {
          resolve({ status: 200, headers: response.headers, body: '' });
          request.destroy();
        }
      }
    );
    request.on('error', reject);
    request.end();
  });
}

test('/sse answers an authentication error with 401, like the stream endpoint', async (t) => {
  const port = await start(t);
  for (const mode of ['throw', 'rejected']) {
    const stream = await send(port, 'POST', ENDPOINT, { ...STREAM_HEADERS, 'x-test-auth': mode }, INITIALIZE);
    const sse = await openSse(port, { 'x-test-auth': mode });
    assert.equal(stream.status, 401, mode);
    assert.equal(sse.status, 401, mode);
    const message = mode === 'throw' ? 'Firecrawl credentials required' : 'Token revoked';
    assert.deepEqual(JSON.parse(sse.body), { error: { code: -32000, message }, id: null, jsonrpc: '2.0' });
    assert.equal(sse.headers['content-type'], 'application/json');
    assert.equal(sse.headers['www-authenticate'], stream.headers['www-authenticate']);
    assert.match(sse.headers['www-authenticate'], /^Bearer resource_metadata="https:\/\/mcp\.example\.test\/\.well-known\/oauth-protected-resource", error="invalid_token"/);
  }
  const ok = await openSse(port);
  assert.equal(ok.status, 200);
});

test('WWW-Authenticate stays one valid header line for any error message', async (t) => {
  const port = await start(t);
  const headers = { 'x-test-auth': 'throw-multiline' };
  const stream = await send(port, 'POST', ENDPOINT, { ...STREAM_HEADERS, ...headers }, INITIALIZE);
  const sse = await openSse(port, headers);
  for (const response of [stream, sse]) {
    assert.equal(response.status, 401);
    assert.equal(
      response.headers['www-authenticate'],
      `Bearer resource_metadata="${RESOURCE}/.well-known/oauth-protected-resource", error="invalid_token", error_description="first line second \\"line\\"  \\\\"`
    );
    assert.equal(JSON.parse(response.body).error.message, 'first line\r\nsecond "line" \u00e9\\');
  }
});

test('the Host header is validated before credentials are checked', async (t) => {
  const calls = [];
  const port = await start(t, { calls });
  for (const host of ['a^b', 'a@b', 'a/b', 'example.com:80:80', '[::1', '']) {
    const response = await send(
      port,
      'POST',
      ENDPOINT,
      { ...STREAM_HEADERS, host, 'x-test-auth': 'rejected' },
      INITIALIZE
    );
    assert.equal(response.status, 400, JSON.stringify(host));
    assert.equal(response.body, '');
  }
  const absolute = await send(
    port,
    'POST',
    `http://127.0.0.1:${port}${ENDPOINT}`,
    { ...STREAM_HEADERS, host: 'a^b', 'x-test-auth': 'rejected' },
    INITIALIZE
  );
  assert.equal(absolute.status, 400);
  const sse = await openSse(port, { host: 'a^b', 'x-test-auth': 'rejected' });
  assert.equal(sse.status, 400);
  assert.deepEqual(calls, []);
});

test('IPv6 and mixed-case Host headers are accepted', async (t) => {
  const port = await start(t);
  for (const host of [
    `[::1]:${port}`,
    '[::1]',
    `[0:0:0:0:0:0:0:1]:${port}`,
    '[2001:DB8::1]:443',
    'EXAMPLE.COM:8080',
    'Example.com',
    `127.0.0.1:${port}`,
  ]) {
    const response = await send(port, 'POST', ENDPOINT, { ...STREAM_HEADERS, host }, INITIALIZE);
    assert.equal(response.status, 200, host);
  }
});

test('a server bound to an IPv6 address serves its HTTP routes', async (t) => {
  const port = await start(t, { host: '::' });
  const health = await send(port, 'GET', '/health', {}, undefined, '::1');
  assert.equal(health.status, 200);
  assert.equal(health.body, 'ok');
  const metadata = await send(port, 'GET', '/.well-known/oauth-protected-resource', {}, undefined, '::1');
  assert.equal(metadata.status, 200);
  assert.equal(JSON.parse(metadata.body).resource, RESOURCE);
  const initialize = await send(port, 'POST', ENDPOINT, STREAM_HEADERS, INITIALIZE, '::1');
  assert.equal(initialize.status, 200);
});

test('authentication errors are logged through the server logger', async (t) => {
  const port = await start(t);
  const logged = [];
  const original = console.error;
  console.error = (...args) => logged.push(args);
  t.after(() => {
    console.error = original;
  });
  await send(port, 'POST', ENDPOINT, { ...STREAM_HEADERS, 'x-test-auth': 'throw' }, INITIALIZE);
  await openSse(port, { 'x-test-auth': 'throw' });
  console.error = original;
  const authLogs = logged.filter((args) => args.includes('[FastMCP error] Authentication error:'));
  assert.equal(authLogs.length, 2);
  for (const args of authLogs) assert.equal(args[0], '[ERROR]');
});

test('stdio refuses to start when authentication fails', async () => {
  for (const [hook, message] of [
    [async () => { throw new Error('Invalid API key'); }, 'Invalid API key'],
    [async () => ({ authenticated: false, error: 'Token revoked' }), 'Token revoked'],
    [async () => undefined, 'Authentication failed'],
  ]) {
    const instance = createFirecrawlMcpServer({
      transport: 'stdio',
      unstable_hooks: { authenticate: hook },
    });
    await assert.rejects(instance.start({ transportType: 'stdio' }), {
      message: `Authentication failed for stdio transport: ${message}`,
    });
  }
});

async function startLocalHttpCli(t, envOverrides = {}) {
  const port = await getFreePort();
  const child = spawnServer({
    CLOUD_SERVICE: '',
    FASTMCP_ENDPOINT: '',
    FIRECRAWL_API_KEY: '',
    FIRECRAWL_API_URL: '',
    FIRECRAWL_OAUTH_TOKEN: '',
    HOST: '127.0.0.1',
    HTTP_STREAMABLE_SERVER: 'true',
    PORT: String(port),
    SSE_LOCAL: '',
    ...envOverrides,
  });
  t.after(() => stopChild(child));
  await waitForHealth(port, child);
  return { child, port };
}

test('local HTTP CLI returns 401 instead of exiting on unauthenticated or invalid requests', async (t) => {
  for (const mode of [
    { name: 'HTTP_STREAMABLE_SERVER', env: { HTTP_STREAMABLE_SERVER: 'true', SSE_LOCAL: '' } },
    { name: 'SSE_LOCAL', env: { HTTP_STREAMABLE_SERVER: '', SSE_LOCAL: 'true' } },
  ]) {
    await t.test(mode.name, async (st) => {
      const { child, port } = await startLocalHttpCli(st, mode.env);

      // Missing credentials on /mcp and /sse must return 401 without crashing the server.
      const unauthStream = await send(port, 'POST', ENDPOINT, STREAM_HEADERS, INITIALIZE);
      assert.equal(unauthStream.status, 401);
      assert.equal(child.exitCode, null);
      const unauthStreamBody = JSON.parse(unauthStream.body);
      assert.equal(unauthStreamBody.error.code, -32000);
      assert.match(unauthStreamBody.error.message, /HTTP MCP transport requires/);

      const unauthSse = await openSse(port);
      assert.equal(unauthSse.status, 401);
      assert.equal(child.exitCode, null);
      const unauthSseBody = JSON.parse(unauthSse.body);
      assert.equal(unauthSseBody.error.code, -32000);
      assert.match(unauthSseBody.error.message, /HTTP MCP transport requires/);

      // Unrecognized credentials on /mcp and /sse must also return 401 without crashing.
      for (const badHeaders of [
        { 'x-firecrawl-api-key': 'not-a-valid-key' },
        { authorization: 'Bearer not-a-valid-key' },
      ]) {
        const badStream = await send(
          port,
          'POST',
          ENDPOINT,
          { ...STREAM_HEADERS, ...badHeaders },
          INITIALIZE
        );
        assert.equal(badStream.status, 401);
        assert.equal(badStream.headers['www-authenticate'], undefined);
        assert.equal(JSON.parse(badStream.body).error, 'invalid_api_key');
        assert.equal(child.exitCode, null);

        const badSse = await openSse(port, badHeaders);
        assert.equal(badSse.status, 401);
        assert.equal(badSse.headers['www-authenticate'], undefined);
        assert.equal(JSON.parse(badSse.body).error, 'invalid_api_key');
        assert.equal(child.exitCode, null);
      }

      // Server remains alive and serves subsequent authenticated requests.
      const okApiKey = await send(
        port,
        'POST',
        ENDPOINT,
        { ...STREAM_HEADERS, 'x-firecrawl-api-key': 'fc-test-key' },
        INITIALIZE
      );
      assert.equal(okApiKey.status, 200);

      const okBearer = await send(
        port,
        'POST',
        ENDPOINT,
        { ...STREAM_HEADERS, authorization: 'Bearer fc-test-key' },
        INITIALIZE
      );
      assert.equal(okBearer.status, 200);

      const okSse = await openSse(port, { 'x-firecrawl-api-key': 'fc-test-key' });
      assert.equal(okSse.status, 200);
      assert.equal(child.exitCode, null);
    });
  }
});

test('local HTTP CLI with /v2/mcp-oauth omits hosted OAuth challenge on invalid bearer', async (t) => {
  const { child, port } = await startLocalHttpCli(t, { FASTMCP_ENDPOINT: '/v2/mcp-oauth' });
  const response = await send(
    port,
    'POST',
    '/v2/mcp-oauth',
    { ...STREAM_HEADERS, authorization: 'Bearer not-a-valid-key' },
    INITIALIZE
  );
  assert.equal(response.status, 401);
  assert.equal(response.headers['www-authenticate'], undefined);
  assert.equal(JSON.parse(response.body).error, 'invalid_api_key');
  assert.equal(child.exitCode, null);
});
