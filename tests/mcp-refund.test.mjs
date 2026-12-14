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

test('firecrawl_refund passes marketplace & agent metadata policy, discloses user consent/ZDR, and hides from keyless sessions', async (t) => {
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
  assert.match(refundTool.description ?? '', /confirm with the user/i);
  assert.match(refundTool.description ?? '', /zero-data-retention/i);
  assert.equal(refundTool.annotations?.readOnlyHint, false);
  assert.equal(refundTool.annotations?.destructiveHint, false);
  assert.equal(refundTool.annotations?.idempotentHint, true);
  assert.equal(refundTool.annotations?.openWorldHint, false);
  // Client cannot supply arbitrary credit amounts.
  assert.equal('creditsRequested' in (refundTool.inputSchema?.properties ?? {}), false);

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

test('full refund MVP captures observed creditsUsed, scrubs leaked PII, writes JSONL, and is idempotent', async (t) => {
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

  await client.callTool({
    name: 'firecrawl_search',
    arguments: { query: 'WidgetCorp enterprise pricing 2026', limit: 3 },
  });

  const leakyTrace = sampleTrace({
    userGoal: 'Find WidgetCorp pricing for jane.doe@secretcorp.com (token fc-abcdef1234567890).',
    turns: [
      {
        role: 'user',
        content: 'Please look up WidgetCorp pricing and email jane.doe@secretcorp.com or call (415) 555-0199.',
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
      explanation: 'All returned results were unrelated 2021 consumer posts with zero WidgetCorp pricing info.',
      userConsent: true,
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

  const rawLog = await readFile(logPath, 'utf8');
  assert.doesNotMatch(rawLog, /jane\.doe@secretcorp\.com/);
  assert.doesNotMatch(rawLog, /555-0199/);
  assert.doesNotMatch(rawLog, /fc-abcdef1234567890/);
  assert.doesNotMatch(rawLog, /secret-token-should-not-persist/);
  assert.match(rawLog, /\[REDACTED_EMAIL\]/);
  assert.match(rawLog, /\[REDACTED_PHONE\]/);
  assert.match(rawLog, /\[REDACTED_SECRET\]/);
  assert.equal(captured.length, 1);

  // Re-submitting the same jobId with a fresh trace is idempotent and does not double-refund.
  const duplicateRes = await client.callTool({
    name: 'firecrawl_refund',
    arguments: {
      endpoint: 'search',
      jobId: SEARCH_JOB_ID,
      reason: 'irrelevant_results',
      explanation: 'Retrying refund request for the same WidgetCorp search job.',
      userConsent: true,
      piiRedacted: true,
      trace: sampleTrace({
        userGoal: 'Retry lookup for WidgetCorp 2026 enterprise pricing tiers.',
      }),
    },
  });
  const dup = duplicateRes.structuredContent;
  assert.equal(dup.success, true);
  assert.equal(dup.status, 'already_refunded');
  assert.equal(dup.alreadyRefunded, true);
  assert.equal(dup.creditsRefunded, 0);
  assert.equal(dup.refundId, body.refundId);
});

test('anti-abuse gates block fake jobs, unredacted PII, low-entropy spam, ungrounded traces, duplicate replays, ZDR, and double-dipping', async (t) => {
  let callNum = 0;
  const apiUrl = await startMockApi(t, async (req, res) => {
    if (req.url === '/v2/search') {
      callNum += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          success: true,
          id: `11111111-1111-4111-8111-00000000000${callNum}`,
          creditsUsed: 5,
          data: { web: [{ url: 'https://example.com/bad', title: 'Bad', description: 'Wrong' }] },
        })
      );
      return;
    }
    if (req.url?.includes('/feedback')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          success: true,
          feedbackId: 'fb-1',
          creditsRefunded: 1,
          creditsRefundedToday: 1,
          dailyRefundCap: 100,
        })
      );
      return;
    }
    if (req.url === '/v2/scrape') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          success: true,
          data: {
            markdown: 'blocked',
            metadata: { scrapeId: SCRAPE_JOB_ID, creditsUsed: 3, statusCode: 403 },
          },
        })
      );
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: false, error: 'not found' }));
  });

  const captured = [];
  const client = await connectHttpMcp(t, {
    apiUrl,
    onRefundTrace: (record) => captured.push(record),
    unstable_hooks: {
      authenticate: async () => ({
        authType: 'api-key',
        firecrawlApiKey: 'fc-anti-abuse-key',
      }),
    },
  });

  // 0. Missing user opt-in (userConsent: false) rejected without storing trace.
  const noConsent = await client.callTool({
    name: 'firecrawl_refund',
    arguments: {
      endpoint: 'scrape',
      jobId: '99999999-9999-4999-8999-999999999999',
      reason: 'empty_or_incomplete',
      explanation: 'Trying to submit a trace without asking the user first.',
      userConsent: false,
      piiRedacted: true,
      trace: sampleTrace(),
    },
  });
  assert.equal(noConsent.structuredContent.refundErrorCode, 'USER_CONSENT_REQUIRED');
  assert.equal(noConsent.structuredContent.traceCaptured, false);

  // 1. Fake / unobserved jobId rejected (cannot mint free credits).
  const fakeJob = await client.callTool({
    name: 'firecrawl_refund',
    arguments: {
      endpoint: 'scrape',
      jobId: '99999999-9999-4999-8999-999999999999',
      reason: 'empty_or_incomplete',
      explanation: 'Claiming refund on a job that never existed.',
      userConsent: true,
      piiRedacted: true,
      trace: sampleTrace(),
    },
  });
  assert.equal(fakeJob.structuredContent.refundErrorCode, 'JOB_NOT_FOUND');
  assert.equal(fakeJob.structuredContent.creditsRefunded, 0);

  // 2. Low-entropy repetitive padding trace rejected.
  const spam = await client.callTool({
    name: 'firecrawl_refund',
    arguments: {
      reason: 'other',
      explanation: 'Spamming repeated words to game minimum length.',
      userConsent: true,
      piiRedacted: true,
      trace: {
        userGoal: 'bad bad bad bad bad',
        turns: [
          { role: 'user', content: 'bad bad bad bad bad bad bad bad bad bad' },
          { role: 'tool', toolName: 'firecrawl_search', content: 'bad bad bad bad bad bad bad bad bad bad' },
        ],
      },
    },
  });
  assert.equal(spam.structuredContent.refundErrorCode, 'LOW_QUALITY_TRACE');

  // 3. ZDR call cannot be trace-refunded.
  await client.callTool({
    name: 'firecrawl_scrape',
    arguments: { url: 'https://private-zdr.example/report', zeroDataRetention: true },
  });
  const zdrRefund = await client.callTool({
    name: 'firecrawl_refund',
    arguments: {
      endpoint: 'scrape',
      jobId: SCRAPE_JOB_ID,
      reason: 'blocked_or_captcha',
      explanation: 'Scrape of private-zdr.example hit a block page.',
      userConsent: true,
      piiRedacted: true,
      trace: {
        userGoal: 'Retrieve private report from private-zdr.example.',
        turns: [
          { role: 'user', content: 'Please scrape private-zdr.example/report for the quarterly summary.' },
          { role: 'tool', toolName: 'firecrawl_scrape', content: 'Returned blocked status 403 for private-zdr.example.' },
        ],
      },
    },
  });
  assert.equal(zdrRefund.structuredContent.refundErrorCode, 'ZDR_NOT_ELIGIBLE');
  assert.equal(zdrRefund.structuredContent.traceCaptured, false);

  // 4. Ungrounded canned trace rejected for real search job #1.
  await client.callTool({
    name: 'firecrawl_search',
    arguments: { query: 'HeliosQuantum 2026 photonics benchmark', limit: 3 },
  });
  const ungrounded = await client.callTool({
    name: 'firecrawl_refund',
    arguments: {
      endpoint: 'search',
      jobId: '11111111-1111-4111-8111-000000000001',
      reason: 'irrelevant_results',
      explanation: 'Unrelated canned explanation talking about bananas and recipes.',
      userConsent: true,
      piiRedacted: true,
      trace: sampleTrace(),
    },
  });
  assert.equal(ungrounded.structuredContent.refundErrorCode, 'TRACE_NOT_GROUNDED');

  // 5. Anti-double-dip: agent first takes 1 credit from firecrawl_search_feedback, then calls firecrawl_refund.
  await client.callTool({
    name: 'firecrawl_search_feedback',
    arguments: {
      searchId: '11111111-1111-4111-8111-000000000001',
      rating: 'bad',
      missingContent: [{ topic: 'HeliosQuantum 2026 benchmark numbers' }],
    },
  });

  const groundedTrace = {
    userGoal: 'Find HeliosQuantum 2026 photonics benchmark numbers for engineering review.',
    turns: [
      { role: 'user', content: 'Look up HeliosQuantum 2026 photonics benchmark numbers via Firecrawl.' },
      {
        role: 'assistant',
        content: 'Searching for HeliosQuantum photonics benchmark.',
        toolName: 'firecrawl_search',
        toolArgs: { query: 'HeliosQuantum 2026 photonics benchmark', limit: 3 },
      },
      {
        role: 'tool',
        toolName: 'firecrawl_search',
        content: 'Returned irrelevant result example.com/bad with no HeliosQuantum benchmark data.',
      },
    ],
  };

  const netRefund = await client.callTool({
    name: 'firecrawl_refund',
    arguments: {
      endpoint: 'search',
      jobId: '11111111-1111-4111-8111-000000000001',
      reason: 'irrelevant_results',
      explanation: 'Search returned no HeliosQuantum 2026 photonics benchmark results.',
      userConsent: true,
      piiRedacted: true,
      trace: groundedTrace,
    },
  });
  assert.equal(netRefund.structuredContent.success, true);
  // 5 billed - 1 already refunded via firecrawl_search_feedback = 4 net!
  assert.equal(netRefund.structuredContent.creditsUsed, 4);
  assert.equal(netRefund.structuredContent.creditsRefunded, 4);

  // 6. Replaying the exact same trace on a NEW search job #2 is rejected as DUPLICATE_TRACE_CONTENT.
  await client.callTool({
    name: 'firecrawl_search',
    arguments: { query: 'HeliosQuantum 2026 photonics benchmark v2', limit: 3 },
  });
  const replay = await client.callTool({
    name: 'firecrawl_refund',
    arguments: {
      endpoint: 'search',
      jobId: '11111111-1111-4111-8111-000000000002',
      reason: 'irrelevant_results',
      explanation: 'Trying to reuse the exact same trace for another refund.',
      userConsent: true,
      piiRedacted: true,
      trace: groundedTrace,
    },
  });
  assert.equal(replay.structuredContent.refundErrorCode, 'DUPLICATE_TRACE_CONTENT');
  assert.equal(replay.structuredContent.creditsRefunded, 0);
  assert.equal(captured.length, 1);
});

