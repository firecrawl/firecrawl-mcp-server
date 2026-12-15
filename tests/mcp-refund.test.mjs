import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createFirecrawlMcpServer } from '../dist/server.js';
import { extractBilledCall, extractBilledCalls, RefundSessionLedger } from '../dist/refund.js';
import { findAgentMetadataPolicyViolations } from '../scripts/agent-metadata-policy.mjs';
import { CLAUDE_CODE_TEXT_CAP } from './helpers/description-budget.mjs';
import { getFreePort, startStdio } from './helpers/exchange-mcp.mjs';

const SEARCH_JOB_ID = '01a245e5-7327-7107-94a9-41f1574d6f5a';
const SCRAPE_JOB_ID = '02b356f6-8438-8218-a5ba-5202685e706b';
const AUTH = {
  authenticate: async () => ({ authType: 'api-key', firecrawlApiKey: 'fc-test-key' }),
};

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

async function connectHttpMcp(t, serverOptions) {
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

  const client = new Client({ name: 'refund-test-agent', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`))
  );
  t.after(() => client.close());
  return client;
}

/**
 * The real stdio entrypoint against a mock API: one client per process, so
 * the refund ledger keys on the process and session claims need no job IDs.
 */
/**
 * Transport-selection variables cleared so a stdio child never starts HTTP,
 * and refund settings cleared so the tests see the defaults they assume.
 */
const STDIO_ENV = {
  CLOUD_SERVICE: '',
  HTTP_STREAMABLE_SERVER: '',
  SSE_LOCAL: '',
  FASTMCP_ENDPOINT: '',
  FIRECRAWL_REFUND_WINDOW_MINUTES: '',
  FIRECRAWL_REFUND_RESULT_HINT: '',
  FIRECRAWL_REFUND_API_URL: '',
};

async function startStdioRefund(t, apiUrl, extraEnv = {}) {
  const { client } = await startStdio(t, {
    ...STDIO_ENV,
    FIRECRAWL_API_KEY: 'fc-test-key',
    FIRECRAWL_API_URL: apiUrl,
    FIRECRAWL_REFUND_ENABLED: 'true',
    ...extraEnv,
  });
  return {
    callTool: ({ name, arguments: args }) => client.request('tools/call', { name, arguments: args }),
  };
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

/** Mock Firecrawl API: billed search and scrape plus a recording /v2/refund. */
function mockApiWithRefund(received) {
  return async (req, res, body) => {
    if (req.url === '/v2/search') {
      return json(res, 200, {
        success: true,
        id: SEARCH_JOB_ID,
        creditsUsed: 3,
        conversationId: 'conv-upstream-1',
        data: { web: [{ url: 'https://example.com', title: 'Bad', description: 'Wrong' }] },
      });
    }
    if (req.url === '/v2/scrape') {
      return json(res, 200, {
        success: true,
        data: {
          markdown: 'Access denied - captcha',
          metadata: { scrapeId: SCRAPE_JOB_ID, creditsUsed: 2, statusCode: 403 },
        },
      });
    }
    if (req.method === 'POST' && req.url === '/v2/refund') {
      received.push({ headers: req.headers, body });
      return json(res, 200, {
        success: true,
        status: 'approved',
        refundId: 'ref_upstream_123',
        refundedCalls: body.jobIds?.length ?? 1,
        refundedJobIds: body.jobIds ?? [body.jobId],
        creditsRefunded: 5,
        creditsUsed: 5,
        creditsRefundedToday: 5,
        dailyRefundCap: 100,
        claimRecorded: true,
        message: 'Approved refund of 5 credits across 2 calls.',
        serverOnlyField: 'must not leak into tool output',
      });
    }
    json(res, 404, { success: false, error: 'not found' });
  };
}

test('firecrawl_refund is off by default, hidden from keyless sessions, and abides by directory policies when enabled', async (t) => {
  const defaultClient = await connectHttpMcp(t, {
    apiUrl: 'http://127.0.0.1:9',
    unstable_hooks: AUTH,
  });
  const defaultList = await defaultClient.listTools();
  assert.equal(
    defaultList.tools.some((tool) => tool.name === 'firecrawl_refund'),
    false,
    'firecrawl_refund must not be registered unless refundEndpoint is true'
  );

  const authClient = await connectHttpMcp(t, {
    apiUrl: 'http://127.0.0.1:9',
    refundEndpoint: true,
    unstable_hooks: AUTH,
  });
  const { tools } = await authClient.listTools();
  const refundTool = tools.find((tool) => tool.name === 'firecrawl_refund');
  assert.ok(refundTool, 'firecrawl_refund should be listed when enabled');
  const description = refundTool.description ?? '';
  assert.ok(
    description.length <= CLAUDE_CODE_TEXT_CAP,
    `description length ${description.length} exceeds ${CLAUDE_CODE_TEXT_CAP}`
  );
  assert.deepEqual(findAgentMetadataPolicyViolations(description), []);
  assert.match(description, /ask the user in the current turn/i);
  assert.match(description, /only after they say yes in that turn/i);
  assert.match(description, /do not include chat history/i);
  assert.match(description, /zero-data-retention/i);
  assert.equal(refundTool.annotations?.readOnlyHint, false);
  assert.equal(refundTool.annotations?.destructiveHint, false);
  assert.equal(refundTool.annotations?.idempotentHint, true);
  assert.equal(refundTool.annotations?.openWorldHint, false);

  // OpenAI Security & Privacy + Anthropic Directory §1.E/§1.G: job IDs and a
  // reason code only. No transcript, prior turns, objective, or free text.
  // The thread (conversationId) is the hosted service's own argument and
  // lineage header, never a core field or an API body field.
  const props = Object.keys(refundTool.inputSchema?.properties ?? {}).sort();
  assert.deepEqual(props, [
    'endpoint',
    'jobId',
    'jobIds',
    'reason',
    'scope',
    'userConsent',
    'windowMinutes',
  ]);

  const keylessClient = await connectHttpMcp(t, {
    apiUrl: 'http://127.0.0.1:9',
    refundEndpoint: true,
    unstable_hooks: {
      authenticate: async () => ({ authType: 'keyless' }),
    },
  });
  const keylessList = await keylessClient.listTools();
  assert.equal(
    keylessList.tools.some((tool) => tool.name === 'firecrawl_refund'),
    false
  );
});

test('a consented session claim forwards only observed job IDs, the reason, and consent to POST /v2/refund', async (t) => {
  const received = [];
  const apiUrl = await startMockApi(t, mockApiWithRefund(received));
  const client = await startStdioRefund(t, apiUrl, { FIRECRAWL_REFUND_RESULT_HINT: 'all' });

  const searchRes = await client.callTool({
    name: 'firecrawl_search',
    arguments: { query: 'WidgetCorp enterprise pricing 2026', limit: 2 },
  });
  const searchText = JSON.parse(searchRes.content[0].text);
  assert.equal(searchText.refundTool?.name, 'firecrawl_refund');
  assert.match(searchText.refundTool?.when ?? '', /ask the user in this turn/i);
  assert.match(searchText.refundTool?.when ?? '', /do not include chat history/i);

  await client.callTool({
    name: 'firecrawl_scrape',
    arguments: { url: 'https://example.com/a' },
  });

  const refundRes = await client.callTool({
    name: 'firecrawl_refund',
    arguments: { reason: 'blocked_or_captcha', userConsent: true },
  });
  const body = refundRes.structuredContent;
  assert.equal(body.success, true);
  assert.equal(body.status, 'approved');
  assert.equal(body.scope, 'session');
  assert.equal(body.windowMinutes, 30);
  assert.equal(body.refundId, 'ref_upstream_123');
  assert.equal(body.creditsRefunded, 5);
  assert.equal(body.claimRecorded, true);
  assert.equal('serverOnlyField' in body, false);
  assert.equal('mode' in body, false);

  assert.equal(received.length, 1);
  assert.equal(received[0].headers.authorization, 'Bearer fc-test-key');
  assert.deepEqual(Object.keys(received[0].body).sort(), [
    'endpoint',
    'jobIds',
    'origin',
    'reason',
    'scope',
    'userConsent',
    'windowMinutes',
  ]);
  assert.deepEqual(received[0].body.jobIds, [SEARCH_JOB_ID, SCRAPE_JOB_ID]);
  assert.equal(JSON.stringify(received[0].body).includes('conversationId'), false);
  assert.equal(received[0].body.reason, 'blocked_or_captcha');
  assert.equal(received[0].body.userConsent, true);

  // A repeated session claim does not resend refunded job IDs.
  const repeat = await client.callTool({
    name: 'firecrawl_refund',
    arguments: { reason: 'blocked_or_captcha', userConsent: true },
  });
  assert.equal(repeat.structuredContent.status, 'already_refunded');
  assert.equal(repeat.structuredContent.creditsRefunded, 0);
  assert.equal(received.length, 1);
});

test('explicit jobIds from earlier results are claimed even when this server process never observed them', async (t) => {
  const received = [];
  const apiUrl = await startMockApi(t, mockApiWithRefund(received));
  const client = await connectHttpMcp(t, {
    apiUrl,
    refundEndpoint: true,
    unstable_hooks: AUTH,
  });
  // A fresh process (for example `codex exec resume`) has an empty ledger, so
  // the agent names the jobs from the results it still has in context.
  const earlierJobId = '03c467a7-9549-7329-b6cb-6313796f817c';
  await client.callTool({
    name: 'firecrawl_search',
    arguments: { query: 'WidgetCorp enterprise pricing 2026', limit: 2 },
  });
  const res = await client.callTool({
    name: 'firecrawl_refund',
    arguments: { jobIds: [earlierJobId, SEARCH_JOB_ID], reason: 'stale_data', userConsent: true },
  });
  assert.equal(res.structuredContent.success, true);
  assert.equal(received.length, 1);
  assert.deepEqual(received[0].body.jobIds, [earlierJobId, SEARCH_JOB_ID]);
  assert.equal(received[0].body.scope, 'session');
});

test('nothing leaves the session without consent, without observed calls, or for ZDR calls', async (t) => {
  const received = [];
  const apiUrl = await startMockApi(t, mockApiWithRefund(received));
  const client = await startStdioRefund(t, apiUrl);

  const noCalls = await client.callTool({
    name: 'firecrawl_refund',
    arguments: { reason: 'other', userConsent: true },
  });
  assert.equal(noCalls.structuredContent.refundErrorCode, 'NO_ELIGIBLE_CALLS');

  await client.callTool({
    name: 'firecrawl_search',
    arguments: { query: 'WidgetCorp enterprise pricing 2026', limit: 2 },
  });
  const noConsent = await client.callTool({
    name: 'firecrawl_refund',
    arguments: { reason: 'irrelevant_results', userConsent: false },
  });
  assert.equal(noConsent.structuredContent.refundErrorCode, 'USER_CONSENT_REQUIRED');
  assert.equal(noConsent.structuredContent.retryable, true);
  assert.equal(noConsent.structuredContent.claimRecorded, false);

  const missingJobId = await client.callTool({
    name: 'firecrawl_refund',
    arguments: { scope: 'job', reason: 'irrelevant_results', userConsent: true },
  });
  assert.equal(missingJobId.structuredContent.refundErrorCode, 'MISSING_JOB_ID');

  await client.callTool({
    name: 'firecrawl_scrape',
    arguments: { url: 'https://private-zdr.example/report', zeroDataRetention: true },
  });
  const zdr = await client.callTool({
    name: 'firecrawl_refund',
    arguments: { jobId: SCRAPE_JOB_ID, reason: 'blocked_or_captcha', userConsent: true },
  });
  assert.equal(zdr.structuredContent.refundErrorCode, 'ZDR_NOT_ELIGIBLE');

  assert.equal(received.length, 0, 'no claim may reach /v2/refund from these gates');
});

test('a job submitted with zeroDataRetention stays ZDR in the ledger when its completed task result arrives without arguments', () => {
  const ledger = new RefundSessionLedger();
  const crawlId = '04d578b8-a65a-7b3a-c7dc-7424807a928d';
  const submitted = extractBilledCall(
    'firecrawl_crawl',
    { structuredContent: { success: true, id: crawlId, status: 'scraping' } },
    { url: 'https://private.example', zeroDataRetention: true }
  );
  assert.equal(submitted.zeroDataRetention, true);
  ledger.record(submitted);

  // The tasks extension's completed hook has the result but not the arguments.
  const completed = extractBilledCall(
    'firecrawl_crawl',
    { structuredContent: { success: true, id: crawlId, status: 'completed', creditsUsed: 12 } },
    undefined
  );
  assert.equal(completed.zeroDataRetention, undefined);
  ledger.record(completed);

  const merged = ledger.findByJobId(crawlId);
  assert.equal(merged.creditsUsed, 12);
  assert.equal(merged.zeroDataRetention, true);
  assert.equal(merged.at, submitted.at, 'the job keeps its first observation time');
});

test('a batched alexandria_library_read yields one ledger entry per returned capability', () => {
  const entries = extractBilledCalls(
    'alexandria_library_read',
    {
      structuredContent: {
        success: true,
        data: {
          alexandria: [
            { provider: 'fred', capability: 'series/observations', feedbackRef: 'ref-a', creditsUsed: 2 },
            { provider: 'sec', capability: 'filings/search', feedbackRef: 'ref-b' },
            { provider: 'bad', capability: 'x', error: { code: 'failed' } },
          ],
        },
      },
    },
    { calls: [] }
  );
  assert.deepEqual(
    entries.map((e) => [e.jobId, e.creditsUsed, e.creditsSource]),
    [['ref-a', 2, 'observed'], ['ref-b', 1, 'estimated']]
  );
});

test('firecrawl_scrape with an alexandria body is recorded as an alexandria call', () => {
  const entry = extractBilledCall(
    'firecrawl_scrape',
    { structuredContent: { success: true, data: { alexandria: [{ feedbackRef: 'ref-legacy', data: {} }] } } },
    { alexandria: { provider: 'fred', capability: 'series/observations' } }
  );
  assert.equal(entry.endpoint, 'alexandria');
  assert.equal(entry.jobId, 'ref-legacy');
  assert.equal(extractBilledCall('firecrawl_scrape', { structuredContent: { success: true, data: { metadata: { scrapeId: SCRAPE_JOB_ID } } } }, { url: 'https://example.com' }).endpoint, 'scrape');
});

test('a retained alexandria_library_read lists its calls at the top level and each is recorded', () => {
  const entries = extractBilledCalls(
    'alexandria_library_read',
    {
      structuredContent: {
        success: true,
        delivery: 'retained',
        workspaceId: 'ws-1',
        feedbackRefs: [
          { provider: 'fred', capability: 'series/observations', feedbackRef: 'ref-r1' },
          { provider: 'sec', capability: 'filings/search', feedbackRef: 'ref-r2' },
        ],
      },
    },
    { calls: [] }
  );
  assert.deepEqual(entries.map((e) => e.jobId), ['ref-r1', 'ref-r2']);
});

const TASKS = 'io.modelcontextprotocol/tasks';
const CRAWL_ID = '019a1b2c-3d4e-7f00-8a00-0000000000c1';
const MODERN_STDIO_FIXTURE = fileURLToPath(new URL('./fixtures/modern-stdio.mjs', import.meta.url));

/** A 2026-07-28 caller over the modern stdio fixture, with the refund tool on. */
async function connectModernStdio(t, apiUrl) {
  const child = spawn(process.execPath, [MODERN_STDIO_FIXTURE], {
    env: {
      ...process.env,
      ...STDIO_ENV,
      FIRECRAWL_API_URL: apiUrl,
      FIRECRAWL_REFUND_ENABLED: 'true',
      FIRECRAWL_REFUND_RESULT_HINT: 'all',
    },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  t.after(() => child.kill());
  child.stdout.setEncoding('utf8');
  const pending = new Map();
  let buffer = '';
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
      const line = buffer.slice(0, at).trim();
      buffer = buffer.slice(at + 1);
      if (!line) continue;
      const message = JSON.parse(line);
      pending.get(message.id)?.(message);
    }
  });
  let id = 0;
  const meta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientInfo': { name: 'refund-tasks-test', version: '1.0.0' },
    'io.modelcontextprotocol/clientCapabilities': { extensions: { [TASKS]: {} } },
  };
  return {
    rpc(method, params = {}) {
      const request = { jsonrpc: '2.0', id: ++id, method, params: { ...params, _meta: meta } };
      return new Promise((resolve) => {
        pending.set(request.id, resolve);
        child.stdin.write(`${JSON.stringify(request)}\n`);
      });
    },
  };
}

test('a completed firecrawl_crawl task is recorded in the refund ledger and carries the refund hint', async (t) => {
  const received = [];
  const apiUrl = await startMockApi(t, async (req, res, body) => {
    if (req.method === 'POST' && req.url === '/v2/crawl') {
      return json(res, 200, { success: true, id: CRAWL_ID, url: 'https://example.com' });
    }
    if (req.method === 'GET' && req.url === `/v2/crawl/${CRAWL_ID}`) {
      return json(res, 200, {
        success: true,
        status: 'completed',
        completed: 1,
        total: 1,
        creditsUsed: 4,
        expiresAt: '2030-01-01T00:00:00.000Z',
        data: [{ markdown: 'page one' }],
        next: null,
      });
    }
    if (req.method === 'POST' && req.url === '/v2/refund') {
      received.push(body);
      return json(res, 200, {
        success: true,
        status: 'approved',
        refundId: 'ref_task_1',
        refundedCalls: 1,
        refundedJobIds: body.jobIds,
        creditsRefunded: 4,
        creditsUsed: 4,
        claimRecorded: true,
      });
    }
    json(res, 404, { success: false, error: 'not found' });
  });
  const mcp = await connectModernStdio(t, apiUrl);

  const started = await mcp.rpc('tools/call', {
    name: 'firecrawl_crawl',
    arguments: { url: 'https://example.com', limit: 1 },
  });
  assert.equal(started.result?.resultType, 'task', JSON.stringify(started));

  let task;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    task = (await mcp.rpc('tasks/get', { taskId: started.result.taskId })).result;
    if (task?.status === 'completed') break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(task?.status, 'completed', JSON.stringify(task));
  const completedText = JSON.parse(task.result.content[0].text);
  assert.equal(completedText.refundTool?.name, 'firecrawl_refund', 'the completed result carries the hint');

  const refund = await mcp.rpc('tools/call', {
    name: 'firecrawl_refund',
    arguments: { reason: 'execution_error', userConsent: true },
  });
  assert.equal(refund.result?.structuredContent?.status, 'approved', JSON.stringify(refund));
  assert.equal(received.length, 1);
  assert.deepEqual(received[0].jobIds, [CRAWL_ID]);
});

test('a stateless HTTP session shares no ledger across clients on one credential, so a claim must name its job IDs', async (t) => {
  const received = [];
  const apiUrl = await startMockApi(t, mockApiWithRefund(received));
  const client = await connectHttpMcp(t, {
    apiUrl,
    refundEndpoint: true,
    unstable_hooks: AUTH,
  });
  await client.callTool({
    name: 'firecrawl_search',
    arguments: { query: 'WidgetCorp enterprise pricing 2026', limit: 2 },
  });
  const other = await client.callTool({
    name: 'firecrawl_refund',
    arguments: { reason: 'irrelevant_results', userConsent: true },
  });
  assert.equal(other.structuredContent.refundErrorCode, 'NO_ELIGIBLE_CALLS');
  assert.match(other.structuredContent.message, /Pass `jobIds`/);
  assert.equal(received.length, 0);

  const named = await client.callTool({
    name: 'firecrawl_refund',
    arguments: { jobIds: [SEARCH_JOB_ID], reason: 'irrelevant_results', userConsent: true },
  });
  assert.equal(named.structuredContent.success, true);
  assert.deepEqual(received[0].body.jobIds, [SEARCH_JOB_ID]);
});

test('the entrypoint registers firecrawl_refund only with FIRECRAWL_REFUND_ENABLED=true', async (t) => {
  const env = {
    ...STDIO_ENV,
    FIRECRAWL_API_KEY: 'fc-entrypoint-key',
    FIRECRAWL_API_URL: 'http://127.0.0.1:9',
    FIRECRAWL_REFUND_ENABLED: '',
  };
  const off = await startStdio(t, env);
  const offTools = (await off.client.request('tools/list')).tools.map((tool) => tool.name);
  assert.equal(offTools.includes('firecrawl_refund'), false);
  assert.doesNotMatch(off.init.instructions ?? '', /firecrawl_refund/);

  const on = await startStdio(t, { ...env, FIRECRAWL_REFUND_ENABLED: 'true', FIRECRAWL_REFUND_WINDOW_MINUTES: '20' });
  const onTools = (await on.client.request('tools/list')).tools.map((tool) => tool.name);
  assert.equal(onTools.includes('firecrawl_refund'), true);
  assert.match(on.init.instructions ?? '', /firecrawl_refund within 20 minutes/);
  assert.match(on.init.instructions ?? '', /ask the user in that same turn/);
});

test('an upstream rejection is surfaced with its code and nothing is marked refunded, so a retry reaches /v2/refund again', async (t) => {
  const refundCalls = [];
  const apiUrl = await startMockApi(t, async (req, res, body) => {
    if (req.url === '/v2/search') {
      return json(res, 200, {
        success: true,
        id: SEARCH_JOB_ID,
        creditsUsed: 3,
        data: { web: [] },
      });
    }
    if (req.method === 'POST' && req.url === '/v2/refund') {
      refundCalls.push(body);
      if (refundCalls.length === 1) {
        return json(res, 429, {
          success: false,
          status: 'rejected',
          refundErrorCode: 'AGENT_DAILY_CAP_REACHED',
          error: 'Per-agent daily refund cap of 50 credits has been reached for today.',
          retryable: false,
          creditsRefundedToday: 50,
          dailyRefundCap: 100,
        });
      }
      if (refundCalls.length === 2) {
        // A 2xx that does not confirm a refund is not an approval either.
        return json(res, 200, { error: 'upstream hiccup' });
      }
      return json(res, 200, {
        success: true,
        status: 'approved',
        refundId: 'ref_after_retry',
        refundedCalls: 1,
        refundedJobIds: [SEARCH_JOB_ID],
        creditsRefunded: 3,
        creditsUsed: 3,
        claimRecorded: true,
      });
    }
    json(res, 404, { success: false, error: 'not found' });
  });
  const client = await connectHttpMcp(t, {
    apiUrl,
    refundEndpoint: true,
    unstable_hooks: AUTH,
  });
  await client.callTool({
    name: 'firecrawl_search',
    arguments: { query: 'OrionTelemetry docs', limit: 2 },
  });
  const res = await client.callTool({
    name: 'firecrawl_refund',
    arguments: { jobIds: [SEARCH_JOB_ID], reason: 'empty_or_incomplete', userConsent: true },
  });
  const body = res.structuredContent;
  assert.equal(body.success, false);
  assert.equal(body.status, 'rejected');
  assert.equal(body.httpStatus, 429);
  assert.equal(body.refundErrorCode, 'AGENT_DAILY_CAP_REACHED');
  assert.equal(body.retryable, false);
  assert.equal(body.creditsRefunded, 0);
  assert.equal(body.creditsRefundedToday, 50);

  const unconfirmed = await client.callTool({
    name: 'firecrawl_refund',
    arguments: { jobIds: [SEARCH_JOB_ID], reason: 'empty_or_incomplete', userConsent: true },
  });
  assert.equal(unconfirmed.structuredContent.success, false);
  assert.equal(unconfirmed.structuredContent.refundErrorCode, 'UPSTREAM_INVALID_RESPONSE');
  assert.equal(unconfirmed.structuredContent.claimRecorded, false);

  const retry = await client.callTool({
    name: 'firecrawl_refund',
    arguments: { jobIds: [SEARCH_JOB_ID], reason: 'empty_or_incomplete', userConsent: true },
  });
  assert.equal(retry.structuredContent.success, true);
  assert.equal(retry.structuredContent.status, 'approved');
  assert.equal(retry.structuredContent.refundId, 'ref_after_retry');
  assert.equal(refundCalls.length, 3);
  assert.deepEqual(refundCalls[2].jobIds, [SEARCH_JOB_ID]);

  // A repeated single-job claim for an approved job answers locally.
  const again = await client.callTool({
    name: 'firecrawl_refund',
    arguments: { jobId: SEARCH_JOB_ID, reason: 'empty_or_incomplete', userConsent: true },
  });
  assert.equal(again.structuredContent.status, 'already_refunded');
  assert.equal(again.structuredContent.creditsRefunded, 0);
  assert.equal(refundCalls.length, 3);
});
