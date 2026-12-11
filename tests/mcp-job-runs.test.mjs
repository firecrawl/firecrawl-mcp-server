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
