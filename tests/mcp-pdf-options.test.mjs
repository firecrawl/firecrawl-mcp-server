// pdfOptions reach the API as the pdf parser's options whether or not the
// caller also lists `parsers`, from every tool that takes them.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createFirecrawlMcpServer } from '../dist/server.js';
import {
  getFreePort,
  parseSseJson,
  spawnServer,
  startStdio,
  stopChild,
  waitForHealth,
} from './helpers/exchange-mcp.mjs';

const CAPPED = [{ type: 'pdf', maxPages: 2 }];
const PDF_URL = 'https://example.com/paper.pdf';

async function startRecordingApi(t, scrapeData = { markdown: '# Paper', metadata: { scrapeId: 'job-1' } }, refuseScrape = () => undefined) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const contentType = req.headers['content-type'] ?? '';
    let body;
    if (contentType.includes('multipart/form-data')) {
      const form = await new Response(raw, { headers: { 'content-type': contentType } }).formData();
      body = JSON.parse(form.get('options'));
    } else if (raw.length > 0) {
      body = JSON.parse(raw.toString('utf8'));
    }
    requests.push({ url: req.url, body });
    const json = (payload) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (req.method === 'POST' && req.url === '/v2/scrape') {
      const error = refuseScrape(body);
      if (error) {
        res.writeHead(400, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error }));
      }
      return json({ success: true, data: typeof scrapeData === 'function' ? scrapeData(body) : scrapeData });
    }
    if (req.method === 'POST' && req.url === '/v2/scrape/job-1/interact') {
      return json({ success: true, sessionId: 'session-1', output: 'Done.', exitCode: 0 });
    }
    if (req.method === 'POST' && req.url === '/v2/search') {
      return json({ success: true, data: { web: [] }, creditsUsed: 0, id: 'search-1' });
    }
    if (req.method === 'POST' && req.url === '/v2/crawl') {
      return json({ success: true, id: 'crawl-1' });
    }
    if (req.method === 'GET' && req.url === '/v2/crawl/crawl-1') {
      return json({ success: true, status: 'completed', completed: 1, total: 1, data: [{ markdown: '# Paper' }], next: null });
    }
    if (req.method === 'POST' && req.url === '/v2/parse/upload-url') {
      return json({
        success: true,
        data: { method: 'PUT', uploadRef: 'upload-ref', uploadUrl: 'https://uploads.invalid/upload', headers: {} },
      });
    }
    if (req.method === 'POST' && req.url === '/v2/parse') {
      return json({ success: true, data: { markdown: '# Paper', metadata: { scrapeId: 'parse-1' } } });
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ success: false, error: `Unhandled ${req.method} ${req.url}` }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    lastBody: (url) => requests.filter((request) => request.url === url).at(-1)?.body,
    bodies: (url) => requests.filter((request) => request.url === url).map((request) => request.body),
  };
}

// The file under the field the request asked for: rawBase64 from the hosted
// API, rawHtml with an empty parsers list from an API of the server's own.
function fileData(blob, metadata) {
  return (body) => ({ [body.formats?.includes('rawBase64') ? 'rawBase64' : 'rawHtml']: blob, metadata });
}

function assertFileRequest(body, surface, label, maxAge) {
  if (surface === 'stdio') {
    assert.deepEqual(body.formats, ['rawHtml'], label);
    assert.deepEqual(body.parsers, [], label);
    assert.equal(body.maxAge, 0, label);
  } else {
    assert.deepEqual(body.formats, ['rawBase64'], label);
    assert.equal('parsers' in body, false, label);
    assert.equal(body.maxAge, maxAge, label);
  }
  assert.equal('pdfOptions' in body, false, label);
}

