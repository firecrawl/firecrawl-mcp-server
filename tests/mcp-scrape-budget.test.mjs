// A firecrawl_scrape result stays under 900,000 bytes on the wire for every
// client. The Python MCP SDK refuses a Server-Sent Event over 1 MiB by
// default, and a page result used to carry its markdown twice (text block and
// structuredContent), so a ~617 KB 10-K (D-Wave's, on sec.gov) failed there.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import test from 'node:test';
import { createFirecrawlMcpServer } from '../dist/server.js';
import { getFreePort, spawnServer, startStdio, stopChild, waitForHealth } from './helpers/exchange-mcp.mjs';

const BUDGET = 900_000;
const PYTHON_SDK_SSE_LIMIT = 1_048_576;
const URL_10K = 'https://www.sec.gov/Archives/edgar/data/1907982/000190798225000060/qbts-20241231.htm';

// Markdown shaped like a 10-K: tables, quotes, curly quotes and dashes, so JSON
// escaping (twice, in the text block) inflates it as the real page does.
function tenK(bytes) {
  const rows = [
    '| Fiscal year | 2024 | 2023 |\n| --- | --- | --- |\n| Revenue | $8,827 | $8,758 |\n',
    'D-Wave’s “quantum annealing” systems — see Note 3, “Revenue Recognition.”\n\n',
    '## Item 1A. Risk Factors\n\nWe have a history of losses and may not achieve profitability. "Adiabatic" \\ backslash.\n\n',
  ];
  let out = '# Form 10-K\n\n';
  for (let i = 0; Buffer.byteLength(out) < bytes; i++) out += rows[i % rows.length];
  return out;
}

async function startApi(t, scrapeData) {
  let current = scrapeData;
  const server = createServer(async (req, res) => {
    for await (const chunk of req) void chunk;
    if (req.method === 'POST' && req.url === '/v2/scrape') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ success: true, data: current }));
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ success: false, error: `Unhandled ${req.method} ${req.url}` }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { url: `http://127.0.0.1:${server.address().port}`, set: (data) => (current = data) };
}

