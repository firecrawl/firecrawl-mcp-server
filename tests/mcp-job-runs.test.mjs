import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/server/validators/ajv';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createFirecrawlMcpServer } from '../dist/server.js';
import { getFreePort } from './helpers/exchange-mcp.mjs';
import { CLAUDE_CODE_TEXT_CAP } from './helpers/description-budget.mjs';

async function startFakeJobsApi(t) {
  const seen = [];
  // Like the API, the first ops posted to a freshly created job answer as a create with ops would.
  const fresh = new Map();
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    let body = raw ? JSON.parse(raw) : undefined;
    seen.push({ method: req.method, url: req.url, body });
    res.writeHead(200, { 'content-type': 'application/json' });

    let route = req.url;
    const appended = req.method === 'POST' && /^\/v2\/(jobs|batches)\/([^/]+)\/ops$/.exec(req.url ?? '');
    if (appended && fresh.has(appended[2])) {
      body = { ...fresh.get(appended[2]), ...body };
      fresh.delete(appended[2]);
      route = '/v2/' + appended[1];
    }
    const hasOps = Array.isArray(body?.ops) && body.ops.length > 0;

    if (hasOps && (body?.label === 'duplicate' || body?.label === 'distinct')) {
      const data = { markdown: 'result' };
      const op = { data: body.label === 'duplicate' ? data : { markdown: 'other' } };
      res.end(JSON.stringify({ success: true, ops: [op], data: [data] }));
      return;
    }
    if (hasOps && body?.label === 'large') {
      const data = { markdown: '🌐'.repeat(32000) };
      res.end(JSON.stringify({ success: true, job: { id: 'job_big' }, ops: [{ id: 'op_1', data }], data: [data] }));
      return;
    }
    if (req.method === 'POST' && (route === '/v2/batches' || route === '/v2/jobs')) {
      const id = body?.label === 'large' ? 'job_big' : 'job_0123456789abcdef01234567';
      if (!hasOps) fresh.set(id, body ?? {});
      res.end(
        JSON.stringify({
          success: true,
          job: {
            id,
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

    if (req.method === 'POST' && req.url?.endsWith('/ops')) {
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

    const { pathname, searchParams } = new URL(req.url, 'http://localhost');
    if (req.method === 'GET' && /^\/v2\/(jobs|batches)$/.test(pathname)) {
      res.end(
        JSON.stringify({
          success: true,
          jobs: [{ id: 'job_0123456789abcdef01234567', status: 'completed' }],
        })
      );
      return;
    }

    const statusPath = /^\/v2\/(jobs|batches)\/job_[^/]+$/.test(pathname);
    if (req.method === 'GET' && statusPath) {
      const data = searchParams.get('includeData') === 'false' ? undefined : { markdown: '# Ready' };
      res.end(
        JSON.stringify({
          success: true,
          job: { id: 'job_0123456789abcdef01234567', status: 'completed', counts: { total: 2, completed: 2 } },
          ops: [{ id: 'op_1', op: 'scrape', status: 'completed', data }],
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

    if (req.method === 'DELETE' && statusPath) {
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
            downloadPath: '/v2/batches/job_0123456789abcdef01234567/exports/exp_0123456789abcdef01234567',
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

async function connect(t, apiUrl, session = { authType: 'api-key', firecrawlApiKey: 'fc-test' }, options = { batchTools: true }) {
  const port = await getFreePort();
  const instance = createFirecrawlMcpServer({
    ...options,
    transport: 'httpStream',
    apiUrl,
    unstable_hooks: { authenticate: async () => session, ...options.unstable_hooks },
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

  assert.ok(!tools.some(tool => tool.name === 'firecrawl_job_create'));
  for (const suffix of ['run', 'status', 'export', 'cancel']) {
    assert.match(tools.find(tool => tool.name === 'firecrawl_job_' + suffix).description, /Deprecated/);
  }
  // Only firecrawl_batch_create, the tool the hints name, is always-load; the other Batch tools stay deferred.
  for (const tool of tools.filter(tool => /^firecrawl_(batch|job)_/.test(tool.name))) {
    assert.equal(tool._meta?.['anthropic/alwaysLoad'], tool.name === 'firecrawl_batch_create' ? true : undefined, tool.name);
  }
  const expectedTools = [
    'firecrawl_batch_create',
    'firecrawl_batch_run',
    'firecrawl_batch_status',
    'firecrawl_batch_export',
    'firecrawl_batch_cancel',
  ];
  for (const name of expectedTools) {
    const tool = tools.find((entry) => entry.name === name);
    assert.ok(tool, name + ' is listed');
    assert.deepEqual(tool.outputSchema.properties.notice.type, ['string', 'null'], name);
    assert.ok(!tool.outputSchema.required?.includes('notice'), name);
    assert.ok(
      tool.description.length <= CLAUDE_CODE_TEXT_CAP,
      name + ' description exceeds cap: ' + tool.description.length
    );
    for (const key of ['anyOf', 'oneOf', 'allOf']) {
      assert.ok(!(key in tool.inputSchema), name + ' has top-level ' + key);
    }
  }

  // Verify MCP annotations: status is strictly read-only, write tools are non-destructive and non-idempotent.
  const statusTool = tools.find((entry) => entry.name === 'firecrawl_batch_status');
  const exportTool = tools.find((entry) => entry.name === 'firecrawl_batch_export');
  const runTool = tools.find((entry) => entry.name === 'firecrawl_batch_run');
  assert.equal(statusTool.annotations.readOnlyHint, true);
  assert.equal(statusTool.annotations.destructiveHint, false);
  assert.equal(exportTool.annotations.readOnlyHint, false);
  const inlineDescription = exportTool.inputSchema.properties.inline.description;
  assert.match(inlineDescription, /100 KB response limit/);
  for (const name of ['firecrawl_batch_create', 'firecrawl_batch_run']) {
    const options = tools.find(tool => tool.name === name).inputSchema.properties.export;
    assert.equal(options.properties.inline.description, inlineDescription);
  }
  assert.ok(runTool.inputSchema.required.includes('jobId'));
  const cancelTool = tools.find((entry) => entry.name === 'firecrawl_batch_cancel');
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

test('firecrawl_batch_create, firecrawl_batch_run, firecrawl_batch_status (including pagination), and firecrawl_batch_export work end to end', async (t) => {
  const api = await startFakeJobsApi(t);
  const client = await connect(t, api.url);

  // 1. Create an empty job upfront, and also create with initial pipe ops.
  const emptyCreate = await client.callTool({
    name: 'firecrawl_batch_create',
    arguments: { label: 'fanout-job', metadata: { owner: 'agent-1' } },
  });
  assert.equal(emptyCreate.isError, undefined);
  assert.equal(emptyCreate.structuredContent.job.id, 'job_0123456789abcdef01234567');
  assert.equal(emptyCreate.structuredContent.job.status, 'idle');
  assert.equal(api.seen[0].method, 'POST');
  assert.equal(api.seen[0].url, '/v2/batches');

  const createWithOps = await client.callTool({
    name: 'firecrawl_batch_create',
    arguments: {
      label: 'market-scan',
      ops: [{ op: 'pipe', query: 'firecrawl docs', scrapeTop: 3, tag: 'research' }],
    },
  });
  assert.equal(createWithOps.isError, undefined);
  assert.equal(createWithOps.structuredContent.job.status, 'completed');
  assert.equal(api.seen[1].url, '/v2/batches');

  // 2. Append additional ops via firecrawl_batch_run with required jobId.
  const appendRes = await client.callTool({
    name: 'firecrawl_batch_run',
    arguments: {
      jobId: 'job_0123456789abcdef01234567',
      ops: [{ op: 'scrape', url: 'https://example.com/pricing', tag: 'pages' }],
      async: true,
    },
  });
  assert.equal(appendRes.isError, undefined);
  assert.equal(api.seen.at(-1).url, '/v2/batches/job_0123456789abcdef01234567/ops');
  assert.equal(api.seen.at(-1).body.async, true);

  // 3. Check status with wait, tag, and offset/limit pagination; list jobs; reject list limit > 100.
  const statusRes = await client.callTool({
    name: 'firecrawl_batch_status',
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
    name: 'firecrawl_batch_status',
    arguments: { limit: 10 },
  });
  assert.equal(listRes.structuredContent.jobs.length, 1);

  const badListLimit = await client.callTool({
    name: 'firecrawl_batch_status',
    arguments: { limit: 200 },
  });
  assert.equal(badListLimit.isError, true);

  // 4. Inline export on firecrawl_batch_run (defaults to markdown) and firecrawl_batch_create.
  const runAndExport = await client.callTool({
    name: 'firecrawl_batch_run',
    arguments: {
      jobId: 'job_0123456789abcdef01234567',
      ops: [{ op: 'scrape', url: 'https://example.com/report', tag: 'report' }],
      export: {},
    },
  });
  assert.equal(runAndExport.isError, undefined);
  assert.equal(runAndExport.structuredContent.export.format, 'markdown');
  assert.ok(runAndExport.structuredContent.export.content.includes('https://example.com'));
  assert.equal(api.seen.at(-1).url, '/v2/batches/job_0123456789abcdef01234567/export');
  assert.equal(api.seen.at(-1).body.format, 'markdown');

  const createAndExport = await client.callTool({
    name: 'firecrawl_batch_create',
    arguments: {
      label: 'one-shot-csv',
      ops: [{ op: 'pipe', query: 'firecrawl', scrapeTop: 2 }],
      export: { format: 'csv', inline: true },
    },
  });
  assert.equal(createAndExport.isError, undefined);
  assert.equal(createAndExport.structuredContent.export.format, 'csv');

  // Reject export combined with async: true or empty firecrawl_batch_create.
  const badAsyncExport = await client.callTool({
    name: 'firecrawl_batch_run',
    arguments: {
      jobId: 'job_0123456789abcdef01234567',
      ops: [{ op: 'scrape', url: 'https://example.com/async' }],
      async: true,
      export: {},
    },
  });
  assert.equal(badAsyncExport.isError, true);

  const badEmptyCreateExport = await client.callTool({
    name: 'firecrawl_batch_create',
    arguments: { label: 'empty', export: {} },
  });
  assert.equal(badEmptyCreateExport.isError, true);

  // 5. Standalone firecrawl_batch_export defaults to markdown and also supports csv.
  const defaultExport = await client.callTool({
    name: 'firecrawl_batch_export',
    arguments: { jobId: 'job_0123456789abcdef01234567' },
  });
  assert.equal(defaultExport.structuredContent.export.format, 'markdown');

  const exportRes = await client.callTool({
    name: 'firecrawl_batch_export',
    arguments: {
      jobId: 'job_0123456789abcdef01234567',
      format: 'csv',
      inline: true,
    },
  });
  assert.equal(exportRes.structuredContent.export.format, 'csv');
  assert.ok(exportRes.structuredContent.export.content.includes('https://example.com'));

  // 6. firecrawl_batch_cancel stops the queued ops of a job.
  const cancelRes = await client.callTool({
    name: 'firecrawl_batch_cancel',
    arguments: { jobId: 'job_0123456789abcdef01234567' },
  });
  assert.equal(api.seen.at(-1).method, 'POST');
  assert.equal(api.seen.at(-1).url, '/v2/batches/job_0123456789abcdef01234567/cancel');
  assert.equal(cancelRes.structuredContent.cancelledOps, 2);
  assert.equal(cancelRes.structuredContent.job.status, 'cancelled');
});

test('firecrawl_batch_status clamps timeoutMs, coerces boolean/JSON string args, and preserves clean JSON Schema', async (t) => {
  const api = await startFakeJobsApi(t);
  const client = await connect(t, api.url);
  const { tools } = await client.listTools();

  const createTool = tools.find((entry) => entry.name === 'firecrawl_batch_create');
  const runTool = tools.find((entry) => entry.name === 'firecrawl_batch_run');
  const statusTool = tools.find((entry) => entry.name === 'firecrawl_batch_status');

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
    name: 'firecrawl_batch_status',
    arguments: { jobId: 'job_0123456789abcdef01234567', wait: true, timeoutMs: 60_000 },
  });
  assert.equal(highTimeout.isError, undefined);
  assert.ok(api.seen.at(-1).url.includes('timeoutMs=30000'), api.seen.at(-1).url);

  const lowTimeout = await client.callTool({
    name: 'firecrawl_batch_status',
    arguments: { jobId: 'job_0123456789abcdef01234567', wait: true, timeoutMs: 50 },
  });
  assert.equal(lowTimeout.isError, undefined);
  assert.ok(api.seen.at(-1).url.includes('timeoutMs=100'), api.seen.at(-1).url);

  // Non-positive timeoutMs still fails validation.
  await assert.rejects(
    client.callTool({
      name: 'firecrawl_batch_status',
      arguments: { jobId: 'job_0123456789abcdef01234567', wait: true, timeoutMs: 0 },
    }),
    /parameter validation failed/
  );

  // Coercion of stringified JSON ops and boolean/number strings across create, run, and status.
  const coercedCreate = await client.callTool({
    name: 'firecrawl_batch_create',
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
    name: 'firecrawl_batch_run',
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
    name: 'firecrawl_batch_status',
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
      name: 'firecrawl_batch_create',
      arguments: { ops: 'not-json' },
    }),
    /parameter validation failed/
  );
  await assert.rejects(
    client.callTool({
      name: 'firecrawl_batch_status',
      arguments: { jobId: 'job_0123456789abcdef01234567', wait: 'yes' },
    }),
    /parameter validation failed/
  );
});

test('firecrawl_batch_run clarifies jobId ("job_..." or "new"), auto-asyncs batches > 20 ops, and keeps UserError on export + async', async (t) => {
  const api = await startFakeJobsApi(t);
  const client = await connect(t, api.url);
  const { tools } = await client.listTools();

  const runTool = tools.find((entry) => entry.name === 'firecrawl_batch_run');
  assert.match(runTool.description, /job_\.\.\./);
  assert.match(runTool.description, /"new"/);
  assert.match(runTool.inputSchema.properties.jobId.description, /job_\.\.\./);
  assert.match(runTool.inputSchema.properties.jobId.description, /"new"/);

  // Passing jobId: "new" mints a job, then runs ops in it (plus inline export using minted job.id).
  const newRun = await client.callTool({
    name: 'firecrawl_batch_run',
    arguments: {
      jobId: 'new',
      ops: [{ op: 'scrape', url: 'https://example.com/new' }],
      export: { format: 'markdown' },
    },
  });
  assert.equal(newRun.isError, undefined);
  assert.deepEqual(
    api.seen.slice(-3).map(({ url, body }) => [url, body?.ops?.length]),
    [
      ['/v2/batches', undefined],
      ['/v2/batches/job_0123456789abcdef01234567/ops', 1],
      ['/v2/batches/job_0123456789abcdef01234567/export', undefined],
    ]
  );

  // Invented slugs are refused before calling the API.
  const beforeSlug = api.seen.length;
  await assert.rejects(
    client.callTool({
      name: 'firecrawl_batch_run',
      arguments: {
        jobId: 'my-invented-slug',
        ops: [{ op: 'scrape', url: 'https://example.com' }],
      },
    }),
    /opaque job_\.\.\. handle returned by firecrawl_batch_create, or "new"/
  );
  assert.equal(api.seen.length, beforeSlug);

  // Auto-async when async is omitted on batches > 20 ops without inline export.
  const makeOps = (n) =>
    Array.from({ length: n }, (_, i) => ({ op: 'scrape', url: `https://example.com/p/${i}` }));

  const create20 = await client.callTool({
    name: 'firecrawl_batch_create',
    arguments: { ops: makeOps(20) },
  });
  assert.equal(create20.isError, undefined);
  assert.equal(api.seen.at(-1).body.async, undefined);

  const create21 = await client.callTool({
    name: 'firecrawl_batch_create',
    arguments: { ops: makeOps(21) },
  });
  assert.equal(create21.isError, undefined);
  assert.equal(api.seen.at(-1).body.async, true);

  const run21 = await client.callTool({
    name: 'firecrawl_batch_run',
    arguments: { jobId: 'job_0123456789abcdef01234567', ops: makeOps(21) },
  });
  assert.equal(run21.isError, undefined);
  assert.equal(api.seen.at(-1).body.async, true);

  // Explicit async: false on > 20 ops preserves caller intent.
  const run21Sync = await client.callTool({
    name: 'firecrawl_batch_run',
    arguments: { jobId: 'job_0123456789abcdef01234567', ops: makeOps(21), async: false },
  });
  assert.equal(run21Sync.isError, undefined);
  assert.equal(api.seen.at(-1).body.async, false);

  // Inline export on > 20 ops with async omitted stays synchronous and runs export.
  const create21Export = await client.callTool({
    name: 'firecrawl_batch_create',
    arguments: { ops: makeOps(21), export: { format: 'csv' } },
  });
  assert.equal(create21Export.isError, undefined);
  assert.equal(api.seen.at(-2).body.async, undefined);
  assert.equal(create21Export.structuredContent.export.format, 'csv');

  // export + async: "true" on firecrawl_batch_create returns a clear UserError.
  const badCreateAsyncExport = await client.callTool({
    name: 'firecrawl_batch_create',
    arguments: { ops: makeOps(1), async: 'true', export: {} },
  });
  assert.equal(badCreateAsyncExport.isError, true);
  assert.match(badCreateAsyncExport.content[0].text, /export cannot be combined with async: true/);
});

test('firecrawl_scrape, firecrawl_search, and alexandria_library_read include concise firecrawl_batch_create pointers within budget', async (t) => {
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
    assert.match(tool.description, /firecrawl_batch_create/);
    assert.match(tool.description, /parallel/);
    assert.match(tool.description, /deduplication/);
    assert.match(tool.description, /volume discounts/);
    assert.match(tool.description, /multi-format export/);
  }
});

test('jobsRequest bounds sync POST batches and turns stalled header or body timeouts into UserError', async (t) => {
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
  const jobs = await connect(t, apiUrl, undefined, { batchTools: false });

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

  // A Jobs-only embedder leaves synchronous operations to the server.
  const jobId = 'job_0123456789abcdef01234567';
  const ops = [{ op: 'scrape', url: 'https://example.com' }];
  for (const [action, args, expected] of [
    ['create', { ops }, []],
    ['run', { jobId, ops, async: false }, []],
    ['create', {}, [120_000]],
    ['create', { ops, async: true }, [120_000]],
    ['run', { jobId, ops: Array(21).fill(ops[0]) }, [120_000]],
    ['status', { jobId }, [120_000]],
    ['status', { jobId, wait: true, timeoutMs: 1000 }, [16_000]],
  ]) {
    recordedTimeouts.length = 0;
    const result = await jobs.callTool({ name: 'firecrawl_job_' + action, arguments: args });
    assert.equal(result.isError, undefined, action);
    assert.deepEqual(recordedTimeouts, expected, action);
  }

  // Sync Batch calls bound the create and the wait for the ops.
  recordedTimeouts.length = 0;
  const syncCreate = await client.callTool({
    name: 'firecrawl_batch_create',
    arguments: { ops: [{ op: 'scrape', url: 'https://example.com' }] },
  });
  assert.equal(syncCreate.isError, undefined);
  assert.deepEqual(recordedTimeouts, [120_000, 120_000]);
  recordedTimeouts.length = 0;

  const syncRun = await client.callTool({
    name: 'firecrawl_batch_run',
    arguments: {
      jobId: 'job_0123456789abcdef01234567',
      ops: [{ op: 'scrape', url: 'https://example.com' }],
    },
  });
  assert.equal(syncRun.isError, undefined);
  assert.deepEqual(recordedTimeouts, [120_000]);
  recordedTimeouts.length = 0;

  // Non-sync calls (e.g. async enqueue and status) apply bounded timeouts.
  const asyncCreate = await client.callTool({
    name: 'firecrawl_batch_create',
    arguments: { ops: [{ op: 'scrape', url: 'https://example.com' }], async: true },
  });
  assert.equal(asyncCreate.isError, undefined);
  assert.equal(recordedTimeouts.length, 1);

  // Stalled headers and stalled response bodies both return a structured timeout UserError.
  forceShortTimeout = true;
  for (const stallMode of ['stall-headers', 'stall-body']) {
    mode = stallMode;
    const timedOut = await client.callTool({
      name: 'firecrawl_batch_status',
      arguments: { jobId: 'job_0123456789abcdef01234567', wait: true, timeoutMs: 1000 },
    });
    assert.equal(timedOut.isError, true, stallMode);
    assert.match(
      timedOut.content[0].text,
      /Jobs API request timed out after 16000ms. Check firecrawl_batch_status/,
      stallMode
    );
  }
});

test('slow synchronous batch calls return the job id once, and fast calls and refusals are unchanged', async (t) => {
  const jobId = 'job_0123456789abcdef01234567';
  const result = {
    success: true,
    job: { id: jobId, status: 'completed', counts: { total: 1, completed: 1 } },
    ops: [{ id: 'op_1', op: 'scrape', status: 'completed' }],
    data: [{ markdown: '# Batch result' }],
    warnings: ['ops.0: "query" is not used by scrape ops and was ignored.'],
  };
  const oversized = {
    ...result,
    ops: Array.from({ length: 40 }, (_, i) => ({ id: 'op_' + i, op: 'scrape', status: 'completed', data: { markdown: 'z'.repeat(5_000) } })),
  };
  let mode = 'fast';
  const seen = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    seen.push({ url: req.url, body });
    const reply = (status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (mode === 'refuse' && body?.ops) {
      reply(402, { success: false, error: 'Insufficient credits to run these operations.' });
    } else if (req.url === '/v2/batches' && !body?.ops) {
      reply(201, { success: true, job: { id: jobId, status: 'idle', label: body?.label ?? null }, ops: [] });
    } else if (mode === 'slow' || mode === 'slow-oversized') {
      setTimeout(() => reply(200, mode === 'slow' ? result : oversized), 300);
    } else if (mode === 'reset') {
      req.socket.destroy();
    } else {
      reply(200, result);
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const apiUrl = 'http://127.0.0.1:' + server.address().port;

  const originalTimeout = AbortSignal.timeout;
  AbortSignal.timeout = (ms) => originalTimeout.call(AbortSignal, Math.min(ms, 100));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    if (mode === 'headers-timeout' && String(url).startsWith(apiUrl) && String(url).endsWith('/ops')) {
      seen.push({ url: String(url).slice(apiUrl.length), body: JSON.parse(init.body) });
      return Promise.reject(new TypeError('fetch failed', { cause: Object.assign(new Error('Headers Timeout Error'), { code: 'UND_ERR_HEADERS_TIMEOUT' }) }));
    }
    return originalFetch(url, init);
  };
  t.after(() => {
    AbortSignal.timeout = originalTimeout;
    globalThis.fetch = originalFetch;
  });

  // The hosted layer logs a failed call's batch from the error it sees through wrapTool.
  const thrown = [];
  const wrapTool = (tool) => ({
    ...tool,
    execute: async (args, context) => {
      try {
        return await tool.execute(args, context);
      } catch (error) {
        thrown.push(error);
        throw error;
      }
    },
  });
  const client = await connect(t, apiUrl, undefined, { batchTools: true, unstable_hooks: { wrapTool } });
  const ops = [{ op: 'scrape', url: 'https://example.com' }];
  const call = async (name, args) => {
    seen.length = 0;
    const response = await client.callTool({ name, arguments: args });
    return { response, requests: seen.map(({ url, body }) => [url, body]) };
  };
  const created = ['/v2/batches', { label: 'news', metadata: { source: 'test' } }];
  const posted = ['/v2/batches/' + jobId + '/ops', { ops }];

  for (const slowMode of ['slow', 'slow-oversized', 'headers-timeout']) {
    mode = slowMode;
    for (const [name, args, requests] of [
      ['firecrawl_batch_create', { ops, label: 'news', metadata: { source: 'test' } }, [created, posted]],
      ['firecrawl_batch_run', { jobId: 'new', ops }, [['/v2/batches', {}], posted]],
      ['firecrawl_batch_run', { jobId, ops }, [posted]],
      ['firecrawl_job_create', { ops, label: 'news', metadata: { source: 'test' } }, [created, posted]],
      ['firecrawl_job_run', { jobId, ops }, [posted]],
    ]) {
      const { response, requests: actual } = await call(name, args);
      const label = slowMode + ' ' + name;
      assert.equal(response.isError, undefined, label + ': ' + response.content[0].text);
      assert.equal(response.structuredContent.warnings, undefined, label);
      assert.deepEqual(response.structuredContent.job, { id: jobId, status: 'running' }, label);
      assert.match(response.structuredContent.notice, /submitted once and are still running/, label);
      assert.match(response.structuredContent.notice, /Do not resubmit them/, label);
      assert.match(response.structuredContent.notice, new RegExp(`firecrawl_batch_status \\(jobId: "${jobId}", wait: true, includeData: true\\)`), label);
      assert.doesNotMatch(response.structuredContent.notice, /firecrawl_batch_export/, label);
      assert.deepEqual(actual, requests, label);
    }
  }

  mode = 'slow';
  const exportOptions = { format: 'csv', tag: 'news', status: 'all', columns: ['url', 'title'], inline: false };
  const withExport = await call('firecrawl_batch_create', { ops, export: exportOptions });
  assert.equal(withExport.response.isError, undefined);
  assert.ok(
    withExport.response.structuredContent.notice.includes(`call firecrawl_batch_export with ${JSON.stringify({ jobId, ...exportOptions })}.`),
    withExport.response.structuredContent.notice
  );
  assert.deepEqual(withExport.requests.map(([url]) => url), ['/v2/batches', posted[0]]);

  mode = 'fast';
  for (const [name, args] of [
    ['firecrawl_batch_create', { ops }],
    ['firecrawl_batch_run', { jobId: 'new', ops }],
    ['firecrawl_batch_run', { jobId, ops }],
  ]) {
    const { response } = await call(name, args);
    assert.equal(response.isError, undefined, name);
    assert.deepEqual(response.structuredContent, result, name);
    assert.equal(response.content[0].text, JSON.stringify(result), name);
  }

  const withOptions = [{ op: 'scrape', url: 'https://example.com', scrapeOptions: { maxAge: 0, waitFor: 500 }, waitFor: 100 }];
  for (const [name, args] of [
    ['firecrawl_batch_create', { ops: withOptions }],
    ['firecrawl_batch_run', { jobId: 'new', ops: withOptions }],
  ]) {
    const { requests } = await call(name, args);
    assert.deepEqual(requests.at(-1), [posted[0], { ops: withOptions }], name);
  }

  mode = 'refuse';
  const refusedAsync = await call('firecrawl_batch_create', { ops, async: true });
  const refusedSync = await call('firecrawl_batch_create', { ops });
  assert.equal(refusedAsync.response.isError, true);
  assert.equal(refusedSync.response.isError, true);
  assert.match(refusedSync.response.content[0].text, /Insufficient credits to run these operations/);
  assert.deepEqual(refusedSync.response.content, refusedAsync.response.content);
  assert.deepEqual(refusedSync.response.structuredContent, refusedAsync.response.structuredContent);
  assert.equal(thrown.at(-1).jobId, jobId);
  assert.equal(thrown.at(-1).status, 402);
  assert.equal(refusedSync.requests.filter(([url]) => url.endsWith('/ops')).length, 1);

  mode = 'reset';
  const reset = await call('firecrawl_batch_run', { jobId, ops });
  assert.equal(reset.response.isError, true);
  assert.match(reset.response.content[0].text, new RegExp(`${jobId}.*not known whether the operations ran.*firecrawl_batch_status`));
  assert.equal(reset.response.structuredContent, undefined);
  assert.deepEqual(thrown.at(-1).extras, { jobId });
  assert.match(thrown.at(-1).cause.code, /^(?:UND_ERR_SOCKET|ECONNRESET|EPIPE)$/);
  assert.equal(reset.requests.length, 1);
});

test('cached create works, legacy run requires a handle, batch status is compact and large responses stay bounded', async t => {
  const api = await startFakeJobsApi(t);
  const client = await connect(t, api.url);
  const created = await client.callTool({ name: 'firecrawl_job_create', arguments: {} });
  assert.match(created.content.at(-1).text, /Deprecated/);
  const jobId = created.structuredContent.job.id;
  const ops = [{ op: 'search', query: 'test' }];
  const legacy = await client.callTool({ name: 'firecrawl_job_run', arguments: { jobId, ops } });
  assert.match(legacy.content.at(-1).text, /firecrawl_batch_run/);
  const before = api.seen.length;
  await assert.rejects(async () => {
    const bad = await client.callTool({ name: 'firecrawl_job_run', arguments: { jobId: 'new', ops } });
    if (bad.isError) throw new Error(bad.content[0].text);
  }, /firecrawl_batch_create|invalid/i);
  assert.equal(api.seen.length, before);
  await client.callTool({ name: 'firecrawl_batch_status', arguments: { jobId } });
  assert.match(api.seen.at(-1).url, /includeData=false/);
  const big = await client.callTool({ name: 'firecrawl_batch_create', arguments: { label: 'large', ops } });
  assert.ok(Buffer.byteLength(big.content[0].text) <= 100000);
  assert.equal(big.structuredContent.job.id, 'job_big');
  assert.equal(big.structuredContent.data, undefined);
  assert.equal(big.structuredContent.ops[0].dataTruncated, true);
  assert.match(big.structuredContent.ops[0].data.markdown, /^(?:🌐)+\n\n\[Truncated here to fit the 100 KB response limit\.\]$/u);
  assert.match(big.structuredContent.notice, /firecrawl_batch_export \{"jobId":"job_big","format":"markdown","inline":false\}/);
});

test('the Jobs status alias keeps API defaults while Batch status defaults to compact results', async t => {
  const api = await startFakeJobsApi(t);
  const client = await connect(t, api.url);
  const jobId = 'job_0123456789abcdef01234567';
  for (const name of ['firecrawl_job_status', 'firecrawl_batch_status']) {
    const legacy = name === 'firecrawl_job_status';
    for (const includeData of [undefined, true, false]) {
      const args = includeData === undefined ? { jobId } : { jobId, includeData };
      const result = await client.callTool({ name, arguments: args });
      const url = new URL(api.seen.at(-1).url, api.url);
      assert.equal(url.pathname, '/v2/batches/' + jobId);
      const expected = includeData ?? legacy;
      assert.equal(url.searchParams.get('includeData'), legacy && includeData === undefined ? null : String(expected));
      assert.deepEqual(result.structuredContent.ops[0].data, expected ? { markdown: '# Ready' } : undefined);
    }
  }

  const { tools } = await client.listTools();
  const legacySchema = tools.find(tool => tool.name === 'firecrawl_job_status').inputSchema;
  assert.equal(legacySchema.if, undefined);
  assert.equal(legacySchema.else, undefined);
  const field = name => tools.find(tool => tool.name === name).inputSchema.properties.includeData;
  assert.equal(field('firecrawl_job_status').default, undefined);
  assert.doesNotMatch(field('firecrawl_job_status').description, /defaults to false/i);
  assert.equal(field('firecrawl_batch_status').default, false);
});

test('unmigrated embedders keep Jobs discovery, routes and status defaults', async t => {
  const api = await startFakeJobsApi(t);
  const client = await connect(t, api.url, undefined, {});
  const { tools } = await client.listTools();
  assert.deepEqual(
    tools.filter(tool => tool.name.startsWith('firecrawl_job_')).map(tool => tool.name).sort(),
    ['firecrawl_job_cancel', 'firecrawl_job_create', 'firecrawl_job_export', 'firecrawl_job_run', 'firecrawl_job_status']
  );
  assert.doesNotMatch(JSON.stringify(tools), /firecrawl_batch_/);
  assert.match(tools.find(tool => tool.name === 'firecrawl_search').description, /firecrawl_job_create/);
  const jobId = 'job_0123456789abcdef01234567';
  for (const [action, args, path] of [
    ['create', {}, ''],
    ['run', { jobId: 'new', ops: [{ op: 'search', query: 'test' }] }, '/new/ops'],
    ['status', { jobId }, '/' + jobId],
    ['export', { jobId }, '/' + jobId + '/export'],
    ['cancel', { jobId }, '/' + jobId + '/cancel'],
  ]) {
    const result = await client.callTool({ name: 'firecrawl_job_' + action, arguments: args });
    assert.equal(api.seen.at(-1).url, '/v2/jobs' + path);
    if (action === 'status') {
      assert.equal(result.structuredContent.job.id, jobId);
      assert.equal(result.structuredContent.ops[0].data.markdown, '# Ready');
    }
    assert.notEqual(result.isError, true);
    assert.doesNotMatch(JSON.stringify(result.content), /Deprecated/);
  }
});

test('Jobs preserves full, pretty-printed results with Batch disabled or filtered out', async t => {
  const api = await startFakeJobsApi(t);
  for (const options of [
    {},
    { batchTools: true, unstable_hooks: { toolFilter: name => name !== 'firecrawl_batch_create' } },
  ]) {
    const client = await connect(t, api.url, undefined, options);
    const result = await client.callTool({
      name: 'firecrawl_job_create',
      arguments: { label: 'large', ops: [{ op: 'search', query: 'test' }] },
    });
    assert.equal(api.seen.at(-1).url, '/v2/jobs');
    const body = result.structuredContent;
    assert.equal(body.notice, undefined);
    assert.equal(body.ops[0].data.markdown, '🌐'.repeat(32000));
    assert.deepEqual(body.data, [body.ops[0].data]);
    assert.equal(result.content[0].text, JSON.stringify(body, null, 2));
  }
});

test('Jobs discovery keeps the original names, descriptions and export limits', async t => {
  const api = await startFakeJobsApi(t);
  const client = await connect(t, api.url, undefined, {});
  const { tools } = await client.listTools();
  for (const action of ['create', 'run', 'status', 'export', 'cancel']) {
    const tool = tools.find(entry => entry.name === 'firecrawl_job_' + action);
    assert.match(tool.annotations.title, /Firecrawl job/);
    assert.match(tool.description, /Firecrawl job/);
    assert.ok(!('notice' in tool.outputSchema.properties));
    if (action === 'create' || action === 'run') {
      assert.match(tool.inputSchema.properties.export.properties.inline.description, /2 MB/);
    }
    if (action === 'export') assert.match(tool.description, /2 MB/);
  }
});

test('sync create and run preserve top-level results when receipts have no data', async t => {
  const api = await startFakeJobsApi(t);
  const ops = [{ op: 'search', query: 'test' }];
  for (const batchTools of [false, true]) {
    const client = await connect(t, api.url, undefined, { batchTools });
    const prefix = batchTools ? 'firecrawl_batch_' : 'firecrawl_job_';
    const { tools } = await client.listTools();
    for (const action of ['create', 'run']) {
      const name = prefix + action;
      const result = await client.callTool({
        name,
        arguments: { ops, async: false, ...(action === 'run' ? { jobId: 'job_0123456789abcdef' } : {}) },
      });
      const expected = action === 'create' ? [{ markdown: '# Hello from job' }] : [{ discoveredCount: 2, scrapedCount: 2 }];
      assert.deepEqual(result.structuredContent.data, expected, name);
      assert.deepEqual(JSON.parse(result.content[0].text).data, expected, name);
      assert.ok(tools.find(tool => tool.name === name).outputSchema.properties.data, name);
    }
  }
});

test('Batch removes only exact duplicate results and Jobs retains both copies', async t => {
  const api = await startFakeJobsApi(t);
  for (const batchTools of [false, true]) {
    const client = await connect(t, api.url, undefined, { batchTools });
    for (const label of ['duplicate', 'distinct']) {
      const result = await client.callTool({
        name: batchTools ? 'firecrawl_batch_create' : 'firecrawl_job_create',
        arguments: { label, ops: [{ op: 'search', query: 'test' }] },
      });
      const body = result.structuredContent;
      assert.equal(body.ops[0].data.markdown, label === 'duplicate' ? 'result' : 'other');
      assert.deepEqual(body.data, batchTools && label === 'duplicate' ? undefined : [{ markdown: 'result' }]);
    }
  }
});

test('feedback and run validate the same handles regardless of tool names', async t => {
  const api = await startFakeJobsApi(t);
  for (const batchTools of [false, true]) {
    const run = batchTools ? 'firecrawl_batch_run' : 'firecrawl_job_run';
    const ops = [{ op: 'search', query: 'test' }];
    const jobId = 'job_01J9XYZ_abc-123';
    const feedback = { endpoint: 'jobs', jobId, rating: 'bad', note: 'no results' };
    const custom = await connect(t, api.url, undefined, { batchTools });
    await custom.callTool({ name: run, arguments: { jobId, ops } });
    await custom.callTool({ name: 'firecrawl_feedback', arguments: feedback });
    assert.equal(api.seen.at(-2).url, '/v2/' + (batchTools ? 'batches' : 'jobs') + '/' + jobId + '/ops');
    assert.equal(api.seen.at(-1).body.jobId, jobId);

    const hosted = await connect(t, api.url, undefined, { batchTools, safeMode: true, creatorRollout: false });
    const before = api.seen.length;
    await assert.rejects(hosted.callTool({ name: run, arguments: { jobId, ops } }), /opaque job_/);
    await assert.rejects(hosted.callTool({ name: 'firecrawl_feedback', arguments: feedback }), /opaque job_.*A URL is not a job ID/);
    await assert.rejects(custom.callTool({ name: 'firecrawl_feedback', arguments: { ...feedback, jobId: 'https:\/\/example.com' } }), /jobId for jobs feedback must be the opaque job_.*A URL is not a job ID/);
    assert.equal(api.seen.length, before);
  }
});

test('Batch status schema and execution agree on list and single-job page limits', async t => {
  const api = await startFakeJobsApi(t);
  const client = await connect(t, api.url, undefined, { batchTools: 'both' });
  const { tools } = await client.listTools();
  const name = 'firecrawl_batch_status';
  const schema = tools.find(tool => tool.name === name).inputSchema;
  const validate = new AjvJsonSchemaValidator().getValidator(schema);
  const jobId = 'job_0123456789abcdef01234567';
  for (const [args, valid] of [
    [{}, true],
    [{ limit: 100 }, true],
    [{ limit: 101 }, false],
    [{ jobId, limit: 101 }, true],
    [{ jobId, limit: 500 }, true],
    [{ jobId, limit: 501 }, false],
  ]) {
    assert.equal(validate(args).valid, valid, JSON.stringify(args));
    const before = api.seen.length;
    const call = client.callTool({ name, arguments: args });
    if (valid) assert.notEqual((await call).isError, true);
    else if (args.jobId) await assert.rejects(call, /parameter validation failed/);
    else assert.equal((await call).isError, true);
    assert.equal(api.seen.length, before + Number(valid));
  }
});

test('Batch run advertises the same IDs it accepts for cloud and custom APIs', async t => {
  const api = await startFakeJobsApi(t);
  for (const safeMode of [true, false]) {
    const client = await connect(t, api.url, undefined, { batchTools: 'both', safeMode, creatorRollout: false });
    const { tools } = await client.listTools();
    const name = 'firecrawl_batch_run';
    const field = tools.find(tool => tool.name === name).inputSchema.properties.jobId;
    assert.equal(typeof field.pattern, 'string');
    const pattern = new RegExp(field.pattern);
    for (const [jobId, valid] of [
      ['new', true],
      ['job_0123456789abcdef', true],
      ['job_01J9XYZ_abc-123', !safeMode],
      ['job_123', !safeMode],
      ['new-job', false],
      ['renew', false],
      ['xjob_0123456789abcdef', false],
      ['job_0123456789abcdef/ops', false],
    ]) {
      assert.equal(pattern.test(jobId), valid, jobId);
      const before = api.seen.length;
      const call = client.callTool({ name, arguments: { jobId, ops: [{ op: 'search', query: 'example' }] } });
      if (valid) assert.notEqual((await call).isError, true, jobId);
      else await assert.rejects(call, /opaque job_/);
      assert.equal(api.seen.length, before + (valid ? (jobId === 'new' ? 2 : 1) : 0), jobId);
    }
  }
});

test('both families preserve the Jobs contract while clients approve Batch', async t => {
  const api = await startFakeJobsApi(t);
  const options = { batchTools: 'both' };
  const client = await connect(t, api.url, undefined, options);
  const { tools } = await client.listTools();
  const original = await connect(t, api.url, undefined, {});
  const baseline = (await original.listTools()).tools;
  const existing = tools.filter(tool => !tool.name.startsWith('firecrawl_batch_'));
  assert.deepEqual(existing.map(tool => tool.name), baseline.map(tool => tool.name));
  for (const [index, tool] of existing.entries()) {
    const old = baseline[index];
    if (tool.name.startsWith('firecrawl_job_')) {
      const replacement = tool.name.replace('firecrawl_job_', 'firecrawl_batch_');
      assert.ok(tool.description.startsWith(`Deprecated. Use ${replacement} when available.`), tool.name);
      assert.ok(tool.description.endsWith(old.description), tool.name);
      assert.deepEqual({ ...tool, description: old.description }, old);
    } else {
      assert.deepEqual(tool, old);
    }
  }
  const ops = [{ op: 'search', query: 'example' }];
  const jobId = 'job_0123456789abcdef01234567';
  for (const [family, path] of [['job', '/v2/jobs'], ['batch', '/v2/batches']]) {
    // Synchronous Batch ops are posted to a job created first.
    const syncOps = family === 'batch' ? '/' + jobId + '/ops' : undefined;
    for (const [action, args, suffix] of [
      ['create', { ops, async: false, label: 'duplicate' }, syncOps ?? ''],
      ['run', { ops, jobId: 'new', async: false }, syncOps ?? '/new/ops'],
      ['status', { jobId }, '/' + jobId + (family === 'batch' ? '?includeData=false&limit=100' : '')],
      ['export', { jobId, format: 'csv' }, '/' + jobId + '/export'],
      ['cancel', { jobId }, '/' + jobId + '/cancel'],
    ]) {
      const name = 'firecrawl_' + family + '_' + action;
      const listed = tools.filter(tool => tool.name === name);
      assert.equal(listed.length, 1, name);
      assert.equal(listed[0]._meta?.['anthropic/alwaysLoad'], name === 'firecrawl_batch_create' ? true : undefined, name);
      const result = await client.callTool({ name, arguments: args });
      assert.notEqual(result.isError, true, name);
      assert.equal(api.seen.at(-1).url, path + suffix, name);
      assert.doesNotMatch(JSON.stringify(result.content), /Deprecated/);
      if (action === 'create') {
        assert.deepEqual(result.structuredContent.data, family === 'job' ? [{ markdown: 'result' }] : undefined);
      }
      if (action === 'run' && family === 'job') assert.ok(result.structuredContent.data.length);
    }
  }
  const keyless = await connect(t, api.url, { authType: 'keyless' }, options);
  assert.ok(!(await keyless.listTools()).tools.some(tool => /^firecrawl_(job|batch)_/.test(tool.name)));
});

test('both mode filters each Batch tool independently and recommends only available replacements', async t => {
  const api = await startFakeJobsApi(t);
  const actions = ['create', 'run', 'status', 'export', 'cancel'];
  for (const hidden of ['firecrawl_batch_create', 'firecrawl_batch_export']) {
    const client = await connect(t, api.url, undefined, {
      batchTools: 'both',
      unstable_hooks: { toolFilter: name => name !== hidden },
    });
    const { tools } = await client.listTools();
    for (const action of actions) {
      const replacement = 'firecrawl_batch_' + action;
      const available = replacement !== hidden;
      assert.equal(tools.some(tool => tool.name === replacement), available, replacement);
      const job = tools.find(tool => tool.name === 'firecrawl_job_' + action);
      assert.ok(job, action);
      assert.equal(job.description.startsWith('Deprecated.'), available, job.name);
      assert.equal(job.description.includes(replacement), available, job.name);
    }
    const before = api.seen.length;
    await assert.rejects(client.callTool({ name: hidden, arguments: {} }), /Unknown tool/i);
    assert.equal(api.seen.length, before);
    const jobId = 'job_0123456789abcdef01234567';
    const status = await client.callTool({ name: 'firecrawl_batch_status', arguments: { jobId } });
    assert.equal(status.structuredContent.job.id, jobId);
    assert.equal(api.seen.at(-1).url, '/v2/batches/' + jobId + '?includeData=false&limit=100');
    // firecrawl_batch_fs is filtered on its own name too.
    assert.equal(tools.some(tool => tool.name === 'firecrawl_batch_fs'), true);
  }
  const withoutFs = await connect(t, api.url, undefined, {
    batchTools: 'both',
    unstable_hooks: { toolFilter: name => name !== 'firecrawl_batch_fs' },
  });
  const names = (await withoutFs.listTools()).tools.map(tool => tool.name);
  assert.equal(names.includes('firecrawl_batch_fs'), false);
  for (const action of actions) assert.ok(names.includes('firecrawl_batch_' + action), action);
});

test('run descriptions and validation errors never suggest a filtered Batch create tool', async t => {
  const api = await startFakeJobsApi(t);
  for (const batchTools of ['both', 'batch-only']) {
    const client = await connect(t, api.url, undefined, {
      batchTools,
      unstable_hooks: { toolFilter: name => name !== 'firecrawl_batch_create' },
    });
    const { tools } = await client.listTools();
    const runNames = batchTools === 'both' ? ['firecrawl_batch_run', 'firecrawl_job_run'] : ['firecrawl_batch_run'];
    for (const name of runNames) {
      const run = tools.find(tool => tool.name === name);
      assert.ok(run, name);
      assert.doesNotMatch(run.description, /firecrawl_batch_create/);
      assert.doesNotMatch(run.inputSchema.properties.jobId.description, /firecrawl_batch_create/);
      await assert.rejects(
        client.callTool({ name, arguments: { jobId: 'invalid', ops: [{ op: 'search', query: 'example' }] } }),
        error => {
          assert.match(error.message, /opaque job_/);
          assert.doesNotMatch(error.message, /firecrawl_batch_create/);
          return true;
        }
      );
    }
  }
  assert.equal(api.seen.length, 0);
});

test('batch-only removes even cached Jobs calls while keeping existing handles usable', async t => {
  const api = await startFakeJobsApi(t);
  const client = await connect(t, api.url, undefined, { batchTools: 'batch-only' });
  const { tools } = await client.listTools();
  assert.doesNotMatch(JSON.stringify(tools), /firecrawl_job_/);
  assert.deepEqual(
    tools.filter(tool => tool.name.startsWith('firecrawl_batch_')).map(tool => tool.name).sort(),
    ['firecrawl_batch_cancel', 'firecrawl_batch_create', 'firecrawl_batch_export', 'firecrawl_batch_fs', 'firecrawl_batch_run', 'firecrawl_batch_status']
  );
  const jobId = 'job_0123456789abcdef01234567';
  const ops = [{ op: 'search', query: 'example' }];
  for (const [name, args] of [
    ['firecrawl_job_create', { ops }],
    ['firecrawl_job_run', { jobId, ops }],
    ['firecrawl_job_status', { jobId }],
    ['firecrawl_job_export', { jobId, format: 'csv' }],
    ['firecrawl_job_cancel', { jobId }],
  ]) {
    await assert.rejects(client.callTool({ name, arguments: args }), /Unknown tool/i, name);
    assert.equal(api.seen.length, 0, name);
  }
  const status = await client.callTool({ name: 'firecrawl_batch_status', arguments: { jobId, includeData: true } });
  assert.equal(status.structuredContent.job.id, jobId);
  assert.equal(status.structuredContent.ops[0].data.markdown, '# Ready');
});

const PAGED_JOB = 'job_0123456789abcdef01234567';

async function startScriptedJobsApi(t, respond) {
  const seen = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    const url = new URL(req.url, 'http://localhost');
    seen.push({ method: req.method, url: req.url, body });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(respond({ method: req.method, url, body })));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { url: 'http://127.0.0.1:' + server.address().port, seen };
}

function receipt(index, data) {
  return {
    id: 'op_' + String(index).padStart(16, '0'),
    index,
    op: 'scrape',
    target: 'https://example.com/pages/' + index,
    tag: null,
    status: 'completed',
    deduped: false,
    dedupSourceOpId: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    startedAt: '2026-01-01T00:00:00.100Z',
    completedAt: '2026-01-01T00:00:01.700Z',
    latencyMs: 1600,
    listCredits: 1,
    billedCredits: 1,
    thirdPartyCredits: 0,
    resultSizeBytes: 43211,
    error: null,
    errorCode: null,
    ...(data === undefined ? {} : { data }),
  };
}

function statusPage(url, total, dataFor) {
  const offset = Number(url.searchParams.get('offset') ?? 0);
  const limit = Number(url.searchParams.get('limit') ?? 1000);
  const ops = Array.from({ length: Math.max(0, Math.min(limit, total - offset)) }, (_, i) =>
    receipt(offset + i, url.searchParams.get('includeData') === 'true' ? dataFor(offset + i) : undefined)
  );
  const nextOffset = offset + ops.length < total ? offset + ops.length : null;
  return {
    success: true,
    job: { id: PAGED_JOB, status: 'completed', counts: { total, completed: total } },
    ops,
    pagination: { offset, limit, total, hasMore: nextOffset !== null, nextOffset },
    exports: [],
  };
}

test('Batch status cuts an oversized page to the ops that fit and points to the next page', async t => {
  const api = await startScriptedJobsApi(t, ({ url }) => statusPage(url, 500, () => undefined));
  const client = await connect(t, api.url);
  const first = await client.callTool({ name: 'firecrawl_batch_status', arguments: { jobId: PAGED_JOB, limit: 500 } });
  assert.ok(Buffer.byteLength(first.content[0].text) <= 100_000);
  const page = first.structuredContent;
  const kept = page.ops.length;
  assert.ok(kept > 0 && kept < 500, String(kept));
  assert.deepEqual(page.pagination, { offset: 0, limit: kept, total: 500, hasMore: true, nextOffset: kept });
  assert.ok(
    page.notice.includes(`firecrawl_batch_status {"jobId":"${PAGED_JOB}","offset":${kept},"limit":${kept}}`),
    page.notice
  );

  // Following nextOffset reads every op exactly once.
  const indexes = [];
  let offset = 0;
  while (offset !== null) {
    const result = await client.callTool({ name: 'firecrawl_batch_status', arguments: { jobId: PAGED_JOB, offset, limit: 500 } });
    indexes.push(...result.structuredContent.ops.map(op => op.index));
    offset = result.structuredContent.pagination.nextOffset;
  }
  assert.deepEqual(indexes, Array.from({ length: 500 }, (_, i) => i));
});

test('Batch status returns whole results that fit and shortens a single oversized result', async t => {
  const pageData = index => ({
    markdown: index === 0 ? 'x'.repeat(434_000) : '# Page ' + index + '\n' + 'y'.repeat(30_000),
    metadata: { title: 'Page ' + index },
  });
  const api = await startScriptedJobsApi(t, ({ url }) => statusPage(url, 10, pageData));
  const client = await connect(t, api.url);

  const several = await client.callTool({
    name: 'firecrawl_batch_status',
    arguments: { jobId: PAGED_JOB, includeData: true, offset: 1, limit: 10 },
  });
  assert.ok(Buffer.byteLength(several.content[0].text) <= 100_000);
  const page = several.structuredContent;
  assert.equal(page.ops.length, 3);
  for (const op of page.ops) assert.deepEqual(op.data, pageData(op.index));
  assert.deepEqual(page.pagination, { offset: 1, limit: 3, total: 10, hasMore: true, nextOffset: 4 });
  assert.ok(
    page.notice.includes(`firecrawl_batch_status {"jobId":"${PAGED_JOB}","includeData":true,"offset":4,"limit":3}`),
    page.notice
  );
  // The whole batch can be searched in place instead of paged through.
  assert.ok(
    page.notice.includes(`To search every result at once, use firecrawl_batch_fs {"jobId":"${PAGED_JOB}","command":"cat batch/README.md"}.`),
    page.notice
  );

  const single = await client.callTool({
    name: 'firecrawl_batch_status',
    arguments: { jobId: PAGED_JOB, includeData: true, limit: 1 },
  });
  assert.ok(Buffer.byteLength(single.content[0].text) <= 100_000);
  const [op] = single.structuredContent.ops;
  assert.equal(op.dataTruncated, true);
  assert.equal(op.dataBytes, Buffer.byteLength(JSON.stringify(pageData(0))));
  assert.equal(op.data.metadata.title, 'Page 0');
  assert.ok(op.data.markdown.length > 90_000, String(op.data.markdown.length));
  assert.ok(op.data.markdown.endsWith('\n\n[Truncated here to fit the 100 KB response limit.]'));
  assert.deepEqual(single.structuredContent.pagination, { offset: 0, limit: 1, total: 10, hasMore: true, nextOffset: 1 });
  assert.ok(single.structuredContent.notice.includes('435 KB'), single.structuredContent.notice);
  assert.ok(
    single.structuredContent.notice.includes(`firecrawl_batch_export {"jobId":"${PAGED_JOB}","format":"markdown","inline":false}`),
    single.structuredContent.notice
  );
  assert.match(
    single.structuredContent.notice,
    new RegExp(`Read the full result in place, a slice at a time, with firecrawl_batch_fs \\{"jobId":"${PAGED_JOB}","command":"head -c 20000 batch/ops/00000/response\\.json"\\}( \\(the page text alone is in batch/ops/00000/document\\.md\\))?, or call firecrawl_batch_export`)
  );
});

test('Batch status cuts an oversized op result before its other fields and marks each kind of cut separately', async t => {
  const marker = '\n\n[Truncated here to fit the 100 KB response limit.]';
  const longTarget = 'https://example.com/search?q=' + 'q'.repeat(150_000);
  const ops = [
    // The result is cut and the longer target stays whole.
    { ...receipt(0, { markdown: 'm'.repeat(30_000) }), target: longTarget.slice(0, 90_000) },
    // No result: the error is cut, and nothing claims a result was cut.
    { ...receipt(1), status: 'failed', error: 'e'.repeat(150_000) },
    // Too large even without its result: the result is left out and the target is cut.
    { ...receipt(2, { markdown: 'm'.repeat(20_000) }), target: longTarget },
  ];
  const api = await startScriptedJobsApi(t, ({ url }) => {
    const offset = Number(url.searchParams.get('offset') ?? 0);
    return {
      success: true,
      job: { id: PAGED_JOB, status: 'completed', counts: { total: 3, completed: 2, failed: 1 } },
      ops: [ops[offset]],
      pagination: { offset, limit: 1, total: 3, hasMore: offset < 2, nextOffset: offset < 2 ? offset + 1 : null },
    };
  });
  const client = await connect(t, api.url);
  const read = async offset => {
    const result = await client.callTool({
      name: 'firecrawl_batch_status',
      arguments: { jobId: PAGED_JOB, includeData: true, offset, limit: 1 },
    });
    assert.ok(Buffer.byteLength(result.content[0].text) <= 100_000);
    return result.structuredContent;
  };

  const cutResult = await read(0);
  const [cut] = cutResult.ops;
  assert.equal(cut.target, ops[0].target);
  assert.ok(cut.data.markdown.endsWith(marker));
  assert.ok(cut.data.markdown.length < 30_000, String(cut.data.markdown.length));
  assert.equal(cut.dataTruncated, true);
  assert.equal(cut.dataBytes, Buffer.byteLength(JSON.stringify(ops[0].data)));
  assert.equal(cut.fieldsTruncated, undefined);

  const cutError = await read(1);
  const [failed] = cutError.ops;
  assert.ok(failed.error.endsWith(marker));
  assert.ok(failed.error.length > 90_000, String(failed.error.length));
  assert.equal(failed.fieldsTruncated, true);
  assert.equal(failed.dataTruncated, undefined);
  assert.equal(failed.dataOmitted, undefined);
  assert.equal(failed.dataBytes, undefined);
  assert.ok(
    cutError.notice.includes(`Op ${failed.id} is over the 100 KB response limit, so its longest fields were cut short (fieldsTruncated).`),
    cutError.notice
  );
  assert.ok(!cutError.notice.includes('KB result'), cutError.notice);
  // Exports hold only completed ops unless asked for all, so the full error needs status "all".
  const exportAll = `firecrawl_batch_export {"jobId":"${PAGED_JOB}","format":"markdown","status":"all","inline":false}`;
  assert.ok(cutError.notice.includes(exportAll), cutError.notice);

  const cutTarget = await read(2);
  const [both] = cutTarget.ops;
  assert.equal(both.data, undefined);
  assert.equal(both.dataOmitted, true);
  assert.equal(both.dataBytes, Buffer.byteLength(JSON.stringify(ops[2].data)));
  assert.equal(both.fieldsTruncated, true);
  assert.equal(both.dataTruncated, undefined);
  assert.ok(both.target.startsWith('https://example.com/search?q=qqq') && both.target.endsWith(marker));
  assert.ok(cutTarget.notice.includes('even without its 21 KB result'), cutTarget.notice);
  assert.ok(cutTarget.notice.includes(exportAll), cutTarget.notice);
});

test('Batch follow-up calls keep the status tag, and a cut result without an op names no markers', async t => {
  let respond;
  const api = await startScriptedJobsApi(t, ({ url }) => respond(url));
  const client = await connect(t, api.url);
  const status = args => client.callTool({ name: 'firecrawl_batch_status', arguments: { jobId: PAGED_JOB, tag: 'docs', includeData: true, ...args } });
  const onePage = { offset: 0, limit: 1, total: 1, hasMore: false, nextOffset: null };

  // Without pagination, a tagged page continues from the requested offset within the tag, not from op indexes.
  respond = () => ({
    success: true,
    job: { id: PAGED_JOB, status: 'completed' },
    ops: Array.from({ length: 40 }, (_, i) => receipt(200 + i, { markdown: 'z'.repeat(5_000) + i })),
  });
  const tagged = await status({ offset: 20, limit: 40 });
  const kept = tagged.structuredContent.ops.length;
  assert.ok(kept > 0 && kept < 40, String(kept));
  assert.ok(
    tagged.structuredContent.notice.includes(
      `firecrawl_batch_status {"jobId":"${PAGED_JOB}","tag":"docs","includeData":true,"offset":${20 + kept},"limit":${kept}}`
    ),
    tagged.structuredContent.notice
  );

  // Exports for a cut result or cut fields keep the tag, so they hold the same ops.
  respond = () => ({ success: true, job: { id: PAGED_JOB, status: 'completed' }, ops: [receipt(3, { markdown: 'm'.repeat(150_000) })], pagination: onePage });
  const cutResult = await status({ limit: 1 });
  assert.equal(cutResult.structuredContent.ops[0].dataTruncated, true);
  assert.ok(
    cutResult.structuredContent.notice.includes(`firecrawl_batch_export {"jobId":"${PAGED_JOB}","tag":"docs","format":"markdown","inline":false}`),
    cutResult.structuredContent.notice
  );
  respond = () => ({
    success: true,
    job: { id: PAGED_JOB, status: 'completed' },
    ops: [{ ...receipt(4), status: 'failed', error: 'e'.repeat(150_000) }],
    pagination: onePage,
  });
  const cutFields = await status({ limit: 1 });
  assert.equal(cutFields.structuredContent.ops[0].fieldsTruncated, true);
  assert.ok(
    cutFields.structuredContent.notice.includes(
      `firecrawl_batch_export {"jobId":"${PAGED_JOB}","tag":"docs","format":"markdown","status":"all","inline":false}`
    ),
    cutFields.structuredContent.notice
  );

  // A result with no op has nothing to carry dataTruncated or dataBytes, so the notice does not name them.
  respond = () => ({ success: true, job: { id: PAGED_JOB, status: 'completed' }, data: [{ markdown: 'd'.repeat(150_000) }] });
  const dataOnly = await client.callTool({
    name: 'firecrawl_batch_create',
    arguments: { ops: [{ op: 'scrape', url: 'https://example.com/a' }], async: false },
  });
  assert.ok(Buffer.byteLength(dataOnly.content[0].text) <= 100_000);
  const shown = dataOnly.structuredContent;
  assert.ok(shown.data[0].markdown.endsWith('\n\n[Truncated here to fit the 100 KB response limit.]'));
  assert.match(shown.notice, /^The first result is 151 KB, over the 100 KB response limit, so it was cut short at a visible marker\. /);
  assert.doesNotMatch(shown.notice, /dataTruncated|dataBytes/);
});

test('Batch results fit ops beside the batch ID when a core job field is too large', async t => {
  const byTag = Object.fromEntries(Array.from({ length: 1_500 }, (_, i) => [
    'tag-' + String(i).padStart(4, '0'),
    { total: 1, queued: 0, running: 0, completed: 1, failed: 0, cancelled: 0 },
  ]));
  const api = await startScriptedJobsApi(t, ({ url }) => ({
    ...statusPage(url, 30, () => undefined),
    job: { id: PAGED_JOB, status: 'completed', counts: { total: 30, completed: 30, byTag } },
  }));
  const client = await connect(t, api.url);
  const result = await client.callTool({ name: 'firecrawl_batch_status', arguments: { jobId: PAGED_JOB, limit: 30 } });
  assert.ok(Buffer.byteLength(result.content[0].text) <= 100_000);
  const shown = result.structuredContent;
  assert.deepEqual(shown.job, { id: PAGED_JOB });
  assert.deepEqual(shown.ops.map(op => op.index), Array.from({ length: 30 }, (_, i) => i));
  assert.deepEqual(shown.pagination, { offset: 0, limit: 30, total: 30, hasMore: false, nextOffset: null });
  assert.match(shown.notice, /only the batch ID is shown/);
});

test('Batch create, run and list keep what fits and name the exact call for the rest', async t => {
  const data = index => ({ markdown: 'z'.repeat(5_000) + index });
  // Synchronous Batch ops go to a batch created first; its first ops answer as a create with ops would.
  let fresh = false;
  const api = await startScriptedJobsApi(t, ({ method, url, body }) => {
    if (method === 'POST' && url.pathname === '/v2/batches' && !body?.ops) {
      fresh = true;
      return { success: true, job: { id: PAGED_JOB, status: 'idle' }, ops: [] };
    }
    if (method === 'POST' && url.pathname === '/v2/batches') {
      return { success: true, job: { id: PAGED_JOB, status: 'completed' }, ops: Array.from({ length: 40 }, (_, i) => receipt(i, data(i))) };
    }
    if (method === 'POST' && url.pathname.endsWith('/ops')) {
      const first = fresh ? 0 : 100;
      fresh = false;
      return { success: true, job: { id: PAGED_JOB, status: 'completed' }, ops: Array.from({ length: 40 }, (_, i) => receipt(first + i, data(i))) };
    }
    return {
      success: true,
      jobs: Array.from({ length: 100 }, (_, i) => ({ id: 'job_' + String(i).padStart(24, '0'), status: 'completed', label: 'l'.repeat(1_500) })),
    };
  });
  const client = await connect(t, api.url);
  const ops = [{ op: 'scrape', url: 'https://example.com/a' }];

  const created = await client.callTool({ name: 'firecrawl_batch_create', arguments: { ops, async: false } });
  assert.ok(Buffer.byteLength(created.content[0].text) <= 100_000);
  const kept = created.structuredContent.ops.length;
  assert.ok(kept > 0 && kept < 40, String(kept));
  for (const op of created.structuredContent.ops) assert.deepEqual(op.data, data(op.index));
  assert.ok(
    created.structuredContent.notice.includes(
      `firecrawl_batch_status {"jobId":"${PAGED_JOB}","includeData":true,"offset":${kept},"limit":${kept}}`
    ),
    created.structuredContent.notice
  );

  const ran = await client.callTool({ name: 'firecrawl_batch_run', arguments: { jobId: PAGED_JOB, ops, async: false } });
  const ranKept = ran.structuredContent.ops.length;
  assert.ok(
    ran.structuredContent.notice.includes(`"offset":${100 + ranKept},"limit":${ranKept}}`),
    ran.structuredContent.notice
  );

  const listed = await client.callTool({ name: 'firecrawl_batch_status', arguments: { limit: 100 } });
  assert.ok(Buffer.byteLength(listed.content[0].text) <= 100_000);
  const listedKept = listed.structuredContent.jobs.length;
  assert.ok(listedKept > 0 && listedKept < 100, String(listedKept));
  assert.ok(listed.structuredContent.notice.includes(`firecrawl_batch_status {"limit":${listedKept}}`), listed.structuredContent.notice);
});

test('Batch scrape ops forward scrape settings and leave scrapeOptions for the API to fold and warn about', async t => {
  const api = await startScriptedJobsApi(t, () => ({ success: true, job: { id: PAGED_JOB, status: 'running' }, ops: [] }));
  const settings = {
    maxAge: 0,
    waitFor: 500,
    timeout: 30_000,
    mobile: true,
    includeTags: ['main'],
    excludeTags: ['nav'],
    location: { country: 'US' },
    skipTlsVerification: true,
  };
  for (const batchTools of [true, 'both']) {
    const client = await connect(t, api.url, undefined, { batchTools });
    await client.callTool({
      name: 'firecrawl_batch_run',
      arguments: {
        jobId: 'new',
        async: true,
        ops: [
          { op: 'scrape', url: 'https://example.com/a', ...settings },
          { op: 'scrape', url: 'https://example.com/b', formats: ['markdown'], scrapeOptions: { maxAge: 0, formats: ['html'] } },
          { op: 'search', query: 'firecrawl', scrapeOptions: { formats: ['markdown'] } },
        ],
      },
    });
    assert.deepEqual(api.seen.at(-1).body.ops, [
      { op: 'scrape', url: 'https://example.com/a', ...settings },
      { op: 'scrape', url: 'https://example.com/b', formats: ['markdown'], scrapeOptions: { maxAge: 0, formats: ['html'] } },
      { op: 'search', query: 'firecrawl', scrapeOptions: { formats: ['markdown'] } },
    ]);

    const { tools } = await client.listTools();
    const opFields = name => tools.find(tool => tool.name === name).inputSchema.properties.ops.items.properties;
    for (const field of Object.keys(settings)) assert.ok(opFields('firecrawl_batch_create')[field], field);
    if (batchTools === 'both') {
      // Jobs keeps the op schema its clients reviewed and passes scrapeOptions through too.
      for (const field of Object.keys(settings)) assert.equal(opFields('firecrawl_job_create')[field], undefined, field);
      await client.callTool({
        name: 'firecrawl_job_run',
        arguments: { jobId: 'new', async: true, ops: [{ op: 'scrape', url: 'https://example.com/c', scrapeOptions: { maxAge: 0 } }] },
      });
      assert.deepEqual(api.seen.at(-1).body.ops, [{ op: 'scrape', url: 'https://example.com/c', scrapeOptions: { maxAge: 0 } }]);
    }
  }
});

test('Batch search and pipe ops send a place-name location, country and lang', async t => {
  const api = await startScriptedJobsApi(t, () => ({ success: true, job: { id: PAGED_JOB, status: 'running' }, ops: [] }));
  const client = await connect(t, api.url, undefined, { batchTools: true });
  const ops = [
    { op: 'search', query: 'bbq', location: 'Austin,Texas,United States' },
    { op: 'search', query: 'cafes', country: 'DE', lang: 'de' },
    { op: 'pipe', query: 'museums', location: 'Paris,France', country: 'FR' },
    { op: 'scrape', url: 'https://example.com/a', location: { country: 'US' } },
  ];
  const result = await client.callTool({ name: 'firecrawl_batch_run', arguments: { jobId: 'new', async: true, ops } });
  assert.notEqual(result.isError, true);
  assert.deepEqual(api.seen.at(-1).body.ops, ops);

  const { tools } = await client.listTools();
  const opFields = tools.find(tool => tool.name === 'firecrawl_batch_run').inputSchema.properties.ops.items.properties;
  assert.match(opFields.location.description, /a place name/);
  assert.ok(opFields.country);
  assert.ok(opFields.lang);
});

test('Batch results say in words when completed pages answered an HTTP error', async t => {
  // An op without a status code stands for an error op from an older API build.
  const op = (id, statusCode) => ({
    id,
    op: 'scrape',
    status: 'completed',
    ...(statusCode === undefined ? { httpError: true } : { statusCode }),
    ...(statusCode >= 400 ? { httpError: true } : {}),
  });
  let counts = { total: 5, completed: 5, failed: 0, httpErrors: 4 };
  let ops = [op('op_1', 404), op('op_2', 404), op('op_3', 503), op('op_4', 200)];
  const api = await startScriptedJobsApi(t, () => ({
    success: true,
    job: { id: PAGED_JOB, status: 'completed', counts },
    ops,
  }));
  const client = await connect(t, api.url, undefined, { batchTools: true });
  const status = async () =>
    (await client.callTool({ name: 'firecrawl_batch_status', arguments: { jobId: PAGED_JOB } })).structuredContent;

  const notice = (await status()).notice;
  assert.match(notice, /^4 completed pages answered an HTTP error \(404 x2, 503 among the ops shown\), so the result is the site's error page/);
  assert.match(notice, /run those ops again in this batch with maxAge: 0/);

  // Without status codes on the ops, the notice gives the count alone.
  ops = [op('op_1'), op('op_2'), op('op_4', 200)];
  counts = { total: 3, completed: 3, failed: 0, httpErrors: 2 };
  assert.match((await status()).notice, /^2 completed pages answered an HTTP error, so the result/);

  // Ops flagged without a code are named, and all errors here are shown.
  ops = [op('op_1', 404), op('op_2')];
  counts = { total: 2, completed: 2, failed: 0, httpErrors: 2 };
  assert.match((await status()).notice, /^2 completed pages answered an HTTP error \(404, 1 without a code\), so/);

  counts = { total: 5, completed: 5, failed: 0, httpErrors: 0 };
  assert.equal((await status()).notice, undefined);
});

test('Batch keeps the HTTP error notice when a response is cut down to the batch ID', async t => {
  const api = await startScriptedJobsApi(t, () => ({
    success: true,
    job: { id: PAGED_JOB, status: 'completed', counts: { total: 1, completed: 1, httpErrors: 1 }, pricing: { note: 'x'.repeat(120_000) } },
    ops: [{ id: 'op_1', op: 'scrape', status: 'completed', statusCode: 404, httpError: true }],
    pagination: { offset: 0, note: 'y'.repeat(120_000) },
  }));
  const client = await connect(t, api.url, undefined, { batchTools: true });
  const { structuredContent } = await client.callTool({ name: 'firecrawl_batch_status', arguments: { jobId: PAGED_JOB } });
  assert.deepEqual(structuredContent.job, { id: PAGED_JOB });
  assert.match(structuredContent.notice, /cut down to the batch ID/);
  assert.match(structuredContent.notice, /1 completed page answered an HTTP error \(404\)/);
});

test('Batch status pages default to 100 ops with or without data; listing and Jobs keep API defaults', async t => {
  const api = await startFakeJobsApi(t);
  const client = await connect(t, api.url, undefined, { batchTools: 'both' });
  const jobId = 'job_0123456789abcdef01234567';
  const limitSent = () => new URL(api.seen.at(-1).url, api.url).searchParams.get('limit');
  for (const includeData of [undefined, true, false]) {
    await client.callTool({ name: 'firecrawl_batch_status', arguments: includeData === undefined ? { jobId } : { jobId, includeData } });
    assert.equal(limitSent(), '100', String(includeData));
  }
  await client.callTool({ name: 'firecrawl_batch_status', arguments: { jobId, limit: 7 } });
  assert.equal(limitSent(), '7');
  await client.callTool({ name: 'firecrawl_batch_status', arguments: {} });
  assert.equal(limitSent(), null);
  await client.callTool({ name: 'firecrawl_job_status', arguments: { jobId } });
  assert.equal(limitSent(), null);

  const { tools } = await client.listTools();
  const limitText = name => tools.find(tool => tool.name === name).inputSchema.properties.limit.description;
  assert.match(limitText('firecrawl_batch_status'), /default 100, max 500/);
  assert.match(limitText('firecrawl_batch_status'), /pagination\.nextOffset/);
  assert.equal(
    limitText('firecrawl_job_status'),
    'Max ops to return when inspecting a job (default 100 with data, max 500), or max jobs when listing recent jobs (jobId omitted, max 100).'
  );

  // With Batch only, the Jobs name is an alias of Batch status, and it still keeps the Jobs default and text.
  const batchOnly = await connect(t, api.url);
  await batchOnly.callTool({ name: 'firecrawl_job_status', arguments: { jobId } });
  assert.equal(limitSent(), null);
  await batchOnly.callTool({ name: 'firecrawl_job_status', arguments: { jobId, limit: 7 } });
  assert.equal(limitSent(), '7');
  await batchOnly.callTool({ name: 'firecrawl_batch_status', arguments: { jobId } });
  assert.equal(limitSent(), '100');
  const aliasTools = (await batchOnly.listTools()).tools;
  assert.equal(
    aliasTools.find(tool => tool.name === 'firecrawl_job_status').inputSchema.properties.limit.description,
    limitText('firecrawl_job_status')
  );
});

test('Batch results keep API warnings and still return ops when the batch details are too large', async t => {
  const warnings = ['ops.0: "query" is not used by scrape ops and was ignored.'];
  const byTag = Object.fromEntries(Array.from({ length: 1_500 }, (_, i) => [
    'tag-' + String(i).padStart(4, '0'),
    { total: 1, queued: 0, running: 0, completed: 1, failed: 0, cancelled: 0 },
  ]));
  const counts = { total: 500, completed: 500 };
  let respond;
  const api = await startScriptedJobsApi(t, ({ url }) => respond(url));
  const client = await connect(t, api.url);
  const ops = [{ op: 'scrape', url: 'https://example.com/a' }];
  const create = () => client.callTool({ name: 'firecrawl_batch_create', arguments: { ops } });

  respond = () => ({ success: true, job: { id: PAGED_JOB, status: 'running' }, ops: [receipt(0)], warnings });
  assert.deepEqual((await create()).structuredContent.warnings, warnings);
  const ran = await client.callTool({ name: 'firecrawl_batch_run', arguments: { jobId: PAGED_JOB, ops } });
  assert.deepEqual(ran.structuredContent.warnings, warnings);

  // Per-tag counts alone are over the limit, so only the core job fields stay.
  const bigJob = { id: PAGED_JOB, status: 'completed', counts, byTag };
  respond = () => ({ success: true, job: bigJob, ops: Array.from({ length: 30 }, (_, i) => receipt(i)), warnings });
  const created = await create();
  assert.ok(Buffer.byteLength(created.content[0].text) <= 100_000);
  assert.ok(!('byTag' in created.structuredContent.job), 'per-tag counts are left out');
  assert.deepEqual(created.structuredContent.job, { id: PAGED_JOB, status: 'completed', counts });
  assert.equal(created.structuredContent.ops.length, 30);
  assert.deepEqual(created.structuredContent.warnings, warnings);
  assert.match(created.structuredContent.notice, /only the batch's id, status, counts and pricing are shown/);

  respond = url => ({ ...statusPage(url, 500, () => undefined), job: bigJob });
  const page = await client.callTool({ name: 'firecrawl_batch_status', arguments: { jobId: PAGED_JOB, limit: 500 } });
  const kept = page.structuredContent.ops.length;
  assert.ok(kept > 0 && kept < 500, String(kept));
  assert.deepEqual(page.structuredContent.pagination, { offset: 0, limit: kept, total: 500, hasMore: true, nextOffset: kept });

  // Thousands of warnings leave room for the ops and say how many were left out.
  const many = Array.from({ length: 3_000 }, (_, i) => `ops.${i}: "query" is not used by scrape ops and was ignored.`);
  respond = () => ({ success: true, job: { id: PAGED_JOB, status: 'running' }, ops: [receipt(0)], warnings: many });
  const noisy = await create();
  assert.ok(Buffer.byteLength(noisy.content[0].text) <= 100_000);
  assert.equal(noisy.structuredContent.ops.length, 1);
  const shown = noisy.structuredContent.warnings;
  assert.ok(shown.length > 1 && shown.length < many.length, String(shown.length));
  assert.deepEqual(shown.slice(0, -1), many.slice(0, shown.length - 1));
  assert.equal(shown.at(-1), `${many.length - shown.length + 1} more warnings were left out to stay under the 100 KB response limit.`);

  // When even the core job fields are too large, the ops are fitted beside the batch ID and warnings.
  const bigCounts = { note: 'c'.repeat(120_000) };
  respond = () => ({ success: true, job: { id: PAGED_JOB, status: 'running', counts: bigCounts }, ops: [receipt(0)], warnings });
  const idOnly = await create();
  assert.ok(Buffer.byteLength(idOnly.content[0].text) <= 100_000);
  assert.deepEqual(idOnly.structuredContent.job, { id: PAGED_JOB });
  assert.deepEqual(idOnly.structuredContent.ops.map(op => op.id), [receipt(0).id]);
  assert.deepEqual(idOnly.structuredContent.warnings, warnings);
  assert.match(idOnly.structuredContent.notice, /only the batch ID is shown/);

  // When not even one op fits beside the batch ID, the batch ID and warnings remain.
  const unfit = { ...receipt(0), timings: Array.from({ length: 30_000 }, (_, i) => i) };
  respond = () => ({ success: true, job: { id: PAGED_JOB, status: 'running', counts: bigCounts }, ops: [unfit], warnings });
  const minimal = await create();
  assert.ok(Buffer.byteLength(minimal.content[0].text) <= 100_000);
  assert.deepEqual(minimal.structuredContent.job, { id: PAGED_JOB });
  assert.deepEqual(minimal.structuredContent.warnings, warnings);
  assert.ok(
    minimal.structuredContent.notice.endsWith(`Read ops with firecrawl_batch_status {"jobId":"${PAGED_JOB}","offset":0,"limit":10}.`),
    minimal.structuredContent.notice
  );
});
