/**
 * Firecrawl Jobs API tools: run batched or piped search/scrape/Alexandria
 * operations under an opaque server-minted job handle, check or wait on job
 * status across agents, and export results in 7 formats.
 */

import { isDeepStrictEqual } from 'node:util';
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
  structuredText,
  withBatchNotice,
} from './tool-output';
import { CoreHttpError } from './core-http-error.js';

interface SessionData {
  firecrawlApiKey?: string;
  clientUserAgent?: string;
  [key: string]: unknown;
}

export interface JobRunsApiConfig {
  jobIdPattern: RegExp;
  tools: typeof JOB_TOOLS | typeof BATCH_TOOLS;
  legacyAliases: boolean;
  batchToolAvailable?: (name: string) => boolean;
  /** Whether firecrawl_batch_fs is served beside the Batch tools, so notices can point to it. */
  batchFsAvailable?: boolean;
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
const MAX_LIST_LIMIT = 100;
const MIN_WAIT_TIMEOUT_MS = 100;
const MAX_WAIT_TIMEOUT_MS = 30_000;
// Batch status pages hold this many ops unless the caller sets limit.
const DEFAULT_BATCH_STATUS_LIMIT = 100;
// Firecrawl Cloud validates both operations and feedback against this format.
// Other APIs can mint opaque handles with a broader alphabet.
export const CLOUD_JOB_ID_PATTERN = /^job_[0-9a-f]{16,32}$/;
export const OPAQUE_JOB_ID_PATTERN = /^job_[a-zA-Z0-9_-]+$/;
export const JOB_TOOLS = {
  path: '/jobs',
  create: 'firecrawl_job_create',
  run: 'firecrawl_job_run',
  status: 'firecrawl_job_status',
  export: 'firecrawl_job_export',
  cancel: 'firecrawl_job_cancel',
} as const;

export const BATCH_TOOLS = {
  path: '/batches',
  create: 'firecrawl_batch_create',
  run: 'firecrawl_batch_run',
  status: 'firecrawl_batch_status',
  export: 'firecrawl_batch_export',
  cancel: 'firecrawl_batch_cancel',
} as const;

// Omit the query parameter for Jobs so the API includes results once settled.
const jobsIncludeData = z.boolean().optional()
  .describe('Set false for compact status counts without op result payloads (default true).');
const batchIncludeData = z.boolean().default(false)
  .describe('Set true to fetch results without past exports. Defaults to false for compact progress checks with export history.');

// Only Batch status asks for a default page size; Jobs, and its alias, keep the API's default.
const statusLimit = (description: string) => z.number().int().min(1).max(500).optional().describe(description);
const jobsStatusLimit = statusLimit(
  'Max ops to return when inspecting a job (default 100 with data, max 500), or max jobs when listing recent jobs (jobId omitted, max 100).'
);
const batchStatusLimit = statusLimit(
  `Ops per page when inspecting a batch (default ${DEFAULT_BATCH_STATUS_LIMIT}, max 500; a page over 100 KB is cut short, so continue from pagination.nextOffset), or batches when listing (jobId omitted, max 100).`
);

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

// Scrape settings the API reads from a "scrape" op itself. Only Batch lists
// them: the Jobs tools keep the schema their clients already reviewed.
const batchJobOpSchema = jobOpSchema.extend({
  scrapeOptions: z
    .record(z.string(), z.unknown())
    .optional()
    .describe('Scrape settings for "search" or "pipe". On "scrape" they are merged into the op; fields set on the op win.'),
  maxAge: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe('"scrape": accept recently indexed content up to this many ms old; 0 for a live fetch.'),
  waitFor: z.number().int().min(0).max(60_000).optional().describe('"scrape": ms to wait before reading the page.'),
  timeout: z.number().int().min(1000).max(300_000).optional().describe('Per-operation timeout in ms.'),
  mobile: z.boolean().optional().describe('"scrape": emulate a mobile device.'),
  includeTags: z.array(z.string()).optional().describe('"scrape": keep only these tags or CSS selectors.'),
  excludeTags: z.array(z.string()).optional().describe('"scrape": remove these tags or CSS selectors.'),
  location: z
    .union([z.string().min(1).max(128), z.record(z.string(), z.unknown())])
    .optional()
    .describe(
      '"search" or "pipe": a place name, e.g. "Austin,Texas,United States". "scrape": proxy location, e.g. {"country":"US"}.'
    ),
  country: z
    .string()
    .min(1)
    .max(16)
    .optional()
    .describe('"search" or "pipe": country code for results, e.g. "US".'),
  lang: z
    .string()
    .min(1)
    .max(16)
    .optional()
    .describe('"search" or "pipe": language code for results, e.g. "en".'),
  skipTlsVerification: z.boolean().optional().describe('"scrape": skip TLS certificate verification.'),
});

const jobExportFormatSchema = z
  .enum(['json', 'jsonl', 'csv', 'tsv', 'markdown', 'xlsx', 'zip'])
  .default('markdown')
  .describe('Output filetype (default "markdown").');

const jobExportOptionsSchema = (inlineLimit: string) => z.object({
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
    .describe(`Return raw text content inline for text formats up to ${inlineLimit} (defaults to true for text formats).`),
});

type JobExportOptions = z.infer<ReturnType<typeof jobExportOptionsSchema>>;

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
      `${api.tools.path}/${encodeURIComponent(jobId)}/export`,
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
    const recovery = api.tools === BATCH_TOOLS && api.batchFsAvailable
      ? `Read the existing results with ${fsCall(jobId)}. For a file, retry only ${api.tools.export} using jobId "${jobId}".`
      : `Retry with ${api.tools.export} using jobId "${jobId}".`;
    throw new UserError(`Job ${jobId} operations completed, but inline export failed: ${detail}. ${recovery}`);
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
        `Jobs API request timed out after ${timeoutMs}ms. Check ${api.tools.status} before retrying billable work. For large batches (>10 ops), pass async: true and poll with ${api.tools.status}(wait: true).`,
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
// Room kept free while fitting for the notice and rewritten pagination.
const FIT_RESERVE_BYTES = 2_000;
const TRUNCATION_MARKER = '\n\n[Truncated here to fit the 100 KB response limit.]';

interface BatchResultContext {
  jobId?: string;
  tag?: string;
  includeData?: boolean;
  /** The offset the status call asked for. With a tag it counts within that tag's ops. */
  offset?: number;
  /** The host exposes firecrawl_batch_fs for this batch. */
  fs?: boolean;
}

const BATCH_FS = 'firecrawl_batch_fs';
const BATCH_INDEX_COMMAND = 'head -n 10 batch/index.jsonl';

/** The op's folder in firecrawl_batch_fs. */
const fsOpDir = (index: number) => `batch/ops/${String(index).padStart(5, '0')}`;

/** Read the start of one result, or list the first few entries in the index. */
function fsCall(jobId: string | undefined, index?: unknown): string {
  const command = typeof index === 'number' ? `head -c 20000 ${fsOpDir(index)}/response.json` : BATCH_INDEX_COMMAND;
  return nextCall(BATCH_FS, { jobId, command });
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? 'null');
}

