// The output parameter of the list tools: unset, nothing changes; with
// FIRECRAWL_MCP_LIST_OUTPUT the rows can come back as JSON, CSV text or an
// attached CSV file.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createFirecrawlMcpServer } from '../dist/server.js';
import { getFreePort } from './helpers/exchange-mcp.mjs';

const rows = Array.from({ length: 25 }, (_, i) => ({
  status: i % 2 ? 'open' : 'unverified',
  title: i === 1 ? 'Engineer, "Data"' : 'Data engineer ' + i,
  company: 'Acme',
  location: i === 2 ? 'Berlin\nRemote' : 'Berlin',
  remote: i % 3 === 0,
  url: 'https://jobs.example/' + i,
  ...(i === 4 ? { salary: '€70k' } : {}),
}));
const JOBS = { mode: 'market', results: rows, count: 25, next_cursor: 'c2', providers: [{ name: 'indeed', capability: 'jobs/search', status: 'rows', returned: 25, credits: 5 }], credits: 5, notes: ['Rows come from job sites.'] };
const PEOPLE = { results: [{ name: 'Ada Lovelace', title: 'CFO', company_domain: 'acme.example', headcount: 120, source: 'leadsforge' }, { name: 'Grace Hopper', title: 'CTO', source: 'leadsforge', extra: { tags: ['a', 'b'] } }], count: 2, providers: [{ name: 'leadsforge', capability: 'people/search', status: 'rows', returned: 2, credits: 1 }], credits: 1 };

async function startApi(t, data) {
  const calls = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const batch = JSON.parse(raw).alexandria;
    calls.push(...batch);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ success: true, data: { alexandria: batch.map((call) => ({ provider: call.provider, capability: call.capability, creditsCost: 0, data })) } }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { url: 'http://127.0.0.1:' + server.address().port, calls };
}

async function connect(t, setting, data) {
  const before = process.env.FIRECRAWL_MCP_LIST_OUTPUT;
  if (setting === undefined) delete process.env.FIRECRAWL_MCP_LIST_OUTPUT;
  else process.env.FIRECRAWL_MCP_LIST_OUTPUT = setting;
  t.after(() => {
    if (before === undefined) delete process.env.FIRECRAWL_MCP_LIST_OUTPUT;
    else process.env.FIRECRAWL_MCP_LIST_OUTPUT = before;
  });
  const api = await startApi(t, data);
  const port = await getFreePort();
  const instance = createFirecrawlMcpServer({ transport: 'httpStream', apiUrl: api.url, unstable_hooks: { authenticate: async () => ({ authType: 'api-key', firecrawlApiKey: 'fc-test' }) } });
  await instance.start({ transportType: 'httpStream', httpStream: { port, host: '127.0.0.1', endpoint: '/mcp', stateless: true } });
  t.after(() => instance.stop());
  const client = new Client({ name: 'list-output-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:' + port + '/mcp')));
  t.after(() => client.close());
  // Listing first makes the client check every result against the listed output schema.
  const listed = (await client.listTools()).tools;
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    return result;
  };
  return { api, listed, call, client };
}

// RFC 4180 reader, to check the CSV the tools write.
function readCsv(text) {
  const records = [];
  let record = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') (field += '"'), i++;
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') record.push(field), (field = '');
    else if (c === '\n') record.push(field), records.push(record), (record = []), (field = '');
    else field += c;
  }
  return records;
}

const expectedCells = (list) => {
  const columns = [...new Set(list.flatMap((row) => Object.keys(row)))];
  return [columns, ...list.map((row) => columns.map((key) => (row[key] === undefined ? '' : typeof row[key] === 'object' ? JSON.stringify(row[key]) : String(row[key]))))];
};

test('unset, the list tools do not offer output and answer in JSON as before', async (t) => {
  const { listed, call, api } = await connect(t, undefined, JOBS);
  for (const name of ['jobs_search', 'people_company_search']) {
    const tool = listed.find((entry) => entry.name === name);
    assert.ok(!('output' in tool.inputSchema.properties), name);
    assert.ok(!('columns' in tool.outputSchema.properties), name);
  }
  const result = await call('jobs_search', { query: 'data engineer' });
  assert.deepEqual(result.content, [{ type: 'text', text: JSON.stringify(JOBS) }]);
  assert.deepEqual(result.structuredContent, JOBS);
  assert.ok(!('output' in api.calls[0].options));
});

