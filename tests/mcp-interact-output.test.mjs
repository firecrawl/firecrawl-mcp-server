import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { startStdio } from './helpers/exchange-mcp.mjs';

// The interact response as /v2/scrape/:jobId/interact sends it: the browser
// session id and its links (browserSessionLinks in the API) next to the output.
const INTERACT_RESPONSE = {
  success: true,
  sessionId: 'session-live-1',
  cdpUrl: 'wss://browser.firecrawl.dev/cdp/session-live-1',
  liveViewUrl: 'https://liveview.firecrawl.dev/session-live-1',
  interactiveLiveViewUrl: 'https://liveview.firecrawl.dev/session-live-1?interactive=true',
  output: 'The page is ready.',
  stdout: '',
  result: '',
  stderr: '',
  exitCode: 0,
};

async function startFakeApi(t) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    for await (const chunk of req) raw += chunk;
    requests.push({ method: req.method, url: req.url, body: raw ? JSON.parse(raw) : undefined });
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.method === 'POST' && req.url === '/v2/scrape/job-live/interact') {
      res.end(JSON.stringify(INTERACT_RESPONSE));
      return;
    }
    if (req.method === 'POST' && req.url === '/v2/scrape') {
      res.end(JSON.stringify({ success: true, data: { markdown: '# Start', metadata: { scrapeId: 'job-live' } } }));
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ success: false, error: `Unhandled ${req.method} ${req.url}` }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

test('interact output keeps the live view URLs and leaves out cdpUrl', async (t) => {
  const api = await startFakeApi(t);
  const { client } = await startStdio(t, {
    CLOUD_SERVICE: 'false',
    FIRECRAWL_API_KEY: 'fc-interact-test',
    FIRECRAWL_API_URL: api.url,
  });

  const { tools } = await client.request('tools/list', {});
  const interact = tools.find((tool) => tool.name === 'firecrawl_interact');
  for (const key of ['sessionId', 'liveViewUrl', 'interactiveLiveViewUrl']) {
    assert.ok(interact.outputSchema.properties[key], `${key} is declared in the output schema`);
  }
  assert.equal(interact.outputSchema.properties.cdpUrl, undefined, 'cdpUrl is not declared in the output schema');
  assert.match(interact.description, /`interactiveLiveViewUrl`/);
  assert.doesNotMatch(interact.description, /captcha/i);
  assert.doesNotMatch(interact.description, /login/i);

  for (const { args, scrapedUrls } of [
    { args: { scrapeId: 'job-live', prompt: 'Open the menu' }, scrapedUrls: [] },
    { args: { url: 'https://example.com/start', prompt: 'Open the menu' }, scrapedUrls: ['https://example.com/start'] },
  ]) {
    const before = api.requests.length;
    const result = await client.request('tools/call', { name: 'firecrawl_interact', arguments: args });
    const scrapes = api.requests
      .slice(before)
      .filter((request) => request.method === 'POST' && request.url === '/v2/scrape');
    assert.deepEqual(
      scrapes.map((request) => request.body?.url),
      scrapedUrls,
      'url mode scrapes the given URL once; scrapeId mode does not scrape'
    );
    assert.notEqual(result.isError, true, JSON.stringify(result));
    const structured = result.structuredContent;
    assert.equal(structured.interactiveLiveViewUrl, INTERACT_RESPONSE.interactiveLiveViewUrl);
    assert.equal(structured.liveViewUrl, INTERACT_RESPONSE.liveViewUrl);
    assert.equal(structured.sessionId, INTERACT_RESPONSE.sessionId);
    assert.equal(structured.output, INTERACT_RESPONSE.output);
    assert.equal('cdpUrl' in structured, false, 'structuredContent leaves out cdpUrl');
    const text = result.content.map((part) => part.text ?? '').join('\n');
    assert.doesNotMatch(text, /cdpUrl/, 'text content leaves out cdpUrl');
    assert.equal(text.includes(INTERACT_RESPONSE.cdpUrl), false, 'text content leaves out the CDP URL');
    assert.equal(text.includes(INTERACT_RESPONSE.interactiveLiveViewUrl), true, 'text content keeps the interactive live view URL');
  }
  assert.equal(
    api.requests.filter((request) => request.url === '/v2/scrape/job-live/interact').length,
    2
  );
});

async function startStalledInteractApi(t) {
  const requests = [];
  const stalled = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    for await (const chunk of req) raw += chunk;
    requests.push({ method: req.method, url: req.url });
    if (req.method === 'POST' && req.url === '/v2/scrape') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: true, data: { markdown: '# Start', metadata: { scrapeId: 'job-stalled' } } }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v2/scrape/job-stalled/interact') {
      stalled.push(res);
      return;
    }
    if (req.method === 'DELETE' && req.url === '/v2/scrape/job-stalled/interact') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: true, sessionDurationMs: 7000, creditsBilled: 1 }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ success: false, error: `Unhandled ${req.method} ${req.url}` }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(
    () =>
      new Promise((resolve) => {
        for (const res of stalled) res.destroy();
        server.close(resolve);
      })
  );
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

