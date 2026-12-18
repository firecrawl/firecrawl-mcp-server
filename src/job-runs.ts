/**
 * Firecrawl Jobs API tools: run batched or piped search/scrape/Alexandria
 * operations under an opaque server-minted job handle, check or wait on job
 * status across agents, and export results in 7 formats.
 */

import { z } from 'zod';
import {
  type ContentResult,
  type McpRuntime,
  type Tool,
  UserError,
} from './mcp/runtime.js';
import { originHeaders, requestOrigin } from './origin';
import {
  jobCancelOutputSchema,
  jobCreateOutputSchema,
  jobExportOutputSchema,
  jobRunOutputSchema,
  jobStatusOutputSchema,
  structuredCompact,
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
  'jobId must be an opaque job_... handle returned by firecrawl_batch_create, or "new" to create a new job and run ops in one call (never an invented name or slug).';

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
    .describe('Return raw text content inline for text formats up to the 100 KB response limit (defaults to true for text formats).'),
});

type JobExportOptions = z.infer<typeof jobExportOptionsSchema>;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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
      `/batches/${encodeURIComponent(jobId)}/export`,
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
      `Job ${jobId} operations completed, but inline export failed: ${detail}. Retry with firecrawl_batch_export using jobId "${jobId}".`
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
        `Jobs API request timed out after ${timeoutMs}ms. Check firecrawl_batch_status before retrying billable work. For large batches (>10 ops), pass async: true and poll with firecrawl_batch_status(wait: true).`,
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
    throw new CoreHttpError(message, response.status, code);
  }

  return parsed ?? { success: true };
}

// Bound the model-facing payload before producing either MCP representation.
const MAX_INLINE_BYTES = 100_000;

function batchResult(value: unknown): ContentResult {
  if (!isPlainRecord(value)) return structuredCompact(value);
  const result = { ...value };
  if (Array.isArray(result.ops)) {
    delete result.data;
  }
  const fits = () => Buffer.byteLength(JSON.stringify(result)) <= MAX_INLINE_BYTES;
  if (fits()) return structuredCompact(result);

  result.notice = 'Inline results exceeded 100 KB. Read smaller pages with firecrawl_batch_status (includeData: true, offset, limit), or use firecrawl_batch_export with inline: false.';
  delete result.data;
  if (isPlainRecord(result.export)) {
    result.export = { ...result.export, content: undefined };
  }
  if (Array.isArray(result.ops)) {
    result.ops = result.ops.map(op => isPlainRecord(op) ? { ...op, data: undefined } : op);
  }
  if (fits()) return structuredCompact(result);

  // Even receipts, labels and per-tag summaries may exceed the limit.
  const job = isPlainRecord(result.job) ? result.job : undefined;
  const artifact = isPlainRecord(result.export) ? result.export : undefined;
  const summary = {
    success: result.success,
    job: job && { id: job.id, status: job.status, counts: job.counts, pricing: job.pricing },
    export: artifact && { id: artifact.id, downloadPath: artifact.downloadPath, downloadUrl: artifact.downloadUrl },
    cancelledOps: result.cancelledOps,
    pagination: result.pagination,
    notice: result.jobs ? 'List too large. Request fewer batches with limit.' : result.notice,
  };
  if (Buffer.byteLength(JSON.stringify(summary)) <= MAX_INLINE_BYTES) return structuredCompact(summary);
  return structuredCompact({ success: result.success, job: job && { id: job.id }, notice: result.notice });
}