test('set to json, output is offered and the default answer is unchanged', async (t) => {
  const { listed, call } = await connect(t, 'json', JOBS);
  for (const name of ['jobs_search', 'people_company_search']) {
    const tool = listed.find((entry) => entry.name === name);
    assert.deepEqual(tool.inputSchema.properties.output.enum, ['json', 'csv', 'file'], name);
    assert.match(tool.inputSchema.properties.output.description, /default "json"/);
  }
  const result = await call('jobs_search', { query: 'data engineer' });
  assert.deepEqual(result.content, [{ type: 'text', text: JSON.stringify(JOBS) }]);
  assert.deepEqual(result.structuredContent, JOBS);
});

test('wherever a CSV answer can be served, the list tools declare no output schema', async (t) => {
  for (const setting of ['json', 'csv', 'file', 'csv-only']) {
    const { listed } = await connect(t, setting, JOBS);
    for (const name of ['jobs_search', 'people_company_search'])
      assert.equal(listed.find((entry) => entry.name === name).outputSchema, undefined, setting + ' ' + name);
  }
});

test('output csv puts the other fields above a CSV of every row, with no structured content', async (t) => {
  const { call, api } = await connect(t, 'json', JOBS);
  const result = await call('jobs_search', { query: 'data engineer', limit: 25, output: 'csv' });
  assert.ok(!('output' in api.calls[0].options), 'output is not sent to the API');
  assert.equal(result.content.length, 1);
  const [head, csv] = result.content[0].text.split('\n\n');
  assert.equal(head, ['mode: market', 'count: 25', 'next_cursor: c2', 'providers: ' + JSON.stringify(JOBS.providers), 'credits: 5', 'notes: ["Rows come from job sites."]'].join('\n'));
  assert.deepEqual(readCsv(csv), expectedCells(rows));
  assert.deepEqual(readCsv(csv)[0], ['status', 'title', 'company', 'location', 'remote', 'url', 'salary']);
  assert.equal(result.structuredContent, undefined);
});

test('output file attaches the whole table as text/csv and summarizes it', async (t) => {
  const { call } = await connect(t, 'json', PEOPLE);
  const result = await call('people_company_search', { entity: 'person', filters: { titles: ['CFO'] }, output: 'file' });
  assert.deepEqual(result.content.map((part) => part.type), ['text', 'resource']);
  const { resource } = result.content[1];
  assert.equal(resource.mimeType, 'text/csv');
  assert.match(resource.uri, /^firecrawl:\/\/results\/people_company_search-[0-9a-f]{8}\.csv\?rows=2$/);
  assert.equal(resource.blob, undefined);
  assert.deepEqual(readCsv(resource.text), expectedCells(PEOPLE.results));
  const filename = resource.uri.split('/').at(-1).split('?')[0];
  const text = result.content[0].text;
  assert.match(text, /2 rows, columns: name, title, company_domain, headcount, source, extra\./);
  assert.ok(text.includes('Grace Hopper,CTO,,,leadsforge,"{""tags"":[""a"",""b""]}"'));
  assert.ok(text.endsWith('The full table, all 2 rows, is in the attached file ' + filename + '.'));
  assert.deepEqual(result.structuredContent.columns, ['name', 'title', 'company_domain', 'headcount', 'source', 'extra']);
  assert.equal(result.structuredContent.count, 2);
});

test('file keeps only the first three rows in the text and structured content', async (t) => {
  const { call } = await connect(t, 'file', JOBS);
  const result = await call('jobs_search', { query: 'data engineer' });
  assert.equal(result.content[1].resource.mimeType, 'text/csv');
  assert.equal(readCsv(result.content[1].resource.text).length, 26);
  assert.deepEqual(result.structuredContent.results, rows.slice(0, 3));
  assert.match(result.content[0].text, /25 rows, columns: .*\nFirst 3 rows:\n/);
  assert.ok(!result.content[0].text.includes('Data engineer 3'));
});

test('the default follows the setting, and output json still returns the JSON answer', async (t) => {
  const { listed, call } = await connect(t, 'csv', JOBS);
  assert.match(listed.find((tool) => tool.name === 'jobs_search').inputSchema.properties.output.description, /default "csv"/);
  assert.equal(readCsv((await call('jobs_search', { query: 'data engineer' })).content[0].text.split('\n\n')[1]).length, 26);
  assert.deepEqual((await call('jobs_search', { query: 'data engineer', output: 'json' })).content, [{ type: 'text', text: JSON.stringify(JOBS) }]);
});