async function httpCall(port, endpoint, name, args, headers = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${endpoint}`, {
    body: JSON.stringify({ id: 1, jsonrpc: '2.0', method: 'tools/call', params: { name, arguments: args } }),
    headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', ...headers },
    method: 'POST',
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(response.status, 200);
  const message = parseSseJson(await response.text());
  assert.equal(message.error, undefined, `${name}: ${JSON.stringify(message.error)}`);
  assert.notEqual(message.result.isError, true, `${name}: ${JSON.stringify(message.result)}`);
  return message.result;
}

async function startHosted(t, api) {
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
  const headers = { 'x-api-key': 'fc-hosted-test' };
  return {
    port,
    full: (name, args) => httpCall(port, '/v2/mcp', name, args, headers),
    search: (name, args) => httpCall(searchPort, '/v2/mcp-search', name, args, headers),
  };
}

async function startLocal(t, api) {
  const { client } = await startStdio(t, {
    CLOUD_SERVICE: 'false',
    FIRECRAWL_API_KEY: 'fc-local-test',
    FIRECRAWL_API_URL: api.url,
  });
  return async (name, args) => {
    const result = await client.request('tools/call', { name, arguments: args });
    assert.notEqual(result.isError, true, `${name}: ${JSON.stringify(result)}`);
    return result;
  };
}

test('scrape sends pdfOptions as the pdf parser with or without parsers', async (t) => {
  const api = await startRecordingApi(t);
  const { full, search } = await startHosted(t, api);
  const local = await startLocal(t, api);

  for (const [surface, call] of [['stdio', local], ['hosted', full], ['hosted search surface', search]]) {
    for (const [args, parsers] of [
      [{ pdfOptions: { maxPages: 2 } }, CAPPED],
      [{ parsers: ['pdf'], pdfOptions: { maxPages: 2 } }, CAPPED],
      [{ parsers: [], pdfOptions: { maxPages: 2 } }, CAPPED],
      [{ parsers: [{ type: 'pdf', maxPages: 2 }] }, CAPPED],
      [{ parsers: ['pdf'] }, ['pdf']],
      [{ parsers: ['pdf'], pdfOptions: {} }, ['pdf']],
      [{ pdfOptions: {} }, undefined],
      [{}, undefined],
    ]) {
      const label = `${surface}: ${JSON.stringify(args)}`;
      await call('firecrawl_scrape', { url: PDF_URL, ...args });
      const body = api.lastBody('/v2/scrape');
      assert.equal(body.url, PDF_URL, label);
      assert.deepEqual(body.parsers, parsers, label);
      assert.equal('pdfOptions' in body, false, label);
    }
  }
});

// An explicit empty parsers list asks the API to leave the PDF unparsed and
// return its bytes, base64-encoded, in rawHtml; the tool returns them as sent.
test('scrape sends an explicit empty parsers list and returns rawHtml unchanged', async (t) => {
  const rawHtml = Buffer.concat([Buffer.from('%PDF-1.4\n'), randomBytes(2 * 1024 * 1024)]).toString('base64');
  const api = await startRecordingApi(t, { rawHtml, metadata: { scrapeId: 'job-1' } });
  const { full, search } = await startHosted(t, api);
  const local = await startLocal(t, api);
  const port = await getFreePort();
  const keyless = createFirecrawlMcpServer({
    transport: 'httpStream',
    apiUrl: api.url,
    safeMode: true,
    unstable_hooks: { authenticate: async () => ({ authType: 'keyless' }) },
  });
  await keyless.start({
    transportType: 'httpStream',
    httpStream: { port, host: '127.0.0.1', endpoint: '/mcp', stateless: true },
  });
  t.after(() => keyless.stop());
  const keylessCall = (name, args) => httpCall(port, '/mcp', name, args);

  for (const [surface, call] of [
    ['stdio', local],
    ['hosted', full],
    ['hosted search surface', search],
    ['keyless', keylessCall],
  ]) {
    for (const [args, parsers] of [
      [{}, undefined],
      [{ parsers: [] }, []],
      [{ parsers: ['pdf'] }, ['pdf']],
      [{ parsers: [], pdfOptions: { maxPages: 2 } }, CAPPED],
      [{ parsers: [], pdfOptions: {} }, []],
    ]) {
      const label = `${surface}: ${JSON.stringify(args)}`;
      const result = await call('firecrawl_scrape', { url: PDF_URL, formats: ['rawHtml'], maxAge: 0, ...args });
      const body = api.lastBody('/v2/scrape');
      assert.deepEqual(body.parsers, parsers, label);
      assert.deepEqual(body.formats, ['rawHtml'], label);
      assert.equal(body.maxAge, 0, label);
      assert.equal('pdfOptions' in body, false, label);
      assert.equal(JSON.parse(result.content[0].text).rawHtml, rawHtml, label);
      assert.equal(result.structuredContent.rawHtml, rawHtml, label);
    }
  }
});

// formats ["file"] asks the hosted API for rawBase64, the response body as
// sent, and an API of the server's own for rawHtml with an empty parsers list,
// and returns the file as an embedded resource. Anything that would parse it,
// or a page that is not a PDF or document, gets a message instead of base64.
// "pdf", its earlier name, is still accepted.
test('formats file returns the original PDF file as a resource', async (t) => {
  const rawHtml = Buffer.concat([Buffer.from('%PDF-1.7\n'), randomBytes(64 * 1024)]).toString('base64');
  const api = await startRecordingApi(t, fileData(rawHtml, { scrapeId: 'job-1', contentType: 'application/pdf' }));
  const { full, search } = await startHosted(t, api);
  const local = await startLocal(t, api);
  const port = await getFreePort();
  const keyless = createFirecrawlMcpServer({
    transport: 'httpStream',
    apiUrl: api.url,
    safeMode: true,
    unstable_hooks: { authenticate: async () => ({ authType: 'keyless' }) },
  });
  await keyless.start({
    transportType: 'httpStream',
    httpStream: { port, host: '127.0.0.1', endpoint: '/mcp', stateless: true },
  });
  t.after(() => keyless.stop());

  for (const [surface, call] of [
    ['stdio', local],
    ['hosted', full],
    ['hosted search surface', search],
    ['keyless', (name, args) => httpCall(port, '/mcp', name, args)],
  ]) {
    for (const args of [{}, { maxAge: 3_600_000 }, { parsers: [] }, { pdfOptions: {} }, { formats: ['pdf'] }]) {
      const label = `${surface}: ${JSON.stringify(args)}`;
      const result = await call('firecrawl_scrape', { url: PDF_URL, formats: ['file'], ...args });
      assertFileRequest(api.lastBody('/v2/scrape'), surface, label, args.maxAge);
      assert.equal(result.content.length, 2, label);
      assert.deepEqual(JSON.parse(result.content[0].text), { metadata: { scrapeId: 'job-1', contentType: 'application/pdf' } }, label);
      assert.deepEqual(result.content[1], {
        type: 'resource',
        resource: { uri: PDF_URL, mimeType: 'application/pdf', blob: rawHtml },
      }, label);
      assert.deepEqual(result.structuredContent, { metadata: { scrapeId: 'job-1', contentType: 'application/pdf' } }, label);
    }
  }
});

// Documents come back as sent, typed as the API reports them; a document the
// server labels application/octet-stream is typed by its URL's extension.
test('formats file returns original documents as resources of their type', async (t) => {
  const zip = Buffer.from('PK\x03\x04', 'latin1');
  const ole = Buffer.from('\xD0\xCF\x11\xE0\xA1\xB1\x1A\xE1', 'latin1');
  for (const [name, bytes, contentType, mimeType] of [
    ['report.docx', zip, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ['sheet.xlsx', zip, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
    ['deck.pptx', zip, 'application/vnd.openxmlformats-officedocument.presentationml.presentation; charset=binary', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
    ['notes.odt', zip, 'application/vnd.oasis.opendocument.text', 'application/vnd.oasis.opendocument.text'],
    ['book.epub', zip, 'application/octet-stream', 'application/epub+zip'],
    ['table.csv', Buffer.from('a,b\n1,2\n'), 'binary/octet-stream', 'text/csv'],
    ['old.doc', ole, 'application/msword', 'application/msword'],
    ['old.xls', ole, 'application/vnd.ms-excel', 'application/vnd.ms-excel'],
    ['letter.rtf', Buffer.from('{\\rtf1\\ansi '), 'application/rtf', 'application/rtf'],
    ['data.csv', Buffer.from('a,b\n1,2\n'), 'text/csv', 'text/csv'],
    ['notes.doc', Buffer.from('Plain text the server labels as Word.\n'), 'application/msword', 'application/msword'],
  ]) {
    const url = `https://example.com/files/${name}`;
    const rawHtml = Buffer.concat([bytes, randomBytes(4096)]).toString('base64');
    const api = await startRecordingApi(t, fileData(rawHtml, { scrapeId: 'job-1', contentType }));
    const { full, search } = await startHosted(t, api);
    const local = await startLocal(t, api);
    for (const [surface, call] of [['stdio', local], ['hosted', full], ['hosted search surface', search]]) {
      const label = `${surface}: ${name}`;
      const result = await call('firecrawl_scrape', { url, formats: ['file'] });
      assertFileRequest(api.lastBody('/v2/scrape'), surface, label, undefined);
      assert.deepEqual(result.content[1], { type: 'resource', resource: { uri: url, mimeType, blob: rawHtml } }, label);
      assert.deepEqual(result.structuredContent, { metadata: { scrapeId: 'job-1', contentType } }, label);
    }
  }
});

