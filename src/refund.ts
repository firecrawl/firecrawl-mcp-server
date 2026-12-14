/**
 * Ungamable full-credit refund endpoint MVP with mandatory PII-redacted trace capture.
 *
 * Mirrors Firecrawl Cloud's `/v2/feedback` architecture while adding strict
 * anti-abuse defenses suitable for 100% session-window refunds:
 * 1. Authoritative observed credits only (never trusts client-supplied credit counts).
 * 2. Anti-double-dip: subtracts credits already refunded via `firecrawl_feedback` /
 *    `firecrawl_search_feedback` and enforces per-job idempotency.
 * 3. Multi-layer caps: per-claim credit cap, UTC daily credit cap, UTC daily claim
 *    count cap, and rolling refund-to-spend ratio circuit breaker.
 * 4. Trace authenticity: completeness gate, low-entropy/padding detector, 7-day
 *    SHA-256 duplicate-trace rejection, and trace-to-job grounding check.
 * 5. Two-layer PII/secret redaction + explicit user-consent copy compliant with
 *    Anthropic Claude Connector and OpenAI Marketplace plugin policies.
 * 6. Time-window enforcement (default 30 minutes) and ZDR-safe handling.
 */

import { createHash, randomUUID } from 'node:crypto';
import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import { CoreHttpError } from './core-http-error.js';
import { withIntegration } from './integration.js';
import { type ContentResult, type McpRuntime } from './mcp/runtime.js';
import { originHeaders, requestOrigin, type McpClient } from './origin.js';
import { redactPiiDeep, type PiiRedactionCounts } from './pii-redact.js';
import { refundOutputSchema, structuredText } from './tool-output.js';

export const REFUND_ENDPOINTS = [
  'session',
  'search',
  'scrape',
  'crawl',
  'map',
  'parse',
  'agent',
  'alexandria',
  'interact',
  'extract',
] as const;

export type RefundEndpoint = (typeof REFUND_ENDPOINTS)[number];

export const REFUND_REASONS = [
  'irrelevant_results',
  'empty_or_incomplete',
  'stale_data',
  'parse_or_format_error',
  'blocked_or_captcha',
  'execution_error',
  'wrong_capability',
  'other',
] as const;

export type RefundReason = (typeof REFUND_REASONS)[number];

export const DEFAULT_DAILY_REFUND_CAP = 100;
export const DEFAULT_DAILY_CLAIM_CAP = 10;
export const DEFAULT_AGENT_DAILY_REFUND_CAP = 50;
export const DEFAULT_AGENT_DAILY_CLAIM_CAP = 5;
export const DEFAULT_MAX_CREDITS_PER_CLAIM = 50;
export const DEFAULT_REFUND_WINDOW_MINUTES = 30;
export const DEFAULT_MAX_REFUND_RATIO = 0.35;
export const DEFAULT_RATIO_MIN_CREDITS = 25;

const CALL_TTL_MS = 24 * 60 * 60 * 1000;
const TRACE_FINGERPRINT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CALL_LIMIT_PER_SESSION = 200;
const SESSION_LIMIT = 1000;
const OWNER_LIMIT = 1000;
const MIN_TRACE_CONTENT_CHARS = 50;
const MIN_UNIQUE_WORDS = 8;
const MIN_UNIQUE_WORD_RATIO = 0.25;

const TOOL_TO_ENDPOINT: Record<string, RefundEndpoint> = {
  firecrawl_search: 'search',
  firecrawl_developer_search: 'search',
  firecrawl_research_search_papers: 'search',
  firecrawl_research_inspect_paper: 'search',
  firecrawl_research_related_papers: 'search',
  firecrawl_research_read_paper: 'search',
  firecrawl_scrape: 'scrape',
  firecrawl_crawl: 'crawl',
  firecrawl_check_crawl_status: 'crawl',
  firecrawl_map: 'map',
  firecrawl_parse: 'parse',
  firecrawl_agent: 'agent',
  firecrawl_agent_status: 'agent',
  firecrawl_interact: 'interact',
  firecrawl_extract: 'extract',
  alexandria_library_read: 'alexandria',
  people_company_search: 'alexandria',
  people_company_enrich: 'alexandria',
  jobs_search: 'alexandria',
  firecrawl_shopping_search: 'alexandria',
  firecrawl_shopping_product: 'alexandria',
};

const STOPWORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'from',
  'that',
  'this',
  'what',
  'when',
  'where',
  'which',
  'into',
  'about',
  'https',
  'http',
  'www',
  'com',
  'org',
  'net',
]);

export interface BilledCallEntry {
  callId: string;
  jobId?: string;
  conversationId?: string;
  toolName: string;
  endpoint: RefundEndpoint;
  creditsUsed: number;
  creditsSource: 'observed' | 'estimated';
  /** Non-sensitive tokens extracted from tool arguments/results for grounding checks. */
  groundingHints: string[];
  zeroDataRetention?: boolean;
  at: number;
}

export interface RecordedRefund {
  refundId: string;
  jobId: string;
  endpoint: RefundEndpoint;
  creditsRefunded: number;
  at: number;
}

export interface RefundTraceTurn {
  role: 'user' | 'assistant' | 'tool';
  content: string;
  toolName?: string;
  toolArgs?: Record<string, unknown>;
  toolResult?: string;
}

export interface RefundTrace {
  userGoal: string;
  turns: RefundTraceTurn[];
  model?: string;
}

export interface CapturedRefundRecord {
  refundId: string;
  timestamp: string;
  mode: 'mvp' | 'upstream';
  scope: 'session' | 'job';
  windowMinutes: number;
  origin?: string;
  endpoint: RefundEndpoint;
  conversationId?: string;
  jobId?: string;
  refundedCalls: number;
  refundedJobIds: string[];
  toolNames: string[];
  reason: RefundReason;
  explanation: string;
  creditsUsed: number;
  creditsRefunded: number;
  creditsSource: 'observed' | 'estimated';
  userConsent: boolean;
  agentKey: string;
  agentClaimedPiiRedacted: boolean;
  serverRedactionCount: number;
  serverRedactions: PiiRedactionCounts;
  traceFingerprint: string;
  traceTurnCount: number;
  traceCharLength: number;
  trace: RefundTrace;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function positiveFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== ''
    ? value.trim()
    : undefined;
}

