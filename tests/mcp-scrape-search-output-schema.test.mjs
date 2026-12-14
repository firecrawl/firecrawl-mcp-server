// firecrawl_scrape and firecrawl_search answer with API-shaped payloads, and a client built on the official SDK
// refuses the whole call when structuredContent breaks the outputSchema it listed. Fixtures are real API responses
// (scrape markdown shortened), served by a fake API and checked with the SDK's own validator.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv-provider.js';
import { createFirecrawlMcpServer } from '../dist/server.js';
import { getFreePort } from './helpers/exchange-mcp.mjs';

const fixture = (name) => JSON.parse(readFileSync(new URL('./fixtures/' + name, import.meta.url), 'utf8'));
const SCRAPE = fixture('scrape-docs-firecrawl-dev.json');
const SEARCH = fixture('search-nextjs-16.json');

async function startApi(t, responses) {
  const server = createServer(async (req, res) => {
    for await (const _chunk of req);
    const body = req.url.startsWith('/v2/search') ? responses.search : responses.scrape;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return 'http://127.0.0.1:' + server.address().port;
}

async function connect(t, apiUrl) {
  const port = await getFreePort();
  const instance = createFirecrawlMcpServer({
    transport: 'httpStream',
    apiUrl,
    unstable_hooks: { authenticate: async () => ({ authType: 'api-key', firecrawlApiKey: 'fc-test' }) },
  });
  await instance.start({ transportType: 'httpStream', httpStream: { port, host: '127.0.0.1', endpoint: '/mcp', stateless: true } });
  t.after(() => instance.stop());
  const client = new Client({ name: 'scrape-search-output-schema-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:' + port + '/mcp')));
  t.after(() => client.close());
  const { tools } = await client.listTools();
  return { client, schemaOf: (name) => tools.find((tool) => tool.name === name)?.outputSchema };
}

const CALLS = [
  ['firecrawl_scrape', { url: 'https://docs.firecrawl.dev' }],
  ['firecrawl_search', { query: 'next.js 16 release notes', limit: 2 }],
];

for (const [label, responses] of [
  ['real API payloads', { scrape: SCRAPE, search: SEARCH }],
  [
    'real API payloads with a top-level field no schema names',
    {
      scrape: { ...SCRAPE, data: { ...SCRAPE.data, unannouncedField: { nested: true } } },
      search: { ...SEARCH, unannouncedField: 'x' },
    },
  ],
]) {
  test('scrape and search structuredContent validates against the listed outputSchema: ' + label, async (t) => {
    const { client, schemaOf } = await connect(t, await startApi(t, responses));
    const validator = new AjvJsonSchemaValidator();
    for (const [name, args] of CALLS) {
      const schema = schemaOf(name);
      assert.equal(schema?.additionalProperties, false, name + ' lists a closed outputSchema');
      const result = await client.callTool({ name, arguments: args });
      assert.notEqual(result.isError, true, name + ': ' + JSON.stringify(result.content));
      assert.ok(result.structuredContent, name + ' returns structuredContent');
      const verdict = validator.getValidator(schema)(result.structuredContent);
      assert.ok(verdict.valid, name + ': ' + verdict.errorMessage);
      assert.equal('unannouncedField' in result.structuredContent, false, name + ': an undeclared key is left out');
    }
  });
}