// A generic label is typed by the extension of the URL the file came from after
// redirects, not only the one asked for.
test('formats file types a generically labelled document by its final URL', async (t) => {
  const blob = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), randomBytes(1024)]).toString('base64');
  const api = await startRecordingApi(t, fileData(blob, { url: 'https://cdn.example.com/files/report.docx', contentType: 'application/octet-stream' }));
  const { full } = await startHosted(t, api);
  const result = await full('firecrawl_scrape', { url: 'https://example.com/download?id=7', formats: ['file'] });
  assert.equal(result.content[1].resource.mimeType, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
});

// Every client gets the embedded file, Codex included, for every file type.
test('formats file gives Codex the embedded file like every other client', async (t) => {
  const pdf = Buffer.concat([Buffer.from('%PDF-1.7\n'), randomBytes(4096)]).toString('base64');
  const zip = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), randomBytes(1020)]).toString('base64');
  const docx = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  const api = await startRecordingApi(t, (body) => ({
    [body.formats?.includes('rawBase64') ? 'rawBase64' : 'rawHtml']: body.url.endsWith('.pdf') ? pdf : zip,
    metadata: { contentType: body.url.endsWith('.pdf') ? 'application/pdf' : docx },
  }));
  const port = await getFreePort();
  const server = createFirecrawlMcpServer({
    transport: 'httpStream',
    apiUrl: api.url,
    safeMode: true,
    unstable_hooks: { authenticate: async () => ({ authType: 'api-key', firecrawlApiKey: 'fc-test' }) },
  });
  await server.start({ transportType: 'httpStream', httpStream: { port, host: '127.0.0.1', endpoint: '/mcp', stateless: true } });
  t.after(() => server.stop());
  const scrapeAs = async (name, url, formats) => {
    const client = new Client({ name, version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:' + port + '/mcp'), { requestInit: { headers: { 'user-agent': name + '/1.0.0' } } }));
    t.after(() => client.close());
    return client.callTool({ name: 'firecrawl_scrape', arguments: { url, formats } });
  };

  for (const name of ['codex-mcp-client', 'claude-code']) {
    for (const [url, formats, mimeType, blob] of [
      [PDF_URL, ['pdf'], 'application/pdf', pdf],
      [PDF_URL, ['file'], 'application/pdf', pdf],
      ['https://example.com/files/report.docx', ['file'], docx, zip],
    ]) {
      const result = await scrapeAs(name, url, formats);
      assert.deepEqual(result.content[1], { type: 'resource', resource: { uri: url, mimeType, blob } }, `${name} ${url}`);
    }
  }
});

