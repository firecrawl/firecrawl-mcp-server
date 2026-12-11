/**
 * Firecrawl Jobs API tools: run batched or piped search/scrape/Alexandria
 * operations under an opaque server-minted job handle, check or wait on job
 * status across agents, and export results in 7 formats.
 */

import { z } from 'zod';
import {
  type ContentResult,
  type McpRuntime,
  UserError,
} from './mcp/runtime.js';
import { originHeaders, requestOrigin } from './origin';
import {
  jobCancelOutputSchema,
  jobCreateOutputSchema,
  jobExportOutputSchema,
  jobRunOutputSchema,
  jobStatusOutputSchema,
  structuredText,
  withStructured,
} from './tool-output';
import { CoreHttpError } from './core-http-error.js';

interface SessionData {
  firecrawlApiKey?: string;
  clientUserAgent?: string;
  [key: string]: unknown;
}

export interface JobRunsApiConfig {
  apiUrl?: string;
  resolveOutbound(session?: SessionData): {
    credential?: string;
    headers: Record<string, string>;
  };
  hasCredential(session?: SessionData): boolean;
}

const DEFAULT_API_URL = 'https://api.firecrawl.dev';
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
const AUTO_ASYNC_OPS_THRESHOLD = 20;
const MIN_WAIT_TIMEOUT_MS = 100;
const MAX_WAIT_TIMEOUT_MS = 30_000;
export const OPAQUE_JOB_ID_PATTERN = /^job_[a-zA-Z0-9_-]+$/;
const JOB_RUN_ID_ERROR =
  'jobId must be an opaque job_... handle returned by firecrawl_job_create, or "new" to create a new job and run ops in one call (never an invented name or slug).';

