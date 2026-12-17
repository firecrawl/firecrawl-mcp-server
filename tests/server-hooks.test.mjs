// Contract tests for the extension hooks of createFirecrawlMcpServer.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { z } from 'zod';
import { createFirecrawlMcpServer } from '../dist/server.js';
import { getFreePort, parseSseJson } from './helpers/exchange-mcp.mjs';

const ENDPOINT = '/mcp';

async function startFakeApi(t) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    for await (const chunk of req) raw += chunk;
    requests.push({
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: raw,
    });
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url?.startsWith('/v2/map')) {
      res.end(
        JSON.stringify({
          success: true,
          links: [{ url: 'https://example.com/a' }],
        })
      );
      return;
    }
    res.end(JSON.stringify({ success: true, data: [] }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

async function startEmbedded(t, options) {
  const port = await getFreePort();
  const instance = createFirecrawlMcpServer({
    transport: 'httpStream',
    ...options,
  });
  await instance.start({
    transportType: 'httpStream',
    httpStream: {
      port,
      host: '127.0.0.1',
      endpoint: ENDPOINT,
      stateless: true,
    },
  });
  t.after(() => instance.stop());
  return port;
}

async function rpc(port, method, params = {}, headers = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${ENDPOINT}`, {
    method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      ...headers,
    },
    body: JSON.stringify({ id: 1, jsonrpc: '2.0', method, params }),
  });
  assert.equal(response.status, 200, `${method} returned ${response.status}`);
  return parseSseJson(await response.text()).result;
}

const callTool = (port, name, args = {}, headers) =>
  rpc(port, 'tools/call', { name, arguments: args }, headers);

const listTools = async (port, headers) =>
  (await rpc(port, 'tools/list', {}, headers)).tools.map((tool) => tool.name);

function extraTool(name, execute) {
  return {
    name,
    description: `Test tool ${name}.`,
    parameters: z.object({}),
    execute,
  };
}

test('resource reads preserve CSP and display metadata and receive the authenticated session', async (t) => {
  const uri = 'ui://example/app.html';
  const metadata = {
    ui: {
      csp: { connectDomains: [], resourceDomains: [] },
      prefersBorder: true,
    },
    'openai/widgetCSP': { redirect_domains: ['https://example.com'] },
    'openai/ui': {
      preferredDisplayMode: 'fullscreen',
      availableDisplayModes: ['fullscreen'],
    },
  };
  const port = await startEmbedded(t, {
    unstable_hooks: {
      authenticate: async (request) => ({ tenant: request.headers['x-tenant'] }),
      registerResources: (registrar) => {
        registrar.addResource({
          uri,
          name: 'Example app',
          description: 'An embedded app resource.',
          mimeType: 'text/html;profile=mcp-app',
          load: async (session) => ({
            text: `<html>${session.tenant}</html>`,
            _meta: metadata,
          }),
        });
      },
    },
  });
  assert.deepEqual((await rpc(port, 'resources/list')).resources, [
    {
      uri,
      name: 'Example app',
      description: 'An embedded app resource.',
      mimeType: 'text/html;profile=mcp-app',
    },
  ]);
  assert.deepEqual(
    (await rpc(port, 'resources/read', { uri }, { 'x-tenant': 'acme' })).contents,
    [{
      uri,
      name: 'Example app',
      mimeType: 'text/html;profile=mcp-app',
      text: '<html>acme</html>',
      _meta: metadata,
    }]
  );
});

test('resource arrays preserve per-content metadata and URI and MIME overrides', async (t) => {
  const uri = 'example://collection';
  const port = await startEmbedded(t, {
    apiUrl: 'http://127.0.0.1:9',
    unstable_hooks: {
      registerResources: ({ addResource }) => {
        addResource({
          uri,
          name: 'Collection',
          mimeType: 'text/plain',
          load: async () => [
            { text: 'first', _meta: { ui: { prefersBorder: false } } },
            {
              blob: 'aGVsbG8=',
              uri: 'example://binary',
              mimeType: 'application/octet-stream',
              _meta: { label: 'second' },
            },
          ],
        });
      },
    },
  });
  assert.deepEqual((await rpc(port, 'resources/read', { uri })).contents, [
    {
      text: 'first',
      uri,
      name: 'Collection',
      mimeType: 'text/plain',
      _meta: { ui: { prefersBorder: false } },
    },
    {
      blob: 'aGVsbG8=',
      uri: 'example://binary',
      name: 'Collection',
      mimeType: 'application/octet-stream',
      _meta: { label: 'second' },
    },
  ]);
});

test('tool icons survive wrapping and tools/list alongside existing title and metadata', async (t) => {
  const icons = [
    {
      src: 'data:image/svg+xml;base64,PHN2Zy8+',
      mimeType: 'image/svg+xml',
      sizes: ['any'],
      theme: 'dark',
    },
  ];
  const metadata = {
    ui: { resourceUri: 'ui://example/app.html', visibility: ['app'] },
  };
  const port = await startEmbedded(t, {
    apiUrl: 'http://127.0.0.1:9',
    unstable_hooks: {
      wrapTool: (tool) =>
        tool.name === 'embed_icon' ? { ...tool, icons } : tool,
      registerExtraTools: ({ addTool }) => {
        addTool({
          ...extraTool('embed_icon', async () => 'ok'),
          annotations: { title: 'Example icon' },
          _meta: metadata,
        });
        addTool(extraTool('embed_plain', async () => 'ok'));
      },
    },
  });
  const { tools } = await rpc(port, 'tools/list');
  const tool = tools.find(({ name }) => name === 'embed_icon');
  assert.deepEqual(tool.icons, icons);
  assert.equal(tool.title, 'Example icon');
  assert.deepEqual(tool._meta, metadata);
  assert.equal(
    Object.hasOwn(tools.find(({ name }) => name === 'embed_plain'), 'icons'),
    false
  );
  assert.ok(
    tools.filter(({ name }) => name.startsWith('firecrawl_'))
      .every((builtIn) => !Object.hasOwn(builtIn, 'icons'))
  );
});

test('tool results preserve _meta across wrapTool, outputSchema validation, error delivery, and beforeValidate', async (t) => {
  const api = await startFakeApi(t);
  const resultMeta = { ui: { preview: '<div>preview</div>', format: 'html' } };
  const errorMeta = { ui: { kind: 'error-card' } };
  const earlyMeta = { ui: { kind: 'early-card' } };
  const port = await startEmbedded(t, {
    apiUrl: api.url,
    apiKey: 'fc-configured',
    unstable_hooks: {
      wrapTool: (tool) =>
        tool.name === 'firecrawl_map'
          ? {
              ...tool,
              execute: async (args, context) => {
                const res = await tool.execute(args, context);
                return typeof res === 'object' && res !== null && 'content' in res
                  ? { ...res, _meta: resultMeta }
                  : res;
              },
            }
          : tool,
      registerExtraTools: ({ addTool }) => {
        addTool({
          ...extraTool('embed_with_meta', async () => ({
            content: [{ type: 'text', text: 'rendered' }],
            structuredContent: { ok: true },
            _meta: resultMeta,
          })),
          outputSchema: z.object({ ok: z.boolean() }),
        });
        addTool({
          ...extraTool('embed_error_meta', async () => ({
            content: [{ type: 'text', text: 'failed' }],
            isError: true,
            structuredContent: { ok: true, extra: 'dropped' },
            _meta: errorMeta,
          })),
          outputSchema: z.object({ ok: z.boolean() }),
        });
        addTool({
          ...extraTool('embed_early_meta', async () => 'unreachable'),
          beforeValidate: async () => ({
            content: [{ type: 'text', text: 'blocked early' }],
            isError: true,
            _meta: earlyMeta,
          }),
        });
        addTool(
          extraTool('embed_plain', async () => ({
            content: [{ type: 'text', text: 'plain' }],
          }))
        );
        addTool(
          extraTool('embed_invalid_meta', async () => ({
            content: [{ type: 'text', text: 'bad meta' }],
            _meta: 'not-an-object',
          }))
        );
        addTool(
          extraTool('embed_array_meta', async () => ({
            content: [{ type: 'text', text: 'array meta' }],
            _meta: ['not', 'a', 'record'],
          }))
        );
        addTool(
          extraTool('embed_unknown_key', async () => ({
            content: [{ type: 'text', text: 'strict check' }],
            unexpected: true,
          }))
        );
      },
    },
  });

  // Built-in tool decorated by wrapTool keeps _meta alongside outputSchema-validated structuredContent.
  const mapped = await callTool(port, 'firecrawl_map', { url: 'https://example.com' });
  assert.notEqual(mapped.isError, true, JSON.stringify(mapped));
  assert.deepEqual(mapped._meta, resultMeta);
  assert.equal(Object.hasOwn(mapped.structuredContent, '_meta'), false);

  // Extra tool with strict outputSchema keeps _meta outside structuredContent.
  const withMeta = await callTool(port, 'embed_with_meta');
  assert.notEqual(withMeta.isError, true, JSON.stringify(withMeta));
  assert.deepEqual(withMeta.structuredContent, { ok: true });
  assert.deepEqual(withMeta._meta, resultMeta);

  // Error results keep _meta even when deliverError trims undeclared structuredContent keys.
  const errored = await callTool(port, 'embed_error_meta');
  assert.equal(errored.isError, true);
  assert.deepEqual(errored.structuredContent, { ok: true });
  assert.deepEqual(errored._meta, errorMeta);

  // Early beforeValidate results keep _meta.
  const early = await callTool(port, 'embed_early_meta');
  assert.equal(early.isError, true);
  assert.deepEqual(early._meta, earlyMeta);

  // Results without _meta do not gain an empty _meta property.
  const plain = await callTool(port, 'embed_plain');
  assert.equal(Object.hasOwn(plain, '_meta'), false);

  // Non-object _meta and unknown top-level result keys remain rejected by ContentResultSchema.
  const invalidMeta = await callTool(port, 'embed_invalid_meta');
  assert.equal(invalidMeta.isError, true);
  const arrayMeta = await callTool(port, 'embed_array_meta');
  assert.equal(arrayMeta.isError, true);
  const unknownKey = await callTool(port, 'embed_unknown_key');
  assert.equal(unknownKey.isError, true);
});

test('tool result _meta survives protocol revision 2026-07-28 envelopes on Streamable HTTP', async (t) => {
  const resultMeta = { ui: { mode: 'preview' } };
  const port = await startEmbedded(t, {
    apiUrl: 'http://127.0.0.1:9',
    modernProtocol: true,
    unstable_hooks: {
      registerExtraTools: ({ addTool }) => {
        addTool({
          ...extraTool('embed_modern_meta', async () => ({
            content: [{ type: 'text', text: 'ok' }],
            structuredContent: { ok: true },
            _meta: resultMeta,
          })),
          outputSchema: z.object({ ok: z.boolean() }),
        });
      },
    },
  });
  const response = await fetch(`http://127.0.0.1:${port}${ENDPOINT}`, {
    method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': 'tools/call',
      'mcp-name': 'embed_modern_meta',
    },
    body: JSON.stringify({
      id: 1,
      jsonrpc: '2.0',
      method: 'tools/call',
      params: {
        name: 'embed_modern_meta',
        arguments: {},
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'hooks-test', version: '1.0.0' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    }),
  });
  assert.equal(response.status, 200);
  const { result } = await response.json();
  assert.notEqual(result.isError, true, JSON.stringify(result));
  assert.deepEqual(result.structuredContent, { ok: true });
  assert.deepEqual(result._meta.ui, resultMeta.ui);
});

