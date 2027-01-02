import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startStdio } from './helpers/exchange-mcp.mjs';

const PRELOAD = new URL('./fixtures/cloud-to-local.mjs', import.meta.url).href;
const CLOUD = 'https://api.firecrawl.dev';
const SELF_HOSTED = 'https://firecrawl.example.com';

for (const { name, env, dotenv = '', base } of [
  { name: 'an empty FIRECRAWL_API_URL targets the cloud', env: '', base: CLOUD },
  { name: 'a whitespace FIRECRAWL_API_URL targets the cloud', env: '  ', base: CLOUD },
  { name: 'an empty FIRECRAWL_API_URL in .env targets the cloud', dotenv: 'FIRECRAWL_API_URL=', base: CLOUD },
  { name: 'an empty FIRECRAWL_API_URL does not hide the one in .env', env: '', dotenv: `FIRECRAWL_API_URL=${SELF_HOSTED}`, base: SELF_HOSTED },
]) {
  test(name, async (t) => {
    const cwd = mkdtempSync(path.join(tmpdir(), 'firecrawl-mcp-blank-url-'));
    writeFileSync(path.join(cwd, '.env'), dotenv);

    const requested = [];
    const api = createServer((req, res) => {
      requested.push(req.headers['x-requested-url']);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: true, data: [], links: [] }));
    });
    await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => api.close(resolve)));

    const { client } = await startStdio(t, {
      CLOUD_SERVICE: 'false',
      CLOUD_STUB_CWD: cwd,
      CLOUD_STUB_PORT: String(api.address().port),
      FIRECRAWL_API_KEY: 'fc-blank-url',
      FIRECRAWL_API_URL: env,
      NODE_OPTIONS: `--import ${PRELOAD}`,
    });
    // After the server has stopped: Windows cannot delete a running process's directory.
    t.after(() => rmSync(cwd, { force: true, recursive: true }));

    // One tool on the SDK's HTTP client and one on fetch.
    for (const [tool, args, endpoint] of [
      ['firecrawl_map', { url: 'https://example.com' }, '/v2/map'],
      ['firecrawl_monitor_list', {}, '/v2/monitor'],
    ]) {
      const result = await client.request('tools/call', { name: tool, arguments: args });
      assert.notEqual(result.isError, true, JSON.stringify(result));
      assert.ok(requested.includes(base + endpoint), `${tool} requested ${requested.join(', ')}`);
    }
  });
}