const jobOpSchema = z.object({
  op: z
    .enum(['search', 'scrape', 'pipe', 'alexandria'])
    .describe(
      'Operation kind: "search" (web search), "scrape" (page fetch), "pipe" (search and auto-scrape top unique results in parallel), or "alexandria" (provider capability).'
    ),
  query: z
    .string()
    .min(1)
    .max(2000)
    .optional()
    .describe('Search query (required for "search" and "pipe").'),
  url: z
    .string()
    .url()
    .max(4096)
    .optional()
    .describe('Page URL (required for "scrape").'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe('Maximum search results for "search" or "pipe".'),
  scrapeTop: z
    .number()
    .int()
    .min(1)
    .max(25)
    .optional()
    .describe('Number of top unique search URLs to auto-scrape in a "pipe" op (default 5).'),
  formats: z
    .array(z.string().min(1))
    .optional()
    .describe('Output formats for "scrape", e.g. ["markdown"].'),
  onlyMainContent: z
    .boolean()
    .optional()
    .describe('Return main page content only for "scrape".'),
  scrapeOptions: z
    .record(z.string(), z.unknown())
    .optional()
    .describe('Optional scrape settings forwarded for "pipe" or "search".'),
  provider: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe('Alexandria provider ID (required for "alexandria").'),
  tool: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe('Alexandria capability name (required for "alexandria").'),
  args: z
    .record(z.string(), z.unknown())
    .optional()
    .describe('Capability arguments for "alexandria".'),
  includeDomains: z
    .array(z.string().min(1))
    .max(50)
    .optional()
    .describe('Restrict search or pipe results to these domains.'),
  excludeDomains: z
    .array(z.string().min(1))
    .max(50)
    .optional()
    .describe('Exclude these domains from search or pipe results.'),
  tag: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe('Optional tag to group operations for filtered status checks or exports.'),
});

const jobExportFormatSchema = z
  .enum(['json', 'jsonl', 'csv', 'tsv', 'markdown', 'xlsx', 'zip'])
  .default('markdown')
  .describe('Output filetype (default "markdown").');

const jobExportOptionsSchema = z.object({
  format: jobExportFormatSchema,
  tag: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe('Export only operations with this tag.'),
  status: z
    .enum(['completed', 'all'])
    .optional()
    .describe('Include only completed ops (default) or all ops.'),
  columns: z
    .array(z.string().min(1).max(64))
    .max(50)
    .optional()
    .describe('Optional column subset for csv, tsv, or xlsx.'),
  inline: z
    .boolean()
    .optional()
    .describe('Return raw text content inline for text formats up to 2 MB (defaults to true for text formats).'),
});

type JobExportOptions = z.infer<typeof jobExportOptionsSchema>;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function readNullableNumber(value: unknown): number | null | undefined {
  if (value === null) return null;
  return readFiniteNumber(value);
}

function formatJobResult(data: unknown): ContentResult {
  if (!isPlainRecord(data)) {
    return structuredText(data);
  }
  const job = isPlainRecord(data.job) ? data.job : undefined;
  if (!job) {
    return structuredText(data);
  }
  const pricing = isPlainRecord(job.pricing) ? job.pricing : undefined;
  const counts = isPlainRecord(job.counts) ? job.counts : undefined;

  const creditsSpent =
    readFiniteNumber(data.creditsSpent) ??
    readFiniteNumber(job.creditsSpent) ??
    readFiniteNumber(pricing?.creditsSpent) ??
    readFiniteNumber(pricing?.billedCredits);

  const maxCredits =
    readNullableNumber(data.maxCredits) ??
    readNullableNumber(job.maxCredits) ??
    readNullableNumber(pricing?.maxCredits);

  let budgetRemaining =
    readNullableNumber(data.budgetRemaining) ??
    readNullableNumber(job.budgetRemaining) ??
    readNullableNumber(pricing?.budgetRemaining);
  if (budgetRemaining === undefined) {
    if (typeof maxCredits === 'number' && typeof creditsSpent === 'number') {
      budgetRemaining = Math.round(Math.max(0, maxCredits - creditsSpent) * 10_000) / 10_000;
    } else if (maxCredits === null) {
      budgetRemaining = null;
    }
  }

  const rawStopReason =
    typeof data.stopReason === 'string'
      ? data.stopReason
      : typeof job.stopReason === 'string'
        ? job.stopReason
        : data.stopReason === null || job.stopReason === null
          ? null
          : undefined;

  const insufficientCredits =
    typeof data.insufficientCredits === 'boolean'
      ? data.insufficientCredits
      : typeof job.insufficientCredits === 'boolean'
        ? job.insufficientCredits
        : typeof pricing?.insufficientCredits === 'boolean'
          ? pricing.insufficientCredits
          : rawStopReason === 'insufficient_credits'
            ? true
            : undefined;

  let notice =
    typeof data.notice === 'string' && data.notice.trim().length > 0
      ? data.notice.trim()
      : typeof job.notice === 'string' && job.notice.trim().length > 0
        ? job.notice.trim()
        : undefined;

  const stoppedForCredits =
    insufficientCredits === true ||
    rawStopReason === 'insufficient_credits' ||
    rawStopReason === 'max_credits_reached';

  if (stoppedForCredits && !notice) {
    const completed = readFiniteNumber(counts?.completed) ?? 0;
    const cancelled = readFiniteNumber(counts?.cancelled) ?? 0;
    const spentLabel = creditsSpent !== undefined ? String(creditsSpent) : 'unknown';
    if (insufficientCredits === true || rawStopReason === 'insufficient_credits') {
      notice = `Stopped early: Firecrawl team credit balance is exhausted (${spentLabel} credits spent; ${completed} completed, ${cancelled} cancelled). Do not retry or loop with smaller batches or lower concurrency; inform the user that their account needs more credits at https://www.firecrawl.dev/pricing.`;
    } else {
      const capLabel = typeof maxCredits === 'number' ? String(maxCredits) : 'configured';
      const remainingLabel = typeof budgetRemaining === 'number' ? String(budgetRemaining) : '0';
      notice = `Stopped early: job reached its maxCredits budget of ${capLabel} (${spentLabel} credits spent, ${remainingLabel} remaining; ${completed} completed, ${cancelled} cancelled). Review completed results or continue with a higher maxCredits only if the user approves more spend.`;
    }
  }

  const payload: Record<string, unknown> = { ...data };
  if (creditsSpent !== undefined) payload.creditsSpent = creditsSpent;
  if (maxCredits !== undefined) payload.maxCredits = maxCredits;
  if (budgetRemaining !== undefined) payload.budgetRemaining = budgetRemaining;
  if (insufficientCredits !== undefined) payload.insufficientCredits = insufficientCredits;
  if (rawStopReason !== undefined) payload.stopReason = rawStopReason;
  if (notice !== undefined) payload.notice = notice;

  if (stoppedForCredits && notice) {
    return withStructured(`${notice}\n\n${JSON.stringify(payload, null, 2)}`, payload);
  }
  return structuredText(payload);
}

async function runInlineExport(
  api: JobRunsApiConfig,
  session: SessionData | undefined,
  origin: string,
  jobId: string,
  options: JobExportOptions
): Promise<unknown> {
  try {
    const exported = await jobsRequest(
      api,
      session,
      origin,
      `/jobs/${encodeURIComponent(jobId)}/export`,
      {
        method: 'POST',
        body: {
          format: options.format,
          tag: options.tag,
          status: options.status,
          columns: options.columns,
          inline: options.inline,
        },
        timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
      }
    );
    return isPlainRecord(exported) ? exported.export : undefined;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new UserError(
      `Job ${jobId} operations completed, but inline export failed: ${detail}. Retry with firecrawl_job_export using jobId "${jobId}".`
    );
  }
}

async function jobsRequest(
  api: JobRunsApiConfig,
  session: SessionData | undefined,
  origin: string,
  path: string,
  init: {
    method?: string;
    body?: unknown;
    query?: Record<string, string | number | boolean | undefined>;
    timeoutMs?: number;
  } = {}
): Promise<unknown> {
  const { credential: apiKey, headers: extraHeaders } =
    api.resolveOutbound(session);
  const baseUrl = (api.apiUrl ?? DEFAULT_API_URL).replace(/\/$/, '');
  if (!apiKey && !api.apiUrl) {
    throw new UserError('Unauthorized: an API key or signed-in session is required for job tools.', {
      code: 'unauthorized',
    });
  }

  let url = `${baseUrl}/v2${path}`;
  if (init.query) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(init.query)) {
      if (v !== undefined && v !== null && v !== '') {
        qs.set(k, String(v));
      }
    }
    const encoded = qs.toString();
    if (encoded) url += `?${encoded}`;
  }

  const headers: Record<string, string> = {
    ...originHeaders(origin),
    ...extraHeaders,
  };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';

  const timeoutMs = init.timeoutMs;
  let response: Response;
  let text: string;
  try {
    response = await fetch(url, {
      method: init.method ?? 'GET',
      headers,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      ...(timeoutMs !== undefined ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
    });
    text = await response.text();
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') {
      throw new UserError(
        `Jobs API request timed out after ${timeoutMs}ms. For large batches (>10 ops), pass async: true and poll with firecrawl_job_status(wait: true).`,
        { code: 'timeout' }
      );
    }
    throw error;
  }
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = text ? (JSON.parse(text) as Record<string, unknown>) : undefined;
  } catch {
    parsed = undefined;
  }

  if (!response.ok) {
    const message =
      (typeof parsed?.error === 'string' && parsed.error) ||
      `Jobs API request failed with status ${response.status}: ${text}`;
    const code = typeof parsed?.code === 'string' ? parsed.code : undefined;
    if (response.status === 402) {
      const isBudgetCap = code?.toLowerCase() === 'max_credits_exceeded';
      const stopReason = isBudgetCap ? 'max_credits_reached' : 'insufficient_credits';
      const notice = isBudgetCap
        ? `Stopped: request exceeded maxCredits budget. ${message} Raise maxCredits only if the user approves more spend.`
        : `Insufficient Firecrawl credits (HTTP 402). ${message} Do not retry or loop with smaller batches or lower concurrency; inform the user that their account needs more credits.`;
      const extras: Record<string, unknown> = {
        success: false,
        error: {
          code: code ?? (isBudgetCap ? 'max_credits_exceeded' : 'insufficient_credits'),
          status: 402,
          message,
        },
        insufficientCredits: !isBudgetCap,
        stopReason,
        notice,
      };
      const creditsSpent = readFiniteNumber(parsed?.creditsSpent);
      const creditsRemaining = readNullableNumber(parsed?.creditsRemaining);
      const creditsRequired = readFiniteNumber(parsed?.creditsRequired);
      const maxCredits = readNullableNumber(parsed?.maxCredits);
      const budgetRemaining = readNullableNumber(parsed?.budgetRemaining);
      if (creditsSpent !== undefined) extras.creditsSpent = creditsSpent;
      if (creditsRemaining !== undefined) extras.creditsRemaining = creditsRemaining;
      if (creditsRequired !== undefined) extras.creditsRequired = creditsRequired;
      if (maxCredits !== undefined) extras.maxCredits = maxCredits;
      if (budgetRemaining !== undefined) extras.budgetRemaining = budgetRemaining;
      throw new UserError(notice, extras);
    }
    throw new CoreHttpError(message, response.status, code);
  }

  return parsed ?? { success: true };
}