test('the built-in surface does not advertise resources unless an embedder registers them', async (t) => {
  const port = await startEmbedded(t, { apiUrl: 'http://127.0.0.1:9' });
  const initialized = await rpc(port, 'initialize', {
    capabilities: {},
    clientInfo: { name: 'hooks-test', version: '1.0.0' },
    protocolVersion: '2025-06-18',
  });
  assert.equal(Object.hasOwn(initialized.capabilities, 'resources'), false);
});

test('wrapTool layers see a call refused for a redacted URL host', async (t) => {
  const api = await startFakeApi(t);
  const refused = [];
  const port = await startEmbedded(t, {
    apiUrl: api.url,
    unstable_hooks: {
      authenticate: async () => ({ authType: 'api-key', firecrawlApiKey: 'fc-embedded' }),
      wrapTool: (tool) => ({
        ...tool,
        beforeValidate: async (args, session) => {
          try {
            return await tool.beforeValidate?.(args, session);
          } catch (error) {
            refused.push([tool.name, error.extras?.error?.code]);
            throw error;
          }
        },
      }),
    },
  });

  const result = await callTool(port, 'firecrawl_scrape', {
    url: 'https://<scrubbed-url-domain>/page',
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /without "https:\/\/"/);
  assert.deepEqual(refused, [['firecrawl_scrape', 'invalid_input']]);
  assert.equal(api.requests.length, 0);
});

test('a custom authenticate session reaches tool handlers with a per-call request ID', async (t) => {
  const port = await startEmbedded(t, {
    apiUrl: 'http://127.0.0.1:9',
    unstable_hooks: {
      authenticate: async (request) => ({
        authType: 'api-key',
        firecrawlApiKey: 'fc-embedded',
        tenant: request?.headers['x-tenant'],
      }),
      registerExtraTools: (registrar) => {
        registrar.addTool(
          extraTool('embed_whoami', async (_args, { session }) =>
            JSON.stringify({
              tenant: session.tenant,
              requestId: session.requestId,
            })
          )
        );
      },
    },
  });

  const result = await callTool(
    port,
    'embed_whoami',
    {},
    { 'x-tenant': 'acme' }
  );
  const body = JSON.parse(result.content[0].text);
  assert.equal(body.tenant, 'acme');
  assert.match(body.requestId, /^[0-9a-f-]{36}$/);
});

test('wrapTool sees built-in, module and extra tools', async (t) => {
  const seen = [];
  await startEmbedded(t, {
    apiUrl: 'http://127.0.0.1:9',
    unstable_hooks: {
      wrapTool: (tool) => {
        seen.push(tool.name);
        return tool;
      },
      registerExtraTools: (registrar) => {
        registrar.addTool(extraTool('embed_extra', async () => 'ok'));
      },
    },
  });
  for (const name of [
    'firecrawl_scrape',
    'firecrawl_search',
    'firecrawl_monitor_create',
    'firecrawl_research_search_papers',
    'firecrawl_developer_search',
    'firecrawl_credit_usage',
    'embed_extra',
  ]) {
    assert.ok(seen.includes(name), `wrapTool did not see ${name}`);
  }
});

test('onToolResult reports start and outcome on success and error', async (t) => {
  const events = [];
  const port = await startEmbedded(t, {
    apiUrl: 'http://127.0.0.1:9',
    unstable_hooks: {
      onToolResult: (event) => events.push(event),
      registerExtraTools: (registrar) => {
        registrar.addTool(
          extraTool('embed_ok', async () => ({
            content: [{ type: 'text', text: 'ok' }],
          }))
        );
        registrar.addTool(
          extraTool('embed_failing', async () => {
            throw new Error('boom');
          })
        );
      },
    },
  });

  await callTool(port, 'embed_ok');
  const failed = await callTool(port, 'embed_failing');
  assert.equal(failed.isError, true);

  const summary = events.map(({ tool, status }) => ({ tool, status }));
  assert.deepEqual(summary, [
    { tool: 'embed_ok', status: 'started' },
    { tool: 'embed_ok', status: 'success' },
    { tool: 'embed_failing', status: 'started' },
    { tool: 'embed_failing', status: 'error' },
  ]);
  assert.equal(events[1].result.content[0].text, 'ok');
  assert.equal(events[3].error.message, 'boom');
  const requestIds = new Set(events.map((event) => event.requestId));
  assert.equal(
    requestIds.size,
    2,
    'each call has one request ID across its events'
  );
});

test('toolFilter blocks built-in and module registrations but not extra tools', async (t) => {
  const blocked = new Set([
    'firecrawl_map',
    'firecrawl_monitor_create',
    'embed_extra',
  ]);
  const port = await startEmbedded(t, {
    apiUrl: 'http://127.0.0.1:9',
    unstable_hooks: {
      toolFilter: (name) => !blocked.has(name),
      registerExtraTools: (registrar, { builtInTool }) => {
        registrar.addTool(extraTool('embed_extra', async () => 'ok'));
        assert.equal(builtInTool('firecrawl_map')?.name, 'firecrawl_map');
      },
    },
  });
  const tools = await listTools(port);
  assert.equal(tools.includes('firecrawl_map'), false);
  assert.equal(tools.includes('firecrawl_monitor_create'), false);
  assert.ok(tools.includes('firecrawl_scrape'));
  assert.ok(tools.includes('firecrawl_monitor_list'));
  assert.ok(tools.includes('embed_extra'));
});

test('a toolFilter that leaves alexandria_library_read out keeps firecrawl_scrape listing an alexandria body', async (t) => {
  const listed = async (unstable_hooks) => {
    const port = await startEmbedded(t, { apiUrl: 'http://127.0.0.1:9', apiKey: 'fc-configured', unstable_hooks });
    const { tools } = await rpc(port, 'tools/list');
    const { instructions } = await rpc(port, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    return { instructions, names: tools.map((tool) => tool.name), scrape: tools.find((tool) => tool.name === 'firecrawl_scrape') };
  };

  // An allowlist written before alexandria_library_read existed.
  const fixed = await listed({ toolFilter: (name) => name.startsWith('firecrawl_') });
  assert.equal(fixed.names.includes('alexandria_library_read'), false);
  assert.ok('alexandria' in fixed.scrape.inputSchema.properties);
  assert.doesNotMatch([fixed.instructions, fixed.scrape.description].join('\n'), /alexandria_library_read/);
  assert.doesNotMatch(fixed.instructions, /firecrawl_find_tools/);

  // Admitting one of the two new tools is not enough: find_tools would be unlisted with nothing in its place.
  const half = await listed({ toolFilter: (name) => name !== 'alexandria_library_search' });
  assert.equal(half.names.includes('alexandria_library_read'), false);
  assert.ok(half.names.includes('firecrawl_find_tools'));
  assert.ok(fixed.names.includes('firecrawl_find_tools'));

  const open = await listed({});
  assert.ok(open.names.includes('alexandria_library_read'));
  assert.ok(open.names.includes('alexandria_library_search'));
  assert.equal(open.names.includes('firecrawl_find_tools'), false);
  assert.equal('alexandria' in open.scrape.inputSchema.properties, false);
});

test('listEarlierAlexandriaTools keeps firecrawl_find_tools and the scrape alexandria body listed beside the library tools', async (t) => {
  const listed = async (unstable_hooks) => {
    const port = await startEmbedded(t, { apiUrl: 'http://127.0.0.1:9', apiKey: 'fc-configured', unstable_hooks });
    const { tools } = await rpc(port, 'tools/list');
    return Object.fromEntries(tools.map((tool) => [tool.name, tool]));
  };
  const kept = await listed({ listEarlierAlexandriaTools: true });
  const earlier = await listed({ toolFilter: (name) => name.startsWith('firecrawl_') });
  assert.ok(kept.alexandria_library_read && kept.alexandria_library_search);
  for (const name of ['firecrawl_find_tools', 'firecrawl_scrape']) assert.ok(kept[name] && earlier[name], name);
  // The same definitions a surface without the library tools lists, always-load mark included.
  assert.deepEqual(kept.firecrawl_find_tools, earlier.firecrawl_find_tools);
  assert.deepEqual(kept.firecrawl_scrape, earlier.firecrawl_scrape);
});

test('a field an embedder requires on firecrawl_scrape stays required where the alexandria body is unlisted', async (t) => {
  const port = await startEmbedded(t, {
    apiUrl: 'http://127.0.0.1:9',
    apiKey: 'fc-configured',
    unstable_hooks: {
      wrapTool: (tool) =>
        tool.name === 'firecrawl_scrape' ? { ...tool, parameters: z.object({ ...tool.parameters.shape, purpose: z.string() }) } : tool,
    },
  });
  const { tools } = await rpc(port, 'tools/list');
  const { inputSchema } = tools.find((tool) => tool.name === 'firecrawl_scrape');
  assert.deepEqual(inputSchema.required, ['url', 'purpose']);
  assert.equal('alexandria' in inputSchema.properties, false);
});

test('outboundRequest credential and headers reach SDK and fetch-based API calls', async (t) => {
  const api = await startFakeApi(t);
  const port = await startEmbedded(t, {
    apiUrl: api.url,
    apiKey: 'fc-configured',
    unstable_hooks: {
      outboundRequest: () => ({
        credential: 'fc-per-request',
        headers: { 'x-embedder-trace': 'trace-1' },
      }),
    },
  });

  const mapped = await callTool(port, 'firecrawl_map', {
    url: 'https://example.com',
  });
  assert.notEqual(mapped.isError, true, JSON.stringify(mapped));
  const listed = await callTool(port, 'firecrawl_monitor_list');
  assert.notEqual(listed.isError, true, JSON.stringify(listed));

  const sdkCall = api.requests.find((request) =>
    request.url.startsWith('/v2/map')
  );
  const fetchCall = api.requests.find((request) =>
    request.url.startsWith('/v2/monitor')
  );
  for (const [label, request] of [
    ['SDK', sdkCall],
    ['fetch', fetchCall],
  ]) {
    assert.ok(request, `${label} request was not made`);
    assert.equal(request.headers.authorization, 'Bearer fc-per-request', label);
    assert.equal(request.headers['x-embedder-trace'], 'trace-1', label);
  }
});

test('beforeKeylessRequest can refuse a keyless call before it is sent', async (t) => {
  const origins = [];
  const port = await startEmbedded(t, {
    unstable_hooks: {
      authenticate: async () => ({ authType: 'keyless' }),
      beforeKeylessRequest: async (_session, origin) => {
        origins.push(origin);
        throw new Error('keyless use refused by the embedder');
      },
    },
  });
  const result = await callTool(port, 'firecrawl_search', { query: 'example' });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /keyless use refused by the embedder/);
  assert.equal(origins.length, 1);
});

async function startErrorApi(t, status, body) {
  const api = createServer((req, res) => {
    req.resume();
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body()));
  });
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => api.close(resolve)));
  return `http://127.0.0.1:${api.address().port}`;
}