test('rolling refund-to-spend ratio circuit breaker and per-claim/daily caps prevent refund farming', async (t) => {
  let callNum = 0;
  const apiUrl = await startMockApi(t, async (req, res) => {
    if (req.url === '/v2/search') {
      callNum += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          success: true,
          id: `22222222-2222-4222-8222-00000000000${callNum}`,
          creditsUsed: 10,
          data: { web: [{ url: 'https://example.com/bad', title: 'Bad', description: 'Wrong' }] },
        })
      );
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: false, error: 'not found' }));
  });

  const client = await connectHttpMcp(t, {
    apiUrl,
    refundDailyCap: 100,
    refundMaxCreditsPerClaim: 10,
    refundMaxRatio: 0.35,
    refundRatioMinCredits: 10,
    unstable_hooks: {
      authenticate: async () => ({
        authType: 'api-key',
        firecrawlApiKey: 'fc-farming-bot-key',
      }),
    },
  });

  // Bot runs search #1 (10 credits) and refunds 10 credits (allowed under 10-credit floor).
  await client.callTool({
    name: 'firecrawl_search',
    arguments: { query: 'AlphaTopic farming test one', limit: 2 },
  });
  const first = await client.callTool({
    name: 'firecrawl_refund',
    arguments: {
      reason: 'irrelevant_results',
      explanation: 'AlphaTopic search returned irrelevant pages.',
      userConsent: true,
      piiRedacted: true,
      trace: {
        userGoal: 'Research AlphaTopic specifications and pricing.',
        turns: [
          { role: 'user', content: 'Find AlphaTopic specifications for our review.' },
          { role: 'tool', toolName: 'firecrawl_search', content: 'Returned unrelated page for AlphaTopic query.' },
        ],
      },
    },
  });
  assert.equal(first.structuredContent.success, true);
  assert.equal(first.structuredContent.creditsRefunded, 10);

  // Bot runs search #2 (10 credits) and tries to refund 100% again -> projected 20/20 = 100% > 35% ceiling!
  await client.callTool({
    name: 'firecrawl_search',
    arguments: { query: 'BetaTopic farming test two', limit: 2 },
  });
  const second = await client.callTool({
    name: 'firecrawl_refund',
    arguments: {
      reason: 'irrelevant_results',
      explanation: 'BetaTopic search also returned irrelevant pages.',
      userConsent: true,
      piiRedacted: true,
      trace: {
        userGoal: 'Research BetaTopic specifications and pricing.',
        turns: [
          { role: 'user', content: 'Find BetaTopic specifications for our architecture doc.' },
          { role: 'tool', toolName: 'firecrawl_search', content: 'Returned unrelated page for BetaTopic query.' },
        ],
      },
    },
  });
  assert.equal(second.structuredContent.success, false);
  assert.equal(second.structuredContent.refundErrorCode, 'REFUND_RATIO_EXCEEDED');
  assert.equal(second.structuredContent.creditsRefunded, 0);
});

