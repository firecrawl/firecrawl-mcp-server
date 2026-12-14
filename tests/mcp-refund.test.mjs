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

function sampleClaim(overrides = {}) {
  return {
    objective: 'Find official 2026 enterprise pricing tiers for WidgetCorp.',
    reason: 'irrelevant_results',
    explanation:
      'All returned WidgetCorp search hits were unrelated 2021 consumer posts with zero enterprise pricing data.',
    missingContent: [
      {
        topic: 'WidgetCorp enterprise pricing tiers',
        detail: 'Expected current per-seat or annual enterprise pricing page.',
      },
    ],
    userConsent: true,
    piiRedacted: true,
    ...overrides,
  };
}

test('firecrawl_refund abides by OpenAI & Anthropic directory policies (no chat history/turns, explicit consent, ZDR, hidden from keyless)', async (t) => {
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
  assert.match(refundTool.description ?? '', /do not include chat history/i);
  assert.match(refundTool.description ?? '', /zero-data-retention/i);
  assert.equal(refundTool.annotations?.readOnlyHint, false);
  assert.equal(refundTool.annotations?.destructiveHint, false);
  assert.equal(refundTool.annotations?.idempotentHint, true);
  assert.equal(refundTool.annotations?.openWorldHint, false);

  const props = refundTool.inputSchema?.properties ?? {};
  // OpenAI Security & Privacy + Anthropic Directory §1.E/§1.G: NO prior-turn arrays or raw chat transcripts.
  assert.equal('trace' in props, false);
  assert.equal('turns' in props, false);
  assert.equal('creditsRequested' in props, false);
  assert.equal('objective' in props, true);
  assert.equal('userConsent' in props, true);

  const keylessClient = await connectHttpMcp(t, {
    apiUrl: 'http://127.0.0.1:9',
    unstable_hooks: {
      authenticate: async () => ({ authType: 'keyless' }),
    },
  });
  const keylessList = await keylessClient.listTools();
  assert.equal(
    keylessList.tools.some((tool) => tool.name === 'firecrawl_refund'),
    false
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
    false
  );
});

test('full refund MVP captures observed creditsUsed, scrubs leaked PII, writes JSONL, and is idempotent', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'fc-refund-mvp-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const logPath = join(dir, 'reports.jsonl');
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

  const refundRes = await client.callTool({
    name: 'firecrawl_refund',
    arguments: sampleClaim({
      endpoint: 'search',
      jobId: SEARCH_JOB_ID,
      objective: 'Find WidgetCorp pricing for jane.doe@secretcorp.com (token fc-abcdef1234567890).',
      explanation:
        'WidgetCorp search returned unrelated 2021 posts; accidental phone (415) 555-0199 must be scrubbed.',
    }),
  });

  assert.equal(refundRes.isError, undefined);
  const body = refundRes.structuredContent;
  assert.equal(body.success, true);
  assert.equal(body.status, 'approved');
  assert.equal(body.jobId, SEARCH_JOB_ID);
  assert.equal(body.creditsUsed, 7);
  assert.equal(body.creditsRefunded, 7);
  assert.equal(body.creditsSource, 'observed');
  assert.equal(body.reportRecorded, true);
  assert.equal(body.piiRedactedByServer, true);
  assert.equal(body.serverRedactions.email, 1);
  assert.equal(body.serverRedactions.phone, 1);
  assert.equal(body.serverRedactions.secret, 1);
  assert.equal(body.mode, 'mvp');

  const rawLog = await readFile(logPath, 'utf8');
  assert.doesNotMatch(rawLog, /jane\.doe@secretcorp\.com/);
  assert.doesNotMatch(rawLog, /555-0199/);
  assert.doesNotMatch(rawLog, /fc-abcdef1234567890/);
  assert.match(rawLog, /\[REDACTED_EMAIL\]/);
  assert.match(rawLog, /\[REDACTED_PHONE\]/);
  assert.match(rawLog, /\[REDACTED_SECRET\]/);
  assert.equal(captured.length, 1);

  // Re-submitting the same jobId with a distinct claim is idempotent and does not double-refund.
  const duplicateRes = await client.callTool({
    name: 'firecrawl_refund',
    arguments: sampleClaim({
      endpoint: 'search',
      jobId: SEARCH_JOB_ID,
      objective: 'Retry check on WidgetCorp enterprise pricing search.',
      explanation: 'Confirming refund status for the earlier WidgetCorp search job.',
    }),
  });
  const dup = duplicateRes.structuredContent;
  assert.equal(dup.success, true);
  assert.equal(dup.status, 'already_refunded');
  assert.equal(dup.alreadyRefunded, true);
  assert.equal(dup.creditsRefunded, 0);
  assert.equal(dup.refundId, body.refundId);
});