// One tools/call over HTTP; returns the result and the bytes of the SSE event that carried it.
async function wireCall(port, endpoint, args, headers = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${endpoint}`, {
    body: JSON.stringify({ id: 1, jsonrpc: '2.0', method: 'tools/call', params: { name: 'firecrawl_scrape', arguments: args } }),
    headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', ...headers },
    method: 'POST',
    signal: AbortSignal.timeout(30_000),
  });
  assert.equal(response.status, 200);
  const body = await response.text();
  const events = body.split(/\r?\n\r?\n/).filter((event) => event.includes('data:'));
  assert.equal(events.length, 1, 'one SSE event');
  const data = events[0].split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
  const message = JSON.parse(data);
  assert.equal(message.error, undefined, JSON.stringify(message.error));
  assert.notEqual(message.result.isError, true, JSON.stringify(message.result).slice(0, 2000));
  return { result: message.result, eventBytes: Buffer.byteLength(data) };
}

async function startSurfaces(t, api) {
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

  const keylessPort = await getFreePort();
  const keyless = createFirecrawlMcpServer({
    transport: 'httpStream',
    apiUrl: api.url,
    safeMode: true,
    unstable_hooks: { authenticate: async () => ({ authType: 'keyless' }) },
  });
  await keyless.start({
    transportType: 'httpStream',
    httpStream: { port: keylessPort, host: '127.0.0.1', endpoint: '/mcp', stateless: true },
  });
  t.after(() => keyless.stop());

  const headers = { 'x-api-key': 'fc-hosted-test' };
  return [
    ['hosted', (args) => wireCall(port, '/v2/mcp', args, headers)],
    ['hosted search surface', (args) => wireCall(searchPort, '/v2/mcp-search', args, headers)],
    ['keyless', (args) => wireCall(keylessPort, '/mcp', args)],
  ];
}

test('a small page result is unchanged: the same JSON in the text block and structuredContent', async (t) => {
  const page = { markdown: '# Small page\n\nHello "world".', metadata: { url: 'https://example.com/', statusCode: 200 } };
  const api = await startApi(t, page);
  for (const [surface, call] of await startSurfaces(t, api)) {
    const { result } = await call({ url: 'https://example.com/' });
    assert.equal(result.content.length, 1, surface);
    assert.equal(result.content[0].text, JSON.stringify(page, null, 2), surface);
    assert.deepEqual(result.structuredContent, page, surface);
  }
});

test('the D-Wave 10-K size case fits under 1 MiB with the whole page, sent once', async (t) => {
  const markdown = tenK(617_000);
  const page = { markdown, metadata: { url: URL_10K, sourceURL: URL_10K, statusCode: 200, title: 'qbts-20241231' } };
  // Before: the same page sent twice is over the Python SDK's event limit.
  assert.ok(Buffer.byteLength(JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(page, null, 2) }], structuredContent: page })) > PYTHON_SDK_SSE_LIMIT);
  const api = await startApi(t, page);
  for (const [surface, call] of await startSurfaces(t, api)) {
    const { result, eventBytes } = await call({ url: URL_10K });
    assert.ok(eventBytes < BUDGET + 1_000, `${surface}: event ${eventBytes} bytes`);
    assert.ok(eventBytes < PYTHON_SDK_SSE_LIMIT, surface);
    assert.equal(result.structuredContent.markdown, markdown, `${surface}: whole page in structuredContent`);
    assert.deepEqual(result.structuredContent.metadata, page.metadata, surface);
    assert.match(result.structuredContent.warning, /sent once, in this result's structuredContent/, surface);
    const text = JSON.parse(result.content[0].text);
    assert.equal(text.markdown, `[${markdown.length} characters, in structuredContent.markdown]`, surface);
    assert.deepEqual(text.metadata, page.metadata, `${surface}: metadata stays in the text block`);
    assert.equal(text.warning, result.structuredContent.warning, surface);
  }
});

test('a page too large to send once is cut to fit, marked, and says how to read the rest', async (t) => {
  const markdown = tenK(2_500_000);
  const html = `<html><body>${'<p>row</p>'.repeat(60_000)}</body></html>`;
  const page = { markdown, html, links: Array.from({ length: 5_000 }, (_, i) => `https://www.sec.gov/a/${i}`), metadata: { url: URL_10K, statusCode: 200 }, warning: 'API warning.' };
  const api = await startApi(t, page);
  for (const [surface, call] of await startSurfaces(t, api)) {
    const { result, eventBytes } = await call({ url: URL_10K, formats: ['markdown', 'html', 'links'] });
    assert.ok(eventBytes < BUDGET + 1_000, `${surface}: event ${eventBytes} bytes`);
    const { structuredContent: sc } = result;
    const shown = sc.markdown.slice(0, sc.markdown.indexOf('\n\n[Truncated: '));
    assert.ok(shown.length > 100_000, `${surface}: keeps as much markdown as fits (${shown.length})`);
    assert.equal(markdown.startsWith(shown), true, surface);
    assert.match(sc.markdown, new RegExp(`\\[Truncated: ${shown.length} of ${markdown.length} characters of ${URL_10K.replace(/[.?/]/g, '\\$&')} shown\\.`), surface);
    // One shared length: a field shorter than it (the links here) is kept whole.
    assert.deepEqual(sc.links, page.links, surface);
    assert.ok(sc.html.startsWith(html.slice(0, 1_000)) && sc.html.length < html.length, surface);
    assert.match(sc.warning, /^API warning\. /, `${surface}: keeps the API's warning`);
    assert.match(sc.warning, /markdown, html were cut to fit/, surface);
    assert.match(sc.warning, /includeTags/, surface);
    assert.equal(JSON.parse(result.content[0].text).warning, sc.warning, surface);
  }
});