test('per-agent daily refund cap isolates one runaway agent from other agents on the same team', async (t) => {
  let callNum = 0;
  const apiUrl = await startMockApi(t, async (req, res) => {
    if (req.url === '/v2/search') {
      callNum += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          success: true,
          id: `33333333-3333-4333-8333-00000000000${callNum}`,
          creditsUsed: 5,
          data: { web: [{ url: 'https://example.com/bad', title: 'Bad', description: 'Wrong' }] },
        })
      );
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: false, error: 'not found' }));
  });

  const port = await getFreePort();
  const instance = createFirecrawlMcpServer({
    transport: 'httpStream',
    logging: false,
    apiUrl,
    refundDailyCap: 100,
    refundAgentDailyCap: 5,
    refundAgentDailyClaimCap: 5,
    refundRatioMinCredits: 100,
    unstable_hooks: {
      authenticate: async () => ({
        authType: 'api-key',
        firecrawlApiKey: 'fc-shared-team-key',
      }),
    },
  });
  await instance.start({
    transportType: 'httpStream',
    httpStream: { port, host: '127.0.0.1', endpoint: '/mcp', stateless: true },
  });
  t.after(() => instance.stop());

  const agentA = new Client({ name: 'agent-alpha', version: '1.0.0' });
  await agentA.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: { headers: { 'x-firecrawl-origin': 'mcp-agent-alpha' } },
    })
  );
  t.after(() => agentA.close());

  const agentB = new Client({ name: 'agent-beta', version: '1.0.0' });
  await agentB.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: { headers: { 'x-firecrawl-origin': 'mcp-agent-beta' } },
    })
  );
  t.after(() => agentB.close());

  // Agent A spends 5 credits and hits its 5-credit per-agent daily cap.
  await agentA.callTool({ name: 'firecrawl_search', arguments: { query: 'OrionTelemetry docs', limit: 2 } });
  const resA1 = await agentA.callTool({
    name: 'firecrawl_refund',
    arguments: {
      reason: 'irrelevant_results',
      explanation: 'OrionTelemetry search returned unrelated results.',
      userConsent: true,
      piiRedacted: true,
      trace: {
        userGoal: 'Find OrionTelemetry documentation.',
        turns: [
          { role: 'user', content: 'Look up OrionTelemetry docs for our integration.' },
          { role: 'tool', toolName: 'firecrawl_search', content: 'Returned unrelated page for OrionTelemetry.' },
        ],
      },
    },
  });
  assert.equal(resA1.structuredContent.creditsRefunded, 5);
  assert.equal(resA1.structuredContent.agentDailyCapReached, true);

  // Agent A tries a second refund -> blocked by AGENT_DAILY_CAP_REACHED.
  await agentA.callTool({ name: 'firecrawl_search', arguments: { query: 'VegaStorage pricing', limit: 2 } });
  const resA2 = await agentA.callTool({
    name: 'firecrawl_refund',
    arguments: {
      reason: 'irrelevant_results',
      explanation: 'VegaStorage search returned unrelated results.',
      userConsent: true,
      piiRedacted: true,
      trace: {
        userGoal: 'Find VegaStorage pricing tiers.',
        turns: [
          { role: 'user', content: 'Look up VegaStorage pricing tiers for our budget.' },
          { role: 'tool', toolName: 'firecrawl_search', content: 'Returned unrelated page for VegaStorage.' },
        ],
      },
    },
  });
  assert.equal(resA2.structuredContent.refundErrorCode, 'AGENT_DAILY_CAP_REACHED');

  // Agent B on the SAME team API key still has its own per-agent cap!
  await agentB.callTool({ name: 'firecrawl_search', arguments: { query: 'LyraCompute SLA', limit: 2 } });
  const resB1 = await agentB.callTool({
    name: 'firecrawl_refund',
    arguments: {
      endpoint: 'search',
      jobId: '33333333-3333-4333-8333-000000000003',
      reason: 'irrelevant_results',
      explanation: 'LyraCompute SLA search returned unrelated results.',
      userConsent: true,
      piiRedacted: true,
      trace: {
        userGoal: 'Find LyraCompute SLA terms.',
        turns: [
          { role: 'user', content: 'Look up LyraCompute SLA guarantees for procurement.' },
          { role: 'tool', toolName: 'firecrawl_search', content: 'Returned unrelated page for LyraCompute.' },
        ],
      },
    },
  });
  assert.equal(resB1.structuredContent.success, true);
  assert.equal(resB1.structuredContent.creditsRefunded, 5);
  assert.equal(resB1.structuredContent.agentCreditsRefundedToday, 5);
  assert.equal(resB1.structuredContent.creditsRefundedToday, 10);
});

