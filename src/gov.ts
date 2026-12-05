/**
 * Firecrawl Government Index search tool.
 *
 * Thin MCP wrapper over the `/v2/search/gov` endpoint, called
 * through the SDK's HTTP layer (auth + retries) via `client.http.get(...)`.
 */

import { z } from 'zod';
import { type ContentResult, type McpRuntime } from './mcp/runtime.js';
import { CoreHttpError } from './core-http-error';
import { originHeaders, requestOrigin } from './origin';
import { relayBadRequest } from './tool-helpers';
import { govSearchOutputSchema, withStructured } from './tool-output';

interface SessionData {
  firecrawlApiKey?: string;
  /** The User-Agent the session was authenticated with (see src/origin.ts). */
  clientUserAgent?: string;
  [key: string]: unknown;
}

type ClientLike = {
  http: {
    get: <T = unknown>(
      endpoint: string,
      headers?: Record<string, string>
    ) => Promise<{ data: T; status: number }>;
  };
};

type GetClient = (session?: SessionData) => unknown;

const BASE = '/v2/search/gov';

const COURT_TYPES = [
  'federal-supreme',
  'federal-appellate',
  'federal-district',
  'federal-bankruptcy',
  'federal-special',
  'military',
  'state-supreme',
  'state-appellate',
  'state-trial',
  'state-special',
  'state-attorney-general',
] as const;

const govSearchParameters = z.strictObject({
  query: z
    .string()
    .min(1)
    .describe(
      'Natural-language legal or regulatory question or search phrase, including the jurisdiction, agency, or citation when relevant.'
    ),
  k: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe('Number of ranked results to return (default 10).'),
  jurisdiction: z
    .string()
    .trim()
    .toLowerCase()
    .regex(
      /^us(-[a-z]{2})?$/,
      'jurisdiction must be "us" for federal, or "us-" plus a two-letter state or territory code, such as "us-ca" or "us-dc"'
    )
    .optional()
    .describe(
      'Keep only pages of one jurisdiction: "us" for federal, or "us-" plus a two-letter state or territory code, such as "us-ca" or "us-dc".'
    ),
  court: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      'Keep only pages labeled for one court, by CourtListener court id, such as "scotus", "ca9" or "nysd".'
    ),
  courtType: z
    .enum(COURT_TYPES)
    .optional()
    .describe(
      `Keep only pages from one type of court: ${COURT_TYPES.join(', ')}.`
    ),
  cites: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      'Keep only pages that cite one law or case, as a printed citation such as "42 U.S.C. § 1983" or "5 U.S. 137", or a citation id such as "us:usc:42:1983".'
    ),
  domain: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('Keep only pages from one site, such as "irs.gov".'),
});

interface GovHit {
  url?: string;
  title?: string;
  description?: string;
  position?: number;
}

/** A `gov` result: a hit plus the index's labels, each absent when unknown. */
interface LabeledGovHit extends GovHit {
  jurisdiction?: string;
  court?: string;
  courtType?: string;
  cites?: string[];
  citedAs?: string[];
  lang?: string;
  updatedAt?: number;
}

type RefusalResponse = {
  status?: number;
  data?: { error?: unknown; code?: unknown } | string;
  headers?: Record<string, unknown> & { get?: (name: string) => unknown };
};

/** The seconds a Retry-After header asks for, given as seconds or as an HTTP date. */
function retryAfterHeader(
  headers: RefusalResponse['headers']
): number | undefined {
  const raw = headers?.get?.('retry-after') ?? headers?.['retry-after'];
  const value =
    typeof raw === 'string'
      ? raw.trim()
      : typeof raw === 'number'
        ? String(raw)
        : '';
  if (/^\d+$/.test(value)) return Number(value) > 0 ? Number(value) : undefined;
  const at = Date.parse(value);
  return Number.isNaN(at)
    ? undefined
    : Math.max(1, Math.ceil((at - Date.now()) / 1000));
}

/**
 * Relays an API refusal other than a 400 or 401 with the API's own message and
 * code, the wait a Retry-After header asks for, and what the agent should do
 * next. A 400 keeps relayBadRequest's text; a 401 and an error without an HTTP
 * answer are rethrown unchanged.
 */