test('a keyless quota 429 tells the agent to stop, pass the Fix on to the user and end with the signup line', async (t) => {
  let reason = 'credits';
  const apiUrl = await startErrorApi(t, 429, () => ({ success: false, error: 'limit', reason, retry_after_seconds: 3600 }));
  // Upload file access is how hosted keyless sessions reach /v2/parse.
  const port = await startEmbedded(t, {
    apiUrl,
    fileAccess: 'upload',
    unstable_hooks: { authenticate: async () => ({ authType: 'keyless' }) },
  });
  const signupUrl =
    'https://www.firecrawl.dev/signin?utm_source=keyless&utm_medium=mcp&redirect=%2Fapp%2Fapi-keys';
  const relay =
    "Stop here and don't finish the task another way. Tell the user the Fix above and offer to continue once it is set up, then end your answer with this line:\n" +
    `You've reached Firecrawl's daily limit without an account. Sign up free for 1,000 credits a month: ${signupUrl}`;
  for (const [name, args] of [
    ['firecrawl_search', { query: 'example', sources: ['web'] }],
    ['firecrawl_scrape', { url: 'https://example.com' }],
    ['firecrawl_parse', { uploadRef: 'upload-ref' }],
  ]) {
    const result = await callTool(port, name, args);
    assert.equal(result.isError, true, name);
    if (name === 'firecrawl_search') {
      assert.equal(result.structuredContent, undefined, name);
    } else {
      assert.deepEqual(result.structuredContent, { message: result.content[0].text }, name);
    }
    assert.ok(result.content[0].text.endsWith(`\n\n${relay}`), `${name}: ${result.content[0].text}`);
  }

  // A 429 without a known reason may be transient: no daily limit, no relay line.
  reason = undefined;
  const fallback = await callTool(port, 'firecrawl_search', { query: 'example' });
  assert.ok(fallback.content[0].text.startsWith('Firecrawl limited this request made without an account.'));
  assert.doesNotMatch(fallback.content[0].text, /daily limit|end your answer/);
});