test('a url-mode interact call that fails returns the scrapeId and stops the session it opened', async (t) => {
  const api = await startStalledInteractApi(t);
  const { client } = await startStdio(t, {
    CLOUD_SERVICE: 'false',
    FIRECRAWL_API_KEY: 'fc-interact-test',
    FIRECRAWL_API_URL: api.url,
  });

  const result = await client.request('tools/call', {
    name: 'firecrawl_interact',
    arguments: { url: 'https://example.com/start', prompt: 'Open the menu', timeout: 1 },
  });
  assert.equal(result.isError, true, JSON.stringify(result));
  assert.equal(result.structuredContent?.scrapeId, 'job-stalled', JSON.stringify(result));
  const text = result.content.map((part) => part.text ?? '').join('\n');
  assert.match(text, /job-stalled/);
  assert.equal(
    api.requests.filter((request) => request.method === 'DELETE' && request.url === '/v2/scrape/job-stalled/interact').length,
    1,
    'the session the call opened is stopped'
  );
});

// The API refuses some interact calls before it stores a browser session, and
// then answers the stop with 404 because there is nothing to stop.
async function startFailingInteractApi(t, { interact, stop }) {
  const requests = [];
  const stalled = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    for await (const chunk of req) raw += chunk;
    requests.push({ method: req.method, url: req.url });
    if (req.method === 'POST' && req.url === '/v2/scrape') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: true, data: { markdown: '# Start', metadata: { scrapeId: 'job-refused' } } }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v2/scrape/job-refused/interact') {
      if (interact === 'stall') {
        stalled.push(res);
        return;
      }
      res.writeHead(interact.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(interact.body));
      return;
    }
    if (req.method === 'DELETE' && req.url === '/v2/scrape/job-refused/interact') {
      res.writeHead(stop.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(stop.body));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ success: false, error: `Unhandled ${req.method} ${req.url}` }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(
    () =>
      new Promise((resolve) => {
        for (const res of stalled) res.destroy();
        server.close(resolve);
      })
  );
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

const STOP_NOT_FOUND = { status: 404, body: { success: false, error: 'Browser session not found.' } };
const STOP_FAILED = { status: 500, body: { success: false, error: 'Internal server error.' } };

async function callFailingInteract(t, options) {
  const api = await startFailingInteractApi(t, options);
  const { client } = await startStdio(t, {
    CLOUD_SERVICE: 'false',
    FIRECRAWL_API_KEY: 'fc-interact-test',
    FIRECRAWL_API_URL: api.url,
  });
  const result = await client.request('tools/call', {
    name: 'firecrawl_interact',
    arguments: { url: 'https://example.com/start', prompt: 'Open the menu', timeout: 1 },
  });
  assert.equal(result.isError, true, JSON.stringify(result));
  assert.equal(result.structuredContent?.scrapeId, 'job-refused', JSON.stringify(result));
  assert.equal(
    api.requests.filter((request) => request.method === 'DELETE' && request.url === '/v2/scrape/job-refused/interact').length,
    1,
    'the tool tries to stop the session once'
  );
  const text = result.content.map((part) => part.text ?? '').join('\n');
  assert.match(text, /job-refused/, 'the text keeps the scrapeId');
  return { result, text };
}

for (const { name, status, error } of [
  { name: 'a concurrency limit (429)', status: 429, error: 'You have reached the maximum number of concurrent browser sessions.' },
  { name: 'a failed session start (409)', status: 409, error: 'Replay context is unavailable.' },
  { name: 'a failed session creation (502)', status: 502, error: 'Failed to create browser session.' },
]) {
  test(`a url-mode interact refused with ${name} says no session was left open when the stop finds none`, async (t) => {
    const { result, text } = await callFailingInteract(t, {
      interact: { status, body: { success: false, error } },
      stop: STOP_NOT_FOUND,
    });
    assert.match(text, /No browser session was left open/);
    assert.match(text, /nothing to stop/);
    assert.doesNotMatch(text, /firecrawl_interact_stop/);
    assert.equal(result.structuredContent.error.status, status);
    assert.ok(result.structuredContent.error.message.startsWith(error), result.structuredContent.error.message);
    assert.doesNotMatch(result.structuredContent.error.message, /firecrawl_interact_stop/);
  });
}

test('a url-mode interact that times out keeps the firecrawl_interact_stop advice even when the stop finds no session', async (t) => {
  const { text } = await callFailingInteract(t, { interact: 'stall', stop: STOP_NOT_FOUND });
  assert.match(text, /If its browser session is still open, stop it with firecrawl_interact_stop and this scrapeId\./);
  assert.doesNotMatch(text, /No browser session was left open/);
});

test('a url-mode interact refused by the API keeps the firecrawl_interact_stop advice when the stop itself fails', async (t) => {
  const { result, text } = await callFailingInteract(t, {
    interact: { status: 429, body: { success: false, error: 'Rate limit exceeded.' } },
    stop: STOP_FAILED,
  });
  assert.match(text, /If its browser session is still open, stop it with firecrawl_interact_stop and this scrapeId\./);
  assert.doesNotMatch(text, /No browser session was left open/);
  assert.equal(result.structuredContent.error.status, 429);
});
