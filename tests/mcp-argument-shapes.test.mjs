import assert from 'node:assert/strict';
import test from 'node:test';
import { startFakeExchangeApi } from './helpers/exchange-api.mjs';
import {
  getFreePort,
  parseSseJson,
  spawnServer,
  stopChild,
  waitForHealth,
} from './helpers/exchange-mcp.mjs';

const headers = { 'x-api-key': 'fc-hosted-test' };

async function startHosted(t) {
  const api = await startFakeExchangeApi();
  t.after(() => api.close());
  const port = await getFreePort();
  const searchPort = await getFreePort();
  const child = spawnServer({
    CLOUD_SERVICE: 'true',
    HTTP_STREAMABLE_SERVER: 'true',
    FASTMCP_ENDPOINT: '/v2/mcp',
    FIRECRAWL_API_KEY: '',
    FIRECRAWL_OAUTH_TOKEN: '',
    FIRECRAWL_API_URL: api.url,
    PORT: String(port),
    FIRECRAWL_MCP_SEARCH_PORT: String(searchPort),
  });
  t.after(() => stopChild(child));
  await waitForHealth(port, child);
  await waitForHealth(searchPort, child);
  return {
    api,
    full: (name, args) => callTool(port, '/v2/mcp', name, args),
    search: (name, args) => callTool(searchPort, '/v2/mcp-search', name, args),
  };
}