function formatKb(bytes: number): string {
  return `${Math.ceil(bytes / 1000)} KB`;
}

function nextCall(tool: string, args: Record<string, unknown>): string {
  return `${tool} ${JSON.stringify(args)}`;
}

function continueResult(jobId: string, tag: string | undefined, offset: number, resultOffset: number): string {
  return nextCall(BATCH_TOOLS.status, { jobId, tag, offset, resultOffset });
}

// Page the original content before fitting ops. Offsets index JS strings, so
// advance only at code point boundaries and measure the escaped JSON on the wire.
function resultSlice(value: unknown, jobId: string, tag: string | undefined, offset: number, start: number): ContentResult {
  const op = isPlainRecord(value) && Array.isArray(value.ops) ? value.ops[0] : undefined;
  if (!isPlainRecord(op) || op.data == null) {
    throw new UserError('No result at this offset. Check the op status, tag and offset before reading it.');
  }
  const markdown = isPlainRecord(op.data) && typeof op.data.markdown === 'string' ? op.data.markdown : undefined;
  const text = markdown ?? JSON.stringify(op.data);
  if (start > text.length || (start > 0 && /[\uDC00-\uDFFF]/.test(text.charAt(start)))) {
    throw new UserError('Invalid resultOffset. Use 0 or the nextOffset from the previous resultPage.');
  }
  let low = start;
  let high = Math.min(text.length, start + MAX_INLINE_BYTES);
  while (low < high) {
    const end = Math.ceil((low + high) / 2);
    if (jsonBytes(text.slice(start, end)) <= MAX_INLINE_BYTES - FIT_RESERVE_BYTES) low = end;
    else high = end - 1;
  }
  if (low < text.length && /[\uDC00-\uDFFF]/.test(text.charAt(low))) low--;
  const hasMore = low < text.length;
  const resultPage = {
    format: markdown === undefined ? 'json' : 'markdown',
    text: text.slice(start, low),
    offset: start,
    hasMore,
    nextOffset: hasMore ? low : null,
  };
  const page = {
    success: true,
    job: { id: jobId },
    ops: [{ id: op.id, index: op.index, op: op.op, status: op.status, resultPage }],
    notice: hasMore ? 'Continue this result with ' + continueResult(jobId, tag, offset, low) + '.' : undefined,
  };
  if (jsonBytes(page) > MAX_INLINE_BYTES) throw new UserError('Result page metadata exceeds the response limit.');
  return structuredCompact(page);
}

type JsonContainer = Record<string, unknown> | Array<unknown>;

/** A value inside a container: a key of an object or an index of an array. */
interface Slot {
  container: JsonContainer;
  key: string | number;
}

interface StringLeaf extends Slot {
  value: string;
}

function slotValue(slot: Slot): unknown {
  return Array.isArray(slot.container) ? slot.container[Number(slot.key)] : slot.container[String(slot.key)];
}

/** The longest string at or under any of the slots. */
function longestString(slots: ReadonlyArray<Slot>): StringLeaf | undefined {
  let longest: StringLeaf | undefined;
  const visit = (container: JsonContainer, key: string | number, value: unknown, depth: number): void => {
    if (typeof value === 'string') {
      if (!longest || value.length > longest.value.length) longest = { container, key, value };
    } else if (depth < 64 && Array.isArray(value)) {
      value.forEach((item, index) => visit(value, index, item, depth + 1));
    } else if (depth < 64 && isPlainRecord(value)) {
      for (const [entryKey, entry] of Object.entries(value)) visit(value, entryKey, entry, depth + 1);
    }
  };
  for (const slot of slots) visit(slot.container, slot.key, slotValue(slot), 0);
  return longest;
}

function replaceLeaf(leaf: StringLeaf, value: string): void {
  if (Array.isArray(leaf.container)) leaf.container[Number(leaf.key)] = value;
  else leaf.container[String(leaf.key)] = value;
}

/**
 * Shortens the longest strings in a copy of value until its JSON fits, or
 * returns undefined. Only strings at or under the slots that `cuttable` picks
 * in the copy are shortened; everything else is kept whole.
 */