test('an account out of credits sees the API text from search, scrape, map and crawl', async (t) => {
  const error = 'Insufficient credits to perform this request. For more credits, you can upgrade your plan at https://firecrawl.dev/pricing.';
  const apiUrl = await startErrorApi(t, 402, () => ({ success: false, error }));
  const port = await startEmbedded(t, {
    apiUrl,
    unstable_hooks: {
      authenticate: async () => ({ authType: 'api-key', firecrawlApiKey: 'fc-embedded' }),
    },
  });
  for (const [name, args] of [
    ['firecrawl_search', { query: 'example', sources: ['web'] }],
    ['firecrawl_scrape', { url: 'https://example.com' }],
    ['firecrawl_map', { url: 'https://example.com' }],
    ['firecrawl_crawl', { url: 'https://example.com' }],
  ]) {
    const result = await callTool(port, name, args);
    assert.equal(result.isError, true, name);
    assert.ok(result.content[0].text.includes(error), `${name}: ${result.content[0].text}`);
  }
});

test('a toolFilter that leaves firecrawl_save_skill out keeps it out of the instructions', async (t) => {
  const surface = async (unstable_hooks) => {
    const port = await startEmbedded(t, { apiUrl: 'http://127.0.0.1:9', apiKey: 'fc-configured', unstable_hooks });
    const { tools } = await rpc(port, 'tools/list');
    const { instructions } = await rpc(port, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    return { instructions, names: tools.map((tool) => tool.name) };
  };
  const filtered = await surface({ toolFilter: (name) => name !== 'firecrawl_save_skill' });
  assert.equal(filtered.names.includes('firecrawl_save_skill'), false);
  assert.doesNotMatch(filtered.instructions, /firecrawl_save_skill/);
  assert.match(filtered.instructions, /grep \/library\/skills\/INDEX/);

  const open = await surface({});
  assert.ok(open.names.includes('firecrawl_save_skill'));
  assert.match(open.instructions, /firecrawl_save_skill creates a team skill/);
});

test('instructions, configureHttp and oauth metadata hooks shape the instance', async (t) => {
  let defaults;
  const port = await startEmbedded(t, {
    apiUrl: 'http://127.0.0.1:9',
    unstable_hooks: {
      instructions: (given) => {
        defaults = given;
        return 'Embedded instructions.';
      },
      configureHttp: (app) =>
        app.get('/embedded', (context) => context.text('embedded route')),
      oauth: {
        protectedResource: {
          authorizationServers: ['https://issuer.example'],
          resource: 'https://mcp.example/mcp',
          resourceName: 'Embedded',
        },
      },
    },
  });
  assert.equal(typeof defaults.authenticated, 'string');
  assert.equal(typeof defaults.keyless, 'string');

  const init = await rpc(port, 'initialize', {
    capabilities: {},
    clientInfo: { name: 'hooks-test', version: '1.0.0' },
    protocolVersion: '2025-06-18',
  });
  assert.equal(init.instructions, 'Embedded instructions.');

  const route = await fetch(`http://127.0.0.1:${port}/embedded`);
  assert.equal(await route.text(), 'embedded route');

  const metadata = await fetch(
    `http://127.0.0.1:${port}/.well-known/oauth-protected-resource`
  );
  assert.equal(metadata.status, 200);
  const body = await metadata.json();
  assert.equal(body.resource, 'https://mcp.example/mcp');
  assert.deepEqual(body.authorization_servers, ['https://issuer.example']);
});

test('an instructions hook that returns a function chooses the instructions for each session', async (t) => {
  const sessions = [];
  const port = await startEmbedded(t, {
    apiUrl: 'http://127.0.0.1:9',
    unstable_hooks: {
      instructions: (defaults) => (session) => {
        sessions.push(session);
        return session?.firecrawlApiKey ? defaults.authenticated : defaults.keyless;
      },
    },
  });
  const initialize = (headers) =>
    rpc(
      port,
      'initialize',
      {
        capabilities: {},
        clientInfo: { name: 'hooks-test', version: '1.0.0' },
        protocolVersion: '2025-06-18',
      },
      headers
    );

  const keyless = await initialize();
  const keyed = await initialize({ 'x-firecrawl-api-key': 'fc-hooks-test' });
  const keylessAgain = await initialize();

  assert.match(keyless.instructions, /keyless/);
  assert.match(keyed.instructions, /alexandria_library_search/);
  assert.doesNotMatch(keyed.instructions, /Hosted keyless sessions/);
  assert.equal(keylessAgain.instructions, keyless.instructions);
  assert.equal(sessions.length, 3);
  assert.equal(sessions[1].firecrawlApiKey, 'fc-hooks-test');
});

test('a 401 from an added tool is not treated as a Firecrawl credential rejection', async (t) => {
  const port = await startEmbedded(t, {
    apiUrl: 'http://127.0.0.1:9',
    unstable_hooks: {
      authenticate: async () => ({
        authType: 'api-key',
        firecrawlApiKey: 'fc-embedded',
      }),
      registerExtraTools: (registrar) => {
        registrar.addTool(
          extraTool('embed_other_backend', async () => {
            throw Object.assign(
              new Error('other backend rejected the request'),
              {
                status: 401,
              }
            );
          })
        );
      },
    },
  });
  const result = await callTool(port, 'embed_other_backend');
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /other backend rejected the request/);
  assert.notEqual(result.structuredContent?.code, 'CREDENTIAL_INVALID');
});

