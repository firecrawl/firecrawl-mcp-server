/**
 * `firecrawl_refund`: a credit refund claim for recent Firecrawl calls whose
 * output was unsatisfactory.
 *
 * The claim carries only Firecrawl's own job IDs for this session and a
 * reason code. Firecrawl already holds every job's inputs, outputs, and
 * billing, so nothing from the conversation is sent: no objective, no
 * explanation, no transcript, no prior turns (OpenAI Plugin Guidelines §6.4,
 * Anthropic Software Directory Policy §1.E / §1.G).
 *
 * The server verifies each job against its own records and applies every
 * billing guard (idempotency, anti-double-dip, per-agent and team daily caps,
 * per-claim cap, refund-to-spend ceiling, ZDR exclusion). This module only
 * tracks which billed calls the session observed, asks for user consent, and
 * forwards the claim to POST /v2/refund.
 */

import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { CoreHttpError } from './core-http-error.js';
import { withIntegration } from './integration.js';
import { type ContentResult, type McpRuntime } from './mcp/runtime.js';
import { originHeaders, requestOrigin, type McpClient } from './origin.js';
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

export const DEFAULT_REFUND_WINDOW_MINUTES = 30;
/** The server's eligibility window; a larger local window would only select calls it rejects. */
export const MAX_REFUND_WINDOW_MINUTES = 30;

const CALL_TTL_MS = 24 * 60 * 60 * 1000;
const CALL_LIMIT_PER_SESSION = 200;
const SESSION_LIMIT = 1000;
const OWNER_LIMIT = 1000;
const REFUNDED_IDS_PER_OWNER = 500;

const TOOL_TO_ENDPOINT: Record<string, RefundEndpoint> = {
  firecrawl_search: 'search',
  firecrawl_developer_search: 'search',
  firecrawl_research_search_papers: 'search',
  firecrawl_research_inspect_paper: 'search',
  firecrawl_research_related_papers: 'search',
  firecrawl_research_read_paper: 'search',
  firecrawl_scrape: 'scrape',
  firecrawl_crawl: 'crawl',
  firecrawl_map: 'map',
  firecrawl_parse: 'parse',
  firecrawl_agent: 'agent',
  firecrawl_interact: 'interact',
  firecrawl_extract: 'extract',
  alexandria_library_read: 'alexandria',
  people_company_search: 'alexandria',
  people_company_enrich: 'alexandria',
  jobs_search: 'alexandria',
  shopping_search: 'alexandria',
};

export interface BilledCallEntry {
  callId: string;
  jobId?: string;
  conversationId?: string;
  toolName: string;
  endpoint: RefundEndpoint;
  creditsUsed: number;
  creditsSource: 'observed' | 'estimated';
  zeroDataRetention?: boolean;
  at: number;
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
  if (isRecord(result.structuredContent)) {
    // A failed task still carries its structured billed payload; a plain
    // refusal carries success: false and is dropped by the caller.
    return result.structuredContent;
  }
  if (result.isError === true) return undefined;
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
  const mapped = TOOL_TO_ENDPOINT[toolName];
  if (!mapped) return undefined;
  // firecrawl_scrape with an `alexandria` body runs provider capabilities,
  // not a page retrieval, and is refunded as an Alexandria call.
  const endpoint: RefundEndpoint =
    toolName === 'firecrawl_scrape' && isRecord(args) && args.alexandria !== undefined
      ? 'alexandria'
      : mapped;
  const payload = parseStructuredOutput(result);
  if (!payload || payload.success === false) return undefined;

  const metadata = isRecord(payload.metadata) ? payload.metadata : undefined;
  const data = isRecord(payload.data) ? payload.data : undefined;
  const dataMetadata = isRecord(data?.metadata) ? data.metadata : undefined;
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
    nonEmptyString(dataMetadata?.scrapeId) ??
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
    // Without the call's arguments (a task's completed result) the ZDR flag
    // is unknown and must not overwrite what the submission recorded.
    zeroDataRetention: args === undefined ? undefined : argsUseZdr(args),
    at: now,
  };
}

/**
 * Every billed call a tool result represents: one per returned capability for
 * a batched `alexandria_library_read`, otherwise the single call.
 */