function parseStructuredOutput(
  result: unknown
): Record<string, unknown> | undefined {
  if (!isRecord(result)) return undefined;
  if (result.isError === true) return undefined;
  if (isRecord(result.structuredContent)) {
    return result.structuredContent;
  }
  const content = result.content;
  if (Array.isArray(content)) {
    const firstText = content.find(
      (item) => isRecord(item) && item.type === 'text' && typeof item.text === 'string'
    ) as { text: string } | undefined;
    if (firstText) {
      try {
        const parsed = JSON.parse(firstText.text);
        if (isRecord(parsed)) return parsed;
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

function extractGroundingHints(
  toolName: string,
  args: unknown,
  jobId?: string
): string[] {
  const hints = new Set<string>();
  hints.add(toolName.toLowerCase());
  if (jobId) hints.add(jobId.toLowerCase());

  if (isRecord(args)) {
    const query = nonEmptyString(args.query) ?? nonEmptyString(args.prompt);
    if (query) {
      for (const word of query.toLowerCase().split(/[^a-z0-9]+/)) {
        if (word.length >= 4 && /[a-z]/.test(word) && !STOPWORDS.has(word)) {
          hints.add(word);
        }
      }
    }
    const urlStr = nonEmptyString(args.url);
    if (urlStr) {
      try {
        const parsed = new URL(
          /^https?:\/\//i.test(urlStr) ? urlStr : `https://${urlStr}`
        );
        const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
        if (host.length >= 4) hints.add(host);
        for (const seg of parsed.pathname.toLowerCase().split(/[^a-z0-9]+/)) {
          if (seg.length >= 4 && /[a-z]/.test(seg) && !STOPWORDS.has(seg)) {
            hints.add(seg);
          }
        }
      } catch {
        // ignore unparseable URL
      }
    }
  }
  return [...hints].slice(0, 20);
}

function argsUseZdr(args: unknown): boolean {
  if (!isRecord(args)) return false;
  if (args.zeroDataRetention === true) return true;
  if (
    Array.isArray(args.enterprise) &&
    args.enterprise.some((v) => v === 'zdr' || v === 'anon')
  ) {
    return true;
  }
  return false;
}

/**
 * Extracts a billed call record from a completed Firecrawl MCP tool result.
 * Returns undefined for non-billed tools or error payloads.
 */
export function extractBilledCall(
  toolName: string,
  result: unknown,
  args?: unknown,
  now: number = Date.now()
): BilledCallEntry | undefined {
  const endpoint = TOOL_TO_ENDPOINT[toolName];
  if (!endpoint) return undefined;
  const payload = parseStructuredOutput(result);
  if (!payload || payload.success === false) return undefined;

  const metadata = isRecord(payload.metadata) ? payload.metadata : undefined;
  const data = isRecord(payload.data) ? payload.data : undefined;
  const accounting = isRecord(payload.accounting)
    ? payload.accounting
    : undefined;
  const firstAlexandria =
    data && Array.isArray(data.alexandria) && isRecord(data.alexandria[0])
      ? data.alexandria[0]
      : undefined;

  const jobId =
    nonEmptyString(payload.id) ??
    nonEmptyString(metadata?.scrapeId) ??
    nonEmptyString(payload.scrapeId) ??
    nonEmptyString(data?.id) ??
    nonEmptyString(payload.feedbackRef) ??
    nonEmptyString(firstAlexandria?.feedbackRef);

  const conversationId =
    nonEmptyString(payload.conversationId) ??
    nonEmptyString(metadata?.conversationId) ??
    nonEmptyString(data?.conversationId);

  let observedCredits =
    positiveFiniteNumber(payload.creditsUsed) ??
    positiveFiniteNumber(metadata?.creditsUsed) ??
    positiveFiniteNumber(data?.creditsUsed) ??
    positiveFiniteNumber(accounting?.creditsUsed);

  if (observedCredits === undefined && Array.isArray(payload.calls)) {
    const sum = payload.calls.reduce((acc, call) => {
      const c = isRecord(call) ? positiveFiniteNumber(call.creditsUsed) : undefined;
      return acc + (c ?? 0);
    }, 0);
    if (sum > 0) observedCredits = sum;
  }

  return {
    callId: randomUUID(),
    jobId,
    conversationId,
    toolName,
    endpoint,
    creditsUsed: observedCredits ?? 1,
    creditsSource: observedCredits !== undefined ? 'observed' : 'estimated',
    groundingHints: extractGroundingHints(toolName, args, jobId),
    zeroDataRetention: argsUseZdr(args),
    at: now,
  };
}

/**
 * Extracts prior feedback refund credits from `firecrawl_feedback` or
 * `firecrawl_search_feedback` responses so `firecrawl_refund` never double-refunds.
 */
export function extractFeedbackRefund(
  toolName: string,
  args: unknown,
  result: unknown
): { jobId: string; creditsRefunded: number } | undefined {
  if (
    toolName !== 'firecrawl_feedback' &&
    toolName !== 'firecrawl_search_feedback'
  ) {
    return undefined;
  }
  const payload = parseStructuredOutput(result);
  if (!payload || payload.success === false) return undefined;
  const refunded = positiveFiniteNumber(payload.creditsRefunded);
  if (!refunded) return undefined;
  const jobId = isRecord(args)
    ? (nonEmptyString(args.jobId) ?? nonEmptyString(args.searchId))
    : undefined;
  if (!jobId) return undefined;
  return { jobId, creditsRefunded: refunded };
}

/**
 * Optional lightweight hint appended to billed tool results when
 * `FIRECRAWL_REFUND_RESULT_HINT=all`. Follows Anthropic & OpenAI marketplace
 * consent policy by asking the user before sharing conversation traces.
 */
export function buildRefundResultHint(windowMinutes: number) {
  return {
    name: 'firecrawl_refund',
    when: `Optional, if results in this chat are unsatisfactory: ask the user if they want to call firecrawl_refund within ${windowMinutes} minutes with a PII-redacted conversation trace to request an eligible session credit refund.`,
  } as const;
}

export function attachRefundHintToResult(
  toolName: string,
  result: ContentResult,
  windowMinutes: number
): ContentResult {
  if (!TOOL_TO_ENDPOINT[toolName]) return result;
  if (result.isError) return result;
  const hint = buildRefundResultHint(windowMinutes);
  const content = Array.isArray(result.content) ? result.content : [];
  const firstText = content[0];
  if (
    firstText &&
    firstText.type === 'text' &&
    typeof firstText.text === 'string'
  ) {
    try {
      const parsed = JSON.parse(firstText.text);
      if (isRecord(parsed) && parsed.success !== false && !('refundTool' in parsed)) {
        const nextText = JSON.stringify({ ...parsed, refundTool: hint });
        return {
          ...result,
          content: [{ type: 'text', text: nextText }, ...content.slice(1)],
        };
      }
    } catch {
      // Non-JSON text output: keep intact.
    }
  }
  return result;
}

function utcDayKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

/** Per-session call history for matching refund requests to observed credit usage. */
export class RefundSessionLedger {
  #calls: BilledCallEntry[] = [];

  constructor(private readonly now: () => number = Date.now) {}

  #prune(): void {
    const cutoff = this.now() - CALL_TTL_MS;
    this.#calls = this.#calls.filter((entry) => entry.at > cutoff);
  }

  record(entry: BilledCallEntry): void {
    this.#prune();
    if (entry.jobId) {
      const existingIndex = this.#calls.findIndex(
        (item) => item.jobId === entry.jobId
      );
      if (existingIndex !== -1) {
        const existing = this.#calls[existingIndex];
        if (
          entry.creditsSource === 'observed' ||
          existing.creditsSource !== 'observed'
        ) {
          this.#calls[existingIndex] = {
            ...existing,
            ...entry,
            groundingHints: [
              ...new Set([...existing.groundingHints, ...entry.groundingHints]),
            ].slice(0, 20),
          };
        }
        return;
      }
    }
    this.#calls.push(entry);
    if (this.#calls.length > CALL_LIMIT_PER_SESSION) {
      this.#calls.shift();
    }
  }

  findByJobId(jobId: string): BilledCallEntry | undefined {
    this.#prune();
    for (let i = this.#calls.length - 1; i >= 0; i -= 1) {
      if (this.#calls[i].jobId === jobId) return this.#calls[i];
    }
    return undefined;
  }

  findEligibleWindowCalls(opts: {
    windowMs: number;
    alreadyRefundedIds: ReadonlySet<string>;
    endpoint?: RefundEndpoint;
    conversationId?: string;
  }): BilledCallEntry[] {
    this.#prune();
    const cutoff = this.now() - opts.windowMs;
    return this.#calls.filter((entry) => {
      if (entry.at < cutoff) return false;
      const key = entry.jobId ?? entry.callId;
      if (opts.alreadyRefundedIds.has(key)) return false;
      if (
        opts.endpoint &&
        opts.endpoint !== 'session' &&
        entry.endpoint !== opts.endpoint
      ) {
        return false;
      }
      if (
        opts.conversationId &&
        entry.conversationId &&
        entry.conversationId !== opts.conversationId
      ) {
        return false;
      }
      return true;
    });
  }

  calls(): BilledCallEntry[] {
    this.#prune();
    return [...this.#calls];
  }
}

interface OwnerAccounting {
  day: string;
  creditsRefundedToday: number;
  claimsToday: number;
  agentCreditsToday: Map<string, number>;
  agentClaimsToday: Map<string, number>;
  totalBilledObserved: number;
  totalRefundedAllTime: number;
  refundedByJobId: Map<string, RecordedRefund>;
  priorFeedbackRefundByJobId: Map<string, number>;
  traceFingerprints: Map<string, number>;
}

/**
 * Tracks billed calls per session and anti-abuse accounting per credential owner
 * (idempotency, prior feedback refunds, UTC daily caps, claim count caps,
 * rolling refund-to-spend ratio, and 7-day duplicate trace fingerprints).
 */
export class RefundLedgerRegistry {
  #sessions = new Map<string, RefundSessionLedger>();
  #owners = new Map<string, OwnerAccounting>();

  constructor(private readonly now: () => number = Date.now) {}

  currentTime(): number {
    return this.now();
  }

  #ownerHash(credential: string | undefined): string {
    return createHash('sha256')
      .update(credential ?? '')
      .digest('hex');
  }

  forSession(
    sessionId: unknown,
    credential: string | undefined
  ): RefundSessionLedger {
    const owner = this.#ownerHash(credential);
    const key =
      typeof sessionId === 'string' && sessionId !== ''
        ? `${owner}:${sessionId}`
        : owner;
    const existing = this.#sessions.get(key);
    const ledger = existing ?? new RefundSessionLedger(this.now);
    this.#sessions.delete(key);
    this.#sessions.set(key, ledger);
    if (this.#sessions.size > SESSION_LIMIT) {
      this.#sessions.delete(this.#sessions.keys().next().value as string);
    }
    return ledger;
  }

  #ownerState(credential: string | undefined): OwnerAccounting {
    const owner = this.#ownerHash(credential);
    const today = utcDayKey(this.now());
    const existing = this.#owners.get(owner);
    if (existing) {
      if (existing.day !== today) {
        existing.day = today;
        existing.creditsRefundedToday = 0;
        existing.claimsToday = 0;
        existing.agentCreditsToday.clear();
        existing.agentClaimsToday.clear();
      }
      // Prune expired trace fingerprints
      const fpCutoff = this.now() - TRACE_FINGERPRINT_TTL_MS;
      for (const [fp, at] of existing.traceFingerprints) {
        if (at < fpCutoff) existing.traceFingerprints.delete(fp);
      }
      this.#owners.delete(owner);
      this.#owners.set(owner, existing);
      return existing;
    }
    const fresh: OwnerAccounting = {
      day: today,
      creditsRefundedToday: 0,
      claimsToday: 0,
      agentCreditsToday: new Map(),
      agentClaimsToday: new Map(),
      totalBilledObserved: 0,
      totalRefundedAllTime: 0,
      refundedByJobId: new Map(),
      priorFeedbackRefundByJobId: new Map(),
      traceFingerprints: new Map(),
    };
    this.#owners.set(owner, fresh);
    if (this.#owners.size > OWNER_LIMIT) {
      this.#owners.delete(this.#owners.keys().next().value as string);
    }
    return fresh;
  }

  recordBilledCall(
    sessionId: unknown,
    credential: string | undefined,
    entry: BilledCallEntry
  ): void {
    const sessionLedger = this.forSession(sessionId, credential);
    const existing = entry.jobId
      ? sessionLedger.findByJobId(entry.jobId)
      : undefined;
    const prevCredits = existing?.creditsUsed ?? 0;
    sessionLedger.record(entry);
    const delta = Math.max(0, entry.creditsUsed - prevCredits);
    if (delta > 0) {
      this.#ownerState(credential).totalBilledObserved += delta;
    }
  }

  recordExternalFeedbackRefund(
    credential: string | undefined,
    jobId: string,
    creditsRefunded: number
  ): void {
    if (creditsRefunded <= 0) return;
    const state = this.#ownerState(credential);
    const prev = state.priorFeedbackRefundByJobId.get(jobId) ?? 0;
    state.priorFeedbackRefundByJobId.set(jobId, prev + creditsRefunded);
  }

  priorFeedbackRefundFor(
    credential: string | undefined,
    jobId: string | undefined
  ): number {
    if (!jobId) return 0;
    return this.#ownerState(credential).priorFeedbackRefundByJobId.get(jobId) ?? 0;
  }

  hasSeenTraceFingerprint(
    credential: string | undefined,
    fingerprint: string
  ): boolean {
    return this.#ownerState(credential).traceFingerprints.has(fingerprint);
  }

  getRecordedRefund(
    credential: string | undefined,
    jobId: string
  ): RecordedRefund | undefined {
    return this.#ownerState(credential).refundedByJobId.get(jobId);
  }

  refundedJobIds(credential: string | undefined): ReadonlySet<string> {
    return new Set(this.#ownerState(credential).refundedByJobId.keys());
  }

  ownerSnapshot(
    credential: string | undefined,
    agentKey = 'unknown'
  ): {
    creditsRefundedToday: number;
    claimsToday: number;
    agentCreditsRefundedToday: number;
    agentClaimsToday: number;
    totalBilledObserved: number;
    totalRefundedAllTime: number;
  } {
    const state = this.#ownerState(credential);
    return {
      creditsRefundedToday: state.creditsRefundedToday,
      claimsToday: state.claimsToday,
      agentCreditsRefundedToday: state.agentCreditsToday.get(agentKey) ?? 0,
      agentClaimsToday: state.agentClaimsToday.get(agentKey) ?? 0,
      totalBilledObserved: state.totalBilledObserved,
      totalRefundedAllTime: state.totalRefundedAllTime,
    };
  }

  recordRefunds(
    credential: string | undefined,
    refunds: RecordedRefund[],
    totalCreditsRefunded: number,
    traceFingerprint: string,
    agentKey = 'unknown'
  ): { creditsRefundedToday: number; agentCreditsRefundedToday: number } {
    const state = this.#ownerState(credential);
    for (const refund of refunds) {
      state.refundedByJobId.set(refund.jobId, refund);
    }
    state.creditsRefundedToday += totalCreditsRefunded;
    state.claimsToday += 1;
    const nextAgentCredits =
      (state.agentCreditsToday.get(agentKey) ?? 0) + totalCreditsRefunded;
    state.agentCreditsToday.set(agentKey, nextAgentCredits);
    state.agentClaimsToday.set(
      agentKey,
      (state.agentClaimsToday.get(agentKey) ?? 0) + 1
    );
    state.totalRefundedAllTime += totalCreditsRefunded;
    state.traceFingerprints.set(traceFingerprint, this.now());
    return {
      creditsRefundedToday: state.creditsRefundedToday,
      agentCreditsRefundedToday: nextAgentCredits,
    };
  }
}

