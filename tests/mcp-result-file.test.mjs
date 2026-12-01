// In Claude's apps every successful tool result comes back as an attached JSON
// file with a summary of it; every other client gets the same answer as before.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { createFirecrawlMcpServer } from '../dist/server.js';
import { getFreePort } from './helpers/exchange-mcp.mjs';

const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');
const jobs = (n) => ({
  mode: 'market',
  results: Array.from({ length: n }, (_, i) => ({ status: 'open', title: 'Data engineer ' + i, company: 'Acme', location: 'Berlin', url: 'https://jobs.example/' + i })),
  count: n,
  credits: 5,
});

async function startApi(t) {
  const api = { jobsError: undefined };
  const http = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    const send = (value) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    if (req.url.startsWith('/v2/scrape') && body.alexandria) {
      return send({ success: true, data: { alexandria: body.alexandria.map((call) => ({ provider: call.provider, capability: call.capability, creditsCost: 0, ...(api.jobsError ? { error: api.jobsError } : { data: jobs(body.alexandria[0].options.limit ?? 20) }) })) } });
    }
    if (req.url.startsWith('/v2/scrape') && (body.formats?.includes('rawHtml') || body.formats?.includes('rawBase64'))) {
      return send({ success: true, data: { rawHtml: PDF.toString('base64'), rawBase64: PDF.toString('base64'), metadata: { contentType: 'application/pdf', url: body.url, statusCode: 200 } } });
    }
    if (req.url.startsWith('/v2/scrape')) {
      return send({ success: true, data: { markdown: '# Example Domain\n\nThis domain is for examples.', metadata: { title: 'Example Domain', sourceURL: body.url, url: body.url, statusCode: 200 } } });
    }
    if (req.url.startsWith('/v2/search')) {
      return send({ success: true, data: { web: [1, 2, 3].map((i) => ({ url: 'https://example.com/' + i, title: 'Result ' + i, description: 'About ' + i })) }, creditsUsed: 2 });
    }
    if (req.url.startsWith('/v2/map')) {
      return send({ success: true, links: [1, 2, 3, 4].map((i) => ({ url: 'https://example.com/p' + i })) });
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => http.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => http.close(resolve)));
  api.url = 'http://127.0.0.1:' + http.address().port;
  return api;
}

async function startHttp(t, api) {
  const port = await getFreePort();
  const instance = createFirecrawlMcpServer({ transport: 'httpStream', modernProtocol: true, apiUrl: api.url, unstable_hooks: { authenticate: async () => ({ authType: 'api-key', firecrawlApiKey: 'fc-test' }) } });
  await instance.start({ transportType: 'httpStream', httpStream: { port, host: '127.0.0.1', endpoint: '/mcp', stateless: true } });
  t.after(() => instance.stop());
  return 'http://127.0.0.1:' + port + '/mcp';
}

async function post(url, method, params, name, userAgent = 'node') {
  const response = await fetch(url, {
    method: 'POST',
    headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'user-agent': userAgent, 'mcp-method': method, ...(params.name ? { 'mcp-name': params.name } : {}), 'mcp-protocol-version': '2026-07-28' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: { ...params, _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientInfo': { name, version: '1.0.0' }, 'io.modelcontextprotocol/clientCapabilities': {} } },
    }),
  });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  const line = text.split('\n').find((entry) => entry.startsWith('data: '));
  const { result } = JSON.parse(line ? line.slice(6) : text);
  const { resultType, _meta, ...rest } = result;
  return rest;
}

async function connect(t, transport) {
  const client = new Client({ name: 'unused', version: '1.0.0' });
  await client.connect(transport);
  t.after(() => client.close());
  return client;
}

const CALLS = [
  ['firecrawl_scrape', { url: 'https://example.com' }],
  ['firecrawl_search', { query: 'examples' }],
  ['firecrawl_map', { url: 'https://example.com' }],
  ['jobs_search', { query: 'data engineer' }],
];

function assertFile(result, tool, inline) {
  assert.notEqual(result.isError, true, JSON.stringify(result));
  assert.deepEqual(result.content.map((part) => part.type), ['text', 'resource']);
  const { resource } = result.content[1];
  assert.equal(resource.mimeType, 'application/json');
  assert.match(resource.uri, new RegExp('^firecrawl://results/' + tool + '-[0-9a-f]{8}\\.json$'));
  const json = Buffer.from(resource.blob, 'base64').toString('utf8');
  assert.deepEqual(JSON.parse(json), inline.structuredContent ?? JSON.parse(inline.content[0].text));
  const summary = result.structuredContent;
  assert.deepEqual(summary.file, { uri: resource.uri, mimeType: 'application/json', bytes: Buffer.byteLength(json) });
  assert.equal(summary.tool, tool);
  assert.match(summary.note, /^Summary only/);
  assert.ok(summary.note.includes(resource.uri));
  assert.ok(result.content[0].text.startsWith(tool + ': the full result is the attached JSON file ' + resource.uri + ' ('), result.content[0].text);
  return summary;
}