function relayRefusal(error: unknown): never {
  const response = (error as { response?: RefusalResponse } | undefined)
    ?.response;
  const status = response?.status;
  if (
    typeof status !== 'number' ||
    status < 400 ||
    status === 400 ||
    status === 401
  ) {
    relayBadRequest(error);
  }
  const data =
    typeof response?.data === 'object' && response.data !== null
      ? response.data
      : {};
  const apiMessage =
    typeof data.error === 'string' && data.error.trim()
      ? data.error.trim()
      : undefined;
  const code = typeof data.code === 'string' ? data.code : undefined;
  const retryAfter = retryAfterHeader(response?.headers);
  const parts = [
    apiMessage ??
      (status === 504
        ? 'The Government Index search timed out upstream: the API waits about 15 seconds for it.'
        : 'The Firecrawl API could not complete this Government Index search.'),
    `(HTTP ${status}${code ? `, ${code}` : ''})`,
  ];
  if (retryAfter !== undefined)
    parts.push(`Retry after ${retryAfter} seconds.`);
  if (status === 429) {
    parts.push(
      retryAfter !== undefined
        ? 'Do not call firecrawl_gov_search again before then: calls in the meantime are refused the same way.'
        : 'Do not keep calling firecrawl_gov_search: calls are refused the same way until the limit resets.',
      'Continue with other sources, or tell the user the limit was reached.'
    );
  } else if (status === 504) {
    parts.push(
      'One later retry of the same search is reasonable; if it times out again, continue with other sources.'
    );
  }
  throw new CoreHttpError(parts.join(' '), status, code);
}

/** Whether the API refused `sources` as an unknown parameter, as an API released before it does. */
function refusesSources(error: unknown): boolean {
  const response = (
    error as
      | { response?: { status?: number; data?: { details?: unknown } } }
      | undefined
  )?.response;
  const details = response?.data?.details;
  return (
    response?.status === 400 &&
    Array.isArray(details) &&
    details.some(
      (detail: { code?: unknown; keys?: unknown }) =>
        detail?.code === 'unrecognized_keys' &&
        Array.isArray(detail.keys) &&
        detail.keys.includes('sources')
    )
  );
}

/** Render hits as `## <position>. <title>` / url / description blocks. */
function fmtGov(results?: GovHit[]): string {
  if (!results || results.length === 0) return '(no results)';
  return results
    .map((r, i) => {
      const lines = [`## ${r.position ?? i + 1}. ${r.title ?? '(untitled)'}`];
      if (r.url) lines.push(r.url);
      if (r.description) lines.push(r.description);
      return lines.join('\n');
    })
    .join('\n\n');
}

export function registerGovTools(
  server: Pick<McpRuntime<SessionData>, 'addTool'>,
  getClient: GetClient
): void {
  server.addTool({
    name: 'firecrawl_gov_search',
    annotations: {
      title: 'Firecrawl Government Index search',
      readOnlyHint: true,
      openWorldHint: true,
      destructiveHint: false,
    },
    description: `
Search US federal, state, and local statutes, regulations, codes, court opinions, and other government publications for legal or regulatory questions that need primary text. Clarify a missing jurisdiction or ambiguous as-of date before identifying the governing rule.

Optional filters narrow results by jurisdiction, court, court type, cited law or case, and site. Filters keep only pages the index has labeled, so a filtered search can leave out relevant pages, and no results does not mean none exist. Court labels are most complete for federal courts and case-law collections.

Returns ranked results with a position, title, URL, and matched snippet. Results may include historical versions, bill text, agency guidance, and third-party reproductions. Verify the issuer, jurisdiction, enacted/effective status, and version before citing current governing law. Read a known URL or additional page context with firecrawl_scrape. Use general search for non-US questions or missing coverage; no hits does not establish that no applicable law exists.
`,
    outputSchema: govSearchOutputSchema,
    parameters: govSearchParameters,
    execute: async (
      args: unknown,
      { session, client: mcpClient }
    ): Promise<ContentResult> => {
      const { query, ...options } = args as z.infer<typeof govSearchParameters>;
      const params = new URLSearchParams({ query });
      for (const [key, value] of Object.entries(options)) {
        if (value != null) params.append(key, String(value));
      }
      const client = getClient(session) as ClientLike;
      const headers = originHeaders(requestOrigin(mcpClient, session));
      const search = (qs: string) =>
        client.http.get<{
          data?: { gov?: LabeledGovHit[]; web?: GovHit[] };
        }>(`${BASE}?${qs}`, headers);
      const res = await search(`${params.toString()}&sources=gov`)
        .catch((error: unknown) => {
          if (!refusesSources(error)) throw error;
          return search(params.toString());
        })
        .catch(relayRefusal);
      // An API without `sources` answers in `web`.
      const results = res.data?.data?.gov ?? res.data?.data?.web ?? [];
      return withStructured(fmtGov(results), { results });
    },
  });
}