function truncateToFit<T extends Record<string, unknown>>(
  value: T,
  maxBytes: number,
  cuttable: (copy: T) => ReadonlyArray<Slot>
): T | undefined {
  const copy = structuredClone(value);
  const slots = cuttable(copy);
  for (let attempt = 0; attempt < 32; attempt++) {
    const size = jsonBytes(copy);
    if (size <= maxBytes) return copy;
    const leaf = longestString(slots);
    if (!leaf || leaf.value.length <= 2 * TRUNCATION_MARKER.length) return undefined;
    // Escaping and multi-byte characters make a character cost more than a byte.
    const bytesPerChar = jsonBytes(leaf.value) / leaf.value.length;
    const cut = Math.ceil((size - maxBytes + jsonBytes(TRUNCATION_MARKER)) / bytesPerChar) + 8;
    let keep = Math.max(0, leaf.value.length - cut);
    const last = leaf.value.charCodeAt(keep - 1);
    if (keep > 0 && last >= 0xd8_00 && last <= 0xdb_ff) keep -= 1;
    replaceLeaf(leaf, leaf.value.slice(0, keep) + TRUNCATION_MARKER);
  }
  return jsonBytes(copy) <= maxBytes ? copy : undefined;
}

/** Index of the first item that no longer fits after the bytes already used. */
function fittingCount(items: ReadonlyArray<number>, used: number, budget: number): number {
  let total = used;
  for (const [index, bytes] of items.entries()) {
    total += bytes + (index > 0 ? 1 : 0);
    if (total > budget) return index;
  }
  return items.length;
}

/** Whether the ops were read with their results, so the next call should ask for them too. */
function includesData(result: Record<string, unknown>, context: BatchResultContext): boolean {
  return context.includeData === true || Array.isArray(result.data) ||
    (Array.isArray(result.ops) && result.ops.some(op => isPlainRecord(op) && op.data !== undefined));
}

/** The result of the first item: the op's data and the parallel datum, never the op's other fields. */
function resultSlots(first: { op: unknown; datum: unknown }): Array<Slot> {
  const slots: Array<Slot> = [{ container: first, key: 'datum' }];
  if (isPlainRecord(first.op)) slots.push({ container: first.op, key: 'data' });
  return slots;
}

/**
 * Keeps the longest prefix of ops (and of a parallel data array) that fits.
 * When even the first op is too large, its result is cut short, or left out
 * when cutting is not enough, so one oversized result is still readable. The
 * op's own fields are cut only when the op is too large even without its
 * result, and are marked separately. Pagination then describes what was
 * returned, so a cut page never claims to be the last one.
 */
