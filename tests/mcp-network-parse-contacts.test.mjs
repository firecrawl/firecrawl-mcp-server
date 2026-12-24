import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import {
  Client,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/server/validators/ajv';
import { createFirecrawlMcpServer } from '../dist/server.js';
import { getFreePort } from './helpers/exchange-mcp.mjs';

async function startRecordingApi(t) {
  const requests = [];
  const sampleDoc = {
    markdown: '# Example',
    links: ['https://example.com/about'],
    linksWithText: [{ url: 'https://example.com/about', text: 'About us' }],
    emails: ['hello@example.com'],
    phoneNumbers: ['+14155550199'],
    parsed: {
      title: 'Example',
      items: [{ name: 'Widget', href: '/widget' }],
    },
    network: [
      {
        url: 'https://api.example.com/v1/items',
        status: 200,
        contentType: 'application/json',
        body: '{"items":[1,2]}',
        encoding: 'utf8',
      },
    ],
    metadata: { scrapeId: 'scrape-123' },
  };

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body;
    try {
      body = raw.length > 0 ? JSON.parse(raw) : undefined;
    } catch {
      body = raw;
    }
    requests.push({ method: req.method, url: req.url, body });

    const json = (payload) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };

    if (req.method === 'POST' && req.url === '/v2/scrape') {
      return json({ success: true, data: sampleDoc });
    }
    if (req.method === 'POST' && req.url === '/v2/scrape/scrape-123/interact') {
      return json({
        success: true,
        result: 'ok',
        stdout: 'ok',
        exitCode: 0,
      });
    }
    if (req.method === 'POST' && req.url === '/v2/search') {
      return json({
        success: true,
        data: {
          web: [
            {
              url: 'https://example.com',
              title: 'Example',
              ...sampleDoc,
            },
          ],
        },
        creditsUsed: 1,
        id: 'search-123',
      });
    }
    if (req.method === 'POST' && req.url === '/v2/crawl') {
      return json({ success: true, id: 'crawl-123' });
    }
    if (req.method === 'GET' && req.url === '/v2/crawl/crawl-123') {
      return json({
        success: true,
        status: 'completed',
        completed: 1,
        total: 1,
        data: [sampleDoc],
        next: null,
      });
    }
    if (req.method === 'POST' && req.url === '/v2/parse/upload-url') {
      return json({
        success: true,
        data: {
          uploadUrl: 'https://uploads.example.com/presigned',
          uploadRef: 'ref-123',
          method: 'PUT',
        },
      });
    }
    if (req.method === 'POST' && req.url === '/v2/parse') {
      return json({ success: true, data: sampleDoc });
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ success: false, error: `Unhandled ${req.method} ${req.url}` }));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    sampleDoc,
    lastBody: (path) => requests.filter((r) => r.url === path).at(-1)?.body,
  };
}

