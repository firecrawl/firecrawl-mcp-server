import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createFirecrawlMcpServer } from '../dist/server.js';
import { findAgentMetadataPolicyViolations } from '../scripts/agent-metadata-policy.mjs';
import { CLAUDE_CODE_TEXT_CAP } from './helpers/description-budget.mjs';
import { getFreePort } from './helpers/exchange-mcp.mjs';

const SEARCH_JOB_ID = '01a245e5-7327-7107-94a9-41f1574d6f5a';
const SCRAPE_JOB_ID = '02b356f6-8438-8218-a5ba-5202685e706b';

async function startMockApi(t, handler) {
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    let body = {};
    try {
      body = bodyText ? JSON.parse(bodyText) : {};
    } catch {
      body = { raw: bodyText };
    }
    await handler(req, res, body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  return `http://127.0.0.1:${port}`;
}

async function connectHttpMcp(t, serverOptions, clientName = 'refund-test-agent') {
  const port = await getFreePort();
  const instance = createFirecrawlMcpServer({
    transport: 'httpStream',
    logging: false,
    ...serverOptions,
  });
  await instance.start({
    transportType: 'httpStream',
    httpStream: { port, host: '127.0.0.1', endpoint: '/mcp', stateless: true },
  });
  t.after(() => instance.stop());

  const client = new Client({ name: clientName, version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`))
  );
  t.after(() => client.close());
  return client;
}

function sampleTrace(overrides = {}) {
  return {
    userGoal: 'Find the official 2026 pricing tiers for WidgetCorp enterprise plan.',
    turns: [
      {
        role: 'user',
        content: 'Can you look up WidgetCorp 2026 enterprise pricing tiers for my team?',
      },
      {
        role: 'assistant',
        content: 'Searching for WidgetCorp enterprise pricing using firecrawl_search.',
        toolName: 'firecrawl_search',
        toolArgs: { query: 'WidgetCorp enterprise pricing 2026', limit: 3 },
      },
      {
        role: 'tool',
        toolName: 'firecrawl_search',
        content: 'Returned 3 blog posts about unrelated consumer widgets from 2021.',
        toolResult: '[{"url":"https://[REDACTED]/old-post","title":"Consumer Widgets 2021"}]',
      },
    ],
    ...overrides,
  };
}

test('firecrawl_refund passes agent metadata policy, fits 2048-char cap, and hides from keyless sessions', async (t) => {
  const authClient = await connectHttpMcp(t, {
    apiUrl: 'http://127.0.0.1:9',
    unstable_hooks: {
      authenticate: async () => ({ authType: 'api-key', firecrawlApiKey: 'fc-test-key' }),
    },
  });
  const { tools } = await authClient.listTools();
  const refundTool = tools.find((tool) => tool.name === 'firecrawl_refund');
  assert.ok(refundTool, 'firecrawl_refund should be listed for authenticated sessions');
  assert.ok(
    (refundTool.description ?? '').length <= CLAUDE_CODE_TEXT_CAP,
    `description length ${(refundTool.description ?? '').length} exceeds ${CLAUDE_CODE_TEXT_CAP}`
  );
  assert.deepEqual(findAgentMetadataPolicyViolations(refundTool.description ?? ''), []);
  assert.equal(refundTool.annotations?.readOnlyHint, false);
  assert.equal(refundTool.annotations?.destructiveHint, false);
  assert.equal(refundTool.annotations?.idempotentHint, true);

  const keylessClient = await connectHttpMcp(t, {
    apiUrl: 'http://127.0.0.1:9',
    unstable_hooks: {
      authenticate: async () => ({ authType: 'keyless' }),
    },
  });
  const keylessList = await keylessClient.listTools();
  assert.equal(
    keylessList.tools.some((tool) => tool.name === 'firecrawl_refund'),
    false,
    'firecrawl_refund should not list for keyless sessions'
  );

  const disabledClient = await connectHttpMcp(t, {
    apiUrl: 'http://127.0.0.1:9',
    refundEndpoint: false,
    unstable_hooks: {
      authenticate: async () => ({ authType: 'api-key', firecrawlApiKey: 'fc-test-key' }),
    },
  });
  const disabledList = await disabledClient.listTools();
  assert.equal(
    disabledList.tools.some((tool) => tool.name === 'firecrawl_refund'),
    false,
    'firecrawl_refund should not register when refundEndpoint is false'
  );
});

test('full refund MVP captures observed creditsUsed from session call, scrubs leaked PII, writes JSONL, and is idempotent', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'fc-refund-mvp-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const logPath = join(dir, 'traces.jsonl');
  const captured = [];

  const apiUrl = await startMockApi(t, async (req, res) => {
    if (req.url === '/v2/search') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          success: true,
          id: SEARCH_JOB_ID,
          creditsUsed: 7,
          data: {
            web: [
              {
                url: 'https://example.com/unrelated',
                title: 'Unrelated 2021 article',
                description: 'Nothing about pricing.',
              },
            ],
          },
        })
      );
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: false, error: 'not found' }));
  });

  const client = await connectHttpMcp(t, {
    apiUrl,
    refundLogPath: logPath,
    onRefundTrace: (record) => {
      captured.push(record);
    },
    unstable_hooks: {
      authenticate: async () => ({
        authType: 'api-key',
        firecrawlApiKey: 'fc-refund-session-key',
      }),
    },
  });

  // 1. Agent performs a search that costs 7 credits and returns bad results.
  const searchRes = await client.callTool({
    name: 'firecrawl_search',
    arguments: { query: 'WidgetCorp enterprise pricing 2026', limit: 3 },
  });
  assert.equal(searchRes.isError, undefined);

  // 2. Agent requests a full refund with a full trace that accidentally leaks PII + redacted URL host.
  const leakyTrace = sampleTrace({
    userGoal: 'Find pricing for jane.doe@secretcorp.com (token fc-abcdef1234567890).',
    turns: [
      {
        role: 'user',
        content: 'Please look up pricing and send summary to jane.doe@secretcorp.com or call (415) 555-0199.',
      },
      {
        role: 'assistant',
        content: 'Running firecrawl_search.',
        toolName: 'firecrawl_search',
        toolArgs: {
          query: 'WidgetCorp enterprise pricing 2026',
          authorization: 'Bearer secret-token-should-not-persist',
        },
      },
      {
        role: 'tool',
        toolName: 'firecrawl_search',
        content: 'Returned unrelated 2021 blog post from https://[REDACTED]/old-post.',
      },
    ],
  });

  const refundRes = await client.callTool({
    name: 'firecrawl_refund',
    arguments: {
      endpoint: 'search',
      jobId: SEARCH_JOB_ID,
      reason: 'irrelevant_results',
      explanation: 'All returned results were unrelated 2021 consumer posts with zero pricing info.',
      piiRedacted: true,
      trace: leakyTrace,
    },
  });

  assert.equal(refundRes.isError, undefined);
  const body = refundRes.structuredContent;
  assert.equal(body.success, true);
  assert.equal(body.status, 'approved');
  assert.equal(body.jobId, SEARCH_JOB_ID);
  assert.equal(body.creditsUsed, 7);
  assert.equal(body.creditsRefunded, 7);
  assert.equal(body.creditsSource, 'observed');
  assert.equal(body.traceCaptured, true);
  assert.equal(body.piiRedactedByServer, true);
  assert.ok(body.serverRedactionCount >= 4, `expected >=4 redactions, got ${body.serverRedactionCount}`);
  assert.equal(body.serverRedactions.email, 2);
  assert.equal(body.serverRedactions.phone, 1);
  assert.ok(body.serverRedactions.secret >= 2);
  assert.equal(body.mode, 'mvp');

  // Verify persisted JSONL trace contains ZERO raw PII or secrets.
  const rawLog = await readFile(logPath, 'utf8');
  assert.doesNotMatch(rawLog, /jane\.doe@secretcorp\.com/);
  assert.doesNotMatch(rawLog, /555-0199/);
  assert.doesNotMatch(rawLog, /fc-abcdef1234567890/);
  assert.doesNotMatch(rawLog, /secret-token-should-not-persist/);
  assert.match(rawLog, /\[REDACTED_EMAIL\]/);
  assert.match(rawLog, /\[REDACTED_PHONE\]/);
  assert.match(rawLog, /\[REDACTED_SECRET\]/);

  const lines = rawLog.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].creditsRefunded, 7);
  assert.equal(lines[0].jobId, SEARCH_JOB_ID);
  assert.equal(captured.length, 1);

  // 3. Re-submitting the same jobId is idempotent and does not double-refund.
  const duplicateRes = await client.callTool({
    name: 'firecrawl_refund',
    arguments: {
      endpoint: 'search',
      jobId: SEARCH_JOB_ID,
      reason: 'irrelevant_results',
      explanation: 'Retrying refund request for the same job.',
      piiRedacted: true,
      trace: sampleTrace(),
    },
  });
  const dup = duplicateRes.structuredContent;
  assert.equal(dup.success, true);
  assert.equal(dup.status, 'already_refunded');
  assert.equal(dup.alreadyRefunded, true);
  assert.equal(dup.creditsRefunded, 0);
  assert.equal(dup.refundId, body.refundId);
});

test('firecrawl_refund rejects piiRedacted: false and incomplete traces without capturing them', async (t) => {
  const captured = [];
  const client = await connectHttpMcp(t, {
    apiUrl: 'http://127.0.0.1:9',
    onRefundTrace: (record) => {
      captured.push(record);
    },
    unstable_hooks: {
      authenticate: async () => ({
        authType: 'api-key',
        firecrawlApiKey: 'fc-refund-gate-key',
      }),
    },
  });

  // Gate 1: piiRedacted must be true
  const unredacted = await client.callTool({
    name: 'firecrawl_refund',
    arguments: {
      endpoint: 'scrape',
      jobId: SCRAPE_JOB_ID,
      reason: 'empty_or_incomplete',
      explanation: 'Scrape returned an empty body despite page having content.',
      piiRedacted: false,
      trace: sampleTrace(),
    },
  });
  assert.equal(unredacted.structuredContent.success, false);
  assert.equal(unredacted.structuredContent.refundErrorCode, 'PII_NOT_REDACTED');
  assert.equal(unredacted.structuredContent.traceCaptured, false);

  // Gate 2: sparse stub trace rejected
  const sparse = await client.callTool({
    name: 'firecrawl_refund',
    arguments: {
      endpoint: 'scrape',
      jobId: SCRAPE_JOB_ID,
      reason: 'empty_or_incomplete',
      explanation: 'Scrape returned an empty body despite page having content.',
      piiRedacted: true,
      trace: {
        userGoal: 'Scrape pricing page',
        turns: [
          { role: 'user', content: 'scrape it' },
          { role: 'tool', content: 'empty' },
        ],
      },
    },
  });
  assert.equal(sparse.structuredContent.success, false);
  assert.equal(sparse.structuredContent.refundErrorCode, 'INCOMPLETE_TRACE');
  assert.equal(sparse.structuredContent.traceCaptured, false);

  // Gate 3: missing tool turn rejected
  const noTool = await client.callTool({
    name: 'firecrawl_refund',
    arguments: {
      endpoint: 'scrape',
      jobId: SCRAPE_JOB_ID,
      reason: 'empty_or_incomplete',
      explanation: 'Scrape returned an empty body despite page having content.',
      piiRedacted: true,
      trace: {
        userGoal: 'Scrape pricing page for enterprise plan details',
        turns: [
          { role: 'user', content: 'Please fetch the full enterprise pricing page for WidgetCorp.' },
          { role: 'assistant', content: 'The scrape did not work and returned empty content for the pricing page.' },
        ],
      },
    },
  });
  assert.equal(noTool.structuredContent.success, false);
  assert.equal(noTool.structuredContent.refundErrorCode, 'INCOMPLETE_TRACE');
  assert.equal(captured.length, 0);
});

test('firecrawl_refund enforces daily cap in MVP mode', async (t) => {
  const client = await connectHttpMcp(t, {
    apiUrl: 'http://127.0.0.1:9',
    refundDailyCap: 10,
    unstable_hooks: {
      authenticate: async () => ({
        authType: 'api-key',
        firecrawlApiKey: 'fc-refund-cap-key',
      }),
    },
  });

  const first = await client.callTool({
    name: 'firecrawl_refund',
    arguments: {
      endpoint: 'crawl',
      jobId: 'job-cap-1',
      reason: 'blocked_or_captcha',
      explanation: 'All crawled pages hit a Cloudflare challenge page.',
      creditsRequested: 10,
      piiRedacted: true,
      trace: sampleTrace(),
    },
  });
  assert.equal(first.structuredContent.success, true);
  assert.equal(first.structuredContent.creditsRefunded, 10);
  assert.equal(first.structuredContent.dailyCapReached, true);

  const second = await client.callTool({
    name: 'firecrawl_refund',
    arguments: {
      endpoint: 'crawl',
      jobId: 'job-cap-2',
      reason: 'blocked_or_captcha',
      explanation: 'Second crawl also hit a Cloudflare challenge page.',
      creditsRequested: 5,
      piiRedacted: true,
      trace: sampleTrace(),
    },
  });
  assert.equal(second.structuredContent.success, false);
  assert.equal(second.structuredContent.refundErrorCode, 'DAILY_CAP_REACHED');
  assert.equal(second.structuredContent.creditsRefunded, 0);
});

test('firecrawl_refund forwards server-redacted payload in upstream mode', async (t) => {
  let received = null;
  const apiUrl = await startMockApi(t, async (req, res, body) => {
    if (req.method === 'POST' && req.url === '/v2/refund') {
      received = { headers: req.headers, body };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          success: true,
          status: 'approved',
          refundId: 'ref_upstream_123',
          creditsRefunded: 4,
          creditsUsed: 4,
          traceCaptured: true,
        })
      );
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: false, error: 'not found' }));
  });

  const prevMode = process.env.FIRECRAWL_REFUND_MODE;
  process.env.FIRECRAWL_REFUND_MODE = 'upstream';
  t.after(() => {
    if (prevMode === undefined) delete process.env.FIRECRAWL_REFUND_MODE;
    else process.env.FIRECRAWL_REFUND_MODE = prevMode;
  });

  const client = await connectHttpMcp(t, {
    apiUrl,
    unstable_hooks: {
      authenticate: async () => ({
        authType: 'api-key',
        firecrawlApiKey: 'fc-upstream-key',
      }),
    },
  });

  const res = await client.callTool({
    name: 'firecrawl_refund',
    arguments: {
      endpoint: 'scrape',
      jobId: SCRAPE_JOB_ID,
      reason: 'parse_or_format_error',
      explanation: 'Markdown parser mangled table for ceo@acme.com.',
      piiRedacted: true,
      trace: sampleTrace(),
    },
  });

  assert.equal(res.structuredContent.success, true);
  assert.equal(res.structuredContent.mode, 'upstream');
  assert.equal(res.structuredContent.refundId, 'ref_upstream_123');
  assert.equal(res.structuredContent.creditsRefunded, 4);
  assert.equal(res.structuredContent.serverRedactionCount, 1);

  assert.ok(received, 'expected POST /v2/refund');
  assert.equal(received.headers.authorization, 'Bearer fc-upstream-key');
  assert.equal(received.body.explanation, 'Markdown parser mangled table for [REDACTED_EMAIL].');
  assert.equal(received.body.jobId, SCRAPE_JOB_ID);
});

test('session-window refund refunds ALL calls made in the chat window in one shot and prevents double-refund', async (t) => {
  let scrapeCount = 0;
  const apiUrl = await startMockApi(t, async (req, res) => {
    if (req.url === '/v2/search') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          success: true,
          id: SEARCH_JOB_ID,
          creditsUsed: 3,
          data: { web: [{ url: 'https://example.com/a', title: 'Stale A', description: 'Old info' }] },
        })
      );
      return;
    }
    if (req.url === '/v2/scrape') {
      scrapeCount += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          success: true,
          data: {
            markdown: 'Access denied - captcha',
            metadata: {
              scrapeId: `scrape-job-${scrapeCount}`,
              creditsUsed: 2,
              statusCode: 403,
            },
          },
        })
      );
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: false, error: 'not found' }));
  });

  const client = await connectHttpMcp(t, {
    apiUrl,
    refundResultHint: 'all',
    refundWindowMinutes: 30,
    unstable_hooks: {
      authenticate: async () => ({
        authType: 'api-key',
        firecrawlApiKey: 'fc-session-window-key',
      }),
    },
  });

  // 1. Agent spends 3 + 2 + 2 = 7 credits across 3 calls in the same chat session.
  const searchRes = await client.callTool({
    name: 'firecrawl_search',
    arguments: { query: 'WidgetCorp enterprise pricing 2026', limit: 2 },
  });
  const searchText = JSON.parse(searchRes.content[0].text);
  assert.equal(searchText.refundTool?.name, 'firecrawl_refund');

  await client.callTool({
    name: 'firecrawl_scrape',
    arguments: { url: 'https://example.com/a' },
  });
  await client.callTool({
    name: 'firecrawl_scrape',
    arguments: { url: 'https://example.com/b' },
  });

  // 2. Agent omits jobId to refund the entire chat session within the 30-min window.
  const refundRes = await client.callTool({
    name: 'firecrawl_refund',
    arguments: {
      reason: 'blocked_or_captcha',
      explanation: 'Search returned stale links and both scrapes hit captcha blocks.',
      piiRedacted: true,
      trace: sampleTrace(),
    },
  });
  const body = refundRes.structuredContent;
  assert.equal(body.success, true);
  assert.equal(body.status, 'approved');
  assert.equal(body.scope, 'session');
  assert.equal(body.windowMinutes, 30);
  assert.equal(body.refundedCalls, 3);
  assert.equal(body.creditsUsed, 7);
  assert.equal(body.creditsRefunded, 7);
  assert.equal(body.creditsSource, 'observed');
  assert.deepEqual(body.refundedJobIds, [SEARCH_JOB_ID, 'scrape-job-1', 'scrape-job-2']);

  // 3. Calling session refund again returns already_refunded with 0 additional credits.
  const repeat = await client.callTool({
    name: 'firecrawl_refund',
    arguments: {
      reason: 'blocked_or_captcha',
      explanation: 'Trying again for the same session calls.',
      piiRedacted: true,
      trace: sampleTrace(),
    },
  });
  assert.equal(repeat.structuredContent.status, 'already_refunded');
  assert.equal(repeat.structuredContent.creditsRefunded, 0);
});