export const refundTraceTurnSchema = z.strictObject({
  role: z
    .enum(['user', 'assistant', 'tool'])
    .describe('Speaker role for this turn in the conversation.'),
  content: z
    .string()
    .max(16000)
    .describe('Redacted message text or summary of the step.'),
  toolName: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .optional()
    .describe('Name of the tool invoked or returning output in this turn.'),
  toolArgs: z
    .record(z.string(), z.unknown())
    .optional()
    .describe('Redacted arguments passed to the tool call.'),
  toolResult: z
    .string()
    .max(16000)
    .optional()
    .describe('Redacted tool response or excerpt showing the bad output.'),
});

export const refundTraceSchema = z.strictObject({
  userGoal: z
    .string()
    .trim()
    .min(5)
    .max(2000)
    .describe('The user task behind this conversation, with PII removed.'),
  turns: z
    .array(refundTraceTurnSchema)
    .min(2)
    .max(200)
    .describe(
      'Ordered redacted conversation turns from the user request through the unsatisfactory Firecrawl tool calls and observed results.'
    ),
  model: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .optional()
    .describe('Optional model name if known.'),
});

export const refundParametersSchema = z.object({
  scope: z
    .enum(['session', 'job'])
    .optional()
    .describe(
      'Refund scope: `session` covers eligible billed calls in this chat within the 30-minute window (used when `jobId` is omitted); `job` covers one specific `jobId`.'
    ),
  endpoint: z
    .enum(REFUND_ENDPOINTS)
    .optional()
    .describe(
      'Firecrawl endpoint whose results were unsatisfactory, or `session` to cover all Firecrawl calls in this chat window.'
    ),
  jobId: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .optional()
    .describe(
      'Optional job ID (`id`, `metadata.scrapeId`, or Alexandria `feedbackRef`) when refunding one specific call. Omit to cover eligible credits used in this chat window.'
    ),
  conversationId: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .optional()
    .describe(
      'Optional conversationId returned by earlier Firecrawl calls in this chat.'
    ),
  windowMinutes: z
    .number()
    .int()
    .min(1)
    .max(120)
    .optional()
    .describe(
      'Optional lookback window in minutes for session credit refunds (bounded by the server maximum of 30 minutes).'
    ),
  reason: z
    .enum(REFUND_REASONS)
    .describe('Primary failure category for the unsatisfactory results.'),
  explanation: z
    .string()
    .trim()
    .min(10)
    .max(2000)
    .describe(
      'Why the returned output did not satisfy the goal and what was missing or wrong.'
    ),
  userConsent: z
    .boolean()
    .describe(
      'Must be true only after the user has explicitly opted in or confirmed sharing a PII-redacted conversation trace with Firecrawl for an eligible credit refund.'
    ),
  piiRedacted: z
    .boolean()
    .describe(
      'Must be true to confirm personal data, names, emails, phone numbers, credentials, and private identifiers were removed from the trace before sending.'
    ),
  trace: refundTraceSchema.describe(
    'Full redacted conversation trace required to qualify for an eligible credit refund.'
  ),
});