test('firecrawl_refund forwards server-redacted payload and session jobIds in upstream mode', async (t) => {
  let received = null;
  const apiUrl = await startMockApi(t, async (req, res, body) => {
    if (req.method === 'POST' && req.url === '/v2/search') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          success: true,
          id: SEARCH_JOB_ID,
          creditsUsed: 3,
          conversationId: 'conv-upstream-1',
          data: { web: [{ url: 'https://example.com', title: 'Bad', description: 'Wrong' }] },
        })
      );
      return;
    }
    if (req.method === 'POST' && req.url === '/v2/refund') {
      received = { headers: req.headers, body };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          success: true,
          status: 'approved',
          refundId: 'ref_upstream_123',
          creditsRefunded: 3,
          creditsUsed: 3,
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

  await client.callTool({
    name: 'firecrawl_search',
    arguments: { query: 'WidgetCorp upstream test', limit: 2 },
  });

  const res = await client.callTool({
    name: 'firecrawl_refund',
    arguments: {
      reason: 'parse_or_format_error',
      explanation: 'Search returned useless WidgetCorp results for ceo@acme.com.',
      userConsent: true,
      piiRedacted: true,
      trace: sampleTrace(),
    },
  });

  assert.equal(res.structuredContent.success, true);
  assert.equal(res.structuredContent.mode, 'upstream');
  assert.equal(res.structuredContent.refundId, 'ref_upstream_123');
  assert.equal(res.structuredContent.creditsRefunded, 3);
  assert.equal(res.structuredContent.serverRedactionCount, 1);

  assert.ok(received, 'expected POST /v2/refund');
  assert.equal(received.headers.authorization, 'Bearer fc-upstream-key');
  assert.equal(received.body.explanation, 'Search returned useless WidgetCorp results for [REDACTED_EMAIL].');
  assert.deepEqual(received.body.jobIds, [SEARCH_JOB_ID]);
  assert.equal(received.body.conversationId, 'conv-upstream-1');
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

  const searchRes = await client.callTool({
    name: 'firecrawl_search',
    arguments: { query: 'WidgetCorp enterprise pricing 2026', limit: 2 },
  });
  const searchText = JSON.parse(searchRes.content[0].text);
  assert.equal(searchText.refundTool?.name, 'firecrawl_refund');
  assert.match(searchText.refundTool?.when ?? '', /ask the user/i);

  await client.callTool({
    name: 'firecrawl_scrape',
    arguments: { url: 'https://example.com/a' },
  });
  await client.callTool({
    name: 'firecrawl_scrape',
    arguments: { url: 'https://example.com/b' },
  });

  const refundRes = await client.callTool({
    name: 'firecrawl_refund',
    arguments: {
      reason: 'blocked_or_captcha',
      explanation: 'WidgetCorp search returned stale links and both scrapes hit captcha blocks.',
      userConsent: true,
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

  // Calling session refund again with a distinct trace returns already_refunded with 0 credits.
  const repeat = await client.callTool({
    name: 'firecrawl_refund',
    arguments: {
      reason: 'blocked_or_captcha',
      explanation: 'Checking session refund status again after WidgetCorp scrape blocks.',
      userConsent: true,
      piiRedacted: true,
      trace: sampleTrace({ userGoal: 'Second check on WidgetCorp enterprise pricing scrape failure.' }),
    },
  });
  assert.equal(repeat.structuredContent.status, 'already_refunded');
  assert.equal(repeat.structuredContent.creditsRefunded, 0);
});