function fitOps(result: Record<string, unknown>, context: BatchResultContext, jobId: string | undefined, notices: Array<string>): void {
  const ops = Array.isArray(result.ops) ? result.ops : undefined;
  const data = Array.isArray(result.data) ? result.data : undefined;
  const count = Math.max(ops?.length ?? 0, data?.length ?? 0);
  if (count === 0) return;
  const budget = MAX_INLINE_BYTES - FIT_RESERVE_BYTES;
  const emptied = { ...result, ...(ops ? { ops: [] } : {}), ...(data ? { data: [] } : {}) };
  const used = jsonBytes(emptied);
  const itemBytes = Array.from({ length: count }, (_, index) =>
    (ops ? jsonBytes(ops[index]) : 0) + (data ? jsonBytes(data[index]) : 0) + (ops && data ? 1 : 0)
  );
  let kept = fittingCount(itemBytes, used, budget);
  const withData = includesData(result, context);
  // marked: an op carries the data and field markers. A result without an op has nowhere to put them.
  let truncatedOp: { id: unknown; bytes: number; how: 'cut' | 'omitted' | 'fields'; marked: boolean } | undefined;

  if (kept === 0) {
    const first = { op: ops?.[0], datum: data?.[0] };
    const firstOp = isPlainRecord(first.op) ? first.op : undefined;
    const resultBytes = (firstOp?.data !== undefined ? jsonBytes(firstOp.data) : 0) +
      (data ? jsonBytes(first.datum) : 0);
    const room = budget - used;
    const withoutData: Record<string, unknown> | undefined = firstOp && { ...firstOp, data: undefined };
    // The first item does not fit, so a copy that fits had result strings cut.
    const shortened = truncateToFit(first, room, resultSlots);
    if (shortened) {
      kept = 1;
      const shortenedOp = isPlainRecord(shortened.op) ? shortened.op : undefined;
      truncatedOp = { id: firstOp?.id, bytes: resultBytes, how: 'cut', marked: shortenedOp !== undefined };
      if (ops) {
        result.ops = [shortenedOp ? { ...shortenedOp, dataTruncated: true, dataBytes: resultBytes } : shortened.op];
      }
      if (data) result.data = [shortened.datum];
    } else if (withoutData && jsonBytes(withoutData) <= room) {
      kept = 1;
      truncatedOp = { id: withoutData.id, bytes: resultBytes, how: 'omitted', marked: true };
      result.ops = [{ ...withoutData, dataOmitted: true, dataBytes: resultBytes }];
      if (data) result.data = [];
    } else if (withoutData) {
      const fields = truncateToFit({ op: withoutData }, room, copy => [{ container: copy, key: 'op' }]);
      if (fields) {
        kept = 1;
        truncatedOp = { id: withoutData.id, bytes: resultBytes, how: 'fields', marked: true };
        result.ops = [
          resultBytes > 0
            ? { ...fields.op, fieldsTruncated: true, dataOmitted: true, dataBytes: resultBytes }
            : { ...fields.op, fieldsTruncated: true },
        ];
        if (data) result.data = [];
      }
    }
  }
  if (!truncatedOp) {
    if (ops) result.ops = ops.slice(0, kept);
    if (data) result.data = data.slice(0, kept);
  }

  const cut = kept < count;
  const pagination = isPlainRecord(result.pagination) ? result.pagination : undefined;
  if (pagination && typeof pagination.offset === 'number') {
    result.pagination = {
      ...pagination,
      limit: kept,
      hasMore: cut || pagination.hasMore === true,
      nextOffset: cut ? pagination.offset + kept : (pagination.nextOffset ?? null),
    };
    if (cut) {
      notices.push(
        `Returned ${kept} of ${count} ops to stay under the 100 KB response limit. Next page: ` +
          nextCall(BATCH_TOOLS.status, {
            jobId,
            ...(context.tag ? { tag: context.tag } : {}),
            ...(withData ? { includeData: true } : {}),
            offset: pagination.offset + kept,
            limit: Math.max(1, kept),
          }) + '.' +
          (context.fs && jobId !== undefined ? ` To inspect the batch in place, start with ${fsCall(jobId)}.` : '')
      );
    }
  } else if (cut) {
    const next = ops?.[kept];
    // An op's index is its place among all ops, so it is the next offset only without a tag filter.
    const offset = !context.tag && isPlainRecord(next) && typeof next.index === 'number'
      ? next.index
      : (context.offset ?? 0) + kept;
    notices.push(
      `Returned ${kept} of ${count} ops to stay under the 100 KB response limit. Read the rest with ` +
        nextCall(BATCH_TOOLS.status, {
          jobId,
          ...(context.tag ? { tag: context.tag } : {}),
          ...(withData ? { includeData: true } : {}),
          offset,
          limit: Math.max(1, kept),
        }) + '.' +
        (context.fs && jobId !== undefined ? ` To inspect the batch in place, start with ${fsCall(jobId)}.` : '')
    );
  }
  if (truncatedOp) {
    const { id, bytes, how, marked } = truncatedOp;
    const opName = typeof id === 'string' ? `Op ${id}` : 'The first op';
    // The op matched the status call's tag, so an export with that tag still holds it.
    const tagged = context.tag ? { tag: context.tag } : {};
    const firstOp = isPlainRecord(ops?.[0]) ? ops[0] : undefined;
    // Op pagination can be exhausted even when a single page still has more text.
    // A flattened JSON result starts at zero because its shortened object is not a prefix.
    const shown = Array.isArray(result.ops) ? result.ops[0] : undefined;
    if (context.includeData && jobId && firstOp?.data != null && isPlainRecord(shown)) {
      const original = isPlainRecord(firstOp.data) ? firstOp.data.markdown : undefined;
      const preview = isPlainRecord(shown.data) ? shown.data.markdown : undefined;
      const markdown = typeof original === 'string';
      const offset = context.offset ?? 0;
      const nextOffset = markdown && typeof preview === 'string' && preview.endsWith(TRUNCATION_MARKER) && preview !== original
        ? preview.length - TRUNCATION_MARKER.length : 0;
      shown.resultPage = { format: markdown ? 'markdown' : 'json', hasMore: true, nextOffset };
      notices.push(
        (nextOffset ? 'Continue this result with ' : 'Read this result in chunks with ') +
        continueResult(jobId, context.tag, offset, nextOffset) + '. pagination.hasMore only counts ops.'
      );
    }
    const document = firstOp?.op === 'scrape' || firstOp?.op === 'pipe';
    const index = firstOp?.index;
    const readInPlace = context.fs && jobId !== undefined
      ? `Read the result in place with ${fsCall(jobId, index)}.` +
        (document && typeof index === 'number' ? ` For page text, read ${fsOpDir(index)}/document.md.` : '')
      : undefined;
    const fullResult = readInPlace ?? (
      'For the full result, call ' +
      nextCall(BATCH_TOOLS.export, { jobId, ...tagged, format: 'markdown', inline: false }) +
      ' and download it from export.downloadUrl.'
    );
    if (!marked) {
      notices.push(
        `The first result is ${formatKb(bytes)}, over the 100 KB response limit, so it was cut short at a visible marker. ${fullResult}`
      );
    } else if (how === 'fields') {
      // Exports hold only completed ops by default, and an op with a huge error has failed.
      const fullOp = readInPlace ?? (
        'For the full op, call ' +
        nextCall(BATCH_TOOLS.export, { jobId, ...tagged, format: 'markdown', status: 'all', inline: false }) +
        ' and download it from export.downloadUrl.'
      );
      notices.push(
        bytes > 0
          ? `${opName} is over the 100 KB response limit even without its ${formatKb(bytes)} result, so the result was ` +
              `left out (dataOmitted) and the op's longest fields were cut short (fieldsTruncated). ${fullOp}`
          : `${opName} is over the 100 KB response limit, so its longest fields were cut short (fieldsTruncated). ${fullOp}`
      );
    } else {
      notices.push(
        `${opName} has a ${formatKb(bytes)} result, over the 100 KB response limit, so ` +
          (how === 'omitted' ? 'it was left out (dataOmitted). ' : 'it was cut short (dataTruncated; dataBytes is the full size). ') +
          fullResult
      );
    }
  }
}

/** Keeps the batches of a list that fit. A list has no offset, only limit. */
function fitJobList(result: Record<string, unknown>, notices: Array<string>): void {
  if (!Array.isArray(result.jobs)) return;
  const jobs = result.jobs;
  const budget = MAX_INLINE_BYTES - FIT_RESERVE_BYTES;
  const kept = fittingCount(jobs.map(job => jsonBytes(job)), jsonBytes({ ...result, jobs: [] }), budget);
  if (kept >= jobs.length) return;
  result.jobs = jobs.slice(0, kept);
  notices.push(
    `Returned ${kept} of ${jobs.length} batches to stay under the 100 KB response limit. Ask for fewer with ` +
      nextCall(BATCH_TOOLS.status, { limit: Math.max(1, kept) }) + '.'
  );
}

/** Whether a result shows at least one op or result. */
function showsOps(result: Record<string, unknown>): boolean {
  return (Array.isArray(result.ops) && result.ops.length > 0) || (Array.isArray(result.data) && result.data.length > 0);
}

/** Cuts ops, then listed batches, until the result fits, and records what was cut in its notice. */
function fitParts(
  result: Record<string, unknown>,
  context: BatchResultContext,
  jobId: string | undefined,
  notices: Array<string>
): Record<string, unknown> {
  const fits = () => jsonBytes(result) <= MAX_INLINE_BYTES - FIT_RESERVE_BYTES;
  if (!fits()) fitOps(result, context, jobId, notices);
  if (!fits()) fitJobList(result, notices);
  if (notices.length > 0) result.notice = notices.join(' ');
  return result;
}