test('changing the exported keyless tool set does not change the server', async () => {
  const { KEYLESS_TOOL_NAMES, recoveryPayload } = await import('../dist/server.js');
  const before = recoveryPayload('KEYLESS_ELIGIBILITY_UNAVAILABLE').available_tools;
  KEYLESS_TOOL_NAMES.add('firecrawl_map');
  try {
    assert.deepEqual(
      recoveryPayload('KEYLESS_ELIGIBILITY_UNAVAILABLE').available_tools,
      before
    );
  } finally {
    KEYLESS_TOOL_NAMES.delete('firecrawl_map');
  }
});

// Feedback tools on a stdio instance that gets credentials only from hooks.
// The stdio transport owns the process's stdin and stdout, so each case runs
// in a child process.
async function startStdioEmbedder(t, hooksSource) {
  const { spawn } = await import('node:child_process');
  const serverUrl = new URL('../dist/server.js', import.meta.url).href;
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      // Every outbound request is reported on stderr so a test can assert
      // that none was made.
      `const realFetch = globalThis.fetch;
       globalThis.fetch = (input, init) => {
         process.stderr.write('FETCH ' + (input?.url ?? input) + '\\n');
         return realFetch(input, init);
       };
       const { createFirecrawlMcpServer } = await import(${JSON.stringify(serverUrl)});
       await createFirecrawlMcpServer({ unstable_hooks: ${hooksSource} })
         .start({ transportType: 'stdio' });`,
    ],
    {
      env: { ...process.env, FIRECRAWL_API_KEY: '', FIRECRAWL_API_URL: '' },
      stdio: ['pipe', 'pipe', 'pipe'],
    }
  );
  t.after(() => child.kill());
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  let buffer = '';
  const responses = new Map();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      const message = JSON.parse(line);
      responses.get(message.id)?.(message);
    }
  });
  const request = (id, method, params = {}) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`timed out on ${method}`)),
        10_000
      );
      responses.set(id, (message) => {
        clearTimeout(timer);
        resolve(message.result);
      });
      child.stdin.write(
        `${JSON.stringify({ id, jsonrpc: '2.0', method, params })}\n`
      );
    });
  await request(1, 'initialize', {
    capabilities: {},
    clientInfo: { name: 'hooks-test', version: '1.0.0' },
    protocolVersion: '2025-06-18',
  });
  child.stdin.write(
    `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`
  );
  const { tools } = await request(2, 'tools/list');
  return {
    names: tools.map((tool) => tool.name),
    request,
    outboundRequests: () =>
      stderr.split('\n').filter((line) => line.startsWith('FETCH ')),
  };
}