test('an unparsed file in rawHtml is left out, not cut, when it is too large to send once', async (t) => {
  const rawHtml = Buffer.concat([Buffer.from('%PDF-1.4\n'), randomBytes(1024 * 1024)]).toString('base64');
  const api = await startApi(t, { rawHtml, metadata: { url: 'https://example.com/paper.pdf' } });
  for (const [surface, call] of await startSurfaces(t, api)) {
    const { result, eventBytes } = await call({ url: 'https://example.com/paper.pdf', formats: ['rawHtml'], parsers: [] });
    assert.ok(eventBytes < BUDGET, surface);
    assert.equal(result.structuredContent.rawHtml, null, surface);
    assert.match(result.structuredContent.warning, /formats \["file"\]/, surface);
  }
});

test('stdio applies the same budget', async (t) => {
  const markdown = tenK(617_000);
  const api = await startApi(t, { markdown, metadata: { url: URL_10K } });
  const { client } = await startStdio(t, { CLOUD_SERVICE: 'false', FIRECRAWL_API_KEY: 'fc-local-test', FIRECRAWL_API_URL: api.url });
  const result = await client.request('tools/call', { name: 'firecrawl_scrape', arguments: { url: URL_10K } });
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= BUDGET);
  assert.equal(result.structuredContent.markdown, markdown);
});

test('a large field that cannot be cut is left out on its own; the page content stays whole', async (t) => {
  const markdown = tenK(10_000);
  const api = await startApi(t, { markdown, network: [{ url: 'https://api.example.com/x', body: 'x'.repeat(1_000_000) }], metadata: { url: URL_10K } });
  for (const [surface, call] of await startSurfaces(t, api)) {
    const { result, eventBytes } = await call({ url: URL_10K, formats: ['markdown', 'network'], networkOptions: { urls: ['https://api.example.com/*'] } });
    assert.ok(eventBytes < BUDGET + 1_000, surface);
    assert.equal(result.structuredContent.markdown, markdown, `${surface}: markdown kept whole`);
    assert.equal(result.structuredContent.network, null, surface);
    assert.match(result.structuredContent.warning, /network was too large to send and left out \(null\)/, surface);
  }
});

test('a list too large to send is cut to its first items', async (t) => {
  const links = Array.from({ length: 40_000 }, (_, i) => `https://www.sec.gov/Archives/edgar/data/1907982/${i}.htm`);
  const api = await startApi(t, { links, metadata: { url: URL_10K } });
  for (const [surface, call] of await startSurfaces(t, api)) {
    const { result, eventBytes } = await call({ url: URL_10K, formats: ['links'] });
    assert.ok(eventBytes < BUDGET + 1_000, surface);
    const kept = result.structuredContent.links;
    assert.ok(kept.length > 10_000 && kept.length < links.length, `${surface}: ${kept.length}`);
    assert.deepEqual(kept, links.slice(0, kept.length), surface);
    assert.match(result.structuredContent.warning, /links was cut to fit/, surface);
  }
});

test('an oversized API warning or many fields still fit the budget', async (t) => {
  const many = Object.fromEntries(Array.from({ length: 2_000 }, (_, i) => [`k${i}`, 'v'.repeat(900)]));
  for (const page of [
    { markdown: 'x', warning: 'w'.repeat(1_200_000), metadata: { url: URL_10K } },
    { markdown: tenK(50_000), ...many, metadata: { url: URL_10K } },
  ]) {
    const api = await startApi(t, page);
    for (const [surface, call] of await startSurfaces(t, api)) {
      const { result, eventBytes } = await call({ url: URL_10K });
      assert.ok(eventBytes < BUDGET + 1_000, `${surface}: ${eventBytes}`);
      assert.equal(typeof result.structuredContent.warning, 'string', surface);
    }
  }
});