export function registerJobRunTools(
  server: Pick<McpRuntime<SessionData>, 'addTool'>,
  api: JobRunsApiConfig
): void {
  const canList = (session?: SessionData) => api.hasCredential(session);

  // Keep cached callers working without advertising two creation tools.
  function register(tool: Tool<SessionData>): void {
    server.addTool(tool);
    const create = tool.name === 'firecrawl_batch_create';
    const run = tool.name === 'firecrawl_batch_run';
    const notice = `Deprecated. Use ${tool.name} when available. Existing job IDs still work.`;
    server.addTool({
      ...tool,
      name: tool.name.replace('firecrawl_batch_', 'firecrawl_job_'),
      canList: session => !create && canList(session),
      parameters: run && tool.parameters instanceof z.ZodObject
        ? tool.parameters.extend({ jobId: z.string().regex(OPAQUE_JOB_ID_PATTERN, 'Use firecrawl_batch_create for new batches.').describe('Existing job_... handle.') })
        : tool.parameters,
      description: run ? notice + ' Append operations to an existing job_... handle only.' : notice + ' ' + tool.description,
      execute: async (args, context) => {
        const result = await tool.execute(args, context) as ContentResult;
        return { ...result, content: [...result.content, { type: 'text', text: notice }] };
      },
    });
  }

  register({
    name: 'firecrawl_batch_create',
    annotations: {
      title: 'Create a Firecrawl batch',
      readOnlyHint: false,
      idempotentHint: false,
      openWorldHint: true,
      destructiveHint: false,
    },
    canList,
    description:
      'Run up to 500 independent searches, scrapes, search-to-scrape pipes, or Alexandria calls as one batch. Prefer for 3+ operations. Returns job.id for status, export, or cancellation. Omit ops to create an empty batch. Operations can spend credits.',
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
          'When initial ops are provided, set true for immediate non-blocking enqueue (202); read results later with firecrawl_batch_status(wait: true). Recommended for batches > 10 ops; automatically enabled when omitted on batches > 20 ops without inline export.'
        ),
      concurrency: z
        .number()
        .int()
        .min(1)
        .max(500)
        .optional()
        .describe('Maximum parallel workers for initial ops (defaults to your plan concurrency limit, capped at your team limit, max 500). For large batches (>10 ops) on lower-concurrency plans, set async: true and poll with firecrawl_batch_status(wait: true).'),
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
        export: exportOptions,
      } = args;
      if (exportOptions && asyncMode) {
        throw new UserError(
          'export cannot be combined with async: true; wait for completion with firecrawl_batch_status(wait: true) and call firecrawl_batch_export.'
        );
      }
      if (exportOptions && (!ops || ops.length === 0)) {
        throw new UserError(
          'export requires initial ops on firecrawl_batch_create.'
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
      const data = await jobsRequest(api, session, origin, '/batches', {
        method: 'POST',
        body,
        timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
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
            return batchResult({ ...data, export: exportArtifact });
          }
        }
      }
      return batchResult(data);
    },
  });

  register({
    name: 'firecrawl_batch_run',
    annotations: {
      title: 'Run Firecrawl batch operations',
      readOnlyHint: false,
      idempotentHint: false,
      openWorldHint: true,
      destructiveHint: false,
    },
    canList,
    description:
      'Run or enqueue a batch of search, scrape, pipe (search -> parallel scrape), and Alexandria operations inside a Firecrawl batch. Pass an opaque job_... handle from firecrawl_batch_create, or pass jobId: "new" to mint a new job and run ops in one call (never an invented name or slug). Supports free in-job deduplication, progressive volume discounts, non-blocking async execution, and optional inline export (defaults to markdown) after synchronous ops finish.',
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
          'Opaque job_... handle returned by firecrawl_batch_create, or "new" to create a new job and run ops in one call. Never pass an invented name or slug.'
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
          'Set true for immediate non-blocking enqueue (202); read results later with firecrawl_batch_status(wait: true). Recommended for batches > 10 ops; automatically enabled when omitted on batches > 20 ops without inline export.'
        ),
      concurrency: z
        .number()
        .int()
        .min(1)
        .max(500)
        .optional()
        .describe('Maximum parallel workers for this batch (defaults to your plan concurrency limit, capped at your team limit, max 500). For large batches (>10 ops) on lower-concurrency plans, set async: true and poll with firecrawl_batch_status(wait: true).'),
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
        export: exportOptions,
      } = args;
      if (exportOptions && asyncMode) {
        throw new UserError(
          'export cannot be combined with async: true; wait for completion with firecrawl_batch_status(wait: true) and call firecrawl_batch_export.'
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
      const data = await jobsRequest(
        api,
        session,
        origin,
        `/batches/${encodeURIComponent(jobId)}/ops`,
        {
          method: 'POST',
          body,
          timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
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
          return batchResult({ ...data, export: exportArtifact });
        }
      }
      return batchResult(data);
    },
  });

  register({
    name: 'firecrawl_batch_status',
    annotations: {
      title: 'Check Firecrawl batch status',
      readOnlyHint: true,
      openWorldHint: false,
      destructiveHint: false,
    },
    canList,
    description:
      'Inspect a Firecrawl batch by jobId (counts, per-tag progress, completion ETA and concurrency estimate, savings, paginated results, and exports), wait for in-flight async work across agents (wait: true), or list recent jobs (omit jobId).',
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
        .describe('Set true to fetch results. Defaults to false for compact progress checks.'),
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
        const data = await jobsRequest(api, session, origin, '/batches', {
          method: 'GET',
          query: { limit },
          timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
        });
        return batchResult(data);
      }

      const clampedTimeoutMs =
        timeoutMs !== undefined
          ? Math.min(Math.max(MIN_WAIT_TIMEOUT_MS, timeoutMs), MAX_WAIT_TIMEOUT_MS)
          : undefined;
      const encodedId = encodeURIComponent(jobId);
      const data = await jobsRequest(api, session, origin, `/batches/${encodedId}`, {
        method: 'GET',
        query: {
          wait,
          timeoutMs: clampedTimeoutMs,
          tag,
          includeData: includeData ?? false,
          offset,
          limit,
        },
        timeoutMs: wait ? (clampedTimeoutMs ?? 15_000) + 15_000 : DEFAULT_REQUEST_TIMEOUT_MS,
      });
      return batchResult(data);
    },
  });

  register({
    name: 'firecrawl_batch_export',
    annotations: {
      title: 'Export Firecrawl batch results',
      readOnlyHint: false,
      idempotentHint: false,
      openWorldHint: false,
      destructiveHint: false,
    },
    canList,
    description:
      'Export results from a Firecrawl batch as markdown (default), json, jsonl, csv, tsv, xlsx, or zip. Returns export metadata, rowCount, downloadPath, optional signed downloadUrl, and optional inline content for text formats up to the 100 KB response limit.',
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
        `/batches/${encodeURIComponent(jobId)}/export`,
        {
          method: 'POST',
          body: { format, tag, status, columns, inline },
          timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
        }
      );
      return batchResult(data);
    },
  });

  register({
    name: 'firecrawl_batch_cancel',
    annotations: {
      title: 'Cancel a Firecrawl batch',
      readOnlyHint: false,
      idempotentHint: true,
      openWorldHint: false,
      destructiveHint: true,
    },
    canList,
    description:
      'Stop a Firecrawl batch: cancel every queued operation so no further credits are spent on them. Operations already running finish and completed results stay available. Use when a batch was started by mistake or is no longer needed.',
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
        `/batches/${encodeURIComponent(args.jobId)}/cancel`,
        { method: 'POST', timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS }
      );
      return batchResult(data);
    },
  });
}
