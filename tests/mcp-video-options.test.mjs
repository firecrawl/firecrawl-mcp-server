// videoOptions.maxResolution reaches the API as the video format's option,
// whether the caller sends videoOptions or the typed format object.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { startStdio } from './helpers/exchange-mcp.mjs';

const VIDEO_URL = 'https://example.com/watch';

async function startRecordingApi(t) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    requests.push({ url: req.url, body: raw.length > 0 ? JSON.parse(raw.toString('utf8')) : undefined });
    const json = (payload) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (req.method === 'POST' && req.url === '/v2/scrape') {
      return json({ success: true, data: { video: 'https://storage.example.com/video.mp4', metadata: { scrapeId: 'job-1' } } });
    }
    if (req.method === 'POST' && req.url === '/v2/crawl') {
      return json({ success: true, id: 'crawl-1' });
    }
    if (req.method === 'GET' && req.url === '/v2/crawl/crawl-1') {
      return json({ success: true, status: 'completed', completed: 1, total: 1, data: [{ markdown: '# Page' }], next: null });
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ success: false, error: `Unhandled ${req.method} ${req.url}` }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    lastBody: (url) => requests.filter((request) => request.url === url).at(-1)?.body,
    count: (url) => requests.filter((request) => request.url === url).length,
  };
}

async function startLocal(t, api) {
  const { client } = await startStdio(t, {
    CLOUD_SERVICE: 'false',
    FIRECRAWL_API_KEY: 'fc-local-test',
    FIRECRAWL_API_URL: api.url,
  });
  return (name, args) => client.request('tools/call', { name, arguments: args });
}

test('scrape sends maxResolution on the video format', async (t) => {
  const api = await startRecordingApi(t);
  const call = await startLocal(t, api);

  for (const [args, formats] of [
    [{ formats: ['video'], videoOptions: { maxResolution: '480p' } }, [{ type: 'video', maxResolution: '480p' }]],
    [{ formats: [{ type: 'video', maxResolution: '720p' }] }, [{ type: 'video', maxResolution: '720p' }]],
    [{ formats: ['markdown', 'video'], videoOptions: { maxResolution: '144p' } }, ['markdown', { type: 'video', maxResolution: '144p' }]],
    [{ formats: ['video'] }, ['video']],
  ]) {
    const label = JSON.stringify(args);
    const result = await call('firecrawl_scrape', { url: VIDEO_URL, ...args });
    assert.notEqual(result.isError, true, `${label}: ${JSON.stringify(result)}`);
    const body = api.lastBody('/v2/scrape');
    assert.deepEqual(body.formats, formats, label);
    assert.equal('videoOptions' in body, false, label);
  }
});

test('scrape refuses a maxResolution outside the presets before calling the API', async (t) => {
  const api = await startRecordingApi(t);
  const call = await startLocal(t, api);
  const before = api.count('/v2/scrape');

  for (const args of [
    { formats: ['video'], videoOptions: { maxResolution: '500p' } },
    { formats: [{ type: 'video', maxResolution: '500p' }] },
  ]) {
    await assert.rejects(
      call('firecrawl_scrape', { url: VIDEO_URL, ...args }),
      /-32602.*videoOptions\.maxResolution: Invalid option/,
      JSON.stringify(args)
    );
  }
  assert.equal(api.count('/v2/scrape'), before);
});

test('crawl sends maxResolution on the video format in scrapeOptions', async (t) => {
  const api = await startRecordingApi(t);
  const call = await startLocal(t, api);

  const result = await call('firecrawl_crawl', {
    url: VIDEO_URL,
    limit: 1,
    scrapeOptions: { formats: ['video'], videoOptions: { maxResolution: '360p' } },
  });
  assert.notEqual(result.isError, true, JSON.stringify(result));
  const body = api.lastBody('/v2/crawl');
  assert.deepEqual(body.scrapeOptions.formats, [{ type: 'video', maxResolution: '360p' }]);
  assert.equal('videoOptions' in body.scrapeOptions, false);
});