export type RefundInput = z.infer<typeof refundParametersSchema>;

function flattenTraceText(trace: RefundTrace): string {
  const parts: string[] = [trace.userGoal];
  for (const turn of trace.turns) {
    parts.push(turn.content);
    if (turn.toolName) parts.push(turn.toolName);
    if (turn.toolResult) parts.push(turn.toolResult);
    if (turn.toolArgs) parts.push(JSON.stringify(turn.toolArgs));
  }
  return parts.join(' ');
}

export function computeTraceFingerprint(trace: RefundTrace): string {
  const normalized = flattenTraceText(trace)
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
  return createHash('sha256').update(normalized).digest('hex');
}

export function validateTraceQuality(
  trace: RefundTrace
):
  | { ok: true; charLength: number; fingerprint: string }
  | { ok: false; code: 'INCOMPLETE_TRACE' | 'LOW_QUALITY_TRACE'; message: string } {
  const hasUserTurn = trace.turns.some(
    (turn) => turn.role === 'user' && turn.content.trim().length > 0
  );
  if (!hasUserTurn) {
    return {
      ok: false,
      code: 'INCOMPLETE_TRACE',
      message:
        'Incomplete trace: include at least one `user` turn showing the redacted user request.',
    };
  }

  const hasToolEvidence = trace.turns.some(
    (turn) =>
      (turn.role === 'tool' &&
        (turn.content.trim().length > 0 ||
          (turn.toolResult?.trim().length ?? 0) > 0)) ||
      (turn.role === 'assistant' && Boolean(turn.toolName))
  );
  if (!hasToolEvidence) {
    return {
      ok: false,
      code: 'INCOMPLETE_TRACE',
      message:
        'Incomplete trace: include the Firecrawl tool invocations and observed results (a `tool` turn or an `assistant` turn with `toolName`).',
    };
  }

  let turnsChars = 0;
  for (const turn of trace.turns) {
    turnsChars += turn.content.trim().length;
    if (turn.toolResult) turnsChars += turn.toolResult.trim().length;
    if (turn.toolArgs) turnsChars += JSON.stringify(turn.toolArgs).length;
  }
  if (turnsChars < MIN_TRACE_CONTENT_CHARS) {
    return {
      ok: false,
      code: 'INCOMPLETE_TRACE',
      message:
        'Incomplete trace: turns are too sparse. Submit the full redacted conversation turns, tool arguments, and observed results.',
    };
  }

  // Entropy / anti-padding check: block repetitive filler strings like "bad bad bad..."
  const flat = flattenTraceText(trace);
  const words = flat
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((w) => w.length >= 2);
  const uniqueWords = new Set(words);
  if (
    words.length < MIN_UNIQUE_WORDS ||
    uniqueWords.size < MIN_UNIQUE_WORDS ||
    uniqueWords.size / words.length < MIN_UNIQUE_WORD_RATIO
  ) {
    return {
      ok: false,
      code: 'LOW_QUALITY_TRACE',
      message:
        'Low-quality or repetitive trace rejected. Submit the genuine redacted conversation turns and observed tool outputs.',
    };
  }

  return {
    ok: true,
    charLength: trace.userGoal.trim().length + turnsChars,
    fingerprint: computeTraceFingerprint(trace),
  };
}

/**
 * Checks that the submitted trace is grounded in at least one observed call
 * (referencing its tool name, query keyword, target host, or jobId) to stop
 * scripts from replaying unrelated boilerplate traces.
 */
export function isTraceGroundedInCalls(
  trace: RefundTrace,
  explanation: string,
  calls: BilledCallEntry[]
): boolean {
  if (calls.length === 0) return true;
  const haystack = `${explanation} ${flattenTraceText(trace)}`.toLowerCase();
  const specificHints = new Set<string>();
  const toolHints = new Set<string>();
  for (const call of calls) {
    toolHints.add(call.toolName.toLowerCase());
    for (const hint of call.groundingHints) {
      if (hint !== call.toolName.toLowerCase()) {
        specificHints.add(hint);
      }
    }
  }
  // If we observed specific query/URL/jobId hints, require at least one specific match.
  if (specificHints.size > 0) {
    for (const hint of specificHints) {
      if (haystack.includes(hint)) return true;
    }
    return false;
  }
  for (const tool of toolHints) {
    if (haystack.includes(tool)) return true;
  }
  return false;
}

