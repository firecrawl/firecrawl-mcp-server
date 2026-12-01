// The list tools answer Claude's apps with the whole result as an attached
// JSON file, and every other client with the JSON answer inline, as before.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createFirecrawlMcpServer } from '../dist/server.js';
import { getFreePort } from './helpers/exchange-mcp.mjs';

const jobs = (n) => {
  const rows = Array.from({ length: n }, (_, i) => ({
    status: i % 2 ? 'open' : 'unverified',
    title: i === 1 ? 'Engineer, "Data"' : 'Data engineer ' + i,
    company: 'Acme',
    location: i === 2 ? 'Berlin\nRemote' : 'Berlin',
    remote: i % 3 === 0,
    url: 'https://jobs.example/' + i,
    ...(i === 4 ? { salary: '€70k' } : {}),
  }));
  return { mode: 'market', results: rows, count: n, next_cursor: 'c2', providers: [{ name: 'indeed', capability: 'jobs/search', status: 'rows', returned: n, credits: 5 }], credits: 5, notes: ['Rows come from job sites.'] };
};
const PEOPLE = { results: [{ name: 'Ada Lovelace', title: 'CFO', company_domain: 'acme.example', headcount: 120, source: 'leadsforge' }, { name: 'Grace Hopper', title: 'CTO', source: 'leadsforge', extra: { tags: ['a', 'b'] } }], count: 2, providers: [{ name: 'leadsforge', capability: 'people/search', status: 'rows', returned: 2, credits: 1 }], credits: 1 };

async function start(t) {
  const api = { data: undefined };
  const http = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const batch = JSON.parse(raw).alexandria;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ success: true, data: { alexandria: batch.map((call) => ({ provider: call.provider, capability: call.capability, creditsCost: 0, data: api.data })) } }));
  });
  await new Promise((resolve) => http.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => http.close(resolve)));
  const port = await getFreePort();
  const instance = createFirecrawlMcpServer({ transport: 'httpStream', modernProtocol: true, apiUrl: 'http://127.0.0.1:' + http.address().port, unstable_hooks: { authenticate: async () => ({ authType: 'api-key', firecrawlApiKey: 'fc-test' }) } });
  await instance.start({ transportType: 'httpStream', httpStream: { port, host: '127.0.0.1', endpoint: '/mcp', stateless: true } });
  t.after(() => instance.stop());
  const url = 'http://127.0.0.1:' + port + '/mcp';
  // A stateless call names no client on the 2025 revisions, so the User-Agent
  // tells the client. The client checks each result against the listed schema.
  const byUserAgent = async (userAgent) => {
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { 'user-agent': userAgent } } }));
    t.after(() => client.close());
    await client.listTools();
    return async (tool, args, data) => {
      api.data = data;
      const result = await client.callTool({ name: tool, arguments: args });
      assert.notEqual(result.isError, true, JSON.stringify(result));
      return result;
    };
  };
  // On revision 2026-07-28 each call names its client in _meta.
  const byName = (name, userAgent = 'node') => async (tool, args, data) => {
    api.data = data;
    const response = await fetch(url, {
      method: 'POST',
      headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'user-agent': userAgent, 'mcp-method': 'tools/call', 'mcp-name': tool, 'mcp-protocol-version': '2026-07-28' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: tool,
          arguments: args,
          _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientInfo': { name, version: '1.0.0' }, 'io.modelcontextprotocol/clientCapabilities': {} },
        },
      }),
    });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    const line = text.split('\n').find((entry) => entry.startsWith('data: '));
    const { result } = JSON.parse(line ? line.slice(6) : text);
    assert.notEqual(result?.isError, true, text);
    const { resultType, _meta, ...rest } = result;
    return rest;
  };
  // tools/list as a 2026-07-28 client that names itself in _meta.
  const listAs = async (name) => {
    const response = await fetch(url, {
      method: 'POST',
      headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'user-agent': 'node', 'mcp-method': 'tools/list', 'mcp-protocol-version': '2026-07-28' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientInfo': { name, version: '1.0.0' }, 'io.modelcontextprotocol/clientCapabilities': {} } },
      }),
    });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    const line = text.split('\n').find((entry) => entry.startsWith('data: '));
    return JSON.parse(line ? line.slice(6) : text).result.tools;
  };
  // tools/list on the 2025 revisions, told by the User-Agent alone.
  const listByUserAgent = async (userAgent) => {
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { 'user-agent': userAgent } } }));
    t.after(() => client.close());
    return (await client.listTools()).tools;
  };
  return { byUserAgent, byName, listAs, listByUserAgent };
}

const inline = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data });
const decoded = (resource) => Buffer.from(resource.blob, 'base64').toString('utf8');