// Self-hosted builds of the API from late November 2026 refuse maxAge. A
// server on its own API sends the request again without it once, and leaves it
// out of every later request; any other 400 reaches the caller as it is.
test('formats file leaves maxAge out once a server\'s own API refuses it', async (t) => {
  const rawHtml = Buffer.concat([Buffer.from('%PDF-1.7\n'), randomBytes(1024)]).toString('base64');
  const refused = 'Unrecognized key in body -- please review the v2 API documentation for request body changes (unrecognized key(s) maxAge)';
  const api = await startRecordingApi(t, { rawHtml, metadata: { scrapeId: 'job-1', contentType: 'application/pdf' } }, (body) => ('maxAge' in body ? refused : undefined));
  const local = await startLocal(t, api);

  const first = await local('firecrawl_scrape', { url: PDF_URL, formats: ['file'] });
  assert.equal(first.content[1].resource.blob, rawHtml);
  assert.deepEqual(api.bodies('/v2/scrape').map((body) => body.maxAge), [0, undefined]);

  await local('firecrawl_scrape', { url: PDF_URL, formats: ['file'] });
  assert.deepEqual(api.bodies('/v2/scrape').map((body) => body.maxAge), [0, undefined, undefined]);

  const failing = await startRecordingApi(t, undefined, () => 'Bad Request: invalid url');
  const { client } = await startStdio(t, { CLOUD_SERVICE: 'false', FIRECRAWL_API_KEY: 'fc-local-test', FIRECRAWL_API_URL: failing.url });
  const bad = await client.request('tools/call', { name: 'firecrawl_scrape', arguments: { url: PDF_URL, formats: ['file'] } });
  assert.equal(bad.isError, true);
  assert.match(bad.content[0].text, /invalid url/);
  assert.deepEqual(failing.bodies('/v2/scrape').map((body) => body.maxAge), [0]);
});