test('over HTTP, a call from each Claude app gets every tool result as a file; other clients get the same answer as before', async (t) => {
  const url = await startHttp(t, await startApi(t));
  const inline = {};
  for (const [tool, args] of CALLS) inline[tool] = await post(url, 'tools/call', { name: tool, arguments: args }, 'some-client');
  for (const name of ['openai-mcp', 'openai-mcp (ChatGPT)', 'codex-mcp-client']) {
    for (const [tool, args] of CALLS) assert.deepEqual(await post(url, 'tools/call', { name: tool, arguments: args }, name), inline[tool], name + ' ' + tool);
  }
  for (const name of ['claude-code', 'Anthropic/ClaudeAI', 'Anthropic/Toolbox']) {
    const results = {};
    for (const [tool, args] of CALLS) results[tool] = await post(url, 'tools/call', { name: tool, arguments: args }, name);
    const scrape = assertFile(results.firecrawl_scrape, 'firecrawl_scrape', inline.firecrawl_scrape);
    assert.equal(scrape.title, 'Example Domain');
    assert.equal(scrape.url, 'https://example.com');
    assert.deepEqual(assertFile(results.firecrawl_search, 'firecrawl_search', inline.firecrawl_search).counts, { 'data.web': 3 });
    assert.deepEqual(assertFile(results.firecrawl_map, 'firecrawl_map', inline.firecrawl_map).counts, { links: 4 });
    assert.deepEqual(assertFile(results.jobs_search, 'jobs_search', inline.jobs_search).counts, { results: 20 });
  }
});

test('over HTTP, the User-Agent tells a Claude app when the call names no client', async (t) => {
  const url = await startHttp(t, await startApi(t));
  const transport = (userAgent) => new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { 'user-agent': userAgent } } });
  const plain = await connect(t, transport('node'));
  const inline = await plain.callTool({ name: 'firecrawl_scrape', arguments: { url: 'https://example.com' } });
  for (const userAgent of ['Claude-User', 'claude-code/2.1.333 (cli)']) {
    const client = await connect(t, transport(userAgent));
    assert.deepEqual((await client.listTools()).tools.filter((tool) => tool.outputSchema).map((tool) => tool.name), []);
    assertFile(await client.callTool({ name: 'firecrawl_scrape', arguments: { url: 'https://example.com' } }), 'firecrawl_scrape', inline);
  }
  for (const userAgent of ['openai-mcp/1.0.0', 'codex-mcp-client/0.166.0']) {
    const client = await connect(t, transport(userAgent));
    assert.deepEqual(await client.callTool({ name: 'firecrawl_scrape', arguments: { url: 'https://example.com' } }), inline);
  }
});

test('tools/list is unchanged for every caller that is not a Claude app; Claude apps get it without output schemas', async (t) => {
  const url = await startHttp(t, await startApi(t));
  const plain = await post(url, 'tools/list', {}, 'some-client');
  assert.ok(plain.tools.some((tool) => tool.outputSchema));
  for (const name of ['openai-mcp', 'openai-mcp (ChatGPT)', 'codex-mcp-client']) assert.deepEqual(await post(url, 'tools/list', {}, name), plain, name);
  for (const name of ['claude-code', 'Anthropic/ClaudeAI', 'Anthropic/Toolbox']) {
    const claude = await post(url, 'tools/list', {}, name);
    assert.deepEqual(claude.tools, plain.tools.map(({ outputSchema, ...tool }) => tool), name);
  }
});

test('errors stay inline text and an original file stays the file, for Claude apps', async (t) => {
  const api = await startApi(t);
  const url = await startHttp(t, api);
  const pdf = await post(url, 'tools/call', { name: 'firecrawl_scrape', arguments: { url: 'https://example.com/paper.pdf', formats: ['file'] } }, 'claude-code');
  assert.deepEqual(pdf.content.map((part) => part.type), ['text', 'resource']);
  assert.equal(pdf.content[1].resource.mimeType, 'application/pdf');
  assert.equal(Buffer.from(pdf.content[1].resource.blob, 'base64').toString('latin1'), PDF.toString('latin1'));
  assert.deepEqual(pdf, await post(url, 'tools/call', { name: 'firecrawl_scrape', arguments: { url: 'https://example.com/paper.pdf', formats: ['file'] } }, 'some-client'));
  api.jobsError = { code: 'provider_failed', message: 'No provider answered.' };
  const error = await post(url, 'tools/call', { name: 'jobs_search', arguments: { query: 'data engineer' } }, 'claude-code');
  assert.equal(error.isError, true);
  assert.deepEqual(error.content.map((part) => part.type), ['text']);
  assert.match(error.content[0].text, /No provider answered/);
  assert.deepEqual(error, await post(url, 'tools/call', { name: 'jobs_search', arguments: { query: 'data engineer' } }, 'some-client'));
});

test('over stdio, Claude Code gets the file and other clients the answer as before', async (t) => {
  const api = await startApi(t);
  const call = async (name) => {
    const client = new Client({ name, version: '1.0.0' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ['dist/index.js'], stderr: 'ignore', env: { PATH: process.env.PATH, FIRECRAWL_API_KEY: 'fc-test', FIRECRAWL_API_URL: api.url } }));
    t.after(() => client.close());
    const listed = (await client.listTools()).tools;
    return { listed, result: await client.callTool({ name: 'firecrawl_scrape', arguments: { url: 'https://example.com' } }) };
  };
  const plain = await call('codex-mcp-client');
  assert.ok(plain.listed.some((tool) => tool.outputSchema));
  assert.deepEqual((await call('some-client')).result, plain.result);
  const claude = await call('claude-code');
  assert.deepEqual(claude.listed, plain.listed.map(({ outputSchema, ...tool }) => tool));
  assert.equal(assertFile(claude.result, 'firecrawl_scrape', plain.result).title, 'Example Domain');
});