function assertFile(result, tool, data) {
  const { results, ...rest } = data;
  assert.deepEqual(result.content.map((part) => part.type), ['text', 'resource']);
  const { resource } = result.content[1];
  assert.equal(resource.mimeType, 'application/json');
  assert.equal(resource.text, undefined);
  assert.match(resource.uri, new RegExp('^firecrawl://results/' + tool + '-[0-9a-f]{8}\\.json$'));
  assert.equal(decoded(resource), JSON.stringify(data));
  const filename = resource.uri.split('/').at(-1);
  const columns = [...new Set(results.flatMap((row) => Object.keys(row)))];
  const text = result.content[0].text;
  assert.ok(text.includes(results.length + ' rows, columns: ' + columns.join(', ') + '.'), text);
  assert.ok(text.endsWith('The full result, all ' + results.length + ' rows as JSON, is in the attached file ' + filename + '.'), text);
  assert.deepEqual(result.structuredContent, { ...rest, columns, results: results.slice(0, 3) });
}

const searchJobs = (call, n) => call('jobs_search', { query: 'data engineer' }, jobs(n));
const searchPeople = (call) => call('people_company_search', { entity: 'person', filters: { titles: ['CFO'] } }, PEOPLE);

for (const name of ['claude-code', 'Anthropic/ClaudeAI', 'Anthropic/Toolbox']) {
  test(`a call from ${name} gets the result as an attached JSON file, at 20 and 100 rows`, async (t) => {
    const call = (await start(t)).byName(name);
    for (const n of [20, 100]) assertFile(await searchJobs(call, n), 'jobs_search', jobs(n));
    assertFile(await searchPeople(call), 'people_company_search', PEOPLE);
  });
}

for (const name of ['openai-mcp', 'openai-mcp (ChatGPT)', 'codex-mcp-client', 'some-client']) {
  test(`a call from ${name} gets the JSON answer inline, as before, at 20 and 100 rows`, async (t) => {
    const call = (await start(t)).byName(name);
    for (const n of [20, 100]) assert.deepEqual(await searchJobs(call, n), inline(jobs(n)));
    assert.deepEqual(await searchPeople(call), inline(PEOPLE));
  });
}

for (const userAgent of ['Claude-User', 'claude-code/2.1.318 (cli)']) {
  test(`with no client name, the User-Agent ${userAgent} gets the attached JSON file, at 20 and 100 rows`, async (t) => {
    const call = await (await start(t)).byUserAgent(userAgent);
    for (const n of [20, 100]) assertFile(await searchJobs(call, n), 'jobs_search', jobs(n));
    assertFile(await searchPeople(call), 'people_company_search', PEOPLE);
  });
}

for (const userAgent of ['openai-mcp/1.0.0', 'codex-mcp-client/0.166.0', 'node']) {
  test(`with no client name, the User-Agent ${userAgent} gets the JSON answer inline, at 20 and 100 rows`, async (t) => {
    const call = await (await start(t)).byUserAgent(userAgent);
    for (const n of [20, 100]) assert.deepEqual(await searchJobs(call, n), inline(jobs(n)));
    assert.deepEqual(await searchPeople(call), inline(PEOPLE));
  });
}

test('a client name decides over a Claude User-Agent', async (t) => {
  const call = (await start(t)).byName('openai-mcp', 'Claude-User');
  assert.deepEqual(await searchJobs(call, 20), inline(jobs(20)));
});

test('an answer without a flat results list stays inline for Claude', async (t) => {
  const call = (await start(t)).byName('claude-code');
  const grouped = { mode: 'market', results: [], count: 1, employers: [{ company: 'Acme', count: 1, postings: [jobs(1).results[0]] }], credits: 1 };
  assert.deepEqual(await call('jobs_search', { query: 'data engineer', group_by: 'employer' }, grouped), inline(grouped));
});

const columnsOf = (tools, name) => tools.find((tool) => tool.name === name).outputSchema.properties.columns;

test('only Claude apps see the columns field in the list tools\' output schema; every other caller gets the same tool list as a caller with no name', async (t) => {
  const server = await start(t);
  const plain = await server.listByUserAgent('node');
  assert.equal(columnsOf(plain, 'jobs_search'), undefined);
  assert.equal(columnsOf(plain, 'people_company_search'), undefined);
  // Revision 2026-07-28 lists some tools differently for every caller, so its names compare with an unknown one.
  const modern = await server.listAs('some-client');
  assert.equal(columnsOf(modern, 'jobs_search'), undefined);
  for (const name of ['openai-mcp', 'openai-mcp (ChatGPT)', 'codex-mcp-client']) assert.deepEqual(await server.listAs(name), modern, name);
  for (const userAgent of ['openai-mcp/1.0.0', 'codex-mcp-client/0.166.0']) assert.deepEqual(await server.listByUserAgent(userAgent), plain, userAgent);
  const others = (tools) => tools.filter((tool) => !['jobs_search', 'people_company_search'].includes(tool.name));
  for (const [tools, base] of [[await server.listAs('claude-code'), modern], [await server.listAs('Anthropic/ClaudeAI'), modern], [await server.listByUserAgent('Claude-User'), plain], [await server.listByUserAgent('claude-code/2.1.318 (cli)'), plain]]) {
    assert.equal(columnsOf(tools, 'jobs_search').type, 'array');
    assert.equal(columnsOf(tools, 'people_company_search').type, 'array');
    assert.deepEqual(others(tools), others(base));
  }
});