test('formats file over HTTP on a self-hosted API leaves maxAge out once refused', async (t) => {
  const rawHtml = Buffer.concat([Buffer.from('%PDF-1.7\n'), randomBytes(1024)]).toString('base64');
  const refused = 'Unrecognized key in body -- please review the v2 API documentation for request body changes (unrecognized key(s) maxAge)';
  const api = await startRecordingApi(t, { rawHtml, metadata: { scrapeId: 'job-1', contentType: 'application/pdf' } }, (body) => ('maxAge' in body ? refused : undefined));
  const port = await getFreePort();
  const child = spawnServer({
    CLOUD_SERVICE: 'false',
    HTTP_STREAMABLE_SERVER: 'true',
    FASTMCP_ENDPOINT: '',
    HOST: '127.0.0.1',
    FIRECRAWL_API_KEY: 'fc-local-test',
    FIRECRAWL_API_URL: api.url,
    PORT: String(port),
  });
  t.after(() => stopChild(child));
  await waitForHealth(port, child);
  for (const expected of [[0, undefined], [0, undefined, undefined]]) {
    const result = await httpCall(port, '/mcp', 'firecrawl_scrape', { url: PDF_URL, formats: ['file'] });
    assert.equal(result.content[1].resource.blob, rawHtml);
    assert.deepEqual(api.bodies('/v2/scrape').map((body) => body.maxAge), expected);
    assert.ok(api.bodies('/v2/scrape').every((body) => body.formats.length === 1 && body.formats[0] === 'rawHtml' && body.parsers.length === 0));
  }
});

test('formats file on hosted surfaces asks for rawBase64 and does not retry a refusal', async (t) => {
  const refused = 'Unrecognized key in body -- please review the v2 API documentation for request body changes (unrecognized key(s) maxAge)';
  const api = await startRecordingApi(t, undefined, () => refused);
  const { full, search } = await startHosted(t, api);
  for (const [surface, call] of [['hosted', full], ['hosted search surface', search]]) {
    const before = api.bodies('/v2/scrape').length;
    await assert.rejects(call('firecrawl_scrape', { url: PDF_URL, formats: ['file'] }), { message: /unrecognized key\(s\) maxAge/ }, surface);
    assert.deepEqual(api.bodies('/v2/scrape').slice(before).map((body) => [body.formats, body.maxAge]), [[['rawBase64'], undefined]], surface);
  }
});


// ChatGPT (openai-mcp, or "openai-mcp (ChatGPT)") gets an error for a file
// larger than 1,500,000 bytes by its own size, naming the call that reads its contents;
// at or below that it gets the embedded file. Every other client gets the
// embedded file at every size.
test('formats file refuses ChatGPT a file above the size limit and names the call that reads it', async (t) => {
  const LIMIT = 1_500_000;
  const docx = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  const blobs = {
    above: Buffer.concat([Buffer.from('%PDF-1.7\n'), randomBytes(LIMIT + 1 - 9)]).toString('base64'),
    at: Buffer.concat([Buffer.from('%PDF-1.7\n'), randomBytes(LIMIT - 9)]).toString('base64'),
    docx: Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), randomBytes(2 * LIMIT - 4)]).toString('base64'),
  };
  const api = await startRecordingApi(t, (body) => {
    const kind = new URL(body.url).pathname.split('/').pop().split('.')[0];
    return {
      [body.formats?.includes('rawBase64') ? 'rawBase64' : 'rawHtml']: blobs[kind],
      metadata: { contentType: kind === 'docx' ? docx : 'application/pdf' },
    };
  });
  const port = await getFreePort();
  const server = createFirecrawlMcpServer({
    transport: 'httpStream',
    apiUrl: api.url,
    safeMode: true,
    unstable_hooks: {
      authenticate: async (request) => ({ authType: 'api-key', firecrawlApiKey: 'fc-test', initializeClient: { name: request.headers['x-client-name'] } }),
    },
  });
  await server.start({ transportType: 'httpStream', httpStream: { port, host: '127.0.0.1', endpoint: '/mcp', stateless: true } });
  t.after(() => server.stop());
  const scrapeAs = async (name, url, formats = ['file']) => {
    const client = new Client({ name, version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:' + port + '/mcp'), { requestInit: { headers: { 'user-agent': 'openai-mcp/1.0.0', 'x-client-name': name } } }));
    t.after(() => client.close());
    return client.callTool({ name: 'firecrawl_scrape', arguments: { url, formats } });
  };
  const urls = { above: 'https://example.com/above.pdf', at: 'https://example.com/at.pdf', docx: 'https://example.com/docx.docx' };
  const embedded = (result, kind, label) =>
    assert.deepEqual(result.content[1], { type: 'resource', resource: { uri: urls[kind], mimeType: kind === 'docx' ? docx : 'application/pdf', blob: blobs[kind] } }, label);

  for (const name of ['openai-mcp', 'openai-mcp (ChatGPT)']) {
    for (const formats of [['file'], ['pdf']]) {
      const refused = await scrapeAs(name, urls.above, formats);
      assert.equal(refused.isError, true, name);
      assert.equal(refused.content[0].text, 'This PDF is 1.5 MB, too large to return as a file in ChatGPT. To read its contents, call firecrawl_scrape on the same URL with formats ["rawHtml"] and parsers ["pdf"].', name);
      assert.equal(refused.structuredContent?.error?.code, 'file_too_large', name);
      assert.ok(!JSON.stringify(refused).includes(blobs.above.slice(0, 64)), 'no file bytes reach ChatGPT');
    }
    embedded(await scrapeAs(name, urls.at), 'at', `${name} at the limit`);
    const office = await scrapeAs(name, urls.docx);
    assert.equal(office.isError, true, name);
    assert.equal(office.content[0].text, 'This .docx file is 3.0 MB, too large to return as a file in ChatGPT. To read its contents, call firecrawl_scrape on the same URL with formats ["markdown"].', name);
  }
  for (const name of ['openai-mcp (Codex)', 'codex-mcp-client', 'claude-code']) {
    embedded(await scrapeAs(name, urls.above), 'above', name);
    embedded(await scrapeAs(name, urls.docx), 'docx', name);
  }
});