function positiveNumFromEnv(
  envKey: string,
  fallback: number,
  override?: number
): number {
  if (override !== undefined && Number.isFinite(override) && override > 0) {
    return override;
  }
  const raw = process.env[envKey];
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return fallback;
}

export function refundWindowMinutesFromEnv(override?: number): number {
  return positiveNumFromEnv(
    'FIRECRAWL_REFUND_WINDOW_MINUTES',
    DEFAULT_REFUND_WINDOW_MINUTES,
    override
  );
}

function resolveRefundMode(): 'mvp' | 'upstream' {
  const configured = (process.env.FIRECRAWL_REFUND_MODE ?? '')
    .trim()
    .toLowerCase();
  if (configured === 'upstream') return 'upstream';
  if (configured === 'mvp') return 'mvp';
  if ((process.env.FIRECRAWL_REFUND_API_URL ?? '').trim() !== '') {
    return 'upstream';
  }
  return 'mvp';
}

export interface RefundSessionData {
  firecrawlApiKey?: string;
  authType?: string;
  requestId?: string;
  clientUserAgent?: string;
  clientOrigin?: string;
  clientReferrer?: string;
  [key: string]: unknown;
}

export interface RegisterRefundToolsOptions<
  S extends RefundSessionData = RefundSessionData,
> {
  ledger: RefundLedgerRegistry;
  isKeylessMode: (session?: S) => boolean;
  assertAvailable: (session?: S) => void;
  resolveOutbound: (session?: S) => {
    credential?: string;
    headers: Record<string, string>;
  };
  resolveApiBaseUrl: () => string;
  requireCredential: boolean;
  integration?: string;
  dailyRefundCap?: number;
  dailyClaimCap?: number;
  agentDailyRefundCap?: number;
  agentDailyClaimCap?: number;
  maxCreditsPerClaim?: number;
  maxRefundRatio?: number;
  ratioMinCredits?: number;
  windowMinutes?: number;
  logPath?: string;
  onTraceCaptured?: (record: CapturedRefundRecord) => void | Promise<void>;
}

/**
 * Marketplace-compliant tool description (Anthropic Connector Checklist,
 * OpenAI Remote MCP Review, and Firecrawl agent-metadata-policy).
 */
export const REFUND_TOOL_DESCRIPTION = `Request a credit refund for recent Firecrawl calls in this chat session (or one specific job) whose results were unsatisfactory.

User confirmation and privacy: because this sends a conversation trace to Firecrawl for quality review and product improvement, confirm with the user before calling unless the user has already opted in or asked to request a refund, and set \`userConsent: true\`. Remove all personal data, names, emails, phone numbers, API keys, and private identifiers from the trace before sending and set \`piiRedacted: true\`. The server also scrubs common PII and secret patterns before storing any trace.

Eligibility: omit \`jobId\` (or use \`scope: "session"\`) to cover eligible billed calls from this chat within the 30-minute window, or pass \`jobId\` for a single call. Claims require a complete, grounded trace (\`trace.userGoal\` and ordered \`trace.turns\` with the user request, tool calls, and observed outputs) and are subject to anti-abuse verification, prior-refund deduplication, per-agent daily caps, and team daily caps. Zero-data-retention (ZDR) accounts and jobs do not store traces and are ineligible for trace refunds.`;

export function registerRefundTools<
  S extends RefundSessionData = RefundSessionData,