test('an answer without a flat results list comes back as JSON in every shape', async (t) => {
  const grouped = { mode: 'market', results: [], count: 1, employers: [{ company: 'Acme', count: 1, postings: [rows[0]] }], credits: 1 };
  const { call } = await connect(t, 'file', grouped);
  const result = await call('jobs_search', { query: 'data engineer', group_by: 'employer' });
  assert.deepEqual(result.content, [{ type: 'text', text: JSON.stringify(grouped) }]);
});

test('an unknown setting leaves the tools as they are', async (t) => {
  const { listed } = await connect(t, 'xml', JOBS);
  assert.ok(!('output' in listed.find((tool) => tool.name === 'jobs_search').inputSchema.properties));
});
for (const [setting, shape] of [['csv-only', 'csv'], ['file-only', 'file']]) {
  test(`set to ${setting}, every list result is ${shape} and output is neither offered nor accepted`, async (t) => {
    const { listed, call, client, api } = await connect(t, setting, JOBS);
    for (const name of ['jobs_search', 'people_company_search']) {
      const tool = listed.find((entry) => entry.name === name);
      assert.ok(!('output' in tool.inputSchema.properties), name);
      assert.doesNotMatch(tool.description, /\boutput\b/, name);
      if (shape === 'file') assert.ok('columns' in tool.outputSchema.properties, name);
      else assert.equal(tool.outputSchema, undefined, name);
    }
    const result = await call('jobs_search', { query: 'data engineer', limit: 25 });
    if (shape === 'csv') {
      assert.equal(result.content.length, 1);
      assert.deepEqual(readCsv(result.content[0].text.split('\n\n')[1]), expectedCells(rows));
      assert.equal(result.structuredContent, undefined);
    } else {
      assert.deepEqual(result.content.map((part) => part.type), ['text', 'resource']);
      assert.equal(result.content[1].resource.mimeType, 'text/csv');
      assert.deepEqual(readCsv(result.content[1].resource.text), expectedCells(rows));
    }
    const calls = api.calls.length;
    const refused = await client.callTool({ name: 'jobs_search', arguments: { query: 'data engineer', output: 'json' } });
    assert.equal(refused.isError, true);
    assert.equal(api.calls.length, calls, 'a refused call reaches no API');
  });
}

test('a read of an attached file says its contents were embedded, with the not-found error', async (t) => {
  const before = process.env.FIRECRAWL_MCP_LIST_OUTPUT;
  process.env.FIRECRAWL_MCP_LIST_OUTPUT = 'file-only';
  t.after(() => {
    if (before === undefined) delete process.env.FIRECRAWL_MCP_LIST_OUTPUT;
    else process.env.FIRECRAWL_MCP_LIST_OUTPUT = before;
  });
  const api = await startApi(t, JOBS);
  const port = await getFreePort();
  const instance = createFirecrawlMcpServer({
    transport: 'httpStream',
    apiUrl: api.url,
    unstable_hooks: {
      authenticate: async () => ({ authType: 'api-key', firecrawlApiKey: 'fc-test' }),
      registerResources: (registrar) => registrar.addResource({ uri: 'ui://test/view.html', name: 'View', mimeType: 'text/html', load: async () => ({ text: '<html></html>' }) }),
    },
  });
  await instance.start({ transportType: 'httpStream', httpStream: { port, host: '127.0.0.1', endpoint: '/mcp', stateless: true } });
  t.after(() => instance.stop());
  const client = new Client({ name: 'list-output-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:' + port + '/mcp')));
  t.after(() => client.close());
  const { uri } = (await client.callTool({ name: 'jobs_search', arguments: { query: 'data engineer' } })).content[1].resource;
  await assert.rejects(client.readResource({ uri }), (error) => {
    assert.equal(error.code, -32602);
    assert.match(error.message, /This file is not stored on the server; its full contents \(25 rows\) were embedded in the tool result that named it\.$/);
    return true;
  });
  await assert.rejects(client.readResource({ uri: 'ui://test/other.html' }), (error) => error.code === -32602 && /Resource not found: 'ui:\/\/test\/other\.html'/.test(error.message));
});