/** Keeps the warnings that fit after the bytes already used, and says how many were left out. */
function fitWarnings(warnings: unknown, used: number): unknown {
  if (!Array.isArray(warnings)) return warnings;
  const kept = fittingCount(warnings.map(warning => jsonBytes(warning)), used, MAX_INLINE_BYTES - FIT_RESERVE_BYTES);
  if (kept >= warnings.length) return warnings;
  const left = warnings.length - kept;
  return [
    ...warnings.slice(0, kept),
    `${left} more ${left === 1 ? 'warning was' : 'warnings were'} left out to stay under the 100 KB response limit.`,
  ];
}

/**
 * Says in words when completed scrapes got the site's error page, so an agent
 * does not read a 404 page as the content. Pages fetched again with maxAge 0
 * are fetched fresh, so the codes that often clear up get a retry hint.
 */
function httpErrorNotice(result: Record<string, unknown>): string | undefined {
  const job = isPlainRecord(result.job) ? result.job : undefined;
  const counts = isPlainRecord(job?.counts) ? job.counts : undefined;
  const total = typeof counts?.httpErrors === 'number' ? counts.httpErrors : 0;
  if (total <= 0) return undefined;
  const byStatus = new Map<number, number>();
  let shown = 0;
  let withoutCode = 0;
  if (Array.isArray(result.ops)) {
    for (const op of result.ops) {
      if (!isPlainRecord(op) || op.httpError !== true) continue;
      shown += 1;
      if (typeof op.statusCode === 'number') {
        byStatus.set(op.statusCode, (byStatus.get(op.statusCode) ?? 0) + 1);
      } else {
        withoutCode += 1;
      }
    }
  }
  const codes = [...byStatus.entries()]
    .sort(([a], [b]) => a - b)
    .map(([code, count]) => (count > 1 ? `${code} x${count}` : String(code)));
  // Older API builds flag error ops without their status code.
  if (codes.length > 0 && withoutCode > 0) codes.push(`${withoutCode} without a code`);
  const breakdown =
    codes.length === 0 ? '' : ` (${codes.join(', ')}${shown < total ? ' among the ops shown' : ''})`;
  const pages = total === 1 ? '1 completed page' : `${total} completed pages`;
  return (
    `${pages} answered an HTTP error${breakdown}, so the result is the site's error page, not its content; ` +
    'those ops are marked httpError: true. 404 and 410 mean the page does not exist, and 401 or 403 that the site refused access. ' +
    '429 and 5xx pages often load on a retry: run those ops again in this batch with maxAge: 0 to fetch them fresh.'
  );
}

function batchResult(value: unknown, context: BatchResultContext = {}): ContentResult {
  if (!isPlainRecord(value)) return structuredCompact(value);
  const result = { ...value };
  // Older backends may ignore includeExports=false. Never spend the data
  // budget on a list of previously signed download URLs.
  if (context.includeData) delete result.exports;
  // Some backends return receipts plus a separate result array. Only drop
  // that array when every result is also present on the corresponding op.
  if (
    Array.isArray(result.data) &&
    Array.isArray(result.ops) &&
    isDeepStrictEqual(result.data, result.ops.map(op => isPlainRecord(op) ? op.data : undefined))
  ) {
    delete result.data;
  }
  const httpNotice = httpErrorNotice(result);
  if (httpNotice !== undefined) {
    result.notice = typeof result.notice === 'string' ? `${result.notice} ${httpNotice}` : httpNotice;
  }
  const job = isPlainRecord(result.job) ? result.job : undefined;
  const jobId = typeof job?.id === 'string' ? job.id : context.jobId;
  const readHint = context.fs && jobId
    ? `Read results with ${fsCall(jobId)}, then open selected files or search across them with grep. No download required.`
    : undefined;
  // A compact receipt or a download link alone leaves the agent without the data.
  const linkOnly = isPlainRecord(result.export) && result.export.content == null;
  const completedReceipt = !result.export && job?.status === 'completed' &&
    (result.dataOmitted === true || !includesData(result, context));
  if (readHint && (linkOnly || completedReceipt)) {
    // The API suggests REST calls. Use the same MCP notice in text and structuredContent.
    if (result.dataOmitted === true) delete result.nextAction;
    result.notice = typeof result.notice === 'string' ? `${result.notice} ${readHint}` : readHint;
  }
  if (jsonBytes(result) <= MAX_INLINE_BYTES) return structuredCompact(result);

  const notices: Array<string> = typeof result.notice === 'string' ? [result.notice] : [];
  if (isPlainRecord(result.export) && result.export.content !== undefined) {
    result.export = { ...result.export, content: undefined };
    notices.push(
      'The export content is over the 100 KB response limit, so it was left out. ' +
        (readHint ?? 'Download it from export.downloadUrl, or narrow the export with tag, status or columns.')
    );
  }
  // Hundreds of warnings would crowd out the ops, so keep at most half the space for them.
  if (Array.isArray(result.warnings)) {
    result.warnings = fitWarnings(result.warnings, (MAX_INLINE_BYTES - FIT_RESERVE_BYTES) / 2);
  }
  const fitted = fitParts({ ...result }, context, jobId, [...notices]);
  if (jsonBytes(fitted) <= MAX_INLINE_BYTES) return structuredCompact(fitted);

  // Labels, per-tag counts or the export list can leave no room for ops, so
  // keep only the batch's core fields and fit the ops again.
  const artifact = isPlainRecord(result.export) ? result.export : undefined;
  const core = fitParts(
    {
      success: result.success,
      job: job && { id: job.id, status: job.status, counts: job.counts, pricing: job.pricing },
      export: artifact && { id: artifact.id, downloadPath: artifact.downloadPath, downloadUrl: artifact.downloadUrl },
      cancelledOps: result.cancelledOps,
      warnings: result.warnings,
      ops: result.ops,
      data: result.data,
      pagination: result.pagination,
    },
    context,
    jobId,
    [...notices, "The batch details are over the 100 KB response limit, so only the batch's id, status, counts and pricing are shown."]
  );
  const fits = (candidate: Record<string, unknown>) => jsonBytes(candidate) <= MAX_INLINE_BYTES;
  if (fits(core) && (showsOps(core) || !showsOps(result))) return structuredCompact(core);

  // A core field such as counts can crowd out every op, so fit the ops beside the batch ID alone.
  const idOnly = fitParts(
    {
      success: result.success,
      job: job && { id: job.id },
      warnings: result.warnings,
      ops: result.ops,
      data: result.data,
      pagination: result.pagination,
    },
    context,
    jobId,
    [...notices, 'The batch details are over the 100 KB response limit, so only the batch ID is shown.']
  );
  if (fits(idOnly) && showsOps(idOnly)) return structuredCompact(idOnly);
  if (fits(core)) return structuredCompact(core);

  // Not even one op fits beside the batch ID.
  const pagination = isPlainRecord(result.pagination) ? result.pagination : undefined;
  const firstOp = Array.isArray(result.ops) && isPlainRecord(result.ops[0]) ? result.ops[0] : undefined;
  const offset = typeof pagination?.offset === 'number'
    ? pagination.offset
    : typeof firstOp?.index === 'number' ? firstOp.index : 0;
  const minimal = {
    success: result.success,
    job: job && { id: job.id },
    notice:
      'This response is over the 100 KB response limit even without its ops, so it was cut down to the batch ID' +
      (Array.isArray(result.warnings) ? ' and warnings.' : '.') +
      (jobId === undefined
        ? ''
        : ' Read ops with ' + nextCall(BATCH_TOOLS.status, {
          jobId,
          ...(context.tag ? { tag: context.tag } : {}),
          ...(includesData(result, context) ? { includeData: true } : {}),
          offset,
          limit: 10,
        }) + '.') +
      // An agent should still learn that pages it cannot see here hold error pages.
      (httpNotice === undefined ? '' : ' ' + httpNotice),
  };
  return structuredCompact({ ...minimal, warnings: fitWarnings(result.warnings, jsonBytes(minimal)) });
}