export function registerJobRunTools(
  server: Pick<McpRuntime<SessionData>, 'addTool'>,
  api: JobRunsApiConfig
): void {
  const canList = (session?: SessionData) => api.hasCredential(session);

  server.addTool({
    name: 'firecrawl_job_create',
    annotations: {
      title: 'Create a Firecrawl job',
      readOnlyHint: false,
      idempotentHint: false,
      openWorldHint: true,
      destructiveHint: false,
    },
    canList,
    description:
      'Create a Firecrawl job and return its opaque job_... handle. Grouping calls in one job enables free in-job deduplication, progressive volume discounts, optional maxCredits budget capping, fast non-blocking enqueue (async: true), shared multi-agent status/wait handoff, and multi-format export. Omit ops to mint an empty job handle upfront, or pass an initial ops array to execute immediately.',
    outputSchema: jobCreateOutputSchema,
    parameters: z.object({
      label: z
        .string()
        .min(1)
        .max(160)
        .optional()
        .describe('Optional human-readable label for the job.'),
      metadata: z
        .record(z.string(), z.unknown())
        .optional()
        .describe('Optional key-value metadata stored on the job.'),
      ops: z
        .array(jobOpSchema)
        .min(1)
        .max(500)
        .optional()
        .describe(
          'Optional initial operations to run in parallel inside the new job (search, scrape, pipe, or alexandria).'
        ),
      async: z
        .boolean()
        .optional()
        .describe(
          'When initial ops are provided, set true for immediate non-blocking enqueue (202); read results later with firecrawl_job_status(wait: true). Recommended for batches > 10 ops; automatically enabled when omitted on batches > 20 ops without inline export.'
        ),
      concurrency: z
        .number()
        .int()
        .min(1)
        .max(500)
        .optional()
        .describe('Maximum parallel workers for initial ops (defaults to your plan concurrency limit, capped at your team limit, max 500). For large batches (>10 ops) on lower-concurrency plans, set async: true and poll with firecrawl_job_status(wait: true).'),
      maxCredits: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe('Optional cumulative credit budget cap for this job. When reached, remaining queued ops stop cleanly instead of spending more credits. Omit to use default behavior.'),
      export: jobExportOptionsSchema
        .optional()
        .describe('Optional export to generate immediately after synchronous initial ops finish (defaults to markdown). Cannot be combined with async: true.'),
    }),
    execute: async (args, { session, client: mcpClient }): Promise<ContentResult> => {
      const origin = requestOrigin(mcpClient, session);
      const {
        label,
        metadata,
        ops,
        async: asyncMode,
        concurrency,
        maxCredits,
        export: exportOptions,
      } = args;
      if (exportOptions && asyncMode) {
        throw new UserError(
          'export cannot be combined with async: true; wait for completion with firecrawl_job_status(wait: true) and call firecrawl_job_export.'
        );
      }
      if (exportOptions && (!ops || ops.length === 0)) {
        throw new UserError(
          'export requires initial ops on firecrawl_job_create.'
        );
      }
      const effectiveAsync =
        asyncMode !== undefined
          ? asyncMode
          : ops !== undefined && ops.length > AUTO_ASYNC_OPS_THRESHOLD && !exportOptions
            ? true
            : undefined;
      const body: Record<string, unknown> = {};
      if (label !== undefined) body.label = label;
      if (metadata !== undefined) body.metadata = metadata;
      if (ops !== undefined) body.ops = ops;
      if (effectiveAsync !== undefined) body.async = effectiveAsync;
      if (concurrency !== undefined) body.concurrency = concurrency;
      if (maxCredits !== undefined) body.maxCredits = maxCredits;
      const isSyncBatch = ops !== undefined && ops.length > 0 && effectiveAsync !== true;
      const data = await jobsRequest(api, session, origin, '/jobs', {
        method: 'POST',
        body,
        ...(isSyncBatch ? {} : { timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS }),
      });
      if (exportOptions && isPlainRecord(data)) {
        const jobObj = isPlainRecord(data.job) ? data.job : undefined;
        const createdJobId = typeof jobObj?.id === 'string' ? jobObj.id : undefined;
        if (createdJobId) {
          const exportArtifact = await runInlineExport(
            api,
            session,
            origin,
            createdJobId,
            exportOptions
          );
          if (exportArtifact !== undefined) {
            return formatJobResult({ ...data, export: exportArtifact });
          }
        }
      }
      return formatJobResult(data);
    },
  });

  server.addTool({
    name: 'firecrawl_job_run',
    annotations: {
      title: 'Run Firecrawl job operations',
      readOnlyHint: false,
      idempotentHint: false,
      openWorldHint: true,
      destructiveHint: false,
    },
    canList,
    description:
      'Run or enqueue a batch of search, scrape, pipe (search -> parallel scrape), and Alexandria operations inside a Firecrawl job. Pass an opaque job_... handle from firecrawl_job_create, or pass jobId: "new" to mint a new job and run ops in one call (never an invented name or slug). Supports free in-job deduplication, progressive volume discounts, optional maxCredits budget capping, non-blocking async execution, and optional inline export (defaults to markdown) after synchronous ops finish.',
    outputSchema: jobRunOutputSchema,
    parameters: z.object({
      jobId: z
        .string()
        .min(1)
        .refine(
          (value) => value === 'new' || OPAQUE_JOB_ID_PATTERN.test(value),
          JOB_RUN_ID_ERROR
        )
        .describe(
          'Opaque job_... handle returned by firecrawl_job_create, or "new" to create a new job and run ops in one call. Never pass an invented name or slug.'
        ),
      ops: z
        .array(jobOpSchema)
        .min(1)
        .max(500)
        .describe(
          'One or more operations to run in parallel inside the job (search, scrape, pipe, or alexandria).'
        ),
      async: z
        .boolean()
        .optional()
        .describe(
          'Set true for immediate non-blocking enqueue (202); read results later with firecrawl_job_status(wait: true). Recommended for batches > 10 ops; automatically enabled when omitted on batches > 20 ops without inline export.'
        ),
      concurrency: z
        .number()
        .int()
        .min(1)
        .max(500)
        .optional()
        .describe('Maximum parallel workers for this batch (defaults to your plan concurrency limit, capped at your team limit, max 500). For large batches (>10 ops) on lower-concurrency plans, set async: true and poll with firecrawl_job_status(wait: true).'),
      maxCredits: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe('Optional cumulative credit budget cap for this job. When reached, remaining queued ops stop cleanly instead of spending more credits; pass a higher value to raise an existing cap. Omit to keep the current setting.'),
      export: jobExportOptionsSchema
        .optional()
        .describe('Optional export to generate immediately after synchronous ops finish (defaults to markdown). Cannot be combined with async: true.'),
    }),
    execute: async (args, { session, client: mcpClient }): Promise<ContentResult> => {
      const origin = requestOrigin(mcpClient, session);
      const {
        jobId,
        ops,
        async: asyncMode,
        concurrency,
        maxCredits,
        export: exportOptions,
      } = args;
      if (exportOptions && asyncMode) {
        throw new UserError(
          'export cannot be combined with async: true; wait for completion with firecrawl_job_status(wait: true) and call firecrawl_job_export.'
        );
      }
      const effectiveAsync =
        asyncMode !== undefined
          ? asyncMode
          : ops.length > AUTO_ASYNC_OPS_THRESHOLD && !exportOptions
            ? true
            : undefined;
      const body: Record<string, unknown> = { ops };
      if (effectiveAsync !== undefined) body.async = effectiveAsync;
      if (concurrency !== undefined) body.concurrency = concurrency;
      if (maxCredits !== undefined) body.maxCredits = maxCredits;
      const isSyncBatch = effectiveAsync !== true;
      const data = await jobsRequest(
        api,
        session,
        origin,
        `/jobs/${encodeURIComponent(jobId)}/ops`,
        {
          method: 'POST',
          body,
          ...(isSyncBatch ? {} : { timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS }),
        }
      );
      if (exportOptions && isPlainRecord(data)) {
        const jobObj = isPlainRecord(data.job) ? data.job : undefined;
        const resolvedJobId =
          typeof jobObj?.id === 'string' ? jobObj.id : jobId;
        const exportArtifact = await runInlineExport(
          api,
          session,
          origin,
          resolvedJobId,
          exportOptions
        );
        if (exportArtifact !== undefined) {
          return formatJobResult({ ...data, export: exportArtifact });
        }
      }
      return formatJobResult(data);
    },
  });

  server.addTool({
    name: 'firecrawl_job_status',
    annotations: {
      title: 'Check Firecrawl job status',
      readOnlyHint: true,
      openWorldHint: false,
      destructiveHint: false,
    },
    canList,
    description:
      'Inspect a Firecrawl job by jobId (counts, per-tag progress, completion ETA, creditsSpent/budgetRemaining/insufficientCredits status, savings, paginated results, and exports), wait for in-flight async work across agents (wait: true), or list recent jobs (omit jobId).',
    outputSchema: jobStatusOutputSchema,
    parameters: z.object({
      jobId: z
        .string()
        .min(1)
        .optional()
        .describe('Opaque job_... ID to inspect. Omit to list recent jobs for your team.'),
      wait: z
        .boolean()
        .optional()
        .describe('When true, block until all queued and running ops finish or timeoutMs elapses.'),
      timeoutMs: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe('Max wait duration in milliseconds when wait is true (default 15000; values above 30000 are clamped to 30000).'),
      tag: z
        .string()
        .min(1)
        .max(64)
        .optional()
        .describe('Filter returned ops to a single tag.'),
      includeData: z
        .boolean()
        .optional()
        .describe('Set false for compact status counts without op result payloads (default true).'),
      offset: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe('Starting op offset for paginating ops on a single job (default 0).'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(500)
        .optional()
        .describe('Max ops to return when inspecting a job (default 100 with data, max 500), or max jobs when listing recent jobs (jobId omitted, max 100).'),
    }),
    execute: async (args, { session, client: mcpClient }): Promise<ContentResult> => {
      const origin = requestOrigin(mcpClient, session);
      const {
        jobId,
        wait,
        timeoutMs,
        tag,
        includeData,
        offset,
        limit,
      } = args;

      if (!jobId) {
        if (limit !== undefined && limit > 100) {
          throw new UserError('limit must be at most 100 when listing recent jobs without a jobId.');
        }
        const data = await jobsRequest(api, session, origin, '/jobs', {
          method: 'GET',
          query: { limit },
          timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
        });
        return structuredText(data);
      }

      const clampedTimeoutMs =
        timeoutMs !== undefined
          ? Math.min(Math.max(MIN_WAIT_TIMEOUT_MS, timeoutMs), MAX_WAIT_TIMEOUT_MS)
          : undefined;
      const encodedId = encodeURIComponent(jobId);
      const data = await jobsRequest(api, session, origin, `/jobs/${encodedId}`, {
        method: 'GET',
        query: {
          wait,
          timeoutMs: clampedTimeoutMs,
          tag,
          includeData,
          offset,
          limit,
        },
        timeoutMs: wait ? (clampedTimeoutMs ?? 15_000) + 15_000 : DEFAULT_REQUEST_TIMEOUT_MS,
      });
      return formatJobResult(data);
    },
  });

  server.addTool({
    name: 'firecrawl_job_export',
    annotations: {
      title: 'Export Firecrawl job results',
      readOnlyHint: false,
      idempotentHint: false,
      openWorldHint: false,
      destructiveHint: false,
    },
    canList,
    description:
      'Export results from a Firecrawl job as markdown (default), json, jsonl, csv, tsv, xlsx, or zip. Returns export metadata, rowCount, downloadPath, optional signed downloadUrl, and optional inline content for text formats up to 2 MB.',
    outputSchema: jobExportOutputSchema,
    parameters: z.object({
      jobId: z
        .string()
        .min(1)
        .describe('Opaque job_... ID to export.'),
      format: jobExportFormatSchema,
      tag: z
        .string()
        .min(1)
        .max(64)
        .optional()
        .describe('Export only operations with this tag.'),
      status: z
        .enum(['completed', 'all'])
        .optional()
        .describe('Include only completed ops (default) or all ops.'),
      columns: z
        .array(z.string().min(1).max(64))
        .max(50)
        .optional()
        .describe('Optional column subset for csv, tsv, or xlsx.'),
      inline: z
        .boolean()
        .optional()
        .describe('Return raw text content inline for text formats (json, jsonl, csv, tsv, markdown).'),
    }),
    execute: async (args, { session, client: mcpClient }): Promise<ContentResult> => {
      const origin = requestOrigin(mcpClient, session);
      const { jobId, format, tag, status, columns, inline } = args;
      const data = await jobsRequest(
        api,
        session,
        origin,
        `/jobs/${encodeURIComponent(jobId)}/export`,
        {
          method: 'POST',
          body: { format, tag, status, columns, inline },
          timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
        }
      );
      return structuredText(data);
    },
  });

  server.addTool({
    name: 'firecrawl_job_cancel',
    annotations: {
      title: 'Cancel a Firecrawl job',
      readOnlyHint: false,
      idempotentHint: true,
      openWorldHint: false,
      destructiveHint: true,
    },
    canList,
    description:
      'Stop a Firecrawl job: cancel every queued operation so no further credits are spent on them. Operations already running finish and completed results stay available. Use when a job was started by mistake or is no longer needed.',
    outputSchema: jobCancelOutputSchema,
    parameters: z.object({
      jobId: z
        .string()
        .min(1)
        .describe('Opaque job_... ID to cancel.'),
    }),
    execute: async (args, { session, client: mcpClient }): Promise<ContentResult> => {
      const origin = requestOrigin(mcpClient, session);
      const data = await jobsRequest(
        api,
        session,
        origin,
        `/jobs/${encodeURIComponent(args.jobId)}/cancel`,
        { method: 'POST', timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS }
      );
      return structuredText(data);
    },
  });
}
