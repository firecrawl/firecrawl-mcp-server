import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createFirecrawlMcpServer } from '../dist/server.js';
import { getFreePort } from './helpers/exchange-mcp.mjs';
import { CLAUDE_CODE_TEXT_CAP } from './helpers/description-budget.mjs';

async function startFakeJobsApi(t) {
  const seen = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    seen.push({ method: req.method, url: req.url, body });
    res.writeHead(200, { 'content-type': 'application/json' });

    if (req.method === 'POST' && req.url === '/v2/jobs') {
      const hasOps = Array.isArray(body?.ops) && body.ops.length > 0;
      res.end(
        JSON.stringify({
          success: true,
          job: {
            id: 'job_0123456789abcdef01234567',
            label: body?.label ?? null,
            status: !hasOps ? 'idle' : body?.async ? 'running' : 'completed',
            counts: { total: body?.ops?.length ?? 0, completed: body?.async ? 0 : body?.ops?.length ?? 0 },
            pricing: { billingMode: 'tiered', listCredits: hasOps ? 2 : 0, billedCredits: hasOps ? 2 : 0, discountCredits: 0 },
          },
          ops: hasOps ? [{ id: 'op_1', op: body.ops[0].op, status: body?.async ? 'queued' : 'completed' }] : [],
          ...(hasOps && !body?.async ? { data: [{ markdown: '# Hello from job' }] } : {}),
        })
      );
      return;
    }

    if (req.method === 'POST' && req.url?.startsWith('/v2/jobs/') && req.url.endsWith('/ops')) {
      res.end(
        JSON.stringify({
          success: true,
          job: {
            id: 'job_0123456789abcdef01234567',
            status: body?.async ? 'running' : 'completed',
            counts: { total: body?.ops?.length ?? 1, completed: body?.async ? 0 : body?.ops?.length ?? 1 },
          },
          ops: [{ id: 'op_2', op: body?.ops?.[0]?.op ?? 'pipe', status: body?.async ? 'queued' : 'completed' }],
          ...(body?.async ? {} : { data: [{ discoveredCount: 2, scrapedCount: 2 }] }),
        })
      );
      return;
    }

    if (req.method === 'GET' && req.url?.startsWith('/v2/jobs?')) {
      res.end(
        JSON.stringify({
          success: true,
          jobs: [{ id: 'job_0123456789abcdef01234567', status: 'completed' }],
        })
      );
      return;
    }

    if (req.method === 'GET' && req.url?.startsWith('/v2/jobs/job_')) {
      res.end(
        JSON.stringify({
          success: true,
          job: { id: 'job_0123456789abcdef01234567', status: 'completed', counts: { total: 2, completed: 2 } },
          ops: [{ id: 'op_1', op: 'scrape', status: 'completed', data: { markdown: '# Ready' } }],
          pagination: { offset: 1, limit: 1, total: 2, hasMore: false, nextOffset: null },
          exports: [],
        })
      );
      return;
    }

    if (req.method === 'POST' && req.url?.endsWith('/cancel')) {
      res.end(
        JSON.stringify({
          success: true,
          cancelledOps: 2,
          job: { id: 'job_0123456789abcdef01234567', status: 'cancelled' },
        })
      );
      return;
    }

    if (req.method === 'DELETE' && req.url?.startsWith('/v2/jobs/job_')) {
      res.end(
        JSON.stringify({
          success: true,
          deleted: true,
          id: 'job_0123456789abcdef01234567',
        })
      );
      return;
    }

    if (req.method === 'POST' && req.url?.endsWith('/export')) {
      const format = body?.format ?? 'markdown';
      const ext = format === 'markdown' ? 'md' : format;
      const sampleContent =
        format === 'markdown'
          ? '# Firecrawl Job job_0123456789abcdef01234567\n\nhttps://example.com\n'
          : 'title,url\nTest,https://example.com\n';
      res.end(
        JSON.stringify({
          success: true,
          export: {
            id: 'exp_0123456789abcdef01234567',
            format,
            filename: `job_0123456789abcdef01234567.${ext}`,
            bytes: sampleContent.length,
            rowCount: 2,
            downloadPath: '/v2/jobs/job_0123456789abcdef01234567/exports/exp_0123456789abcdef01234567',
            ...(body?.inline !== false ? { content: sampleContent } : {}),
          },
          job: { id: 'job_0123456789abcdef01234567', status: 'completed' },
        })
      );
      return;
    }

    if (req.method === 'POST' && req.url === '/v2/scrape') {
      res.end(
        JSON.stringify({
          success: true,
          data: { markdown: '# Job-attached scrape' },
          job: { id: 'job_0123456789abcdef01234567', status: 'completed', counts: { total: 1, completed: 1 } },
          op: { id: 'op_scrape_1', op: 'scrape', status: 'completed', billedCredits: 0 },
        })
      );
      return;
    }

    if (req.method === 'POST' && req.url === '/v2/search') {
      res.end(
        JSON.stringify({
          success: true,
          data: { web: [{ title: 'Job Search Hit', url: 'https://example.com', description: 'desc' }] },
          job: { id: 'job_0123456789abcdef01234567', status: 'completed', counts: { total: 2, completed: 2 } },
          op: { id: 'op_search_1', op: 'search', status: 'completed', billedCredits: 0 },
        })
      );
      return;
    }

    res.end(JSON.stringify({ success: true }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { url: 'http://127.0.0.1:' + server.address().port, seen };
}

async function connect(t, apiUrl, session = { authType: 'api-key', firecrawlApiKey: 'fc-test' }) {
  const port = await getFreePort();
  const instance = createFirecrawlMcpServer({
    transport: 'httpStream',
    apiUrl,
    unstable_hooks: { authenticate: async () => session },
  });
  await instance.start({
    transportType: 'httpStream',
    httpStream: { port, host: '127.0.0.1', endpoint: '/mcp', stateless: true },
  });
  t.after(() => instance.stop());
  const client = new Client({ name: 'job-runs-test', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL('http://127.0.0.1:' + port + '/mcp'))
  );
  t.after(() => client.close());
  return client;
}

test('job run tools are listed for authenticated sessions within description budget and hidden from keyless', async (t) => {
  const api = await startFakeJobsApi(t);
  const authed = await connect(t, api.url);
  const { tools } = await authed.listTools();

  const expectedTools = [
    'firecrawl_job_create',
    'firecrawl_job_run',
    'firecrawl_job_status',
    'firecrawl_job_export',
    'firecrawl_job_cancel',
  ];
  for (const name of expectedTools) {
    const tool = tools.find((entry) => entry.name === name);
    assert.ok(tool, name + ' is listed');
    assert.ok(
      tool.description.length <= CLAUDE_CODE_TEXT_CAP,
      name + ' description exceeds cap: ' + tool.description.length
    );
    for (const key of ['anyOf', 'oneOf', 'allOf']) {
      assert.ok(!(key in tool.inputSchema), name + ' has top-level ' + key);
    }
  }

  // Verify MCP annotations: status is strictly read-only, write tools are non-destructive and non-idempotent.
  const statusTool = tools.find((entry) => entry.name === 'firecrawl_job_status');
  const exportTool = tools.find((entry) => entry.name === 'firecrawl_job_export');
  const runTool = tools.find((entry) => entry.name === 'firecrawl_job_run');
  assert.equal(statusTool.annotations.readOnlyHint, true);
  assert.equal(statusTool.annotations.destructiveHint, false);
  assert.equal(exportTool.annotations.readOnlyHint, false);
  assert.ok(runTool.inputSchema.required.includes('jobId'));
  const cancelTool = tools.find((entry) => entry.name === 'firecrawl_job_cancel');
  assert.equal(cancelTool.annotations.readOnlyHint, false);
  assert.equal(cancelTool.annotations.destructiveHint, true);
  assert.ok(cancelTool.inputSchema.required.includes('jobId'));

  // Phase 1 leaves existing search/scrape tool schemas untouched.
  const search = tools.find((entry) => entry.name === 'firecrawl_search');
  const scrape = tools.find((entry) => entry.name === 'firecrawl_scrape');
  assert.ok(!('jobId' in search.inputSchema.properties));
  assert.ok(!('jobId' in scrape.inputSchema.properties));

  const keyless = await connect(t, api.url, { authType: 'keyless' });
  const keylessTools = (await keyless.listTools()).tools;
  for (const name of expectedTools) {
    assert.ok(!keylessTools.some((entry) => entry.name === name));
  }
});

test('firecrawl_job_create, firecrawl_job_run, firecrawl_job_status (including pagination), and firecrawl_job_export work end to end', async (t) => {
  const api = await startFakeJobsApi(t);
  const client = await connect(t, api.url);

  // 1. Create an empty job upfront, and also create with initial pipe ops.
  const emptyCreate = await client.callTool({
    name: 'firecrawl_job_create',
    arguments: { label: 'fanout-job', metadata: { owner: 'agent-1' } },
  });
  assert.equal(emptyCreate.isError, undefined);
  assert.equal(emptyCreate.structuredContent.job.id, 'job_0123456789abcdef01234567');
  assert.equal(emptyCreate.structuredContent.job.status, 'idle');
  assert.equal(api.seen[0].method, 'POST');
  assert.equal(api.seen[0].url, '/v2/jobs');

  const createWithOps = await client.callTool({
    name: 'firecrawl_job_create',
    arguments: {
      label: 'market-scan',
      ops: [{ op: 'pipe', query: 'firecrawl docs', scrapeTop: 3, tag: 'research' }],
    },
  });
  assert.equal(createWithOps.isError, undefined);
  assert.equal(createWithOps.structuredContent.job.status, 'completed');
  assert.equal(api.seen[1].url, '/v2/jobs');

  // 2. Append additional ops via firecrawl_job_run with required jobId.
  const appendRes = await client.callTool({
    name: 'firecrawl_job_run',
    arguments: {
      jobId: 'job_0123456789abcdef01234567',
      ops: [{ op: 'scrape', url: 'https://example.com/pricing', tag: 'pages' }],
      async: true,
    },
  });
  assert.equal(appendRes.isError, undefined);
  assert.equal(api.seen.at(-1).url, '/v2/jobs/job_0123456789abcdef01234567/ops');
  assert.equal(api.seen.at(-1).body.async, true);

  // 3. Check status with wait, tag, and offset/limit pagination; list jobs; reject list limit > 100.
  const statusRes = await client.callTool({
    name: 'firecrawl_job_status',
    arguments: {
      jobId: 'job_0123456789abcdef01234567',
      wait: true,
      tag: 'research',
      includeData: true,
      offset: 1,
      limit: 1,
    },
  });
  assert.equal(statusRes.structuredContent.job.status, 'completed');
  assert.equal(statusRes.structuredContent.pagination.offset, 1);
  assert.ok(api.seen.at(-1).url.includes('wait=true'));
  assert.ok(api.seen.at(-1).url.includes('tag=research'));
  assert.ok(api.seen.at(-1).url.includes('offset=1'));
  assert.ok(api.seen.at(-1).url.includes('limit=1'));

  const listRes = await client.callTool({
    name: 'firecrawl_job_status',
    arguments: { limit: 10 },
  });
  assert.equal(listRes.structuredContent.jobs.length, 1);

  const badListLimit = await client.callTool({
    name: 'firecrawl_job_status',
    arguments: { limit: 200 },
  });
  assert.equal(badListLimit.isError, true);

  // 4. Inline export on firecrawl_job_run (defaults to markdown) and firecrawl_job_create.
  const runAndExport = await client.callTool({
    name: 'firecrawl_job_run',
    arguments: {
      jobId: 'job_0123456789abcdef01234567',
      ops: [{ op: 'scrape', url: 'https://example.com/report', tag: 'report' }],
      export: {},
    },
  });
  assert.equal(runAndExport.isError, undefined);
  assert.equal(runAndExport.structuredContent.export.format, 'markdown');
  assert.ok(runAndExport.structuredContent.export.content.includes('https://example.com'));
  assert.equal(api.seen.at(-1).url, '/v2/jobs/job_0123456789abcdef01234567/export');
  assert.equal(api.seen.at(-1).body.format, 'markdown');

  const createAndExport = await client.callTool({
    name: 'firecrawl_job_create',
    arguments: {
      label: 'one-shot-csv',
      ops: [{ op: 'pipe', query: 'firecrawl', scrapeTop: 2 }],
      export: { format: 'csv', inline: true },
    },
  });
  assert.equal(createAndExport.isError, undefined);
  assert.equal(createAndExport.structuredContent.export.format, 'csv');

  // Reject export combined with async: true or empty firecrawl_job_create.
  const badAsyncExport = await client.callTool({
    name: 'firecrawl_job_run',
    arguments: {
      jobId: 'job_0123456789abcdef01234567',
      ops: [{ op: 'scrape', url: 'https://example.com/async' }],
      async: true,
      export: {},
    },
  });
  assert.equal(badAsyncExport.isError, true);

  const badEmptyCreateExport = await client.callTool({
    name: 'firecrawl_job_create',
    arguments: { label: 'empty', export: {} },
  });
  assert.equal(badEmptyCreateExport.isError, true);

  // 5. Standalone firecrawl_job_export defaults to markdown and also supports csv.
  const defaultExport = await client.callTool({
    name: 'firecrawl_job_export',
    arguments: { jobId: 'job_0123456789abcdef01234567' },
  });
  assert.equal(defaultExport.structuredContent.export.format, 'markdown');

  const exportRes = await client.callTool({
    name: 'firecrawl_job_export',
    arguments: {
      jobId: 'job_0123456789abcdef01234567',
      format: 'csv',
      inline: true,
    },
  });
  assert.equal(exportRes.structuredContent.export.format, 'csv');
  assert.ok(exportRes.structuredContent.export.content.includes('https://example.com'));

  // 6. firecrawl_job_cancel stops the queued ops of a job.
  const cancelRes = await client.callTool({
    name: 'firecrawl_job_cancel',
    arguments: { jobId: 'job_0123456789abcdef01234567' },
  });
  assert.equal(api.seen.at(-1).method, 'POST');
  assert.equal(api.seen.at(-1).url, '/v2/jobs/job_0123456789abcdef01234567/cancel');
  assert.equal(cancelRes.structuredContent.cancelledOps, 2);
  assert.equal(cancelRes.structuredContent.job.status, 'cancelled');
});

test('firecrawl_job_status clamps timeoutMs, coerces boolean/JSON string args, and preserves clean JSON Schema', async (t) => {
  const api = await startFakeJobsApi(t);
  const client = await connect(t, api.url);
  const { tools } = await client.listTools();

  const createTool = tools.find((entry) => entry.name === 'firecrawl_job_create');
  const runTool = tools.find((entry) => entry.name === 'firecrawl_job_run');
  const statusTool = tools.find((entry) => entry.name === 'firecrawl_job_status');

  // Advertised JSON Schemas stay clean (native array/boolean/integer types, no 30000 cap on timeoutMs).
  assert.equal(createTool.inputSchema.properties.ops.type, 'array');
  assert.equal(createTool.inputSchema.properties.async.type, 'boolean');
  assert.equal(runTool.inputSchema.properties.ops.type, 'array');
  assert.equal(runTool.inputSchema.properties.async.type, 'boolean');
  assert.equal(statusTool.inputSchema.properties.wait.type, 'boolean');
  assert.equal(statusTool.inputSchema.properties.includeData.type, 'boolean');
  assert.equal(statusTool.inputSchema.properties.timeoutMs.maximum, Number.MAX_SAFE_INTEGER);
  assert.match(statusTool.inputSchema.properties.timeoutMs.description, /clamped to 30000/);

  // timeoutMs > 30000 is accepted and clamped to 30000; < 100 is clamped to 100.
  const highTimeout = await client.callTool({
    name: 'firecrawl_job_status',
    arguments: { jobId: 'job_0123456789abcdef01234567', wait: true, timeoutMs: 60_000 },
  });
  assert.equal(highTimeout.isError, undefined);
  assert.ok(api.seen.at(-1).url.includes('timeoutMs=30000'), api.seen.at(-1).url);

  const lowTimeout = await client.callTool({
    name: 'firecrawl_job_status',
    arguments: { jobId: 'job_0123456789abcdef01234567', wait: true, timeoutMs: 50 },
  });
  assert.equal(lowTimeout.isError, undefined);
  assert.ok(api.seen.at(-1).url.includes('timeoutMs=100'), api.seen.at(-1).url);

  // Non-positive timeoutMs still fails validation.
  await assert.rejects(
    client.callTool({
      name: 'firecrawl_job_status',
      arguments: { jobId: 'job_0123456789abcdef01234567', wait: true, timeoutMs: 0 },
    }),
    /parameter validation failed/
  );

  // Coercion of stringified JSON ops and boolean/number strings across create, run, and status.
  const coercedCreate = await client.callTool({
    name: 'firecrawl_job_create',
    arguments: {
      label: 'coerced',
      ops: JSON.stringify([{ op: 'scrape', url: 'https://example.com', onlyMainContent: 'true' }]),
      async: 'true',
    },
  });
  assert.equal(coercedCreate.isError, undefined);
  assert.equal(api.seen.at(-1).body.async, true);
  assert.deepEqual(api.seen.at(-1).body.ops, [
    { op: 'scrape', url: 'https://example.com', onlyMainContent: true },
  ]);

  const coercedRun = await client.callTool({
    name: 'firecrawl_job_run',
    arguments: {
      jobId: 'job_0123456789abcdef01234567',
      ops: JSON.stringify([{ op: 'search', query: 'firecrawl', limit: '5' }]),
      async: 'false',
    },
  });
  assert.equal(coercedRun.isError, undefined);
  assert.equal(api.seen.at(-1).body.async, false);
  assert.deepEqual(api.seen.at(-1).body.ops, [
    { op: 'search', query: 'firecrawl', limit: 5 },
  ]);

  const coercedStatus = await client.callTool({
    name: 'firecrawl_job_status',
    arguments: {
      jobId: 'job_0123456789abcdef01234567',
      wait: 'true',
      includeData: 'false',
      timeoutMs: '45000',
    },
  });
  assert.equal(coercedStatus.isError, undefined);
  assert.ok(api.seen.at(-1).url.includes('wait=true'), api.seen.at(-1).url);
  assert.ok(api.seen.at(-1).url.includes('includeData=false'), api.seen.at(-1).url);
  assert.ok(api.seen.at(-1).url.includes('timeoutMs=30000'), api.seen.at(-1).url);

  // Malformed JSON ops and non-boolean strings still fail validation cleanly.
  await assert.rejects(
    client.callTool({
      name: 'firecrawl_job_create',
      arguments: { ops: 'not-json' },
    }),
    /parameter validation failed/
  );
  await assert.rejects(
    client.callTool({
      name: 'firecrawl_job_status',
      arguments: { jobId: 'job_0123456789abcdef01234567', wait: 'yes' },
    }),
    /parameter validation failed/
  );
});

test('firecrawl_job_run clarifies jobId ("job_..." or "new"), auto-asyncs batches > 20 ops, and keeps UserError on export + async', async (t) => {
  const api = await startFakeJobsApi(t);
  const client = await connect(t, api.url);
  const { tools } = await client.listTools();

  const runTool = tools.find((entry) => entry.name === 'firecrawl_job_run');
  assert.match(runTool.description, /job_\.\.\./);
  assert.match(runTool.description, /"new"/);
  assert.match(runTool.inputSchema.properties.jobId.description, /job_\.\.\./);
  assert.match(runTool.inputSchema.properties.jobId.description, /"new"/);

  // Passing jobId: "new" mints a job and runs ops (plus inline export using minted job.id).
  const newRun = await client.callTool({
    name: 'firecrawl_job_run',
    arguments: {
      jobId: 'new',
      ops: [{ op: 'scrape', url: 'https://example.com/new' }],
      export: { format: 'markdown' },
    },
  });
  assert.equal(newRun.isError, undefined);
  assert.equal(api.seen.at(-2).url, '/v2/jobs/new/ops');
  assert.equal(api.seen.at(-1).url, '/v2/jobs/job_0123456789abcdef01234567/export');

  // Invented slugs are refused before calling the API.
  const beforeSlug = api.seen.length;
  await assert.rejects(
    client.callTool({
      name: 'firecrawl_job_run',
      arguments: {
        jobId: 'my-invented-slug',
        ops: [{ op: 'scrape', url: 'https://example.com' }],
      },
    }),
    /opaque job_\.\.\. handle returned by firecrawl_job_create, or "new"/
  );
  assert.equal(api.seen.length, beforeSlug);

  // Auto-async when async is omitted on batches > 20 ops without inline export.
  const makeOps = (n) =>
    Array.from({ length: n }, (_, i) => ({ op: 'scrape', url: `https://example.com/p/${i}` }));

  const create20 = await client.callTool({
    name: 'firecrawl_job_create',
    arguments: { ops: makeOps(20) },
  });
  assert.equal(create20.isError, undefined);
  assert.equal(api.seen.at(-1).body.async, undefined);

  const create21 = await client.callTool({
    name: 'firecrawl_job_create',
    arguments: { ops: makeOps(21) },
  });
  assert.equal(create21.isError, undefined);
  assert.equal(api.seen.at(-1).body.async, true);

  const run21 = await client.callTool({
    name: 'firecrawl_job_run',
    arguments: { jobId: 'job_0123456789abcdef01234567', ops: makeOps(21) },
  });
  assert.equal(run21.isError, undefined);
  assert.equal(api.seen.at(-1).body.async, true);

  // Explicit async: false on > 20 ops preserves caller intent.
  const run21Sync = await client.callTool({
    name: 'firecrawl_job_run',
    arguments: { jobId: 'job_0123456789abcdef01234567', ops: makeOps(21), async: false },
  });
  assert.equal(run21Sync.isError, undefined);
  assert.equal(api.seen.at(-1).body.async, false);

  // Inline export on > 20 ops with async omitted stays synchronous and runs export.
  const create21Export = await client.callTool({
    name: 'firecrawl_job_create',
    arguments: { ops: makeOps(21), export: { format: 'csv' } },
  });
  assert.equal(create21Export.isError, undefined);
  assert.equal(api.seen.at(-2).body.async, undefined);
  assert.equal(create21Export.structuredContent.export.format, 'csv');

  // export + async: "true" on firecrawl_job_create returns a clear UserError.
  const badCreateAsyncExport = await client.callTool({
    name: 'firecrawl_job_create',
    arguments: { ops: makeOps(1), async: 'true', export: {} },
  });
  assert.equal(badCreateAsyncExport.isError, true);
  assert.match(badCreateAsyncExport.content[0].text, /export cannot be combined with async: true/);
});

test('firecrawl_scrape, firecrawl_search, and alexandria_library_read include concise firecrawl_job_create pointers within budget', async (t) => {
  const api = await startFakeJobsApi(t);
  const client = await connect(t, api.url);
  const { tools } = await client.listTools();

  for (const name of ['firecrawl_scrape', 'firecrawl_search', 'alexandria_library_read']) {
    const tool = tools.find((entry) => entry.name === name);
    assert.ok(tool, name + ' is listed');
    assert.ok(
      tool.description.length <= CLAUDE_CODE_TEXT_CAP,
      `${name} description exceeds cap: ${tool.description.length}`
    );
    assert.match(tool.description, /firecrawl_job_create/);
    assert.match(tool.description, /parallel/);
    assert.match(tool.description, /deduplication/);
    assert.match(tool.description, /volume discounts/);
    assert.match(tool.description, /multi-format export/);
  }
});

test('jobsRequest leaves sync POST batches unbounded and turns stalled header or body timeouts into UserError', async (t) => {
  let mode = 'ok';
  const stalledRes = [];
  const server = createServer((req, res) => {
    if (mode === 'stall-headers') {
      stalledRes.push(res);
      return;
    }
    if (mode === 'stall-body') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"success":true');
      stalledRes.push(res);
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        success: true,
        job: { id: 'job_0123456789abcdef01234567', status: 'completed' },
        ops: [{ id: 'op_1', op: 'scrape', status: 'completed' }],
        data: [{ markdown: '# Ok' }],
      })
    );
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const res of stalledRes) res.destroy();
    await new Promise((resolve) => server.close(resolve));
  });

  const apiUrl = 'http://127.0.0.1:' + server.address().port;
  const client = await connect(t, apiUrl);

  const originalTimeout = AbortSignal.timeout;
  const recordedTimeouts = [];
  let forceShortTimeout = false;
  AbortSignal.timeout = (ms) => {
    recordedTimeouts.push(ms);
    return originalTimeout.call(AbortSignal, forceShortTimeout ? 50 : ms);
  };
  t.after(() => {
    AbortSignal.timeout = originalTimeout;
  });

  // Sync POST batches do not pass a bounded AbortSignal.timeout.
  recordedTimeouts.length = 0;
  const syncCreate = await client.callTool({
    name: 'firecrawl_job_create',
    arguments: { ops: [{ op: 'scrape', url: 'https://example.com' }] },
  });
  assert.equal(syncCreate.isError, undefined);
  assert.deepEqual(recordedTimeouts, []);

  const syncRun = await client.callTool({
    name: 'firecrawl_job_run',
    arguments: {
      jobId: 'job_0123456789abcdef01234567',
      ops: [{ op: 'scrape', url: 'https://example.com' }],
    },
  });
  assert.equal(syncRun.isError, undefined);
  assert.deepEqual(recordedTimeouts, []);

  // Non-sync calls (e.g. async enqueue and status) apply bounded timeouts.
  const asyncCreate = await client.callTool({
    name: 'firecrawl_job_create',
    arguments: { ops: [{ op: 'scrape', url: 'https://example.com' }], async: true },
  });
  assert.equal(asyncCreate.isError, undefined);
  assert.equal(recordedTimeouts.length, 1);

  // Stalled headers and stalled response bodies both return a structured timeout UserError.
  forceShortTimeout = true;
  for (const stallMode of ['stall-headers', 'stall-body']) {
    mode = stallMode;
    const timedOut = await client.callTool({
      name: 'firecrawl_job_status',
      arguments: { jobId: 'job_0123456789abcdef01234567', wait: true, timeoutMs: 1000 },
    });
    assert.equal(timedOut.isError, true, stallMode);
    assert.match(
      timedOut.content[0].text,
      /Jobs API request timed out after 16000ms. For large batches/,
      stallMode
    );
  }
});

