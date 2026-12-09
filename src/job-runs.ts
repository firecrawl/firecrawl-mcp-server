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
  jobCreateOutputSchema,
  jobExportOutputSchema,
  jobRunOutputSchema,
  jobStatusOutputSchema,
  structuredText,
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

async function jobsRequest(
  api: JobRunsApiConfig,
  session: SessionData | undefined,
  origin: string,
  path: string,
  init: {
    method?: string;
    body?: unknown;
    query?: Record<string, string | number | boolean | undefined>;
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

  const response = await fetch(url, {
    method: init.method ?? 'GET',
    headers,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });

  const text = await response.text();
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
      'Create a Firecrawl job and return its opaque job_... handle. Grouping calls in one job enables free in-job deduplication, progressive volume discounts, fast non-blocking enqueue (async: true), shared multi-agent status/wait handoff, and multi-format export. Omit ops to mint an empty job handle upfront, or pass an initial ops array to execute immediately.',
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
          'When initial ops are provided, set true for immediate non-blocking enqueue (202); read results later with firecrawl_job_status(wait: true).'
        ),
      concurrency: z
        .number()
        .int()
        .min(1)
        .max(500)
        .optional()
        .describe('Maximum parallel workers for initial ops (default 100, scales up to team concurrency limit, max 500).'),
    }),
    execute: async (args, { session, client: mcpClient }): Promise<ContentResult> => {
      const origin = requestOrigin(mcpClient, session);
      const { label, metadata, ops, async: asyncMode, concurrency } = args;
      const body: Record<string, unknown> = {};
      if (label !== undefined) body.label = label;
      if (metadata !== undefined) body.metadata = metadata;
      if (ops !== undefined) body.ops = ops;
      if (asyncMode !== undefined) body.async = asyncMode;
      if (concurrency !== undefined) body.concurrency = concurrency;
      const data = await jobsRequest(api, session, origin, '/jobs', {
        method: 'POST',
        body,
      });
      return structuredText(data);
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
      'Run or enqueue a batch of search, scrape, pipe (search -> parallel scrape), and Alexandria operations inside an existing Firecrawl job handle created by firecrawl_job_create. Supports free in-job deduplication, progressive volume discounts, and non-blocking async execution.',
    outputSchema: jobRunOutputSchema,
    parameters: z.object({
      jobId: z
        .string()
        .min(1)
        .describe(
          'Opaque job_... ID returned by firecrawl_job_create.'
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
          'Set true for immediate non-blocking enqueue (202); read results later with firecrawl_job_status(wait: true).'
        ),
      concurrency: z
        .number()
        .int()
        .min(1)
        .max(500)
        .optional()
        .describe('Maximum parallel workers for this batch (default 100, scales up to team concurrency limit, max 500).'),
    }),
    execute: async (args, { session, client: mcpClient }): Promise<ContentResult> => {
      const origin = requestOrigin(mcpClient, session);
      const { jobId, ops, async: asyncMode, concurrency } = args;
      const body: Record<string, unknown> = { ops };
      if (asyncMode !== undefined) body.async = asyncMode;
      if (concurrency !== undefined) body.concurrency = concurrency;
      const data = await jobsRequest(
        api,
        session,
        origin,
        `/jobs/${encodeURIComponent(jobId)}/ops`,
        {
          method: 'POST',
          body,
        }
      );
      return structuredText(data);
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
      'Inspect a Firecrawl job by jobId (counts, per-tag progress, savings, paginated results, and exports), wait for in-flight async work across agents (wait: true), or list recent jobs (omit jobId).',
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
        .min(100)
        .max(30_000)
        .optional()
        .describe('Max wait duration in milliseconds when wait is true (default 15000, max 30000).'),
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
        });
        return structuredText(data);
      }

      const encodedId = encodeURIComponent(jobId);
      const data = await jobsRequest(api, session, origin, `/jobs/${encodedId}`, {
        method: 'GET',
        query: {
          wait,
          timeoutMs,
          tag,
          includeData,
          offset,
          limit,
        },
      });
      return structuredText(data);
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
      'Export results from a Firecrawl job as json, jsonl, csv, tsv, markdown, xlsx, or zip. Returns export metadata, rowCount, downloadPath, optional signed downloadUrl, and optional inline content for text formats up to 2 MB.',
    outputSchema: jobExportOutputSchema,
    parameters: z.object({
      jobId: z
        .string()
        .min(1)
        .describe('Opaque job_... ID to export.'),
      format: z
        .enum(['json', 'jsonl', 'csv', 'tsv', 'markdown', 'xlsx', 'zip'])
        .describe('Output filetype.'),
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
        }
      );
      return structuredText(data);
    },
  });
}