test('anti-abuse gates block missing consent, fake jobs, low-entropy spam, ungrounded claims, duplicate replays, ZDR, and double-dipping', async (t) => {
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

  // 0. Missing user opt-in rejected.
  const noConsent = await client.callTool({
    name: 'firecrawl_refund',
    arguments: sampleClaim({
      endpoint: 'scrape',
      jobId: '99999999-9999-4999-8999-999999999999',
      userConsent: false,
    }),
  });
  assert.equal(noConsent.structuredContent.refundErrorCode, 'USER_CONSENT_REQUIRED');
  assert.equal(noConsent.structuredContent.reportRecorded, false);

  // 1. Fake / unobserved jobId rejected.
  const fakeJob = await client.callTool({
    name: 'firecrawl_refund',
    arguments: sampleClaim({
      endpoint: 'scrape',
      jobId: '99999999-9999-4999-8999-999999999999',
    }),
  });
  assert.equal(fakeJob.structuredContent.refundErrorCode, 'JOB_NOT_FOUND');

  // 2. Low-entropy repetitive spam claim rejected.
  const spam = await client.callTool({
    name: 'firecrawl_refund',
    arguments: {
      objective: 'bad bad bad bad bad',
      reason: 'other',
      explanation: 'bad bad bad bad bad bad bad bad bad bad bad',
      userConsent: true,
      piiRedacted: true,
    },
  });
  assert.equal(spam.structuredContent.refundErrorCode, 'LOW_QUALITY_CLAIM');

  // 3. ZDR call cannot be refunded.
  await client.callTool({
    name: 'firecrawl_scrape',
    arguments: { url: 'https://private-zdr.example/report', zeroDataRetention: true },
  });
  const zdrRefund = await client.callTool({
    name: 'firecrawl_refund',
    arguments: sampleClaim({
      endpoint: 'scrape',
      jobId: SCRAPE_JOB_ID,
      objective: 'Retrieve quarterly report from private-zdr.example.',
      explanation: 'Scrape of private-zdr.example returned HTTP 403 block page.',
    }),
  });
  assert.equal(zdrRefund.structuredContent.refundErrorCode, 'ZDR_NOT_ELIGIBLE');
  assert.equal(zdrRefund.structuredContent.reportRecorded, false);

  // 4. Ungrounded boilerplate claim rejected for real search job #1.
  await client.callTool({
    name: 'firecrawl_search',
    arguments: { query: 'HeliosQuantum 2026 photonics benchmark', limit: 3 },
  });
  const ungrounded = await client.callTool({
    name: 'firecrawl_refund',
    arguments: sampleClaim({
      endpoint: 'search',
      jobId: '11111111-1111-4111-8111-000000000001',
    }),
  });
  assert.equal(ungrounded.structuredContent.refundErrorCode, 'CLAIM_NOT_GROUNDED');

  // 5. Anti-double-dip: agent first takes 1 credit from firecrawl_search_feedback, then calls firecrawl_refund.
  await client.callTool({
    name: 'firecrawl_search_feedback',
    arguments: {
      searchId: '11111111-1111-4111-8111-000000000001',
      rating: 'bad',
      missingContent: [{ topic: 'HeliosQuantum 2026 benchmark numbers' }],
    },
  });

  const groundedClaim = sampleClaim({
    endpoint: 'search',
    jobId: '11111111-1111-4111-8111-000000000001',
    objective: 'Find HeliosQuantum photonics benchmark numbers for review.',
    explanation:
      'Search returned only an unrelated example.com page with zero HeliosQuantum photonics benchmark metrics.',
    missingContent: [{ topic: 'HeliosQuantum photonics benchmark' }],
  });

  const netRefund = await client.callTool({
    name: 'firecrawl_refund',
    arguments: groundedClaim,
  });
  assert.equal(netRefund.structuredContent.success, true);
  assert.equal(netRefund.structuredContent.creditsUsed, 4);
  assert.equal(netRefund.structuredContent.creditsRefunded, 4);

  // 6. Replaying identical claim on NEW search job #2 rejected as DUPLICATE_CLAIM_CONTENT.
  await client.callTool({
    name: 'firecrawl_search',
    arguments: { query: 'HeliosQuantum 2026 photonics benchmark v2', limit: 3 },
  });
  const replay = await client.callTool({
    name: 'firecrawl_refund',
    arguments: {
      ...groundedClaim,
      jobId: '11111111-1111-4111-8111-000000000002',
    },
  });
  assert.equal(replay.structuredContent.refundErrorCode, 'DUPLICATE_CLAIM_CONTENT');
  assert.equal(captured.length, 1);
});