test('job tools forward maxCredits and surface budget-exhaustion and 402 insufficient-credits notices clearly', async (t) => {
  const seen = [];
  let mode = 'budget-stop';
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    seen.push({ method: req.method, url: req.url, body });

    if (mode === 'preflight-402') {
      res.writeHead(402, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          success: false,
          code: 'INSUFFICIENT_CREDITS',
          error:
            'Insufficient credits to run this job batch (5 credits remaining, batch needs ~20 credits).',
          insufficientCredits: true,
          stopReason: 'insufficient_credits',
          creditsSpent: 0,
          creditsRemaining: 5,
          creditsRequired: 20,
          maxCredits: null,
          budgetRemaining: null,
        })
      );
      return;
    }

    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.method === 'POST' && req.url === '/v2/jobs') {
      res.end(
        JSON.stringify({
          success: true,
          job: {
            id: 'job_fedcba9876543210fedcba98',
            status: 'partial',
            maxCredits: body?.maxCredits ?? null,
            creditsSpent: 3,
            budgetRemaining: 0,
            insufficientCredits: false,
            stopReason: 'max_credits_reached',
            counts: { total: 10, queued: 0, running: 0, completed: 3, failed: 0, cancelled: 7 },
            pricing: { billedCredits: 3, creditsSpent: 3, maxCredits: body?.maxCredits ?? null, budgetRemaining: 0 },
          },
          ops: [],
        })
      );
      return;
    }

    if (req.method === 'POST' && req.url?.endsWith('/ops')) {
      res.end(
        JSON.stringify({
          success: true,
          creditsSpent: 5,
          maxCredits: body?.maxCredits ?? 10,
          budgetRemaining: 5,
          insufficientCredits: false,
          stopReason: null,
          job: {
            id: 'job_fedcba9876543210fedcba98',
            status: 'completed',
            maxCredits: body?.maxCredits ?? 10,
            creditsSpent: 5,
            budgetRemaining: 5,
            insufficientCredits: false,
            stopReason: null,
            counts: { total: 5, completed: 5, cancelled: 0 },
          },
          ops: [],
        })
      );
      return;
    }

    if (req.method === 'GET' && req.url?.startsWith('/v2/jobs/job_')) {
      res.end(
        JSON.stringify({
          success: true,
          creditsSpent: 5,
          maxCredits: null,
          budgetRemaining: null,
          insufficientCredits: true,
          stopReason: 'insufficient_credits',
          notice:
            'Stopped early: Insufficient credits to continue job (0 credits remaining). Do not retry or loop with smaller batches or lower concurrency.',
          job: {
            id: 'job_fedcba9876543210fedcba98',
            status: 'partial',
            creditsSpent: 5,
            maxCredits: null,
            budgetRemaining: null,
            insufficientCredits: true,
            stopReason: 'insufficient_credits',
            counts: { total: 10, completed: 5, cancelled: 5, queued: 0, running: 0, failed: 0 },
          },
          ops: [],
        })
      );
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const apiUrl = `http://127.0.0.1:${server.address().port}`;

  const port = await getFreePort();
  const instance = createFirecrawlMcpServer({
    transport: 'httpStream',
    apiUrl,
    unstable_hooks: {
      authenticate: async () => ({ authType: 'api-key', firecrawlApiKey: 'fc-budget-test' }),
    },
  });
  await instance.start({
    transportType: 'httpStream',
    httpStream: { port, host: '127.0.0.1', endpoint: '/mcp', stateless: true },
  });
  t.after(() => instance.stop());

  const client = new Client({ name: 'job-budget-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
  t.after(() => client.close());

  // 1. firecrawl_job_create forwards maxCredits and leads with a clear budget-stopped notice.
  const createRes = await client.callTool({
    name: 'firecrawl_job_create',
    arguments: {
      label: 'budget-cap',
      maxCredits: 3,
      ops: [{ op: 'scrape', url: 'https://example.com/a' }],
    },
  });
  assert.equal(createRes.isError, undefined);
  assert.equal(seen.at(-1).body.maxCredits, 3);
  assert.equal(createRes.structuredContent.creditsSpent, 3);
  assert.equal(createRes.structuredContent.maxCredits, 3);
  assert.equal(createRes.structuredContent.budgetRemaining, 0);
  assert.equal(createRes.structuredContent.insufficientCredits, false);
  assert.equal(createRes.structuredContent.stopReason, 'max_credits_reached');
  assert.match(createRes.content[0].text, /^Stopped early: job reached its maxCredits budget of 3/);

  // 2. firecrawl_job_run forwards maxCredits and exposes creditsSpent / budgetRemaining.
  const runRes = await client.callTool({
    name: 'firecrawl_job_run',
    arguments: {
      jobId: 'job_fedcba9876543210fedcba98',
      maxCredits: 10,
      ops: [{ op: 'scrape', url: 'https://example.com/b' }],
    },
  });
  assert.equal(runRes.isError, undefined);
  assert.equal(seen.at(-1).body.maxCredits, 10);
  assert.equal(runRes.structuredContent.creditsSpent, 5);
  assert.equal(runRes.structuredContent.budgetRemaining, 5);
  assert.equal(runRes.structuredContent.insufficientCredits, false);

  // 3. firecrawl_job_status leads with a clear insufficient-credits notice so agents stop looping.
  const statusRes = await client.callTool({
    name: 'firecrawl_job_status',
    arguments: { jobId: 'job_fedcba9876543210fedcba98', includeData: false },
  });
  assert.equal(statusRes.isError, undefined);
  assert.equal(statusRes.structuredContent.insufficientCredits, true);
  assert.equal(statusRes.structuredContent.stopReason, 'insufficient_credits');
  assert.equal(statusRes.structuredContent.creditsSpent, 5);
  assert.match(statusRes.content[0].text, /^Stopped early:.*Do not retry or loop/i);

  // 4. HTTP 402 preflight rejection returns structured insufficientCredits fields and clear no-loop guidance.
  mode = 'preflight-402';
  const errRes = await client.callTool({
    name: 'firecrawl_job_run',
    arguments: {
      jobId: 'job_fedcba9876543210fedcba98',
      ops: [{ op: 'scrape', url: 'https://example.com/too-big' }],
    },
  });
  assert.equal(errRes.isError, true);
  assert.match(errRes.content[0].text, /Insufficient Firecrawl credits \(HTTP 402\)/);
  assert.match(errRes.content[0].text, /Do not retry or loop/i);
  assert.equal(errRes.structuredContent.success, false);
  assert.equal(errRes.structuredContent.insufficientCredits, true);
  assert.equal(errRes.structuredContent.stopReason, 'insufficient_credits');
  assert.equal(errRes.structuredContent.creditsRemaining, 5);
  assert.equal(errRes.structuredContent.creditsRequired, 20);
  assert.equal(errRes.structuredContent.creditsSpent, 0);
});
