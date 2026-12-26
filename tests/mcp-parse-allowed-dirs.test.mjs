import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

async function setup(t, allowedDirs) {
  const root = await mkdtemp(join(tmpdir(), 'mcp-parse-dirs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const dir of ['docs', 'docs-private', 'other']) {
    await mkdir(join(root, dir));
    await writeFile(join(root, dir, 'page.html'), `<p>${dir}</p>`);
  }
  await symlink(join(root, 'docs-private'), join(root, 'docs', 'link'), 'junction');

  const uploads = [];
  const api = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      if (req.url === '/v2/parse') uploads.push(Buffer.concat(chunks).toString());
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ success: true, data: { markdown: 'parsed' } }));
    });
  });
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
  t.after(() => api.close());

  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ['dist/index.js'],
      env: {
        ...process.env,
        FIRECRAWL_API_KEY: '',
        FIRECRAWL_API_URL: `http://127.0.0.1:${api.address().port}`,
        FIRECRAWL_PARSE_ALLOWED_DIRS: allowedDirs(root),
      },
      stderr: 'ignore',
    })
  );
  t.after(() => client.close());
  const parse = (filePath) => client.callTool({ name: 'firecrawl_parse', arguments: { filePath } });
  return { root, uploads, parse };
}

test('firecrawl_parse only reads files in the allowed directories', async (t) => {
  const { root, uploads, parse } = await setup(t, (dir) => ` ${join(dir, 'docs')} , ${join(dir, 'other')}`);

  for (const file of [join(root, 'docs', 'page.html'), relative(process.cwd(), join(root, 'other', 'page.html'))]) {
    assert.notEqual((await parse(file)).isError, true, file);
  }
  assert.equal(uploads.length, 2);
  assert.match(uploads[0], /<p>docs<\/p>/);
  assert.match(uploads[1], /<p>other<\/p>/);

  for (const file of [
    join(root, 'docs-private', 'page.html'),
    `${join(root, 'docs')}/../docs-private/page.html`,
    join(root, 'docs', 'link', 'page.html'),
    join(root, 'docs', 'link', 'missing', 'page.html'),
    join(root, 'missing.html'),
    join(root, 'docs'),
  ]) {
    const result = await parse(file);
    assert.equal(result.isError, true, file);
    assert.match(result.content[0].text, /outside the directories in FIRECRAWL_PARSE_ALLOWED_DIRS/);
  }
  assert.equal(uploads.length, 2, 'a refused file is never sent to the API');
});

test('firecrawl_parse reads any path without FIRECRAWL_PARSE_ALLOWED_DIRS', async (t) => {
  const { root, uploads, parse } = await setup(t, () => '');
  assert.notEqual((await parse(join(root, 'docs-private', 'page.html'))).isError, true);
  assert.match(uploads[0], /<p>docs-private<\/p>/);
});