// A stateless HTTP call can name its client only in its own _meta clientInfo,
// which an embedder passes as session.callClient; every such call shares the
// openai-mcp User-Agent, which counts only when no name is known.
test('formats file applies the ChatGPT size limit by the client a call names in its metadata', async (t) => {
  const docx = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  const blob = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), randomBytes(3_000_000)]).toString('base64');
  const api = await startRecordingApi(t, { rawBase64: blob, metadata: { contentType: docx } });
  const port = await getFreePort();
  const server = createFirecrawlMcpServer({
    transport: 'httpStream',
    apiUrl: api.url,
    safeMode: true,
    unstable_hooks: {
      authenticate: async (request) => ({
        authType: 'api-key',
        firecrawlApiKey: 'fc-test',
        ...(request.headers['x-call-client'] ? { callClient: { name: request.headers['x-call-client'] } } : {}),
      }),
    },
  });
  await server.start({ transportType: 'httpStream', httpStream: { port, host: '127.0.0.1', endpoint: '/mcp', stateless: true } });
  t.after(() => server.stop());
  const scrapeAs = async (callClient) => {
    const client = new Client({ name: 'node', version: '1.0.0' });
    const headers = { 'user-agent': 'openai-mcp/1.0.0', ...(callClient ? { 'x-call-client': callClient } : {}) };
    await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:' + port + '/mcp'), { requestInit: { headers } }));
    t.after(() => client.close());
    return client.callTool({ name: 'firecrawl_scrape', arguments: { url: 'https://example.com/report.docx', formats: ['file'] } });
  };
  for (const name of ['openai-mcp (Codex)', 'openai-mcp (Responses API)', 'openai-mcp (Agent Builder)']) {
    const result = await scrapeAs(name);
    assert.notEqual(result.isError, true, name);
    assert.deepEqual(result.content[1], { type: 'resource', resource: { uri: 'https://example.com/report.docx', mimeType: docx, blob } }, name);
  }
  for (const name of ['openai-mcp', 'openai-mcp (ChatGPT)', undefined]) {
    const result = await scrapeAs(name);
    assert.equal(result.isError, true, String(name));
    assert.equal(result.structuredContent?.error?.code, 'file_too_large', String(name));
  }
});