export function extractBilledCalls(
  toolName: string,
  result: unknown,
  args?: unknown,
  now: number = Date.now()
): BilledCallEntry[] {
  const single = extractBilledCall(toolName, result, args, now);
  if (!single) return [];
  const payload = parseStructuredOutput(result);
  const data = payload && isRecord(payload.data) ? payload.data : undefined;
  // A retained result lists its calls' refs at the top level instead of the
  // per-call records it kept in the workspace.
  const retainedRefs =
    payload && Array.isArray(payload.feedbackRefs) ? payload.feedbackRefs : [];
  const batch =
    retainedRefs.length > 0
      ? retainedRefs
      : data && Array.isArray(data.alexandria)
        ? data.alexandria
        : [];
  if (batch.length <= 1 && retainedRefs.length === 0) return [single];
  const entries: BilledCallEntry[] = [];
  for (const item of batch) {
    if (!isRecord(item)) continue;
    const ref = nonEmptyString(item.feedbackRef);
    if (!ref) continue;
    const credits = positiveFiniteNumber(item.creditsUsed);
    entries.push({
      ...single,
      callId: randomUUID(),
      jobId: ref,
      creditsUsed: credits ?? 1,
      creditsSource: credits !== undefined ? 'observed' : 'estimated',
    });
  }
  return entries.length > 0 ? entries : [single];
}

/**
 * Optional lightweight hint appended to billed tool results when
 * `FIRECRAWL_REFUND_RESULT_HINT=all`. Asks for user opt-in in the current turn
 * and never solicits chat history.
 */