test('rolling refund-to-spend ratio circuit breaker prevents refund farming', async (t) => {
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

  await client.callTool({
    name: 'firecrawl_search',
    arguments: { query: 'AlphaTopic farming test one', limit: 2 },
  });
  const first = await client.callTool({
    name: 'firecrawl_refund',
    arguments: sampleClaim({
      objective: 'Research AlphaTopic specifications and pricing.',
      explanation: 'AlphaTopic search returned only unrelated consumer blog results.',
      missingContent: undefined,
    }),
  });
  assert.equal(first.structuredContent.success, true);
  assert.equal(first.structuredContent.creditsRefunded, 10);

  await client.callTool({
    name: 'firecrawl_search',
    arguments: { query: 'BetaTopic farming test two', limit: 2 },
  });
  const second = await client.callTool({
    name: 'firecrawl_refund',
    arguments: sampleClaim({
      objective: 'Research BetaTopic specifications and pricing.',
      explanation: 'BetaTopic search returned only unrelated consumer blog results.',
      missingContent: undefined,
    }),
  });
  assert.equal(second.structuredContent.success, false);
  assert.equal(second.structuredContent.refundErrorCode, 'REFUND_RATIO_EXCEEDED');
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

  await agentA.callTool({ name: 'firecrawl_search', arguments: { query: 'OrionTelemetry docs', limit: 2 } });
  const resA1 = await agentA.callTool({
    name: 'firecrawl_refund',
    arguments: sampleClaim({
      objective: 'Find OrionTelemetry documentation for integration.',
      explanation: 'OrionTelemetry search returned unrelated consumer articles.',
      missingContent: undefined,
    }),
  });
  assert.equal(resA1.structuredContent.creditsRefunded, 5);
  assert.equal(resA1.structuredContent.agentDailyCapReached, true);

  await agentA.callTool({ name: 'firecrawl_search', arguments: { query: 'VegaStorage pricing', limit: 2 } });
  const resA2 = await agentA.callTool({
    name: 'firecrawl_refund',
    arguments: sampleClaim({
      objective: 'Find VegaStorage pricing tiers for budget review.',
      explanation: 'VegaStorage search returned unrelated consumer articles.',
      missingContent: undefined,
    }),
  });
  assert.equal(resA2.structuredContent.refundErrorCode, 'AGENT_DAILY_CAP_REACHED');

  await agentB.callTool({ name: 'firecrawl_search', arguments: { query: 'LyraCompute SLA', limit: 2 } });
  const resB1 = await agentB.callTool({
    name: 'firecrawl_refund',
    arguments: sampleClaim({
      endpoint: 'search',
      jobId: '33333333-3333-4333-8333-000000000003',
      objective: 'Find LyraCompute SLA terms for procurement.',
      explanation: 'LyraCompute SLA search returned unrelated consumer articles.',
      missingContent: undefined,
    }),
  });
  assert.equal(resB1.structuredContent.success, true);
  assert.equal(resB1.structuredContent.creditsRefunded, 5);
  assert.equal(resB1.structuredContent.agentCreditsRefundedToday, 5);
  assert.equal(resB1.structuredContent.creditsRefundedToday, 10);
});

test('firecrawl_refund forwards server-redacted structured claim and session jobIds in upstream mode', async (t) => {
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
          reportRecorded: true,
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
    arguments: sampleClaim({
      reason: 'parse_or_format_error',
      explanation: 'Search returned useless WidgetCorp results for ceo@acme.com.',
    }),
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
  assert.equal('trace' in received.body, false);
});

test('session-window refund refunds ALL calls made in the 30m window in one shot and prevents double-refund', async (t) => {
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
  assert.match(searchText.refundTool?.when ?? '', /do not include chat history/i);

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
    arguments: sampleClaim({
      reason: 'blocked_or_captcha',
      explanation: 'WidgetCorp search returned stale links and both scrapes hit captcha blocks.',
    }),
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

  const repeat = await client.callTool({
    name: 'firecrawl_refund',
    arguments: sampleClaim({
      reason: 'blocked_or_captcha',
      objective: 'Re-check refund status for WidgetCorp scrape failures.',
      explanation: 'Checking session refund status again after WidgetCorp scrape blocks.',
    }),
  });
  assert.equal(repeat.structuredContent.status, 'already_refunded');
  assert.equal(repeat.structuredContent.creditsRefunded, 0);
});