test('formats file refuses parsing options, other formats and pages that are not files', async (t) => {
  const api = await startRecordingApi(t, {
    rawHtml: '<html><body>Not a PDF</body></html>',
    metadata: { scrapeId: 'job-1', contentType: 'text/html; charset=utf-8' },
  });
  const { client } = await startStdio(t, {
    CLOUD_SERVICE: 'false',
    FIRECRAWL_API_KEY: 'fc-local-test',
    FIRECRAWL_API_URL: api.url,
  });
  const refused = async (args, pattern, sent, code) => {
    const before = api.lastBody('/v2/scrape');
    const result = await client.request('tools/call', { name: 'firecrawl_scrape', arguments: { url: PDF_URL, ...args } });
    const label = JSON.stringify(args);
    assert.equal(result.isError, true, label);
    assert.match(result.content[0].text, pattern, label);
    if (code) assert.equal(result.structuredContent?.error?.code, code, label);
    assert.doesNotMatch(result.content[0].text, /PGh0bWw|<html>/, label);
    assert.equal(result.structuredContent?.rawHtml, undefined, label);
    assert.equal(result.structuredContent?.pdf, undefined, label);
    assert.equal(api.lastBody('/v2/scrape') !== before, sent, label);
  };

  await refused({ formats: ['file', 'markdown'] }, /cannot be combined with other formats/, false);
  await refused({ formats: ['pdf', 'markdown'] }, /cannot be combined with other formats/, false);
  await refused({ formats: ['file'], pdfOptions: { maxPages: 2 } }, /cannot be combined with parsers or pdfOptions/, false);
  await refused({ formats: ['file'], parsers: ['pdf'] }, /cannot be combined with parsers or pdfOptions/, false);
  await refused({ formats: ['file'] }, /needs a URL that serves a PDF or a document file, and this one returned text\/html; charset=utf-8/, true, 'not_a_file');
  await refused({ formats: ['pdf'] }, /needs a URL that serves a PDF or a document file, and this one returned text\/html; charset=utf-8/, true, 'not_a_pdf');
});

test('formats file says when the API returned a document parsed', async (t) => {
  const api = await startRecordingApi(t, {
    rawHtml: '<h1>Report</h1>',
    metadata: { contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
  });
  const { client } = await startStdio(t, { CLOUD_SERVICE: 'false', FIRECRAWL_API_KEY: 'fc-local-test', FIRECRAWL_API_URL: api.url });
  const result = await client.request('tools/call', { name: 'firecrawl_scrape', arguments: { url: 'https://example.com/report.docx', formats: ['file'] } });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /returned this application\/vnd\.openxmlformats-officedocument\.wordprocessingml\.document file parsed rather than as the original/);
  assert.match(result.content[0].text, /To get the file, download it directly from https:\/\/example\.com\/report\.docx\. To read its content, use formats \["markdown"\]\./);
});

test('formats file says when the API returned a PDF parsed', async (t) => {
  const api = await startRecordingApi(t, { rawHtml: '<h1>Paper</h1>', metadata: { contentType: 'application/pdf' } });
  const { client } = await startStdio(t, { CLOUD_SERVICE: 'false', FIRECRAWL_API_KEY: 'fc-local-test', FIRECRAWL_API_URL: api.url });
  const result = await client.request('tools/call', { name: 'firecrawl_scrape', arguments: { url: PDF_URL, formats: ['file'] } });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /returned this application\/pdf file parsed rather than as the original, so formats "file" cannot return it\. To get the file, download it directly from https:\/\/example\.com\/paper\.pdf\./);
});

// rawBase64 returns any response body, so the hosted tool passes on only PDFs
// and documents.
test('formats file refuses other files the hosted API returns as sent', async (t) => {
  for (const [name, bytes, contentType] of [
    ['archive.zip', Buffer.from('PK\x03\x04', 'latin1'), 'application/zip'],
    ['photo.png', Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), 'image/png'],
    ['download', Buffer.from('PK\x03\x04', 'latin1'), 'application/octet-stream'],
    ['page', Buffer.from('<html></html>'), 'text/html'],
    ['setup.cab', Buffer.from('MSCF', 'latin1'), 'application/vnd.ms-cab-compressed'],
    ['font.eot', randomBytes(4), 'application/vnd.ms-fontobject'],
    ['file.constructor', Buffer.from('PK\x03\x04', 'latin1'), 'application/octet-stream'],
  ]) {
    const api = await startRecordingApi(t, fileData(Buffer.concat([bytes, randomBytes(256)]).toString('base64'), { contentType }));
    const { port } = await startHosted(t, api);
    const response = await fetch(`http://127.0.0.1:${port}/v2/mcp`, {
      body: JSON.stringify({ id: 1, jsonrpc: '2.0', method: 'tools/call', params: { name: 'firecrawl_scrape', arguments: { url: `https://example.com/files/${name}`, formats: ['file'] } } }),
      headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'x-api-key': 'fc-hosted-test' },
      method: 'POST',
      signal: AbortSignal.timeout(10_000),
    });
    const result = parseSseJson(await response.text()).result;
    assert.equal(result.isError, true, name);
    assert.match(result.content[0].text, new RegExp(`needs a URL that serves a PDF or a document file, and this one returned ${contentType.replace('/', '\\/')}`), name);
    assert.deepEqual(api.lastBody('/v2/scrape').formats, ['rawBase64'], name);
  }
});