export function registerJobRunTools(
  server: Pick<McpRuntime<SessionData>, 'addTool'>,
  api: JobRunsApiConfig
): void {
  const { tools } = api;
  const canList = (session?: SessionData) => api.hasCredential(session);
  const isBatch = tools === BATCH_TOOLS;
  const readGuidance = isBatch && api.batchFsAvailable
    ? ` Read results with ${BATCH_FS} using jobId and command "${BATCH_INDEX_COMMAND}", then open selected files. Export only when the user needs a file.`
    : '';
  const noun = isBatch ? 'batch' : 'job';
  const inlineLimit = isBatch ? 'the 100 KB response limit' : '2 MB';
  const exportOptionsSchema = jobExportOptionsSchema(inlineLimit);
  const resultForClient = (data: unknown, context: BatchResultContext = {}): ContentResult =>
    isBatch ? batchResult(data, { ...context, fs: api.batchFsAvailable === true }) : structuredText(data);
  const opSchema = isBatch ? batchJobOpSchema : jobOpSchema;

  function opsTimeoutMs(opCount: number, asyncMode: boolean | undefined): number | undefined {
    // Jobs-only embedders historically let synchronous operations finish without a client deadline.
    if (!isBatch && opCount > 0 && asyncMode !== true) return undefined;
    return DEFAULT_REQUEST_TIMEOUT_MS;
  }

  // Keep cached callers working without advertising two creation tools.
  // aliasExecute replaces the tool's execute for its Jobs alias, so the alias keeps Jobs defaults.
  function register(
    action: Exclude<keyof typeof JOB_TOOLS, 'path'>,
    tool: Omit<Tool<SessionData>, 'name'>,
    aliasExecute?: Tool<SessionData>['execute']
  ): void {
    if (isBatch && tool.outputSchema instanceof z.ZodObject) {
      tool = { ...tool, outputSchema: withBatchNotice(tool.outputSchema, action === 'create' || action === 'run') };
    }
    // Keep Jobs callable for clients whose tool lists are still under review.
    const replacement = BATCH_TOOLS[action];
    if (!isBatch && api.batchToolAvailable?.(replacement)) {
      const ids = action === 'create'
        ? 'The returned job.id works with both Jobs and Batch tools.'
        : 'Reuse the same jobId.';
      const results = action === 'status' ? ' Set includeData to true for Batch results.' : '';
      tool = {
        ...tool,
        description: `Deprecated. Use ${replacement} when available. ${ids}${results} ${tool.description}`,
      };
    }
    // Clients that defer MCP tools behind a tool search, such as Claude Code, list
    // firecrawl_batch_create in full from the first turn, so the hints that name it
    // can be followed without a search. The rest stay deferred: status, export and cancel need an
    // existing job.id, and run can also start a job (jobId "new"), but one entry point is enough.
    const alwaysLoad = isBatch && action === 'create' ? { _meta: { 'anthropic/alwaysLoad': true } } : {};
    server.addTool({ ...tool, ...alwaysLoad, name: tools[action] });
    if (!isBatch || !api.legacyAliases) return;
    const create = action === 'create';
    const run = action === 'run';
    let parameters = tool.parameters;
    if (parameters instanceof z.ZodObject) {
      if (run) {
        parameters = parameters.extend({
          jobId: z.string().regex(api.jobIdPattern, 'Use firecrawl_batch_create for new batches.').describe('Existing job_... handle.'),
        });
      } else if (action === 'status') {
        parameters = parameters.omit({ resultOffset: true }).extend({ includeData: jobsIncludeData, limit: jobsStatusLimit });
      }
    }
    const notice = `Deprecated. Use ${tools[action]} when available. Existing job IDs still work.`;
    server.addTool({
      ...tool,
      name: JOB_TOOLS[action],
      // The Batch-only conditional limit must not change the Jobs alias schema.
      transformInputSchema: undefined,
      canList: session => !create && canList(session),
      parameters,
      description: run ? notice + ' Append operations to an existing job_... handle only.' : notice + ' ' + tool.description,
      execute: async (args, context) => {
        const result = await (aliasExecute ? aliasExecute(args, context) : tool.execute(args, context)) as ContentResult;
        return { ...result, content: [...result.content, { type: 'text', text: notice }] };
      },
    });
  }

  register('create', {
    annotations: {
      title: `Create a Firecrawl ${noun}`,
      readOnlyHint: false,
      idempotentHint: false,
      openWorldHint: true,
      destructiveHint: false,
    },
    canList,
    description: isBatch
      ? 'Run up to 500 independent searches, scrapes, search-to-scrape pipes, or Alexandria calls as one batch. Prefer for 3+ operations. Returns job.id for status, export, or cancellation. Omit ops to create an empty batch. Operations can spend credits.' + readGuidance
      : 'Create a Firecrawl job and return its opaque job_... handle. Grouping calls in one job enables free in-job deduplication, progressive volume discounts, fast non-blocking enqueue (async: true), shared multi-agent status/wait handoff, and multi-format export. Omit ops to mint an empty job handle upfront, or pass an initial ops array to execute immediately.',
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
        .array(opSchema)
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
          `When initial ops are provided, set true for immediate non-blocking enqueue (202); read results later with ${tools.status}(wait: true). Recommended for batches > 10 ops; automatically enabled when omitted on batches > 20 ops without inline export.`
        ),
      concurrency: z
        .number()
        .int()
        .min(1)
        .max(500)
        .optional()
        .describe(`Maximum parallel workers for initial ops (defaults to your plan concurrency limit, capped at your team limit, max 500). For large batches (>10 ops) on lower-concurrency plans, set async: true and poll with ${tools.status}(wait: true).`),
      export: exportOptionsSchema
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
          `export cannot be combined with async: true; wait for completion with ${tools.status}(wait: true) and call ${tools.export}.`
        );
      }
      if (exportOptions && (!ops || ops.length === 0)) {
        throw new UserError(
          `export requires initial ops on ${tools.create}.`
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
      // The API folds a scrape op's scrapeOptions into the op and warns when
      // the two disagree, so ops go as the agent wrote them.
      if (ops !== undefined) body.ops = ops;
      if (effectiveAsync !== undefined) body.async = effectiveAsync;
      if (concurrency !== undefined) body.concurrency = concurrency;
      const data = await jobsRequest(api, session, origin, api.tools.path, {
        method: 'POST',
        body,
        timeoutMs: opsTimeoutMs(ops?.length ?? 0, effectiveAsync),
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
            return resultForClient({ ...data, export: exportArtifact });
          }
        }
      }
      return resultForClient(data);
    },
  });

  // Both API ID patterns are anchored. Also accept the exact sentinel "new".
  const runIdPattern = new RegExp(`^new$|${api.jobIdPattern.source}`, api.jobIdPattern.flags);
  const runIdSource = isBatch && api.batchToolAvailable?.(tools.create) === false ? 'a previous run' : tools.create;
  const runIdError = `jobId must be an opaque job_... handle returned by ${runIdSource}, or "new" to create a new job and run ops in one call (never an invented name or slug).`;
  const runId = z.string().min(1);
  // Publish the pattern for Batch while keeping the existing Jobs schema stable.
  const runJobId = isBatch
    ? runId.regex(runIdPattern, runIdError)
    : runId.refine(value => value === 'new' || api.jobIdPattern.test(value), runIdError);

  register('run', {
    annotations: {
      title: `Run Firecrawl ${noun} operations`,
      readOnlyHint: false,
      idempotentHint: false,
      openWorldHint: true,
      destructiveHint: false,
    },
    canList,
    description:
      `Run or enqueue a batch of search, scrape, pipe (search -> parallel scrape), and Alexandria operations inside a Firecrawl ${noun}. Pass an opaque job_... handle from ${runIdSource}, or pass jobId: "new" to mint a new job and run ops in one call (never an invented name or slug). Supports free in-job deduplication, progressive volume discounts, non-blocking async execution, and optional inline export (defaults to markdown) after synchronous ops finish.` + readGuidance,
    outputSchema: jobRunOutputSchema,
    parameters: z.object({
      jobId: runJobId.describe(
        `Opaque job_... handle returned by ${runIdSource}, or "new" to create a new job and run ops in one call. Never pass an invented name or slug.`
      ),
      ops: z
        .array(opSchema)
        .min(1)
        .max(500)
        .describe(
          'One or more operations to run in parallel inside the job (search, scrape, pipe, or alexandria).'
        ),
      async: z
        .boolean()
        .optional()
        .describe(
          `Set true for immediate non-blocking enqueue (202); read results later with ${tools.status}(wait: true). Recommended for batches > 10 ops; automatically enabled when omitted on batches > 20 ops without inline export.`
        ),
      concurrency: z
        .number()
        .int()
        .min(1)
        .max(500)
        .optional()
        .describe(`Maximum parallel workers for this batch (defaults to your plan concurrency limit, capped at your team limit, max 500). For large batches (>10 ops) on lower-concurrency plans, set async: true and poll with ${tools.status}(wait: true).`),
      export: exportOptionsSchema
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
          `export cannot be combined with async: true; wait for completion with ${tools.status}(wait: true) and call ${tools.export}.`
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
        `${api.tools.path}/${encodeURIComponent(jobId)}/ops`,
        {
          method: 'POST',
          body,
          timeoutMs: opsTimeoutMs(ops.length, effectiveAsync),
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
          return resultForClient({ ...data, export: exportArtifact }, { jobId: resolvedJobId });
        }
      }
      return resultForClient(data, { jobId });
    },
  });

  register('status', {
    annotations: {
      title: `Check Firecrawl ${noun} status`,
      readOnlyHint: true,
      openWorldHint: false,
      destructiveHint: false,
    },
    canList,
    description:
      `Inspect a Firecrawl ${noun} by jobId (counts, per-tag progress, completion ETA and concurrency estimate, savings, paginated results, and exports), wait for in-flight async work across agents (wait: true), or list recent jobs (omit jobId).` + readGuidance,
    outputSchema: jobStatusOutputSchema,
    // A page of jobs is smaller than a page of operations on one job.
    transformInputSchema: isBatch
      ? schema => ({
          ...schema,
          if: { required: ['jobId'] },
          else: { properties: { limit: { maximum: MAX_LIST_LIMIT } } },
        })
      : undefined,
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
      includeData: isBatch ? batchIncludeData : jobsIncludeData,
      ...(isBatch ? {
        resultOffset: z.number().int().min(0).optional().describe(
          'Read one op at offset (within tag) in chunks. Use 0 to start or ops[0].resultPage.nextOffset to continue. Returns markdown when available, otherwise JSON text. Implies includeData and limit 1.'
        ),
      } : {}),
      offset: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe('Starting op offset for paginating ops on a single job (default 0).'),
      limit: isBatch ? batchStatusLimit : jobsStatusLimit,
    }),
    execute: statusExecute(isBatch ? DEFAULT_BATCH_STATUS_LIMIT : undefined),
  }, statusExecute(undefined));

  /** Reads one job or lists jobs. Ops pages hold defaultLimit ops unless limit is set, or the API's default without one. */
  function statusExecute(defaultLimit: number | undefined): Tool<SessionData>['execute'] {
    return async (args, { session, client: mcpClient }): Promise<ContentResult> => {
      const origin = requestOrigin(mcpClient, session);
      const {
        jobId,
        wait,
        timeoutMs,
        tag,
        includeData: requestedData,
        offset,
        limit,
      } = args;
      const resultOffset = isBatch ? args.resultOffset : undefined;
      const includeData = resultOffset === undefined ? requestedData : true;
      if (resultOffset !== undefined && !jobId) throw new UserError('resultOffset requires a jobId.');

      if (!jobId) {
        if (limit !== undefined && limit > MAX_LIST_LIMIT) {
          throw new UserError(`limit must be at most ${MAX_LIST_LIMIT} when listing recent jobs without a jobId.`);
        }
        const data = await jobsRequest(api, session, origin, api.tools.path, {
          method: 'GET',
          query: { limit },
          timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
        });
        return resultForClient(data);
      }

      const clampedTimeoutMs =
        timeoutMs !== undefined
          ? Math.min(Math.max(MIN_WAIT_TIMEOUT_MS, timeoutMs), MAX_WAIT_TIMEOUT_MS)
          : undefined;
      const encodedId = encodeURIComponent(jobId);
      const data = await jobsRequest(api, session, origin, `${api.tools.path}/${encodedId}`, {
        method: 'GET',
        query: {
          wait,
          timeoutMs: clampedTimeoutMs,
          tag,
          includeData,
          includeExports: isBatch && includeData ? false : undefined,
          offset,
          // Without data the API's own default is 1000 ops, far over the inline limit.
          limit: resultOffset !== undefined ? 1 : limit ?? defaultLimit,
        },
        timeoutMs: wait ? (clampedTimeoutMs ?? 15_000) + 15_000 : DEFAULT_REQUEST_TIMEOUT_MS,
      });
      if (resultOffset !== undefined) return resultSlice(data, jobId, tag, offset ?? 0, resultOffset);
      return resultForClient(data, { jobId, tag, includeData, offset });
    };
  }

  register('export', {
    annotations: {
      title: `Export Firecrawl ${noun} results`,
      readOnlyHint: false,
      idempotentHint: false,
      openWorldHint: false,
      destructiveHint: false,
    },
    canList,
    description:
      `Export results from a Firecrawl ${noun} as markdown (default), json, jsonl, csv, tsv, xlsx, or zip. Returns export metadata, rowCount, downloadPath, optional signed downloadUrl, and optional inline content for text formats up to ${inlineLimit}.` + readGuidance,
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
      inline: isBatch
        ? exportOptionsSchema.shape.inline
        : z.boolean().optional().describe('Return raw text content inline for text formats (json, jsonl, csv, tsv, markdown).'),
    }),
    execute: async (args, { session, client: mcpClient }): Promise<ContentResult> => {
      const origin = requestOrigin(mcpClient, session);
      const { jobId, format, tag, status, columns, inline } = args;
      const data = await jobsRequest(
        api,
        session,
        origin,
        `${api.tools.path}/${encodeURIComponent(jobId)}/export`,
        {
          method: 'POST',
          body: { format, tag, status, columns, inline },
          timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
        }
      );
      return resultForClient(data, { jobId });
    },
  });

  register('cancel', {
    annotations: {
      title: `Cancel a Firecrawl ${noun}`,
      readOnlyHint: false,
      idempotentHint: true,
      openWorldHint: false,
      destructiveHint: true,
    },
    canList,
    description:
      `Stop a Firecrawl ${noun}: cancel every queued operation so no further credits are spent on them. Operations already running finish and completed results stay available. Use when a ${noun} was started by mistake or is no longer needed.`,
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
        `${api.tools.path}/${encodeURIComponent(args.jobId)}/cancel`,
        { method: 'POST', timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS }
      );
      return resultForClient(data, { jobId: args.jobId });
    },
  });
}