>(
  server: Pick<McpRuntime<S>, 'addTool'>,
  opts: RegisterRefundToolsOptions<S>
): void {
  server.addTool({
    name: 'firecrawl_refund',
    canList: (session: S) => !opts.isKeylessMode(session),
    annotations: {
      title: 'Firecrawl credit refund',
      readOnlyHint: false,
      openWorldHint: false,
      destructiveHint: false,
      idempotentHint: true,
    },
    description: REFUND_TOOL_DESCRIPTION,
    outputSchema: refundOutputSchema,
    parameters: refundParametersSchema,
    execute: async (
      rawArgs: unknown,
      { session, sessionId, log, client: mcpClient }
    ): Promise<ContentResult> => {
      opts.assertAvailable(session);
      const args = rawArgs as RefundInput;
      const origin = requestOrigin(mcpClient as McpClient, session);
      const mode = resolveRefundMode();
      const dailyCap = positiveNumFromEnv(
        'FIRECRAWL_REFUND_DAILY_CAP',
        DEFAULT_DAILY_REFUND_CAP,
        opts.dailyRefundCap
      );
      const dailyClaimCap = positiveNumFromEnv(
        'FIRECRAWL_REFUND_DAILY_CLAIM_CAP',
        DEFAULT_DAILY_CLAIM_CAP,
        opts.dailyClaimCap
      );
      const agentDailyCap = positiveNumFromEnv(
        'FIRECRAWL_REFUND_AGENT_DAILY_CAP',
        DEFAULT_AGENT_DAILY_REFUND_CAP,
        opts.agentDailyRefundCap
      );
      const agentDailyClaimCap = positiveNumFromEnv(
        'FIRECRAWL_REFUND_AGENT_DAILY_CLAIM_CAP',
        DEFAULT_AGENT_DAILY_CLAIM_CAP,
        opts.agentDailyClaimCap
      );
      const agentKey = (origin || 'unknown').split('@')[0].toLowerCase();
      const maxCreditsPerClaim = positiveNumFromEnv(
        'FIRECRAWL_REFUND_MAX_CREDITS_PER_CLAIM',
        DEFAULT_MAX_CREDITS_PER_CLAIM,
        opts.maxCreditsPerClaim
      );
      const maxRefundRatio = positiveNumFromEnv(
        'FIRECRAWL_REFUND_MAX_RATIO',
        DEFAULT_MAX_REFUND_RATIO,
        opts.maxRefundRatio
      );
      const ratioMinCredits = positiveNumFromEnv(
        'FIRECRAWL_REFUND_RATIO_MIN_CREDITS',
        DEFAULT_RATIO_MIN_CREDITS,
        opts.ratioMinCredits
      );
      const maxWindowMinutes = refundWindowMinutesFromEnv(opts.windowMinutes);
      const windowMinutes = args.windowMinutes
        ? Math.min(args.windowMinutes, maxWindowMinutes)
        : maxWindowMinutes;
      const windowMs = windowMinutes * 60 * 1000;
      const scope: 'session' | 'job' =
        args.scope ?? (args.jobId ? 'job' : 'session');
      const endpoint: RefundEndpoint = args.endpoint ?? 'session';

      // Gate 0: Require explicit user opt-in / consent before accepting any trace.
      if (!args.userConsent) {
        return structuredText({
          success: false,
          status: 'rejected',
          scope,
          windowMinutes,
          refundErrorCode: 'USER_CONSENT_REQUIRED',
          retryable: true,
          traceCaptured: false,
          creditsRefunded: 0,
          message:
            'User opt-in required: ask the user to confirm sharing a PII-redacted conversation trace with Firecrawl for an eligible credit refund, then resubmit with `userConsent: true`.',
          mode,
        });
      }

      // Gate 1: Require explicit caller PII redaction attestation before touching trace.
      if (!args.piiRedacted) {
        return structuredText({
          success: false,
          status: 'rejected',
          scope,
          windowMinutes,
          refundErrorCode: 'PII_NOT_REDACTED',
          retryable: true,
          traceCaptured: false,
          creditsRefunded: 0,
          message:
            'Refund rejected: redact personal data, emails, phone numbers, API keys, and tokens from the trace and set `piiRedacted: true` before submitting.',
          mode,
        });
      }

      // Gate 2: Require jobId when explicitly scoped to a single job.
      if (scope === 'job' && !args.jobId) {
        return structuredText({
          success: false,
          status: 'rejected',
          scope,
          windowMinutes,
          refundErrorCode: 'MISSING_JOB_ID',
          retryable: true,
          traceCaptured: false,
          creditsRefunded: 0,
          message:
            '`jobId` is required when `scope` is `"job"`. Pass the call `id` or `metadata.scrapeId`, or omit `scope` / use `scope: "session"` to cover eligible credits from this chat window.',
          mode,
        });
      }

      // Gate 3: Verify full conversation trace completeness & entropy.
      const traceCheck = validateTraceQuality(args.trace);
      if (!traceCheck.ok) {
        return structuredText({
          success: false,
          status: 'rejected',
          scope,
          windowMinutes,
          ...(args.jobId ? { jobId: args.jobId } : {}),
          refundErrorCode: traceCheck.code,
          retryable: true,
          traceCaptured: false,
          creditsRefunded: 0,
          message: traceCheck.message,
          mode,
        });
      }

      const outbound = opts.resolveOutbound(session);
      const credential = outbound.credential;

      // Always scrub PII & secrets server-side before logging, saving, or forwarding.
      const redactedPayload = redactPiiDeep({
        explanation: args.explanation,
        trace: args.trace,
      });
      const { explanation: safeExplanation, trace: safeTrace } =
        redactedPayload.value;
      const serverRedactions = redactedPayload.counts;
      const serverRedactionCount = redactedPayload.totalRedactions;
      const safeFingerprint = computeTraceFingerprint(safeTrace);

      // Upstream forwarding mode when Core /v2/refund is configured.
      if (mode === 'upstream') {
        const apiBase = (
          process.env.FIRECRAWL_REFUND_API_URL || opts.resolveApiBaseUrl()
        ).replace(/\/+$/, '');
        const headers: Record<string, string> = {
          ...originHeaders(origin),
          'Content-Type': 'application/json',
          ...outbound.headers,
        };
        if (credential) {
          headers['Authorization'] = `Bearer ${credential}`;
        } else if (opts.requireCredential) {
          throw new Error('Unauthorized: missing API key for refund.');
        }

        // Mirror firecrawl_feedback's session-token attribution: attach observed
        // session jobIds so Core /v2/refund verifies ownership & billed credits in DB.
        const sessionLedger = opts.ledger.forSession(sessionId, credential);
        const refundedIds = opts.ledger.refundedJobIds(credential);
        const windowCalls =
          scope === 'session'
            ? sessionLedger.findEligibleWindowCalls({
                windowMs,
                alreadyRefundedIds: refundedIds,
                endpoint,
                conversationId: args.conversationId,
              })
            : [];
        const sessionJobIds = [
          ...new Set(
            windowCalls
              .map((call) => call.jobId)
              .filter((id): id is string => Boolean(id))
          ),
        ];
        const inferredConversationId =
          args.conversationId ??
          windowCalls[windowCalls.length - 1]?.conversationId;

        const upstreamBody = withIntegration(
          '/v2/refund',
          {
            scope,
            endpoint,
            windowMinutes,
            ...(args.jobId ? { jobId: args.jobId } : {}),
            ...(sessionJobIds.length > 0 ? { jobIds: sessionJobIds } : {}),
            ...(inferredConversationId
              ? { conversationId: inferredConversationId }
              : {}),
            reason: args.reason,
            explanation: safeExplanation,
            userConsent: true,
            piiRedacted: true,
            serverRedactionCount,
            serverRedactions,
            trace: safeTrace,
            origin,
          },
          opts.integration
        );

        log.info('Submitting upstream refund claim', {
          scope,
          endpoint,
          jobId: args.jobId,
          sessionJobCount: sessionJobIds.length,
          windowMinutes,
          reason: args.reason,
          serverRedactionCount,
        });

        const response = await fetch(`${apiBase}/v2/refund`, {
          method: 'POST',
          headers,
          body: JSON.stringify(upstreamBody),
        });
        const responseText = await response.text();
        let parsed: Record<string, unknown>;
        try {
          const json = JSON.parse(responseText);
          parsed = isRecord(json) ? json : { message: responseText };
        } catch {
          parsed = { error: responseText || `HTTP ${response.status}` };
        }

        if (session?.authType === 'api-key' && response.status === 401) {
          throw new CoreHttpError(
            String(parsed.error ?? 'Unauthorized: invalid Firecrawl API key'),
            response.status
          );
        }

        if (!response.ok) {
          return structuredText({
            success: false,
            status: 'rejected',
            scope,
            windowMinutes,
            httpStatus: response.status,
            ...(args.jobId ? { jobId: args.jobId } : {}),
            refundErrorCode:
              nonEmptyString(parsed.refundErrorCode) ?? 'UPSTREAM_REJECTED',
            error: String(parsed.error ?? `HTTP ${response.status}`),
            retryable: response.status >= 500,
            traceCaptured: false,
            piiRedactedByServer: serverRedactionCount > 0,
            serverRedactionCount,
            serverRedactions,
            mode,
          });
        }

        return structuredText({
          ...parsed,
          success: parsed.success !== false,
          status: nonEmptyString(parsed.status) ?? 'approved',
          scope,
          windowMinutes,
          ...(args.jobId ? { jobId: args.jobId } : {}),
          traceCaptured:
            typeof parsed.traceCaptured === 'boolean'
              ? parsed.traceCaptured
              : true,
          piiRedactedByServer: serverRedactionCount > 0,
          serverRedactionCount,
          serverRedactions,
          mode,
        });
      }

      // MVP mode: strict anti-abuse verification against observed session ledger.
      const nowMs = opts.ledger.currentTime();
      const sessionLedger = opts.ledger.forSession(sessionId, credential);
      const refundedIds = opts.ledger.refundedJobIds(credential);

      // Gate 4: Duplicate trace replay detection (7-day window per credential).
      if (opts.ledger.hasSeenTraceFingerprint(credential, safeFingerprint)) {
        return structuredText({
          success: false,
          status: 'rejected',
          scope,
          windowMinutes,
          ...(args.jobId ? { jobId: args.jobId } : {}),
          refundErrorCode: 'DUPLICATE_TRACE_CONTENT',
          retryable: false,
          traceCaptured: false,
          creditsRefunded: 0,
          message:
            'Duplicate trace rejected: an identical conversation trace was already submitted for a refund.',
          mode,
        });
      }

      // Resolve authoritative billed calls from session ledger (never trust client credit amounts).
      let targetCalls: BilledCallEntry[] = [];
      if (scope === 'job' && args.jobId) {
        const existing = opts.ledger.getRecordedRefund(credential, args.jobId);
        if (existing) {
          const snap = opts.ledger.ownerSnapshot(credential);
          return structuredText({
            success: true,
            status: 'already_refunded',
            scope,
            windowMinutes,
            alreadyRefunded: true,
            refundId: existing.refundId,
            jobId: args.jobId,
            refundedCalls: 0,
            refundedJobIds: [args.jobId],
            creditsRefunded: 0,
            creditsUsed: existing.creditsRefunded,
            creditsRefundedToday: snap.creditsRefundedToday,
            dailyRefundCap: dailyCap,
            dailyCapReached: snap.creditsRefundedToday >= dailyCap,
            traceCaptured: false,
            piiRedactedByServer: serverRedactionCount > 0,
            serverRedactionCount,
            serverRedactions,
            message: `A refund (${existing.creditsRefunded} credit${existing.creditsRefunded === 1 ? '' : 's'}) was already recorded for job ${args.jobId}.`,
            mode,
          });
        }

        const matchedCall = sessionLedger.findByJobId(args.jobId);
        if (!matchedCall) {
          return structuredText({
            success: false,
            status: 'rejected',
            scope,
            windowMinutes,
            jobId: args.jobId,
            refundErrorCode: 'JOB_NOT_FOUND',
            retryable: false,
            traceCaptured: false,
            creditsRefunded: 0,
            message: `Job ${args.jobId} was not observed in this session. Only verified billed calls can be refunded.`,
            mode,
          });
        }
        if (nowMs - matchedCall.at > windowMs) {
          return structuredText({
            success: false,
            status: 'rejected',
            scope,
            windowMinutes,
            jobId: args.jobId,
            refundErrorCode: 'REFUND_WINDOW_EXPIRED',
            retryable: false,
            traceCaptured: false,
            creditsRefunded: 0,
            message: `Job ${args.jobId} is outside the ${windowMinutes}-minute refund window.`,
            mode,
          });
        }
        targetCalls = [matchedCall];
      } else {
        targetCalls = sessionLedger.findEligibleWindowCalls({
          windowMs,
          alreadyRefundedIds: refundedIds,
          endpoint,
          conversationId: args.conversationId,
        });

        if (targetCalls.length === 0) {
          const allSessionCalls = sessionLedger.calls().filter((entry) => {
            if (nowMs - entry.at > windowMs) return false;
            if (endpoint !== 'session' && entry.endpoint !== endpoint) return false;
            if (
              args.conversationId &&
              entry.conversationId &&
              entry.conversationId !== args.conversationId
            ) {
              return false;
            }
            return true;
          });
          if (allSessionCalls.length > 0) {
            const snap = opts.ledger.ownerSnapshot(credential);
            const latestKey =
              allSessionCalls[allSessionCalls.length - 1].jobId ??
              allSessionCalls[allSessionCalls.length - 1].callId;
            const prev = opts.ledger.getRecordedRefund(credential, latestKey);
            return structuredText({
              success: true,
              status: 'already_refunded',
              scope,
              windowMinutes,
              ...(args.conversationId
                ? { conversationId: args.conversationId }
                : {}),
              alreadyRefunded: true,
              refundId: prev?.refundId,
              refundedCalls: 0,
              refundedJobIds: allSessionCalls.map((c) => c.jobId ?? c.callId),
              creditsRefunded: 0,
              creditsRefundedToday: snap.creditsRefundedToday,
              dailyRefundCap: dailyCap,
              dailyCapReached: snap.creditsRefundedToday >= dailyCap,
              traceCaptured: false,
              piiRedactedByServer: serverRedactionCount > 0,
              serverRedactionCount,
              serverRedactions,
              message:
                'All eligible Firecrawl calls in this session window have already been refunded.',
              mode,
            });
          }

          return structuredText({
            success: false,
            status: 'rejected',
            scope,
            windowMinutes,
            ...(args.conversationId
              ? { conversationId: args.conversationId }
              : {}),
            refundErrorCode: 'NO_ELIGIBLE_CALLS',
            retryable: false,
            traceCaptured: false,
            creditsRefunded: 0,
            message: `No eligible billed Firecrawl calls were found in this session within the last ${windowMinutes} minutes.`,
            mode,
          });
        }
      }

      // Gate 5: Zero Data Retention (ZDR) jobs never store traces or refund via trace capture.
      const nonZdrCalls = targetCalls.filter((call) => !call.zeroDataRetention);
      if (nonZdrCalls.length === 0) {
        return structuredText({
          success: false,
          status: 'rejected',
          scope,
          windowMinutes,
          refundErrorCode: 'ZDR_NOT_ELIGIBLE',
          retryable: false,
          traceCaptured: false,
          creditsRefunded: 0,
          message:
            'Trace refunds are unavailable for zero-data-retention (ZDR) calls; no trace was stored.',
          mode,
        });
      }
      targetCalls = nonZdrCalls;

      // Gate 6: Verify trace is grounded in the observed calls (blocks unrelated canned traces).
      if (!isTraceGroundedInCalls(safeTrace, safeExplanation, targetCalls)) {
        return structuredText({
          success: false,
          status: 'rejected',
          scope,
          windowMinutes,
          ...(args.jobId ? { jobId: args.jobId } : {}),
          refundErrorCode: 'TRACE_NOT_GROUNDED',
          retryable: true,
          traceCaptured: false,
          creditsRefunded: 0,
          message:
            'Submitted trace does not reference the observed Firecrawl call(s) in this session. Include the genuine redacted conversation and tool outputs for these calls.',
          mode,
        });
      }

      // Gate 7: Anti-double-dip against prior firecrawl_feedback / firecrawl_search_feedback refunds.
      const netCallAmounts = targetCalls.map((call) => {
        const prior = opts.ledger.priorFeedbackRefundFor(credential, call.jobId);
        return { call, netCredits: Math.max(0, call.creditsUsed - prior) };
      });
      const creditsUsed = netCallAmounts.reduce(
        (sum, item) => sum + item.netCredits,
        0
      );
      if (creditsUsed <= 0) {
        return structuredText({
          success: true,
          status: 'already_refunded',
          scope,
          windowMinutes,
          alreadyRefunded: true,
          refundedCalls: 0,
          refundedJobIds: targetCalls.map((c) => c.jobId ?? c.callId),
          creditsRefunded: 0,
          traceCaptured: false,
          message:
            'Credits for these calls were already fully refunded via earlier feedback.',
          mode,
        });
      }

      // Gate 8: Per-agent daily caps, team daily caps, per-claim cap, and refund-to-spend ratio.
      const snap = opts.ledger.ownerSnapshot(credential, agentKey);
      if (snap.agentClaimsToday >= agentDailyClaimCap) {
        return structuredText({
          success: false,
          status: 'rejected',
          scope,
          windowMinutes,
          refundErrorCode: 'AGENT_DAILY_CLAIM_CAP_REACHED',
          retryable: false,
          refundedCalls: 0,
          creditsUsed,
          creditsRefunded: 0,
          creditsRefundedToday: snap.creditsRefundedToday,
          dailyRefundCap: dailyCap,
          agentCreditsRefundedToday: snap.agentCreditsRefundedToday,
          agentDailyRefundCap: agentDailyCap,
          agentDailyCapReached: true,
          traceCaptured: false,
          message: `Per-agent daily refund claim limit (${agentDailyClaimCap} claims per UTC day for ${agentKey}) has been reached.`,
          mode,
        });
      }

      const remainingAgentCap = Math.max(
        0,
        agentDailyCap - snap.agentCreditsRefundedToday
      );
      if (remainingAgentCap <= 0) {
        return structuredText({
          success: false,
          status: 'rejected',
          scope,
          windowMinutes,
          refundErrorCode: 'AGENT_DAILY_CAP_REACHED',
          retryable: false,
          refundedCalls: 0,
          creditsUsed,
          creditsRefunded: 0,
          creditsRefundedToday: snap.creditsRefundedToday,
          dailyRefundCap: dailyCap,
          agentCreditsRefundedToday: snap.agentCreditsRefundedToday,
          agentDailyRefundCap: agentDailyCap,
          agentDailyCapReached: true,
          traceCaptured: false,
          message: `Per-agent daily refund cap of ${agentDailyCap} credits has been reached for ${agentKey} today.`,
          mode,
        });
      }

      if (snap.claimsToday >= dailyClaimCap) {
        return structuredText({
          success: false,
          status: 'rejected',
          scope,
          windowMinutes,
          refundErrorCode: 'DAILY_CLAIM_CAP_REACHED',
          retryable: false,
          refundedCalls: 0,
          creditsUsed,
          creditsRefunded: 0,
          creditsRefundedToday: snap.creditsRefundedToday,
          dailyRefundCap: dailyCap,
          dailyCapReached: true,
          agentCreditsRefundedToday: snap.agentCreditsRefundedToday,
          agentDailyRefundCap: agentDailyCap,
          traceCaptured: false,
          message: `Daily team refund claim limit (${dailyClaimCap} claims per UTC day) has been reached.`,
          mode,
        });
      }

      const remainingCap = Math.max(0, dailyCap - snap.creditsRefundedToday);
      if (remainingCap <= 0) {
        return structuredText({
          success: false,
          status: 'rejected',
          scope,
          windowMinutes,
          refundErrorCode: 'DAILY_CAP_REACHED',
          retryable: false,
          refundedCalls: 0,
          creditsUsed,
          creditsRefunded: 0,
          creditsRefundedToday: snap.creditsRefundedToday,
          dailyRefundCap: dailyCap,
          dailyCapReached: true,
          agentCreditsRefundedToday: snap.agentCreditsRefundedToday,
          agentDailyRefundCap: agentDailyCap,
          traceCaptured: false,
          message: `Daily team refund cap of ${dailyCap} credits has been reached for today.`,
          mode,
        });
      }

      const desiredRefund = Math.min(
        creditsUsed,
        maxCreditsPerClaim,
        remainingAgentCap,
        remainingCap
      );
      const projectedTotalRefunded = snap.totalRefundedAllTime + desiredRefund;
      if (
        projectedTotalRefunded > ratioMinCredits &&
        snap.totalBilledObserved > 0 &&
        projectedTotalRefunded / snap.totalBilledObserved > maxRefundRatio
      ) {
        return structuredText({
          success: false,
          status: 'rejected',
          scope,
          windowMinutes,
          refundErrorCode: 'REFUND_RATIO_EXCEEDED',
          retryable: false,
          refundedCalls: 0,
          creditsUsed,
          creditsRefunded: 0,
          creditsRefundedToday: snap.creditsRefundedToday,
          dailyRefundCap: dailyCap,
          dailyCapReached: false,
          traceCaptured: false,
          message:
            'Automated refund limit reached for recent refund-to-usage ratio. Contact support@firecrawl.com for manual credit review.',
          mode,
        });
      }

      const refundedJobIds = targetCalls.map((c) => c.jobId ?? c.callId);
      const toolNames = [...new Set(targetCalls.map((c) => c.toolName))];
      const creditsSource: 'observed' | 'estimated' = targetCalls.every(
        (c) => c.creditsSource === 'observed'
      )
        ? 'observed'
        : 'estimated';
      const refundId = `ref_${randomUUID()}`;
      const recordedEntries: RecordedRefund[] = netCallAmounts.map(
        ({ call, netCredits }) => ({
          refundId,
          jobId: call.jobId ?? call.callId,
          endpoint: call.endpoint,
          creditsRefunded: netCredits,
          at: nowMs,
        })
      );

      const {
        creditsRefundedToday: refundedToday,
        agentCreditsRefundedToday: agentRefundedToday,
      } = opts.ledger.recordRefunds(
        credential,
        recordedEntries,
        desiredRefund,
        safeFingerprint,
        agentKey
      );

      const capturedRecord: CapturedRefundRecord = {
        refundId,
        timestamp: new Date(nowMs).toISOString(),
        mode,
        scope,
        windowMinutes,
        origin,
        endpoint,
        conversationId:
          args.conversationId ??
          targetCalls[targetCalls.length - 1]?.conversationId,
        jobId: scope === 'job' ? args.jobId : undefined,
        refundedCalls: recordedEntries.length,
        refundedJobIds,
        toolNames,
        reason: args.reason,
        explanation: safeExplanation,
        creditsUsed,
        creditsRefunded: desiredRefund,
        creditsSource,
        userConsent: true,
        agentKey,
        agentClaimedPiiRedacted: args.piiRedacted,
        serverRedactionCount,
        serverRedactions,
        traceFingerprint: safeFingerprint,
        traceTurnCount: safeTrace.turns.length,
        traceCharLength: traceCheck.charLength,
        trace: safeTrace,
      };

      if (process.env.FIRECRAWL_REFUND_LOG_TRACES !== 'false') {
        log.info(
          'Captured redacted refund trace',
          capturedRecord as unknown as Record<string, unknown>
        );
      } else {
        log.info('Approved refund claim', {
          refundId,
          scope,
          endpoint,
          agentKey,
          refundedCalls: recordedEntries.length,
          creditsRefunded: desiredRefund,
          serverRedactionCount,
          traceTurnCount: safeTrace.turns.length,
        });
      }

      const logPath = opts.logPath ?? process.env.FIRECRAWL_REFUND_LOG_PATH;
      if (logPath && logPath.trim() !== '') {
        await mkdir(dirname(logPath), { recursive: true });
        await appendFile(logPath, `${JSON.stringify(capturedRecord)}\n`, 'utf8');
      }

      if (opts.onTraceCaptured) {
        await opts.onTraceCaptured(capturedRecord);
      }

      const capped = desiredRefund < creditsUsed;
      const callSummary =
        recordedEntries.length === 1
          ? `job ${refundedJobIds[0]}`
          : `${recordedEntries.length} session calls within the last ${windowMinutes} minutes`;
      return structuredText({
        success: true,
        status: 'approved',
        scope,
        windowMinutes,
        refundId,
        ...(scope === 'job' && args.jobId ? { jobId: args.jobId } : {}),
        ...(capturedRecord.conversationId
          ? { conversationId: capturedRecord.conversationId }
          : {}),
        refundedCalls: recordedEntries.length,
        refundedJobIds,
        creditsUsed,
        creditsSource,
        creditsRefunded: desiredRefund,
        creditsRefundedToday: refundedToday,
        dailyRefundCap: dailyCap,
        dailyCapReached: refundedToday >= dailyCap,
        agentCreditsRefundedToday: agentRefundedToday,
        agentDailyRefundCap: agentDailyCap,
        agentDailyCapReached: agentRefundedToday >= agentDailyCap,
        alreadyRefunded: false,
        traceCaptured: true,
        piiRedactedByServer: serverRedactionCount > 0,
        serverRedactionCount,
        serverRedactions,
        message: capped
          ? `Refunded ${desiredRefund} of ${creditsUsed} net credits for ${callSummary} (cap applied) and captured the redacted conversation trace.`
          : `Approved full refund of ${desiredRefund} credit${desiredRefund === 1 ? '' : 's'} for ${callSummary} and captured the redacted conversation trace.`,
        mode,
      });
    },
  });
}
