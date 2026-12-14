/**
 * Full-credit refund endpoint MVP with mandatory redacted trace capture.
 *
 * Tests whether agents will request a full credit refund during a conversation
 * when Firecrawl results are unsatisfactory, in exchange for submitting the
 * complete redacted conversation trace (user goal, turns, tool calls, and
 * observed outputs).
 *
 * Supports both:
 * - Session / chat time-window refunds (`scope: "session"`, default when
 *   `jobId` is omitted): refunds all unrefunded billed calls in this session
 *   (or matching `conversationId`) made within the configured time window
 *   (default 30 minutes).
 * - Single-job refunds (`scope: "job"`, or when `jobId` is supplied): refunds
 *   one specific call made within the configured time window.
 *
 * Execution modes:
 * - `mvp` (default): resolves credits from the in-memory session call ledger,
 *   enforces trace completeness, time window, idempotency, and daily caps,
 *   scrubs PII server-side, persists redacted traces to structured logs / JSONL,
 *   and returns a full-refund receipt without requiring Core `/v2/refund`.
 * - `upstream`: when `FIRECRAWL_REFUND_MODE=upstream` or
 *   `FIRECRAWL_REFUND_API_URL` is set, forwards the server-redacted claim to
 *   `POST <base>/v2/refund`.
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
export const DEFAULT_REFUND_WINDOW_MINUTES = 30;
const CALL_TTL_MS = 24 * 60 * 60 * 1000;
const CALL_LIMIT_PER_SESSION = 200;
const SESSION_LIMIT = 1000;
const OWNER_LIMIT = 1000;
const MIN_TRACE_CONTENT_CHARS = 40;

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

export interface BilledCallEntry {
  callId: string;
  jobId?: string;
  conversationId?: string;
  toolName: string;
  endpoint: RefundEndpoint;
  creditsUsed: number;
  creditsSource: 'observed' | 'estimated';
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
  creditsSource: 'observed' | 'requested' | 'estimated';
  agentClaimedPiiRedacted: boolean;
  serverRedactionCount: number;
  serverRedactions: PiiRedactionCounts;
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

/**
 * Extracts a billed call record from a completed Firecrawl MCP tool result.
 * Returns undefined for non-billed tools or error payloads.
 */
export function extractBilledCall(
  toolName: string,
  result: unknown,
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
    at: now,
  };
}