test('formats file refuses text under a vendor type', async (t) => {
  const api = await startRecordingApi(t, { rawHtml: '{"data":[]}', metadata: { contentType: 'application/vnd.api+json' } });
  const { client } = await startStdio(t, { CLOUD_SERVICE: 'false', FIRECRAWL_API_KEY: 'fc-local-test', FIRECRAWL_API_URL: api.url });
  const result = await client.request('tools/call', { name: 'firecrawl_scrape', arguments: { url: 'https://example.com/api/items', formats: ['file'] } });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /needs a URL that serves a PDF or a document file, and this one returned application\/vnd\.api\+json/);
});

test('nested scrapeOptions send pdfOptions as the pdf parser without parsers', async (t) => {
  const api = await startRecordingApi(t);
  const { full } = await startHosted(t, api);
  const local = await startLocal(t, api);
  const scrapeOptions = { pdfOptions: { maxPages: 2 } };

  for (const [surface, call] of [['stdio', local], ['hosted', full]]) {
    await call('firecrawl_search', { query: 'attention is all you need', scrapeOptions });
    assert.deepEqual(api.lastBody('/v2/search').scrapeOptions, { parsers: CAPPED }, `${surface} search`);

    await call('firecrawl_crawl', { url: 'https://example.com', limit: 1, scrapeOptions });
    assert.deepEqual(api.lastBody('/v2/crawl').scrapeOptions, { parsers: CAPPED }, `${surface} crawl`);

    await call('firecrawl_interact', { url: PDF_URL, prompt: 'Read the title', scrapeOptions });
    const opened = api.lastBody('/v2/scrape');
    assert.deepEqual(opened.parsers, CAPPED, `${surface} interact`);
    assert.equal('pdfOptions' in opened, false, `${surface} interact`);
  }
});

test('parse sends pdfOptions as the pdf parser without parsers', async (t) => {
  const api = await startRecordingApi(t);
  const { full } = await startHosted(t, api);
  const local = await startLocal(t, api);

  const dir = await mkdtemp(path.join(tmpdir(), 'firecrawl-mcp-parse-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'paper.pdf');
  await writeFile(filePath, '%PDF-1.4\n');

  await local('firecrawl_parse', { filePath, pdfOptions: { maxPages: 2 } });
  const localBody = api.lastBody('/v2/parse');
  assert.deepEqual(localBody.parsers, CAPPED, 'local file');
  assert.equal('pdfOptions' in localBody, false, 'local file');

  const upload = JSON.parse(
    (await full('firecrawl_parse', { filePath: '/not-read-by-hosted-mcp/paper.pdf', pdfOptions: { maxPages: 2 } }))
      .content[0].text
  );
  assert.deepEqual(upload.nextToolCall.arguments, { uploadRef: 'upload-ref', pdfOptions: { maxPages: 2 } });
  await full('firecrawl_parse', upload.nextToolCall.arguments);
  const hostedBody = api.lastBody('/v2/parse');
  assert.equal(hostedBody.uploadRef, 'upload-ref');
  assert.deepEqual(hostedBody.parsers, CAPPED, 'hosted upload');
  assert.equal('pdfOptions' in hostedBody, false, 'hosted upload');
});

test('a session without an API key sends pdfOptions as the pdf parser too', async (t) => {
  const api = await startRecordingApi(t);
  const port = await getFreePort();
  const instance = createFirecrawlMcpServer({
    transport: 'httpStream',
    apiUrl: api.url,
    safeMode: true,
    fileAccess: 'upload',
    unstable_hooks: { authenticate: async () => ({ authType: 'keyless' }) },
  });
  await instance.start({
    transportType: 'httpStream',
    httpStream: { port, host: '127.0.0.1', endpoint: '/mcp', stateless: true },
  });
  t.after(() => instance.stop());

  await httpCall(port, '/mcp', 'firecrawl_scrape', { url: PDF_URL, pdfOptions: { maxPages: 2 } });
  assert.deepEqual(api.lastBody('/v2/scrape').parsers, CAPPED);

  await httpCall(port, '/mcp', 'firecrawl_parse', { uploadRef: 'upload-ref', pdfOptions: { maxPages: 2 } });
  assert.deepEqual(api.lastBody('/v2/parse').parsers, CAPPED);
});