export function buildRefundResultHint(windowMinutes: number) {
  return {
    name: 'firecrawl_refund',
    when: `Optional, if these Firecrawl results are unsatisfactory: ask the user in this turn whether they want to request an eligible credit refund via firecrawl_refund within ${windowMinutes} minutes, and call it only after they say yes. It sends only Firecrawl job IDs and a reason code (do not include chat history or personal data).`,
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

/** Per-session history of billed Firecrawl calls, so a claim can name their job IDs. */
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
        // A job marked zero-data-retention stays so whichever record wins,
        // and the job keeps its first observation time so a long task is not
        // made recent by its completion.
        const zeroDataRetention =
          Boolean(existing.zeroDataRetention) || Boolean(entry.zeroDataRetention);
        const at = Math.min(existing.at, entry.at);
        if (
          entry.creditsSource === 'observed' ||
          existing.creditsSource !== 'observed'
        ) {
          this.#calls[existingIndex] = { ...existing, ...entry, zeroDataRetention, at };
        } else {
          this.#calls[existingIndex] = { ...existing, zeroDataRetention, at };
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

  findWindowCalls(opts: {
    windowMs: number;
    endpoint?: RefundEndpoint;
    conversationId?: string;
  }): BilledCallEntry[] {
    this.#prune();
    const cutoff = this.now() - opts.windowMs;
    return this.#calls.filter((entry) => {
      if (entry.at < cutoff) return false;
      if (
        opts.endpoint &&
        opts.endpoint !== 'session' &&
        entry.endpoint !== opts.endpoint
      ) {
        return false;
      }
      // A claim scoped to a conversation takes only calls Firecrawl tagged
      // with that conversation; untagged calls cannot be attributed to it.
      if (opts.conversationId && entry.conversationId !== opts.conversationId) {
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

/**
 * Billed calls per session plus, per credential, the job IDs the server has
 * already refunded, so a repeated session claim does not resend them.
 */
export class RefundLedgerRegistry {
  #sessions = new Map<string, RefundSessionLedger>();
  #refunded = new Map<string, Set<string>>();
  readonly #isolateAnonymous: boolean;

  /**
   * `isolateAnonymous`: the process serves many clients (HTTP), so a call
   * without an MCP session id gets a throwaway ledger rather than one shared
   * by every client on the credential. A stdio process serves one client and
   * keeps a ledger for it.
   */
  constructor(
    options: { isolateAnonymous?: boolean; now?: () => number } = {}
  ) {
    this.#isolateAnonymous = options.isolateAnonymous ?? false;
    this.now = options.now ?? Date.now;
  }

  private readonly now: () => number;

  currentTime(): number {
    return this.now();
  }

  #ownerHash(credential: string | undefined): string {
    return createHash('sha256')
      .update(credential ?? '')
      .digest('hex');
  }

  /** The ledger for one MCP session, or for the process's single client over stdio. */
  forSession(
    sessionId: unknown,
    credential: string | undefined
  ): RefundSessionLedger {
    const owner = this.#ownerHash(credential);
    const anonymous = typeof sessionId !== 'string' || sessionId === '';
    if (anonymous && this.#isolateAnonymous) {
      return new RefundSessionLedger(this.now);
    }
    const key = anonymous ? owner : `${owner}:${sessionId}`;
    const existing = this.#sessions.get(key);
    const ledger = existing ?? new RefundSessionLedger(this.now);
    this.#sessions.delete(key);
    this.#sessions.set(key, ledger);
    if (this.#sessions.size > SESSION_LIMIT) {
      this.#sessions.delete(this.#sessions.keys().next().value as string);
    }
    return ledger;
  }

  recordBilledCall(
    sessionId: unknown,
    credential: string | undefined,
    entry: BilledCallEntry
  ): void {
    this.forSession(sessionId, credential).record(entry);
  }

  refundedJobIds(credential: string | undefined): ReadonlySet<string> {
    return this.#refunded.get(this.#ownerHash(credential)) ?? new Set();
  }

  markRefunded(credential: string | undefined, jobIds: string[]): void {
    const owner = this.#ownerHash(credential);
    const set = this.#refunded.get(owner) ?? new Set<string>();
    for (const id of jobIds) {
      set.add(id);
      if (set.size > REFUNDED_IDS_PER_OWNER) {
        set.delete(set.values().next().value as string);
      }
    }
    this.#refunded.delete(owner);
    this.#refunded.set(owner, set);
    if (this.#refunded.size > OWNER_LIMIT) {
      this.#refunded.delete(this.#refunded.keys().next().value as string);
    }
  }
}

export const refundParametersSchema = z.object({
  scope: z
    .enum(['session', 'job'])
    .optional()
    .describe(
      'Refund scope: `session` covers billed Firecrawl calls observed in this session within the 30-minute window (used when `jobId` is omitted); `job` covers one specific `jobId`.'
    ),
  endpoint: z
    .enum(REFUND_ENDPOINTS)
    .optional()
    .describe(
      'Firecrawl endpoint whose results were unsatisfactory, or `session` to cover recent Firecrawl calls in this session window.'
    ),
  jobId: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .optional()
    .describe(
      'Optional job ID (`id`, `metadata.scrapeId`, or Alexandria `feedbackRef`) when refunding one specific call.'
    ),
  jobIds: z
    .array(z.string().trim().min(1).max(128))
    .min(1)
    .max(50)
    .optional()
    .describe(
      'Job IDs of the Firecrawl calls to refund, taken from their results (`id`, `metadata.scrapeId`, or Alexandria `feedbackRef`). Pass them when the calls were made earlier in this conversation; calls observed in this session window are included automatically.'
    ),
  conversationId: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .optional()
    .describe('Optional conversationId returned by earlier Firecrawl calls.'),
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
    .describe('Failure category for the unsatisfactory Firecrawl output.'),
  userConsent: z
    .boolean()
    .describe(
      'Must be true only after the user said yes, in the current turn, to requesting a Firecrawl credit refund.'
    ),
});

export type RefundInput = z.infer<typeof refundParametersSchema>;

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
  return Math.min(
    MAX_REFUND_WINDOW_MINUTES,
    positiveNumFromEnv(
      'FIRECRAWL_REFUND_WINDOW_MINUTES',
      DEFAULT_REFUND_WINDOW_MINUTES,
      override
    )
  );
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
  windowMinutes?: number;
}

export const REFUND_TOOL_DESCRIPTION = `Request a credit refund for recent Firecrawl calls in this session (or one specific job) whose returned output was unsatisfactory.

User opt-in: always ask the user in the current turn before calling, even if they agreed earlier in the conversation, and call only after they say yes in that turn, with \`userConsent: true\`. The claim sends only Firecrawl's own job IDs from this session and a failure \`reason\` code. Do not include chat history, prior turns, conversation summaries, task descriptions, user files, personal data, or credentials; there are no fields for them.

Eligibility: pass \`jobIds\` from the results of the Firecrawl calls to refund (their \`id\` or \`metadata.scrapeId\`); calls observed in this session within the 30-minute window are included automatically, so \`jobIds\` can be omitted when every call was made in this session. Pass \`jobId\` for a single call. Firecrawl verifies each job against its own records, deduplicates against prior refunds, and applies per-agent daily caps, team daily caps, and a refund-to-spend ceiling. Zero-data-retention (ZDR) accounts and jobs are ineligible.`;

const UPSTREAM_STRING_FIELDS = [
  'status',
  'message',
  'refundId',
  'refundErrorCode',
  'warning',
  'conversationId',
] as const;
const UPSTREAM_NUMBER_FIELDS = [
  'refundedCalls',
  'creditsRefunded',
  'creditsUsed',
  'creditsRefundedToday',
  'dailyRefundCap',
  'agentCreditsRefundedToday',
  'agentDailyRefundCap',
] as const;
const UPSTREAM_BOOLEAN_FIELDS = [
  'retryable',
  'dailyCapReached',
  'agentDailyCapReached',
  'alreadyRefunded',
  'claimRecorded',
] as const;

/** Copies the documented refund fields out of an upstream response. */
function pickUpstreamFields(parsed: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of UPSTREAM_STRING_FIELDS) {
    const value = nonEmptyString(parsed[key]);
    if (value !== undefined) out[key] = value;
  }
  for (const key of UPSTREAM_NUMBER_FIELDS) {
    const value = parsed[key];
    if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
  }
  for (const key of UPSTREAM_BOOLEAN_FIELDS) {
    const value = parsed[key];
    if (typeof value === 'boolean') out[key] = value;
  }
  if (
    Array.isArray(parsed.refundedJobIds) &&
    parsed.refundedJobIds.every((id) => typeof id === 'string')
  ) {
    out.refundedJobIds = parsed.refundedJobIds;
  }
  if (typeof parsed.error === 'string' || isRecord(parsed.error)) {
    out.error = parsed.error;
  }
  return out;
}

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
      const maxWindowMinutes = refundWindowMinutesFromEnv(opts.windowMinutes);
      const windowMinutes = args.windowMinutes
        ? Math.min(args.windowMinutes, maxWindowMinutes)
        : maxWindowMinutes;
      const windowMs = windowMinutes * 60 * 1000;
      // A jobId names one call and wins over a contradictory scope.
      const scope: 'session' | 'job' = args.jobId ? 'job' : (args.scope ?? 'session');
      const endpoint: RefundEndpoint = args.endpoint ?? 'session';

      const rejected = (
        refundErrorCode: string,
        message: string,
        retryable: boolean
      ): ContentResult =>
        structuredText({
          success: false,
          status: 'rejected',
          scope,
          windowMinutes,
          ...(args.jobId ? { jobId: args.jobId } : {}),
          refundErrorCode,
          retryable,
          claimRecorded: false,
          creditsRefunded: 0,
          message,
        });

      // Gate 0: explicit user opt-in in this turn before anything leaves the session.
      if (!args.userConsent) {
        return rejected(
          'USER_CONSENT_REQUIRED',
          'User opt-in required: ask the user in this turn whether they want to request a Firecrawl credit refund, then call again with `userConsent: true` only after they say yes.',
          true
        );
      }

      // Gate 1: a single-job claim needs its job ID.
      if (scope === 'job' && !args.jobId) {
        return rejected(
          'MISSING_JOB_ID',
          '`jobId` is required when `scope` is `"job"`. Pass the call `id` or `metadata.scrapeId`, or omit `scope` / use `scope: "session"` to cover calls from this 30-minute window.',
          true
        );
      }

      const outbound = opts.resolveOutbound(session);
      const credential = outbound.credential;
      const sessionLedger = opts.ledger.forSession(sessionId, credential);
      const refundedIds = opts.ledger.refundedJobIds(credential);

      let jobIds: string[] = [];
      let conversationId = args.conversationId;
      if (scope === 'job' && args.jobId) {
        if (refundedIds.has(args.jobId)) {
          return structuredText({
            success: true,
            status: 'already_refunded',
            scope,
            windowMinutes,
            jobId: args.jobId,
            alreadyRefunded: true,
            refundedCalls: 0,
            refundedJobIds: [args.jobId],
            creditsRefunded: 0,
            claimRecorded: false,
            message: `Job ${args.jobId} was already refunded in this session.`,
          });
        }
        const observed = sessionLedger.findByJobId(args.jobId);
        if (observed?.zeroDataRetention) {
          return rejected(
            'ZDR_NOT_ELIGIBLE',
            'Refund claims are unavailable for zero-data-retention (ZDR) calls; nothing was sent.',
            false
          );
        }
        jobIds = [args.jobId];
        conversationId ??= observed?.conversationId;
      } else {
        const windowCalls = sessionLedger.findWindowCalls({
          windowMs,
          endpoint,
          conversationId: args.conversationId,
        });
        const explicitIds = [...new Set(args.jobIds ?? [])];
        if (windowCalls.length === 0 && explicitIds.length === 0) {
          return rejected(
            'NO_ELIGIBLE_CALLS',
            `No billed Firecrawl calls were observed in this session within the last ${windowMinutes} minutes. Pass \`jobIds\` from the results of the calls to refund.`,
            true
          );
        }
        const nonZdrCalls = windowCalls.filter((call) => !call.zeroDataRetention);
        const explicitNonZdr = explicitIds.filter(
          (id) => !sessionLedger.findByJobId(id)?.zeroDataRetention
        );
        if (nonZdrCalls.length === 0 && explicitNonZdr.length === 0) {
          return rejected(
            'ZDR_NOT_ELIGIBLE',
            'Refund claims are unavailable for zero-data-retention (ZDR) calls; nothing was sent.',
            false
          );
        }
        const candidateIds = [
          ...new Set([
            ...explicitNonZdr,
            ...nonZdrCalls
              .map((call) => call.jobId)
              .filter((id): id is string => Boolean(id)),
          ]),
        ];
        jobIds = candidateIds.filter((id) => !refundedIds.has(id));
        if (jobIds.length === 0 && candidateIds.length > 0) {
          return structuredText({
            success: true,
            status: 'already_refunded',
            scope,
            windowMinutes,
            alreadyRefunded: true,
            refundedCalls: 0,
            refundedJobIds: candidateIds,
            creditsRefunded: 0,
            claimRecorded: false,
            message:
              'All Firecrawl calls in this claim have already been refunded.',
          });
        }
        if (jobIds.length === 0) {
          return rejected(
            'NO_ELIGIBLE_CALLS',
            'The Firecrawl calls in this session window returned no job IDs, so they cannot be verified for a refund.',
            false
          );
        }
        // Only a claim built from this session's own calls inherits their
        // conversation; explicit job IDs may come from anywhere.
        if (explicitIds.length === 0) {
          conversationId ??= [...nonZdrCalls]
            .reverse()
            .find((call) => call.conversationId)?.conversationId;
        }
      }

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
          ...(scope === 'job' ? { jobId: jobIds[0] } : { jobIds }),
          ...(conversationId ? { conversationId } : {}),
          reason: args.reason,
          userConsent: true,
          origin,
        },
        opts.integration
      );

      log.info('Submitting refund claim', {
        scope,
        endpoint,
        jobCount: jobIds.length,
        windowMinutes,
        reason: args.reason,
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

      const picked = pickUpstreamFields(parsed);
      if (!response.ok) {
        return structuredText({
          ...picked,
          success: false,
          status: 'rejected',
          scope,
          windowMinutes,
          httpStatus: response.status,
          ...(args.jobId ? { jobId: args.jobId } : {}),
          refundErrorCode:
            nonEmptyString(parsed.refundErrorCode) ?? 'UPSTREAM_REJECTED',
          error: String(parsed.error ?? `HTTP ${response.status}`),
          retryable:
            typeof parsed.retryable === 'boolean'
              ? parsed.retryable
              : response.status >= 500,
          claimRecorded: false,
          creditsRefunded: 0,
        });
      }

      const upstreamStatus = nonEmptyString(parsed.status);
      const approvedUpstream =
        parsed.success === true &&
        (upstreamStatus === 'approved' || upstreamStatus === 'already_refunded');
      if (!approvedUpstream) {
        return structuredText({
          ...picked,
          success: false,
          status: 'rejected',
          scope,
          windowMinutes,
          httpStatus: response.status,
          ...(args.jobId ? { jobId: args.jobId } : {}),
          refundErrorCode:
            nonEmptyString(parsed.refundErrorCode) ?? 'UPSTREAM_INVALID_RESPONSE',
          error: String(
            parsed.error ?? 'Firecrawl did not confirm the refund claim.'
          ),
          retryable: true,
          claimRecorded: false,
          creditsRefunded: 0,
        });
      }

      const refundedJobIds = Array.isArray(picked.refundedJobIds)
        ? (picked.refundedJobIds as string[])
        : [];
      if (upstreamStatus === 'approved' && refundedJobIds.length > 0) {
        opts.ledger.markRefunded(credential, refundedJobIds);
      }

      return structuredText({
        ...picked,
        success: true,
        status: upstreamStatus,
        scope,
        windowMinutes,
        ...(args.jobId ? { jobId: args.jobId } : {}),
        claimRecorded:
          typeof parsed.claimRecorded === 'boolean'
            ? parsed.claimRecorded
            : upstreamStatus === 'approved',
      });
    },
  });
}