/** Optional lightweight hint appended to billed tool results when `FIRECRAWL_REFUND_RESULT_HINT=all`. */
export function buildRefundResultHint(windowMinutes: number) {
  return {
    name: 'firecrawl_refund',
    when: `Optional, if results in this chat were unsatisfactory: call firecrawl_refund within ${windowMinutes} minutes with the full PII-redacted conversation trace to refund eligible session credits.`,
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
      // Non-JSON text output: append a concise note block without touching structuredContent.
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
          this.#calls[existingIndex] = { ...existing, ...entry };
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
  refundedByJobId: Map<string, RecordedRefund>;
}

/**
 * Tracks billed calls per session and refund idempotency + daily caps per
 * credential owner. Keyed by SHA-256 of credential (and Mcp-Session-Id for
 * per-session calls) so different accounts never share state.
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
      }
      this.#owners.delete(owner);
      this.#owners.set(owner, existing);
      return existing;
    }
    const fresh: OwnerAccounting = {
      day: today,
      creditsRefundedToday: 0,
      refundedByJobId: new Map(),
    };
    this.#owners.set(owner, fresh);
    if (this.#owners.size > OWNER_LIMIT) {
      this.#owners.delete(this.#owners.keys().next().value as string);
    }
    return fresh;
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

  creditsRefundedToday(credential: string | undefined): number {
    return this.#ownerState(credential).creditsRefundedToday;
  }

  recordRefunds(
    credential: string | undefined,
    refunds: RecordedRefund[],
    totalCreditsRefunded: number
  ): number {
    const state = this.#ownerState(credential);
    for (const refund of refunds) {
      state.refundedByJobId.set(refund.jobId, refund);
    }
    state.creditsRefundedToday += totalCreditsRefunded;
    return state.creditsRefundedToday;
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
      'Refund scope: `session` refunds all eligible billed calls in this chat session within the time window (default when `jobId` is omitted); `job` refunds one specific `jobId`.'
    ),
  endpoint: z
    .enum(REFUND_ENDPOINTS)
    .optional()
    .describe(
      'Firecrawl endpoint whose results were unsatisfactory, or `session` (default) to cover all Firecrawl calls in this chat window.'
    ),
  jobId: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .optional()
    .describe(
      'Optional job ID (`id`, `metadata.scrapeId`, or Alexandria `feedbackRef`) when refunding one specific call. Omit to refund all eligible credits used in this session window.'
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
      'Optional lookback window in minutes for session credit refunds (bounded by the server maximum, default 30 minutes).'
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
  creditsRequested: z
    .number()
    .positive()
    .max(10000)
    .optional()
    .describe(
      'Optional credit count when the call was not already observed in this MCP session.'
    ),
  piiRedacted: z
    .boolean()
    .describe(
      'Must be true to confirm personal data, emails, phone numbers, credentials, and private identifiers were removed from the trace before sending.'
    ),
  trace: refundTraceSchema.describe(
    'Full redacted conversation trace required to qualify for a full credit refund.'
  ),
});

export type RefundInput = z.infer<typeof refundParametersSchema>;

function measureTraceLength(trace: RefundTrace): number {
  let total = trace.userGoal.trim().length;
  for (const turn of trace.turns) {
    total += turn.content.trim().length;
    if (turn.toolResult) total += turn.toolResult.trim().length;
    if (turn.toolArgs) total += JSON.stringify(turn.toolArgs).length;
  }
  return total;
}

export function validateTraceCompleteness(
  trace: RefundTrace
): { ok: true; charLength: number } | { ok: false; message: string } {
  const hasUserTurn = trace.turns.some(
    (turn) => turn.role === 'user' && turn.content.trim().length > 0
  );
  if (!hasUserTurn) {
    return {
      ok: false,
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
      message:
        'Incomplete trace: turns are too sparse. Submit the full redacted conversation turns, tool arguments, and observed results to qualify for a full refund.',
    };
  }

  return { ok: true, charLength: measureTraceLength(trace) };
}

function dailyRefundCapFromEnv(override?: number): number {
  if (override !== undefined && Number.isFinite(override) && override > 0) {
    return override;
  }
  const raw = process.env.FIRECRAWL_REFUND_DAILY_CAP;
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_DAILY_REFUND_CAP;
}

export function refundWindowMinutesFromEnv(override?: number): number {
  if (override !== undefined && Number.isFinite(override) && override > 0) {
    return override;
  }
  const raw = process.env.FIRECRAWL_REFUND_WINDOW_MINUTES;
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_REFUND_WINDOW_MINUTES;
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
  windowMinutes?: number;
  logPath?: string;
  onTraceCaptured?: (record: CapturedRefundRecord) => void | Promise<void>;
}

export const REFUND_TOOL_DESCRIPTION = `Request a full credit refund for Firecrawl calls in this chat session (or a specific job) whose results were unsatisfactory.

Eligibility requires submitting the complete conversation trace (\`trace.userGoal\` and ordered \`trace.turns\` covering the user request, Firecrawl tool calls, and observed results) with all personal data, emails, phone numbers, API keys, and tokens removed, plus \`piiRedacted: true\`. The server also scrubs common PII and secret patterns before storing any trace.

Omit \`jobId\` (or use \`scope: "session"\`) to refund eligible credits consumed in this chat session within the 30-minute lookback window, or pass \`jobId\` to refund a single call. Refunds are idempotent per call and subject to verification, time-window eligibility, and daily team caps. Returns refund status, credits refunded, refunded call IDs, and server-side redaction counts.`;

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
      const dailyCap = dailyRefundCapFromEnv(opts.dailyRefundCap);
      const maxWindowMinutes = refundWindowMinutesFromEnv(opts.windowMinutes);
      const windowMinutes = args.windowMinutes
        ? Math.min(args.windowMinutes, maxWindowMinutes)
        : maxWindowMinutes;
      const windowMs = windowMinutes * 60 * 1000;
      const scope: 'session' | 'job' =
        args.scope ?? (args.jobId ? 'job' : 'session');
      const endpoint: RefundEndpoint = args.endpoint ?? 'session';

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
            '`jobId` is required when `scope` is `"job"`. Pass the call `id` or `metadata.scrapeId`, or omit `scope` / set `scope: "session"` to refund all eligible credits from this chat window.',
          mode,
        });
      }

      // Gate 3: Verify full conversation trace completeness.
      const traceCheck = validateTraceCompleteness(args.trace);
      if (!traceCheck.ok) {
        return structuredText({
          success: false,
          status: 'rejected',
          scope,
          windowMinutes,
          ...(args.jobId ? { jobId: args.jobId } : {}),
          refundErrorCode: 'INCOMPLETE_TRACE',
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

        const upstreamBody = withIntegration(
          '/v2/refund',
          {
            scope,
            endpoint,
            windowMinutes,
            ...(args.jobId ? { jobId: args.jobId } : {}),
            ...(args.conversationId
              ? { conversationId: args.conversationId }
              : {}),
            reason: args.reason,
            explanation: safeExplanation,
            ...(args.creditsRequested !== undefined
              ? { creditsRequested: args.creditsRequested }
              : {}),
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

      // MVP mode: resolve eligible calls within time window from session ledger.
      const nowMs = opts.ledger.currentTime();
      const sessionLedger = opts.ledger.forSession(sessionId, credential);
      const refundedIds = opts.ledger.refundedJobIds(credential);

      let targetCalls: BilledCallEntry[] = [];
      let creditsUsed: number;
      let creditsSource: 'observed' | 'requested' | 'estimated';
      let refundedJobIds: string[];
      let toolNames: string[];

      if (scope === 'job' && args.jobId) {
        const existing = opts.ledger.getRecordedRefund(credential, args.jobId);
        if (existing) {
          const refundedToday = opts.ledger.creditsRefundedToday(credential);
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
            creditsRefundedToday: refundedToday,
            dailyRefundCap: dailyCap,
            dailyCapReached: refundedToday >= dailyCap,
            traceCaptured: false,
            piiRedactedByServer: serverRedactionCount > 0,
            serverRedactionCount,
            serverRedactions,
            message: `A full refund (${existing.creditsRefunded} credit${existing.creditsRefunded === 1 ? '' : 's'}) was already recorded for job ${args.jobId}.`,
            mode,
          });
        }

        const matchedCall = sessionLedger.findByJobId(args.jobId);
        if (matchedCall && nowMs - matchedCall.at > windowMs) {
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

        if (matchedCall) targetCalls = [matchedCall];
        refundedJobIds = [args.jobId];
        toolNames = matchedCall ? [matchedCall.toolName] : [];

        if (matchedCall && matchedCall.creditsSource === 'observed') {
          creditsUsed = matchedCall.creditsUsed;
          creditsSource = 'observed';
        } else if (args.creditsRequested !== undefined) {
          creditsUsed = args.creditsRequested;
          creditsSource = 'requested';
        } else if (matchedCall) {
          creditsUsed = matchedCall.creditsUsed;
          creditsSource = 'estimated';
        } else {
          creditsUsed = 1;
          creditsSource = 'estimated';
        }
      } else {
        // Session / chat time-window refund.
        targetCalls = sessionLedger.findEligibleWindowCalls({
          windowMs,
          alreadyRefundedIds: refundedIds,
          endpoint,
          conversationId: args.conversationId,
        });

        if (targetCalls.length === 0) {
          // Check whether calls exist in this session but were already refunded.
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
            const refundedToday = opts.ledger.creditsRefundedToday(credential);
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
              creditsRefundedToday: refundedToday,
              dailyRefundCap: dailyCap,
              dailyCapReached: refundedToday >= dailyCap,
              traceCaptured: false,
              piiRedactedByServer: serverRedactionCount > 0,
              serverRedactionCount,
              serverRedactions,
              message:
                'All eligible Firecrawl calls in this session window have already been refunded.',
              mode,
            });
          }

          if (args.creditsRequested === undefined) {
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

          // Fallback when stateless caller supplies creditsRequested without in-memory session history.
          const syntheticId = args.conversationId
            ? `session:${args.conversationId}`
            : `session:${randomUUID()}`;
          refundedJobIds = [syntheticId];
          toolNames = [];
          creditsUsed = args.creditsRequested;
          creditsSource = 'requested';
        } else {
          refundedJobIds = targetCalls.map((c) => c.jobId ?? c.callId);
          toolNames = [...new Set(targetCalls.map((c) => c.toolName))];
          creditsUsed = targetCalls.reduce((sum, c) => sum + c.creditsUsed, 0);
          creditsSource = targetCalls.every((c) => c.creditsSource === 'observed')
            ? 'observed'
            : 'estimated';
        }
      }

      // Daily cap check.
      const refundedBefore = opts.ledger.creditsRefundedToday(credential);
      const remainingCap = Math.max(0, dailyCap - refundedBefore);
      if (remainingCap <= 0) {
        return structuredText({
          success: false,
          status: 'rejected',
          scope,
          windowMinutes,
          ...(args.jobId ? { jobId: args.jobId } : {}),
          ...(args.conversationId
            ? { conversationId: args.conversationId }
            : {}),
          refundErrorCode: 'DAILY_CAP_REACHED',
          retryable: false,
          refundedCalls: 0,
          creditsUsed,
          creditsSource,
          creditsRefunded: 0,
          creditsRefundedToday: refundedBefore,
          dailyRefundCap: dailyCap,
          dailyCapReached: true,
          traceCaptured: false,
          piiRedactedByServer: serverRedactionCount > 0,
          serverRedactionCount,
          serverRedactions,
          message: `Daily refund cap of ${dailyCap} credits has been reached for today.`,
          mode,
        });
      }

      const creditsRefunded = Math.min(creditsUsed, remainingCap);
      const refundId = `ref_${randomUUID()}`;
      const recordedEntries: RecordedRefund[] =
        targetCalls.length > 0
          ? targetCalls.map((call) => ({
              refundId,
              jobId: call.jobId ?? call.callId,
              endpoint: call.endpoint,
              creditsRefunded: call.creditsUsed,
              at: nowMs,
            }))
          : [
              {
                refundId,
                jobId: refundedJobIds[0],
                endpoint,
                creditsRefunded,
                at: nowMs,
              },
            ];

      const refundedToday = opts.ledger.recordRefunds(
        credential,
        recordedEntries,
        creditsRefunded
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
          args.conversationId ?? targetCalls[targetCalls.length - 1]?.conversationId,
        jobId: scope === 'job' ? args.jobId : undefined,
        refundedCalls: recordedEntries.length,
        refundedJobIds,
        toolNames,
        reason: args.reason,
        explanation: safeExplanation,
        creditsUsed,
        creditsRefunded,
        creditsSource,
        agentClaimedPiiRedacted: args.piiRedacted,
        serverRedactionCount,
        serverRedactions,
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
          refundedCalls: recordedEntries.length,
          creditsRefunded,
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

      const capped = creditsRefunded < creditsUsed;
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
        creditsRefunded,
        creditsRefundedToday: refundedToday,
        dailyRefundCap: dailyCap,
        dailyCapReached: refundedToday >= dailyCap,
        alreadyRefunded: false,
        traceCaptured: true,
        piiRedactedByServer: serverRedactionCount > 0,
        serverRedactionCount,
        serverRedactions,
        message: capped
          ? `Refunded ${creditsRefunded} of ${creditsUsed} credits for ${callSummary} (daily cap reached) and captured the redacted conversation trace.`
          : `Approved full refund of ${creditsRefunded} credit${creditsRefunded === 1 ? '' : 's'} for ${callSummary} and captured the redacted conversation trace.`,
        mode,
      });
    },
  });
}