async function connectMcp(t, { apiUrl, fileAccess = 'upload', session = { authType: 'api-key', firecrawlApiKey: 'fc-test-key' } }) {
  const port = await getFreePort();
  const instance = createFirecrawlMcpServer({
    transport: 'httpStream',
    apiUrl,
    fileAccess,
    unstable_hooks: {
      authenticate: async () => session,
    },
  });
  await instance.start({
    transportType: 'httpStream',
    httpStream: { port, host: '127.0.0.1', endpoint: '/mcp', stateless: true },
  });
  t.after(() => instance.stop());

  const client = new Client({ name: 'network-parse-contacts-test', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`))
  );
  t.after(() => client.close());
  return client;
}

test('tool schemas advertise network, parse, emails, phoneNumbers, and linksOptions on the right surfaces', async (t) => {
  const api = await startRecordingApi(t);
  const client = await connectMcp(t, { apiUrl: api.url });
  const { tools } = await client.listTools();
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));

  const scrape = byName.firecrawl_scrape;
  const scrapeFormats = scrape.inputSchema.properties.formats.items.enum;
  for (const fmt of ['emails', 'phoneNumbers', 'parse', 'network', 'links']) {
    assert.ok(scrapeFormats.includes(fmt), `firecrawl_scrape lists ${fmt}`);
  }
  assert.ok(scrape.inputSchema.properties.parseOptions);
  assert.ok(scrape.inputSchema.properties.linksOptions);
  assert.ok(scrape.inputSchema.properties.networkOptions);
  assert.equal(scrape.inputSchema.properties.parseOptions.properties.rules.additionalProperties, true);
  for (const field of ['network', 'parsed', 'emails', 'phoneNumbers', 'linksWithText']) {
    assert.ok(scrape.outputSchema.properties[field], `scrapeOutputSchema declares ${field}`);
  }

  {
    const scrapeOpts = byName.firecrawl_crawl.inputSchema.properties.scrapeOptions;
    const formats = scrapeOpts.properties.formats.items.enum;
    for (const fmt of ['emails', 'phoneNumbers', 'parse', 'network']) {
      assert.ok(formats.includes(fmt), `firecrawl_crawl scrapeOptions lists ${fmt}`);
    }
    assert.ok(scrapeOpts.properties.parseOptions);
    assert.ok(scrapeOpts.properties.linksOptions);
    assert.ok(scrapeOpts.properties.networkOptions);
  }

  {
    // The scrape that opens an interact session only yields a scrapeId, so
    // network capture is not offered there.
    const scrapeOpts = byName.firecrawl_interact.inputSchema.properties.scrapeOptions;
    const formats = scrapeOpts.properties.formats.items.enum;
    for (const fmt of ['emails', 'phoneNumbers', 'parse']) {
      assert.ok(formats.includes(fmt), `firecrawl_interact scrapeOptions lists ${fmt}`);
    }
    assert.equal(formats.includes('network'), false);
    assert.equal('networkOptions' in scrapeOpts.properties, false);
  }

  const searchScrapeOpts = byName.firecrawl_search.inputSchema.properties.scrapeOptions;
  const searchFormats = searchScrapeOpts.properties.formats.items.enum;
  for (const fmt of ['emails', 'phoneNumbers', 'parse', 'links']) {
    assert.ok(searchFormats.includes(fmt), `firecrawl_search scrapeOptions lists ${fmt}`);
  }
  assert.equal(searchFormats.includes('network'), false, 'firecrawl_search must not list network');
  assert.equal('networkOptions' in searchScrapeOpts.properties, false, 'firecrawl_search must not list networkOptions');
  assert.ok(searchScrapeOpts.properties.parseOptions);
  assert.ok(searchScrapeOpts.properties.linksOptions);

  const parseTool = byName.firecrawl_parse;
  const parseFormats = parseTool.inputSchema.properties.formats.items.enum;
  for (const fmt of ['emails', 'phoneNumbers', 'parse', 'links']) {
    assert.ok(parseFormats.includes(fmt), `firecrawl_parse lists ${fmt}`);
  }
  assert.equal(parseFormats.includes('network'), false, 'firecrawl_parse must not list network');
  assert.equal('networkOptions' in parseTool.inputSchema.properties, false, 'firecrawl_parse must not list networkOptions');
  assert.ok(parseTool.inputSchema.properties.parseOptions);
  assert.ok(parseTool.inputSchema.properties.linksOptions);
});

test('firecrawl_scrape translates network, parse, emails, phoneNumbers, and linksOptions and preserves structuredContent keys', async (t) => {
  const api = await startRecordingApi(t);
  const client = await connectMcp(t, { apiUrl: api.url });
  const { tools } = await client.listTools();
  const scrape = tools.find((tool) => tool.name === 'firecrawl_scrape');
  const validator = new AjvJsonSchemaValidator();
  const validateInput = validator.getValidator(scrape.inputSchema);
  const validateOutput = validator.getValidator(scrape.outputSchema);

  const rules = {
    title: 'h1',
    items: {
      selector: '.item',
      type: 'list',
      output: { name: '.name', href: 'a@href' },
    },
  };
  const urls = ['https://api.example.com/*', '*://cdn.example.com/data.json'];

  const fullArgs = {
    url: 'https://example.com',
    formats: ['network', 'parse', 'emails', 'phoneNumbers', 'links'],
    networkOptions: { urls },
    parseOptions: { rules },
    linksOptions: { includeText: true },
  };
  assert.equal(validateInput(fullArgs).valid, true, 'listed inputSchema accepts fullArgs');

  const result = await client.callTool({ name: 'firecrawl_scrape', arguments: fullArgs });
  assert.notEqual(result.isError, true, JSON.stringify(result));
  assert.equal(validateOutput(result.structuredContent).valid, true);
  assert.deepEqual(result.structuredContent.network, api.sampleDoc.network);
  assert.deepEqual(result.structuredContent.parsed, api.sampleDoc.parsed);
  assert.deepEqual(result.structuredContent.emails, api.sampleDoc.emails);
  assert.deepEqual(result.structuredContent.phoneNumbers, api.sampleDoc.phoneNumbers);
  assert.deepEqual(result.structuredContent.linksWithText, api.sampleDoc.linksWithText);
  assert.deepEqual(result.structuredContent.links, api.sampleDoc.links);

  const body = api.lastBody('/v2/scrape');
  assert.deepEqual(body.formats, [
    { type: 'network', urls },
    { type: 'parse', rules },
    'emails',
    'phoneNumbers',
    { type: 'links', includeText: true },
  ]);
  for (const stripped of ['networkOptions', 'parseOptions', 'linksOptions']) {
    assert.equal(stripped in body, false, `${stripped} must be stripped from outbound payload`);
  }

  // JSON-stringified parseOptions, empty linksOptions, includeText: false, and unused sibling options
  for (const [args, expectedFormats] of [
    [
      { url: 'https://example.com', formats: ['parse'], parseOptions: JSON.stringify({ rules: { title: 'h1' } }) },
      [{ type: 'parse', rules: { title: 'h1' } }],
    ],
    [
      {
        url: 'https://example.com',
        formats: ['parse', 'network'],
        parseOptions: {
          rules: {
            title: 'h1',
            link: 'a.cta@href',
            price: { selector: '.price', output: 'text' },
            items: {
              selector: 'li',
              type: 'list',
              output: { name: 'span.name', url: 'a@href', img: { selector: 'img', output: '@src' } },
            },
          },
        },
        networkOptions: { urls: ['https://api.example.com/*', '*://*.example.com:8080/v1/**?q=*', 'https://user@example.com/x'] },
      },
      [
        {
          type: 'parse',
          rules: {
            title: 'h1',
            link: 'a.cta@href',
            price: { selector: '.price', output: 'text' },
            items: {
              selector: 'li',
              type: 'list',
              output: { name: 'span.name', url: 'a@href', img: { selector: 'img', output: '@src' } },
            },
          },
        },
        {
          type: 'network',
          urls: ['https://api.example.com/*', '*://*.example.com:8080/v1/**?q=*', 'https://user@example.com/x'],
        },
      ],
    ],
    [
      { url: 'https://example.com', formats: ['links'], linksOptions: {} },
      ['links'],
    ],
    [
      { url: 'https://example.com', formats: ['links'], linksOptions: { includeText: false } },
      [{ type: 'links', includeText: false }],
    ],
    [
      {
        url: 'https://example.com',
        formats: ['markdown'],
        networkOptions: { urls },
        parseOptions: { rules },
        linksOptions: { includeText: true },
      },
      ['markdown'],
    ],
  ]) {
    const res = await client.callTool({ name: 'firecrawl_scrape', arguments: args });
    assert.notEqual(res.isError, true, JSON.stringify(res));
    const sent = api.lastBody('/v2/scrape');
    assert.deepEqual(sent.formats, expectedFormats);
    for (const stripped of ['networkOptions', 'parseOptions', 'linksOptions']) {
      assert.equal(stripped in sent, false);
    }
  }

  // API-shaped format objects are normalized by tool-arguments.ts
  const apiShaped = await client.callTool({
    name: 'firecrawl_scrape',
    arguments: {
      url: 'https://example.com',
      formats: [
        { type: 'network', urls },
        { type: 'parse', rules },
        { type: 'links', includeText: true },
        { type: 'emails' },
        { type: 'phoneNumbers' },
      ],
    },
  });
  assert.notEqual(apiShaped.isError, true, JSON.stringify(apiShaped));
  assert.deepEqual(api.lastBody('/v2/scrape').formats, [
    { type: 'network', urls },
    { type: 'parse', rules },
    { type: 'links', includeText: true },
    'emails',
    'phoneNumbers',
  ]);
});

test('assertFormatOptions refuses missing or invalid network and parse options with coded UserErrors', async (t) => {
  const api = await startRecordingApi(t);
  const client = await connectMcp(t, { apiUrl: api.url });

  const cases = [
    {
      name: 'firecrawl_scrape',
      args: { url: 'https://example.com', formats: ['network'] },
      match: /formats "network" needs networkOptions\.urls/,
    },
    {
      name: 'firecrawl_scrape',
      args: { url: 'https://example.com', formats: ['network'], networkOptions: { urls: ['api.example.com/*'] } },
      match: /formats "network" needs networkOptions\.urls/,
    },
    {
      name: 'firecrawl_scrape',
      args: { url: 'https://example.com', formats: ['network'], networkOptions: { urls: ['ftp://example.com/*'] } },
      match: /formats "network" needs networkOptions\.urls/,
    },
    {
      name: 'firecrawl_scrape',
      args: { url: 'https://example.com', formats: ['network'], networkOptions: { urls: ['https://example.com/a b'] } },
      match: /formats "network" needs networkOptions\.urls/,
    },
    {
      name: 'firecrawl_scrape',
      args: { url: 'https://example.com', formats: ['network'], networkOptions: { urls: ['https://example.com/\n'] } },
      match: /formats "network" needs networkOptions\.urls/,
    },
    {
      name: 'firecrawl_scrape',
      args: { url: 'https://example.com', formats: ['network'], networkOptions: { urls: ['https://?'] } },
      match: /formats "network" needs networkOptions\.urls/,
    },
    {
      name: 'firecrawl_scrape',
      args: { url: 'https://example.com', formats: ['network'], networkOptions: { urls: ['https:///path'] } },
      match: /formats "network" needs networkOptions\.urls/,
    },
    {
      name: 'firecrawl_scrape',
      args: { url: 'https://example.com', formats: ['network'], networkOptions: { urls: ['https://:80/x'] } },
      match: /formats "network" needs networkOptions\.urls/,
    },
    {
      name: 'firecrawl_scrape',
      args: { url: 'https://example.com', formats: ['network'], networkOptions: { urls: ['*://user@/x'] } },
      match: /formats "network" needs networkOptions\.urls/,
    },
    {
      name: 'firecrawl_scrape',
      args: { url: 'https://example.com', formats: ['parse'], parseOptions: { rules: { title: 42 } } },
      match: /formats "parse" needs parseOptions\.rules/,
    },
    {
      name: 'firecrawl_scrape',
      args: { url: 'https://example.com', formats: ['parse'], parseOptions: { rules: { title: '' } } },
      match: /formats "parse" needs parseOptions\.rules/,
    },
    {
      name: 'firecrawl_scrape',
      args: { url: 'https://example.com', formats: ['parse'], parseOptions: { rules: { title: { selector: 'h1', bogus: true } } } },
      match: /formats "parse" needs parseOptions\.rules/,
    },
    {
      name: 'firecrawl_scrape',
      args: { url: 'https://example.com', formats: ['parse'], parseOptions: { rules: { title: { selector: 7 } } } },
      match: /formats "parse" needs parseOptions\.rules/,
    },
    {
      name: 'firecrawl_scrape',
      args: { url: 'https://example.com', formats: ['parse'], parseOptions: { rules: { title: { selector: 'h1', type: 'many' } } } },
      match: /formats "parse" needs parseOptions\.rules/,
    },
    {
      name: 'firecrawl_scrape',
      args: { url: 'https://example.com', formats: ['parse'], parseOptions: { rules: { title: { selector: 'h1', output: 'markdown' } } } },
      match: /formats "parse" needs parseOptions\.rules/,
    },
    {
      name: 'firecrawl_scrape',
      args: { url: 'https://example.com', formats: ['parse'], parseOptions: { rules: { title: { selector: 'h1', output: 42 } } } },
      match: /formats "parse" needs parseOptions\.rules/,
    },
    {
      name: 'firecrawl_scrape',
      args: { url: 'https://example.com', formats: ['parse'], parseOptions: { rules: { title: 'h1@bad attr' } } },
      match: /formats "parse" needs parseOptions\.rules/,
    },
    {
      name: 'firecrawl_scrape',
      args: { url: 'https://example.com', formats: ['parse'], parseOptions: { rules: { title: ['h1'] } } },
      match: /formats "parse" needs parseOptions\.rules/,
    },
    {
      name: 'firecrawl_scrape',
      args: { url: 'https://example.com', formats: ['parse'], parseOptions: { rules: { title: { selector: 'h1', output: { nested: 7 } } } } },
      match: /formats "parse" needs parseOptions\.rules/,
    },
    {
      name: 'firecrawl_scrape',
      args: {
        url: 'https://example.com',
        formats: ['network', 'network'],
        networkOptions: { urls: ['https://api.example.com/*'] },
      },
      match: /only specify one "network" format/,
    },
    {
      name: 'firecrawl_scrape',
      args: { url: 'https://example.com', formats: ['parse'] },
      match: /formats "parse" needs parseOptions\.rules/,
    },
    {
      name: 'firecrawl_scrape',
      args: { url: 'https://example.com', formats: ['parse'], parseOptions: { rules: {} } },
      match: /formats "parse" needs parseOptions\.rules/,
    },
    {
      name: 'firecrawl_scrape',
      args: { url: 'https://example.com', formats: ['parse'], parseOptions: { rules: { '   ': 'h1' } } },
      match: /formats "parse" needs parseOptions\.rules/,
    },
    {
      name: 'firecrawl_scrape',
      args: {
        url: 'https://example.com',
        formats: ['parse'],
        parseOptions: JSON.stringify({ rules: { constructor: 'h1' } }),
      },
      match: /formats "parse" needs parseOptions\.rules/,
    },
    {
      name: 'firecrawl_scrape',
      args: {
        url: 'https://example.com',
        formats: ['parse', 'parse'],
        parseOptions: { rules: { title: 'h1' } },
      },
      match: /only specify one "parse" format/,
    },
    {
      name: 'firecrawl_crawl',
      args: { url: 'https://example.com', limit: 1, scrapeOptions: { formats: ['network'] } },
      match: /formats "network" needs networkOptions\.urls/,
    },
    {
      name: 'firecrawl_interact',
      args: { url: 'https://example.com', prompt: 'Read title', scrapeOptions: { formats: ['parse'] } },
      match: /formats "parse" needs parseOptions\.rules/,
    },
    {
      name: 'firecrawl_search',
      args: { query: 'example', scrapeOptions: { formats: ['parse'], parseOptions: { rules: {} } } },
      match: /formats "parse" needs parseOptions\.rules/,
    },
    {
      name: 'firecrawl_parse',
      args: { filePath: '/tmp/sample.html', formats: ['parse'] },
      match: /formats "parse" needs parseOptions\.rules/,
    },
  ];

  for (const { name, args, match } of cases) {
    const before = api.requests.length;
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, true, `${name} ${JSON.stringify(args)} should fail`);
    assert.match(result.content[0].text, match, `${name} ${JSON.stringify(args)}`);
    assert.equal(result.structuredContent?.success, false);
    assert.equal(result.structuredContent?.error?.code, 'invalid_request');
    assert.equal(api.requests.length, before, `${name} must fail before hitting API`);
  }
});

test('firecrawl_search rejects network format while forwarding parse, emails, phoneNumbers, and linksOptions', async (t) => {
  const api = await startRecordingApi(t);
  const client = await connectMcp(t, { apiUrl: api.url });

  for (const badScrapeOptions of [
    { formats: ['network'] },
    { formats: ['network'], networkOptions: { urls: ['https://api.example.com/*'] } },
    { formats: [{ type: 'network', urls: ['https://api.example.com/*'] }] },
  ]) {
    const before = api.requests.length;
    await assert.rejects(
      () =>
        client.callTool({
          name: 'firecrawl_search',
          arguments: { query: 'example', scrapeOptions: badScrapeOptions },
        }),
      /parameter validation failed/
    );
    assert.equal(api.requests.length, before);
  }

  const okSearch = await client.callTool({
    name: 'firecrawl_search',
    arguments: {
      query: 'example',
      scrapeOptions: {
        formats: ['emails', 'phoneNumbers', 'parse', 'links'],
        parseOptions: { rules: { title: 'h1' } },
        linksOptions: { includeText: true },
      },
    },
  });
  assert.notEqual(okSearch.isError, true, JSON.stringify(okSearch));
  const searchBody = api.lastBody('/v2/search');
  assert.deepEqual(searchBody.scrapeOptions.formats, [
    'emails',
    'phoneNumbers',
    { type: 'parse', rules: { title: 'h1' } },
    { type: 'links', includeText: true },
  ]);
  assert.equal('parseOptions' in searchBody.scrapeOptions, false);
  assert.equal('linksOptions' in searchBody.scrapeOptions, false);

  const okCrawl = await client.callTool({
    name: 'firecrawl_crawl',
    arguments: {
      url: 'https://example.com',
      limit: 1,
      scrapeOptions: {
        formats: ['network', 'parse', 'emails', 'phoneNumbers', 'links'],
        networkOptions: { urls: ['https://api.example.com/*'] },
        parseOptions: { rules: { title: 'h1' } },
        linksOptions: { includeText: true },
      },
    },
  });
  assert.notEqual(okCrawl.isError, true, JSON.stringify(okCrawl));
  const crawlBody = api.lastBody('/v2/crawl');
  assert.deepEqual(crawlBody.scrapeOptions.formats, [
    { type: 'network', urls: ['https://api.example.com/*'] },
    { type: 'parse', rules: { title: 'h1' } },
    'emails',
    'phoneNumbers',
    { type: 'links', includeText: true },
  ]);

  const okInteract = await client.callTool({
    name: 'firecrawl_interact',
    arguments: {
      url: 'https://example.com',
      prompt: 'Check page',
      scrapeOptions: {
        formats: ['parse'],
        parseOptions: { rules: { title: 'h1' } },
      },
    },
  });
  assert.notEqual(okInteract.isError, true, JSON.stringify(okInteract));
  assert.deepEqual(api.lastBody('/v2/scrape').formats, [
    { type: 'parse', rules: { title: 'h1' } },
  ]);

  const okParse = await client.callTool({
    name: 'firecrawl_parse',
    arguments: {
      uploadRef: 'ref-123',
      formats: ['emails', 'phoneNumbers', 'parse', 'links'],
      parseOptions: { rules: { title: 'h1' } },
      linksOptions: { includeText: true },
    },
  });
  assert.notEqual(okParse.isError, true, JSON.stringify(okParse));
  const parseBody = api.lastBody('/v2/parse');
  assert.deepEqual(parseBody.formats, [
    'emails',
    'phoneNumbers',
    { type: 'parse', rules: { title: 'h1' } },
    { type: 'links', includeText: true },
  ]);
  assert.equal('parseOptions' in parseBody, false);
  assert.equal('linksOptions' in parseBody, false);
});

test('keyless firecrawl_scrape refuses missing networkOptions and parseOptions before calling backend', async (t) => {
  const api = await startRecordingApi(t);
  const client = await connectMcp(t, {
    apiUrl: api.url,
    session: { authType: 'keyless', keylessClientIp: '127.0.0.1' },
  });

  for (const [args, match] of [
    [{ url: 'https://example.com', formats: ['network'] }, /formats "network" needs networkOptions\.urls/],
    [{ url: 'https://example.com', formats: ['parse'] }, /formats "parse" needs parseOptions\.rules/],
  ]) {
    const before = api.requests.length;
    const result = await client.callTool({ name: 'firecrawl_scrape', arguments: args });
    assert.equal(result.isError, true, JSON.stringify(args));
    assert.match(result.content[0].text, match);
    assert.equal(result.structuredContent?.error?.code, 'invalid_request');
    assert.equal(api.requests.length, before);
  }
});