let nextId = 1;
async function callTool(port, endpoint, name, args) {
  const response = await fetch(`http://127.0.0.1:${port}${endpoint}`, {
    body: JSON.stringify({
      id: nextId++,
      jsonrpc: '2.0',
      method: 'tools/call',
      params: { name, arguments: args },
    }),
    headers: {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      ...headers,
    },
    method: 'POST',
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(response.status, 200);
  return parseSseJson(await response.text());
}

function assertAccepted(message, label) {
  assert.equal(message.error, undefined, `${label}: ${JSON.stringify(message.error)}`);
  assert.notEqual(message.result.isError, true, `${label}: ${JSON.stringify(message.result)}`);
}

function rejectionText(message) {
  return message.error
    ? message.error.message
    : message.result.isError
      ? message.result.content.map((part) => part.text).join(' ')
      : '';
}

function lastBody(api, path) {
  return api.requests.filter((request) => request.url === path).at(-1)?.body;
}

test('optional parameters sent as null are treated as absent', async (t) => {
  const { api, full, search } = await startHosted(t);

  for (const [label, call] of [['full', full], ['search surface', search]]) {
    const scraped = await call('firecrawl_scrape', {
      url: 'https://example.com',
      formats: ['markdown'],
      onlyMainContent: null,
      maxAge: null,
      waitFor: null,
    });
    assertAccepted(scraped, `${label} scrape`);
    const body = lastBody(api, '/v2/scrape');
    assert.equal('onlyMainContent' in body, false, label);
    assert.equal('maxAge' in body, false, label);
    assert.equal('waitFor' in body, false, label);

    const searched = await call('firecrawl_search', {
      query: 'firecrawl docs',
      limit: 5,
      tbs: null,
      location: null,
      categories: null,
      includeDomains: null,
      excludeDomains: null,
    });
    assertAccepted(searched, `${label} search`);
    const searchBody = lastBody(api, '/v2/search');
    for (const key of ['tbs', 'location', 'categories', 'includeDomains', 'excludeDomains']) {
      assert.equal(key in searchBody, false, `${label}: ${key}`);
    }
  }

  assertAccepted(
    await full('firecrawl_search', {
      query: 'firecrawl docs',
      scrapeOptions: null,
    }),
    'full search scrapeOptions null'
  );
  assert.equal('scrapeOptions' in lastBody(api, '/v2/search'), false);

  assertAccepted(
    await full('firecrawl_search', {
      query: 'firecrawl docs',
      scrapeOptions: { formats: ['markdown'], onlyMainContent: null },
    }),
    'nested null option'
  );
  assert.deepEqual(lastBody(api, '/v2/search').scrapeOptions, { formats: ['markdown'] });

  const missingUrl = await full('firecrawl_scrape', { url: null });
  assert.match(rejectionText(missingUrl), /url/, 'a required field sent as null is still refused');
});

test('numeric strings become numbers within the same bounds', async (t) => {
  const { api, full, search } = await startHosted(t);

  for (const [label, call] of [['full', full], ['search surface', search]]) {
    assertAccepted(await call('firecrawl_search', { query: 'firecrawl docs', limit: '5' }), label);
    assert.equal(lastBody(api, '/v2/search').limit, 5, label);

    const before = api.requests.length;
    for (const limit of ['500', '0', '2.5', 'five', '']) {
      const refused = await call('firecrawl_search', { query: 'firecrawl docs', limit });
      assert.notEqual(rejectionText(refused), '', `${label}: limit ${JSON.stringify(limit)} is refused`);
    }
    assert.equal(api.requests.length, before, `${label}: refused limits never reach the API`);
  }

  assertAccepted(
    await full('firecrawl_scrape', { url: 'https://example.com', waitFor: '1000', maxAge: '0' }),
    'scrape numbers'
  );
  const body = lastBody(api, '/v2/scrape');
  assert.equal(body.waitFor, 1000);
  assert.equal(body.maxAge, 0);
});

test('boolean strings become booleans while non-boolean strings are refused', async (t) => {
  const { api, full } = await startHosted(t);
  assertAccepted(
    await full('firecrawl_scrape', { url: 'https://example.com', onlyMainContent: 'false' }),
    'scrape boolean string'
  );
  assert.equal(lastBody(api, '/v2/scrape').onlyMainContent, false);

  const before = api.requests.length;
  for (const value of ['yes', '1', '']) {
    const refused = await full('firecrawl_scrape', { url: 'https://example.com', onlyMainContent: value });
    assert.notEqual(rejectionText(refused), '', `onlyMainContent ${JSON.stringify(value)} is refused`);
  }
  assert.equal(api.requests.length, before, 'refused booleans never reach the API');
});

test('format and parser objects the API accepts are read as the tool form', async (t) => {
  const { api, full, search } = await startHosted(t);

  for (const [label, call] of [['full', full], ['search surface', search]]) {
    assertAccepted(
      await call('firecrawl_scrape', { url: 'https://example.com', formats: [{ type: 'markdown' }] }),
      label
    );
    assert.deepEqual(lastBody(api, '/v2/scrape').formats, ['markdown'], label);
  }

  const schema = { type: 'object', properties: { title: { type: 'string' } } };
  assertAccepted(
    await full('firecrawl_scrape', {
      url: 'https://example.com',
      formats: [{ type: 'json', prompt: 'The title', schema }, { type: 'screenshot', fullPage: true }],
      parsers: [{ type: 'pdf', maxPages: 2 }],
    }),
    'format options'
  );
  const body = lastBody(api, '/v2/scrape');
  assert.deepEqual(body.formats, [
    { type: 'json', prompt: 'The title', schema },
    { type: 'screenshot', fullPage: true },
  ]);
  assert.deepEqual(body.parsers, [{ type: 'pdf', maxPages: 2 }]);

  assertAccepted(
    await full('firecrawl_search', {
      query: 'firecrawl docs',
      scrapeOptions: { formats: [{ type: 'markdown' }] },
    }),
    'search scrapeOptions formats'
  );
  assert.deepEqual(lastBody(api, '/v2/search').scrapeOptions.formats, ['markdown']);

  for (const type of ['file', 'pdf']) {
    const fileResult = await full('firecrawl_scrape', { url: 'https://example.com', formats: [{ type }] });
    assertAccepted(fileResult, `${type} format object`);
    assert.equal(fileResult.result.content.find((part) => part.type === 'resource')?.resource.mimeType, 'application/pdf');
    assert.deepEqual(lastBody(api, '/v2/scrape').formats, ['rawBase64'], `${type} format object`);
    assert.equal('parsers' in lastBody(api, '/v2/scrape'), false, `${type} format object`);
  }

  // Stringified JSON arrays of format/parser objects are parsed before lifting.
  assertAccepted(
    await full('firecrawl_scrape', {
      url: 'https://example.com',
      formats: JSON.stringify([
        { type: 'network', urls: ['https://api.example.com/*'] },
        { type: 'parse', rules: { title: 'h1' } },
      ]),
      parsers: JSON.stringify([{ type: 'pdf', maxPages: 3 }]),
    }),
    'stringified format and parser objects'
  );
  const stringifiedBody = lastBody(api, '/v2/scrape');
  assert.deepEqual(stringifiedBody.formats, [
    { type: 'network', urls: ['https://api.example.com/*'] },
    { type: 'parse', rules: { title: 'h1' } },
  ]);
  assert.deepEqual(stringifiedBody.parsers, [{ type: 'pdf', maxPages: 3 }]);

  const before = api.requests.length;
  for (const formats of [
    [{ type: 'markdown', extra: true }],
    [{ type: 'json', schema }, { type: 'json', prompt: 'twice' }],
    [{ type: 'json', schema, strict: true }],
    [{ type: 'pdf', maxPages: 2 }],
  ]) {
    const refused = await full('firecrawl_scrape', { url: 'https://example.com', formats });
    assert.notEqual(rejectionText(refused), '', `${JSON.stringify(formats)} is refused`);
  }
  assert.equal(api.requests.length, before);
});

test('search refuses category combinations the API refuses, before calling it', async (t) => {
  const { api, full, search } = await startHosted(t);

  for (const [label, call] of [['full', full], ['search surface', search]]) {
    const before = api.requests.length;
    for (const categories of [['developer', 'research'], ['gov', 'pdf']]) {
      const refused = await call('firecrawl_search', { query: 'firecrawl docs', categories });
      assert.match(rejectionText(refused), /cannot be combined with other categories/, `${label}: ${categories}`);
    }
    assert.equal(api.requests.length, before, label);

    assertAccepted(await call('firecrawl_search', { query: 'firecrawl docs', categories: ['research', 'pdf'] }), label);
    assert.deepEqual(lastBody(api, '/v2/search').categories, ['research', 'pdf'], label);
    assertAccepted(await call('firecrawl_search', { query: 'firecrawl docs', categories: ['developer'] }), label);
  }
});

test('domain filters read a URL naming only a host as that host', async (t) => {
  const { api, full, search } = await startHosted(t);

  for (const [label, call] of [['full', full], ['search surface', search]]) {
    assertAccepted(
      await call('firecrawl_search', {
        query: 'firecrawl docs',
        includeDomains: ['https://docs.firecrawl.dev/', 'HTTP://Example.com'],
      }),
      label
    );
    assert.deepEqual(lastBody(api, '/v2/search').includeDomains, ['docs.firecrawl.dev', 'example.com'], label);

    assertAccepted(
      await call('firecrawl_search', { query: 'firecrawl docs', excludeDomains: ['https://reddit.com/'] }),
      label
    );
    assert.deepEqual(lastBody(api, '/v2/search').excludeDomains, ['reddit.com'], label);

    const before = api.requests.length;
    for (const domain of [
      'https://docs.firecrawl.dev/guides',
      'https://docs.firecrawl.dev/?q=1',
      'https://docs.firecrawl.dev/#section',
      'https://docs.firecrawl.dev:8443/',
      'https://docs.firecrawl.dev:443/',
      'https://docs.firecrawl.dev/./',
      'https://docs.firecrawl.dev?',
      'https://user@docs.firecrawl.dev/',
      'https://@docs.firecrawl.dev/',
      'https://999.999.999.999/',
      'https://0x7f.1/',
      'ftp://docs.firecrawl.dev/',
      'docs.firecrawl.dev/guides',
    ]) {
      const refused = await call('firecrawl_search', { query: 'firecrawl docs', includeDomains: [domain] });
      assert.match(rejectionText(refused), /valid hostname without protocol or path/, `${label}: ${domain}`);
    }
    assert.equal(api.requests.length, before, label);
  }
});

test('scheme-less URLs are read as https URLs', async (t) => {
  const { api, full } = await startHosted(t);
  const calls = [
    ['firecrawl_scrape', { url: 'example.com/page' }],
    ['firecrawl_map', { url: 'example.com/page' }],
    ['firecrawl_crawl', { url: 'example.com/page', limit: 1 }],
    ['firecrawl_interact', { url: 'example.com/page', prompt: 'read the title' }],
    ['firecrawl_find_tools', { urls: ['example.com/page'] }],
  ];
  for (const [name, args] of calls) {
    const before = api.requests.length;
    const message = await full(name, args);
    assert.doesNotMatch(rejectionText(message), /Invalid|validation/i, name);
    const sent = JSON.stringify(api.requests.slice(before));
    assert.match(decodeURIComponent(sent), /https:\/\/example\.com\/page/, `${name} sends an https URL`);
  }

  for (const url of ['http:example.com/page', 'HTTPS:/example.com/page']) {
    assertAccepted(await full('firecrawl_scrape', { url }), url);
    assert.match(lastBody(api, '/v2/scrape').url, /^https?:\/\/example\.com\/page$/i, url);
  }

  const before = api.requests.length;
  for (const url of ['ftp://example.com/file', '/login', '']) {
    assert.notEqual(rejectionText(await full('firecrawl_scrape', { url })), '', `${url} is refused`);
  }
  assert.equal(api.requests.length, before, 'refused URLs never reach the API');
});


test('a URL whose host the client redacted asks for the URL without a scheme', async (t) => {
  const { api, full } = await startHosted(t);
  const before = api.requests.length;
  for (const [name, args] of [
    ['firecrawl_scrape', { url: 'https://<scrubbed-url-domain>/page' }],
    ['firecrawl_crawl', { url: 'https://<scrubbed-url-domain>', limit: 1 }],
    ['firecrawl_map', { url: 'https://<scrubbed-url-domain>/' }],
  ]) {
    const message = await full(name, args);
    assert.equal(message.result?.isError, true, name);
    assert.match(rejectionText(message), /without "https:\/\/"/, name);
  }
  assert.equal(api.requests.length, before, 'redacted URLs never reach the API');
});

test('feedback tools keep their own URL validation for a redacted host', async (t) => {
  const { api, full } = await startHosted(t);
  const before = api.requests.length;
  for (const [name, args, invalid] of [
    [
      'firecrawl_feedback',
      {
        endpoint: 'scrape',
        jobId: '00000000-0000-4000-8000-000000000000',
        rating: 'bad',
        url: 'https://<scrubbed-url-domain>/page',
      },
      /\burl: Invalid URL/,
    ],
    [
      'firecrawl_feedback',
      {
        endpoint: 'alexandria',
        rating: 'bad',
        rationale: 'the page was not found',
        requestedWebsite: { url: 'https://<scrubbed-url-domain>/', requestedFunctionality: 'read prices' },
      },
      /requestedWebsite\.url: Invalid URL/,
    ],
    [
      'firecrawl_search_feedback',
      {
        searchId: '00000000-0000-4000-8000-000000000000',
        rating: 'good',
        valuableSources: [{ url: 'https://<scrubbed-url-domain>/page' }],
      },
      /valuableSources\.0\.url: Invalid URL/,
    ],
  ]) {
    const text = rejectionText(await full(name, args));
    assert.match(text, invalid, name);
    assert.doesNotMatch(text, /without "https:\/\/"/, name);
  }
  assert.equal(api.requests.length, before, 'redacted URLs never reach the API');
});

test('search reads a location object as the place it names', async (t) => {
  const { api, full, search } = await startHosted(t);

  for (const [label, call] of [['full', full], ['search surface', search]]) {
    for (const [location, sent] of [
      ['Berlin,Germany', 'Berlin,Germany'],
      [{ country: 'DE', languages: ['de'] }, 'Germany'],
      [{ country: 'us' }, 'United States'],
      [{ country: 'TR' }, 'Turkey'],
      [{ country: 'TT' }, 'Trinidad and Tobago'],
      [{ country: 'UK' }, 'United Kingdom'],
      [{ country: 'Germany' }, 'Germany'],
      [{ type: 'approximate', city: 'Austin', region: 'Texas', country: 'US' }, 'Austin,Texas,United States'],
    ]) {
      assertAccepted(await call('firecrawl_search', { query: 'firecrawl docs', location }), `${label}: ${JSON.stringify(location)}`);
      assert.equal(lastBody(api, '/v2/search').location, sent, label);
    }

    const before = api.requests.length;
    for (const location of [{}, { languages: ['de'] }, { country: 'ZZ' }, { country: 'EU' }, { country: 'UN' }, { country: 'SU' }, { country: 'XX', city: 'Berlin' }, ['DE'], 49]) {
      const refused = await call('firecrawl_search', { query: 'firecrawl docs', location });
      assert.match(rejectionText(refused), /location/, `${label}: ${JSON.stringify(location)} is refused`);
    }
    assert.equal(api.requests.length, before, label);
  }

  assertAccepted(await full('firecrawl_scrape', { url: 'https://example.com', location: { country: 'DE', languages: ['de'] } }), 'scrape');
  assert.deepEqual(lastBody(api, '/v2/scrape').location, { country: 'DE', languages: ['de'] }, 'scrape keeps the object');
});