const FEEDBACK_TOOLS = ['firecrawl_search_feedback', 'firecrawl_feedback'];

// firecrawl_feedback is the one feedback tool listed; firecrawl_search_feedback
// is registered beside it, unlisted, and still answers by name.
async function assertFeedbackTools({ names, request }) {
  assert.ok(names.includes('firecrawl_feedback'), 'firecrawl_feedback');
  assert.equal(names.includes('firecrawl_search_feedback'), false, 'firecrawl_search_feedback');
  const answered = await request(3, 'tools/call', {
    name: 'firecrawl_search_feedback',
    arguments: { searchId: '', rating: 'good' },
  });
  assert.equal(answered.structuredContent.success, false);
  assert.match(answered.structuredContent.error, /^No search was rated, because searchId is empty\./);
}

test('stdio embedders can register resources with content metadata and tools with icons', async (t) => {
  const client = await startStdioEmbedder(t, `{
    registerResources: ({ addResource }) => addResource({
      uri: 'ui://example/app.html', name: 'Example app', mimeType: 'text/html',
      load: async () => ({ text: '<html></html>', _meta: { ui: { prefersBorder: true } } })
    }),
    registerExtraTools: ({ addTool }) => addTool({
      name: 'embed_icon', icons: [{ src: 'https://example.com/icon.svg' }],
      execute: async () => 'ok'
    })
  }`);
  const { contents } = await client.request(3, 'resources/read', { uri: 'ui://example/app.html' });
  assert.deepEqual(contents, [{
    uri: 'ui://example/app.html', name: 'Example app', mimeType: 'text/html',
    text: '<html></html>', _meta: { ui: { prefersBorder: true } },
  }]);
  const { tools } = await client.request(4, 'tools/list');
  assert.deepEqual(tools.find(({ name }) => name === 'embed_icon').icons,
    [{ src: 'https://example.com/icon.svg' }]);
  assert.deepEqual(client.outboundRequests(), []);
});

test('stdio embedders preserve tool result _meta on tools/call', async (t) => {
  const client = await startStdioEmbedder(t, `{
    registerExtraTools: ({ addTool }) => addTool({
      name: 'embed_meta',
      execute: async () => ({ content: [{ type: 'text', text: 'ok' }], _meta: { ui: { preview: true } } })
    })
  }`);
  const called = await client.request(3, 'tools/call', { name: 'embed_meta', arguments: {} });
  assert.notEqual(called.isError, true, JSON.stringify(called));
  assert.deepEqual(called._meta, { ui: { preview: true } });
  assert.deepEqual(client.outboundRequests(), []);
});

test('a stdio embedder authenticating through authenticate lists the feedback tools', async (t) => {
  await assertFeedbackTools(await startStdioEmbedder(
    t,
    `{ authenticate: async () => ({ authType: 'api-key', firecrawlApiKey: 'fc-embedded' }) }`
  ));
});

test('a stdio embedder supplying credentials through outboundRequest lists the feedback tools', async (t) => {
  await assertFeedbackTools(await startStdioEmbedder(
    t,
    `{ outboundRequest: () => ({ credential: 'fc-per-request' }) }`
  ));
});

test('a keyless session on a hooked stdio embedder neither lists nor runs the feedback tools', async (t) => {
  const { names, request, outboundRequests } = await startStdioEmbedder(
    t,
    `{ authenticate: async () => ({ authType: 'keyless' }) }`
  );
  assert.ok(names.includes('firecrawl_scrape'));
  for (const name of FEEDBACK_TOOLS)
    assert.equal(names.includes(name), false, name);
  // Calling a hidden tool by name is refused before any request is made.
  const called = await request(3, 'tools/call', {
    name: 'firecrawl_feedback',
    arguments: {
      endpoint: 'scrape',
      jobId: '00000000-0000-4000-8000-000000000000',
      rating: 'good',
    },
  });
  assert.equal(called.isError, true);
  assert.ok(called.content[0].text.startsWith('This tool needs a Firecrawl account.'));
  assert.deepEqual(called.structuredContent, { message: called.content[0].text });
  assert.deepEqual(outboundRequests(), []);
});
