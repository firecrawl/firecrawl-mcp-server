import { UserError } from './mcp/runtime.js';
import { CoreHttpError } from './core-http-error.js';
import { z } from 'zod';
import { searchSourceSchema, hasAlexandria, ALEXANDRIA_READ_TOOL, ALEXANDRIA_LIBRARY_TOOL, ALEXANDRIA_SOURCES_ALWAYS_ON, executeToolCall, type AlexandriaTools } from './alexandria';
import { MCP_CONNECTION_GUIDE_URL } from './recovery.js';
import { placeName } from './tool-arguments.js';

export function removeEmptyTopLevel<T extends Record<string, any>>(
  obj: T
): Partial<T> {
  const out: Partial<T> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v == null) continue;
    if (typeof v === 'string' && v.trim() === '') continue;
    if (Array.isArray(v) && v.length === 0) continue;
    if (
      typeof v === 'object' &&
      !Array.isArray(v) &&
      Object.keys(v).length === 0
    )
      continue;
    // @ts-expect-error dynamic assignment
    out[k] = v;
  }
  return out;
}

// A URL naming only a host (https://docs.example.com/) is read as that host.
// Anything else in the URL, even a default port or an empty query, is refused.
function hostOfBareUrl(value: string): string {
  const host = /^https?:\/\/([a-z0-9.-]+)\/?$/.exec(value)?.[1];
  if (!host) return value;
  try {
    return new URL(value).hostname === host ? host : value;
  } catch {
    return value;
  }
}

const searchDomainSchema = z
  .string()
  .trim()
  .toLowerCase()
  .overwrite(hostOfBareUrl)
  .min(1)
  .max(253)
  .regex(
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$/,
    'Domain must be a valid hostname without protocol or path'
  );

export const SEARCH_MAX_QUERIES = 5;

const searchQueriesSchema = z
  .array(z.string().trim().min(1))
  .min(2)
  .max(SEARCH_MAX_QUERIES)
  .optional()
  .describe(
    `Instead of \`query\`, 2 to ${SEARCH_MAX_QUERIES} queries run as separate searches in parallel, for a question that splits into parts such as several entities or steps. Every other option applies to each query. Results come back per query in \`data.searches\`, in order, each with its own \`id\` for search feedback. Each query is billed as one search, so the call costs the per-search charge times the number of queries. Alexandria tools are discovered once, from the first query, into \`data.tools\`.`
  );

// Parameter fields shared by both firecrawl_search surfaces. The full surface
// adds `scrapeOptions` on top; the search surface uses these as-is (strict, no
// scrapeOptions). Defining the field set once keeps the two surfaces from
// drifting when a source type, category, or filter changes.
// Objects, not arrays, so server.d.ts prints these enums the same on every build (see alexandria.ts).
const toolDetails = { compact: 'compact', summary: 'summary', full: 'full' } as const;
const searchCategories = { research: 'research', pdf: 'pdf', developer: 'developer', gov: 'gov' } as const;
const enterpriseModes = { default: 'default', anon: 'anon', zdr: 'zdr' } as const;

export const searchToolBaseFields = {
  toolDetail: z.enum(toolDetails).optional().describe('Compact by default. Compact returns only provider, capability and description; full includes contracts. Inspect selected compact tools with firecrawl_find_tools providers and capabilities.'),
  query: z
    .string()
    .min(1)
    .optional()
    .describe('Query for web and semantic tool discovery. Required unless `queries` is set. Operators include quoted phrases, `-term`, `site:host`, `inurl:term`, `intitle:term`, and `related:host`; the set is non-exhaustive. Catalogue browsing is available through firecrawl_find_tools.'),
  queries: searchQueriesSchema,
  domainTools: z
    .boolean()
    .optional()
    .describe(
      'Include domain-matched tools for result URLs. Defaults to true when Alexandria is combined with web, news or images; semantic-only search leaves domain matching off.'
    ),
  highlights: z
    .boolean()
    .optional()
    .describe(
      'Return query-relevant page excerpts for web and news results when available (default). Highlights appear in web `description` and news `snippet`; otherwise, original snippets are returned. Set to false to keep the original search snippets.'
    ),
  limit: z.number().int().min(1).max(100).optional(),
  tbs: z.string().optional(),
  filter: z.string().optional(),
  location: placeName().optional(),
  includeDomains: z.array(searchDomainSchema).optional().describe('Hostnames to restrict results to. Mutually exclusive with excludeDomains.'),
  excludeDomains: z.array(searchDomainSchema).optional().describe('Hostnames to leave out of results. Mutually exclusive with includeDomains.'),
  sources: z
    .array(searchSourceSchema)
    .optional()
    .describe('Search sources; authenticated sessions default to web + alexandria, keyless sessions to web only. ' + ALEXANDRIA_SOURCES_ALWAYS_ON + ' enterprise zdr or anon searches do not add it. Use ["alexandria"] alone for provider discovery without web results.'),
  categories: z
    .array(z.enum(searchCategories))
    .optional()
    .describe(
      'Limit results to specific source types. `research` restricts ordinary web results to research-affiliated websites and returns page snippets, which is separate from the `firecrawl_research_*` tools that search paper abstracts and full text across biomedical (PubMed, bioRxiv, medRxiv) and arXiv literature; `pdf` searches PDF results; `developer` searches an index built for coding agents over public repositories, GitHub issues, merged pull requests, repository READMEs, and code documentation; `gov` searches the Government Index of US federal, state, and local legal and regulatory sources, the index behind firecrawl_gov_search, and cannot be combined with other categories; gov hits can include historical versions, bill text, agency guidance, and third-party reproductions, so verify the issuer, jurisdiction, enacted/effective status, and version before citing current governing law, clarify a missing jurisdiction or ambiguous as-of date, and use general search for non-US questions or missing coverage (no hits does not establish that no applicable law exists). `developer` and `gov` return hits in `data.web` with `category` set to their name; the other categories also filter `data.web`.'
    ),
  enterprise: z.array(z.enum(enterpriseModes)).optional(),
};

/** The same fields where Alexandria has its own tools: the two descriptions that name the catalogue tool. */
export const dedicatedSearchToolFields = {
  ...searchToolBaseFields,
  toolDetail: z.enum(toolDetails).optional().describe('Compact by default. Compact returns only provider, capability and description; full includes contracts. Read a selected tool\'s contract with ' + ALEXANDRIA_LIBRARY_TOOL + '.'),
  query: z
    .string()
    .min(1)
    .optional()
    .describe('Query for web and semantic tool discovery. Required unless `queries` is set. Operators include quoted phrases, `-term`, `site:host`, `inurl:term`, `intitle:term`, and `related:host`; the set is non-exhaustive. Browse the whole library with ' + ALEXANDRIA_LIBRARY_TOOL + '.'),
};

export function searchQueryFieldsAreExclusive(args: { query?: string; queries?: string[] }): boolean {
  return !(args.query !== undefined && args.queries?.length);
}
export const SEARCH_QUERY_FIELDS_CONFLICT_MESSAGE = 'Pass query or queries, not both';

// A fan-out runs web, news or image searches; Alexandria discovery stays one lookup.
export function searchQueriesHaveResultSources(args: { queries?: string[]; sources?: unknown[] }): boolean {
  if (!args.queries?.length || !args.sources?.length) return true;
  return args.sources.some((source) => !hasAlexandria([source]));
}
export const SEARCH_QUERIES_SOURCES_MESSAGE =
  'queries needs a web, news or images source; use query for Alexandria-only discovery';

/**
 * The /v2/search body for each query. Only the first keeps Alexandria sources
 * and domain tools, so Exchange sees one discovery lookup however many queries run.
 */
export function multiQuerySearchBodies(
  body: Record<string, unknown>,
  queries: string[]
): Record<string, unknown>[] {
  const sources = Array.isArray(body.sources)
    ? body.sources.filter((source) => !hasAlexandria([source]))
    : body.sources;
  return queries.map((query, index) => {
    if (index === 0) return { ...body, query };
    const rest: Record<string, unknown> = { ...body, query, sources, domainTools: false };
    delete rest.toolDetail;
    return rest;
  });
}

/**
 * Runs one search per query in parallel and returns one envelope: each query's
 * own response in `data.searches`, in order, and the first query's Alexandria
 * tools in `data.tools`. A failed query carries its error; when all fail, the
 * first error is thrown.
 */
export async function runMultiQuerySearch(
  queries: string[],
  body: Record<string, unknown>,
  post: (body: Record<string, unknown>, index: number) => Promise<any>,
  shape: (envelope: Record<string, any>) => Record<string, any>
): Promise<Record<string, unknown>> {
  const settled = await Promise.allSettled(
    multiQuerySearchBodies(body, queries).map((searchBody, index) => post(searchBody, index))
  );
  if (settled.every((result) => result.status === 'rejected')) {
    throw (settled[0] as PromiseRejectedResult).reason;
  }
  let tools: unknown;
  let creditsUsed = 0;
  const searches = settled.map((result, index) => {
    const query = queries[index];
    if (result.status === 'rejected') {
      const reason = result.reason;
      return { query, success: false, error: reason instanceof Error ? reason.message : String(reason) };
    }
    const envelope = shape({ ...(result.value ?? {}) });
    if (typeof envelope.creditsUsed === 'number') creditsUsed += envelope.creditsUsed;
    if (index === 0 && envelope.data?.tools !== undefined) {
      tools = envelope.data.tools;
      envelope.data = { ...envelope.data };
      delete envelope.data.tools;
    }
    return { query, ...envelope };
  });
  return {
    success: true,
    data: { searches, ...(tools !== undefined ? { tools } : {}) },
    creditsUsed,
  };
}

// Both surfaces forbid specifying includeDomains and excludeDomains together.
export function searchDomainsAreExclusive(args: {
  includeDomains?: string[];
  excludeDomains?: string[];
}): boolean {
  return !(args.includeDomains?.length && args.excludeDomains?.length);
}
export const SEARCH_DOMAINS_CONFLICT_MESSAGE =
  'includeDomains and excludeDomains cannot both be specified';

// The search API refuses developer or gov combined with another category.
export function searchCategoriesAreCompatible(args: {
  categories?: string[];
}): boolean {
  const categories = args.categories ?? [];
  return (
    categories.length <= 1 ||
    !categories.some((category) => category === 'developer' || category === 'gov')
  );
}
export const SEARCH_CATEGORIES_CONFLICT_MESSAGE =
  'The developer and gov categories cannot be combined with other categories';

// Alexandria execution requires authenticated team access.
const EXCHANGE_KEY_REQUIRED_MESSAGE =
  'Alexandria requires an API key on a team with Alexandria access';
export const EXCHANGE_MAX_CALLS = 20;

export const exchangeCallSchema = z.object({
  provider: z.string().min(1).describe('Provider slug, e.g. "fred".'),
  capability: z
    .string()
    .min(1)
    .describe(
      'Capability address as returned by search or discover, e.g. "series/observations".'
    ),
  version: z.string().trim().min(1).max(128).optional().describe('Optional published workflow version. Omit to use the latest version.'),
  options: z
    .record(z.string(), z.any())
    .optional()
    .describe('Capability options as declared by its contract.'),
});
export const exchangeCallsSchema = z
  .array(exchangeCallSchema)
  .min(1)
  .max(EXCHANGE_MAX_CALLS);

export function assertExchangeCredential(credentialPresent: boolean): void {
  if (credentialPresent) return;
  const payload = {
    code: 'EXCHANGE_API_KEY_REQUIRED',
    message: EXCHANGE_KEY_REQUIRED_MESSAGE,
    docs_url: MCP_CONNECTION_GUIDE_URL,
  };
  throw new UserError(payload.message, payload);
}

const TERMS_REQUIRED_CODE = 'THIRD_PARTY_DATA_TERMS_REQUIRED';

type TermsRequiredAction = {
  type: 'accept_terms';
  terms: string;
  version: string;
  url: string;
};

type ExchangeErrorContext = {
  tool: string;
  requestId?: string;
  providers?: string[];
  /** The call may be sent again after a retryable refusal: a POST the API answers from its
   *  record when its request id repeats, or an idempotent read. */
  resend?: boolean;
  /** The caller's whole time budget in milliseconds, when it has one; a resend stays inside it. */
  budgetMs?: number;
  /** Which tool a follow-up call is addressed to; the legacy names when unset. */
  alexandriaTools?: AlexandriaTools;
};

function showTerms(context: ExchangeErrorContext, provider: string) {
  return executeToolCall(
    context.alexandriaTools ?? 'legacy',
    { provider: 'firecrawl', capability: 'terms/show', options: { provider } },
    true
  );
}

export const DATA_SOURCES_SETTINGS_URL =
  'https://www.firecrawl.dev/app/settings?tab=data-sources';

// An organization admin accepts provider terms in the dashboard. Through MCP,
// agents only read them with terms/show, so firecrawl_scrape changes no
// account state.
export function isTermsWrite(call: { provider: string; capability: string }): boolean {
  const capability = call.capability.trim().toLowerCase();
  return (
    call.provider.trim().toLowerCase() === 'firecrawl' &&
    capability.startsWith('terms/') &&
    capability !== 'terms/show'
  );
}

export function termsWriteError(): UserError {
  const message = `Provider terms are accepted in the Firecrawl dashboard, not through this connection. Read them with terms/show, then ask an organization admin to accept them at ${DATA_SOURCES_SETTINGS_URL}.`;
  return new UserError(message, { code: 'invalid_option', status: 400, message });
}

function termsRequiredAction(body: unknown): TermsRequiredAction | undefined {
  const data = body as
    | { code?: unknown; requiresAction?: unknown }
    | null
    | undefined;
  if (data?.code !== TERMS_REQUIRED_CODE) return undefined;
  const action = data.requiresAction as
    | Partial<TermsRequiredAction>
    | null
    | undefined;
  if (
    action?.type !== 'accept_terms' ||
    typeof action.terms !== 'string' ||
    typeof action.version !== 'string' ||
    typeof action.url !== 'string'
  )
    return undefined;
  return {
    type: 'accept_terms',
    terms: action.terms,
    version: action.version,
    url: action.url,
  };
}

function termsRequiredError(
  action: TermsRequiredAction,
  context: ExchangeErrorContext
): UserError {
  const requestId = context.requestId;
  const retryIdentity = requestId ? ` and requestId ${requestId}` : '';
  const message = `Alexandria provider terms required. An organization admin must accept the ${action.terms} provider's terms (version ${action.version}) before this request can run.`;
  return new UserError(
    `${message}\n\n1. Read the agreement with ${context.alexandriaTools === 'dedicated' ? `${ALEXANDRIA_READ_TOOL} using calls: [{provider: "firecrawl", capability: "terms/show", options: {provider: "${action.terms}"}}]` : `firecrawl_scrape using alexandria: {provider: "firecrawl", capability: "terms/show", options: {provider: "${action.terms}"}}`} and present it to the user. Send terms/show separately from provider execution. Terms are accepted in the Firecrawl dashboard, not through this connection: ask an organization admin to accept them at ${action.url}, or ${DATA_SOURCES_SETTINGS_URL} if that page is unavailable. Never infer acceptance from a data request.\n2. After the admin confirms, call ${context.tool} again with the identical payload${retryIdentity}. If the same terms error persists, stop and ask an organization admin to check access at ${DATA_SOURCES_SETTINGS_URL}.\n\nDo not retry until acceptance is confirmed.`,
    {
      code: TERMS_REQUIRED_CODE,
      status: 403,
      message,
      ...(requestId ? { requestId } : {}),
      requiresAction: action,
      nextTool: showTerms(context, action.terms),
      next_actions: [
        {
          kind: 'human_action_required',
          action: 'accept_terms',
          who: 'organization_admin',
          url: action.url,
          provider: action.terms,
          version: action.version,
        },
        {
          kind: 'retry_same_request',
          tool: context.tool,
          ...(requestId ? { requestId } : {}),
          after: 'human_action_required',
        },
      ],
    }
  );
}

function throwIfTermsRequired(
  error: unknown,
  context: ExchangeErrorContext
): void {
  const source = error as
    | { response?: { data?: unknown }; details?: unknown }
    | null
    | undefined;
  const action = termsRequiredAction(source?.response?.data ?? source?.details);
  if (action) throw termsRequiredError(action, context);
}

export async function relayTermsRequired<T>(
  run: () => Promise<T>,
  context: ExchangeErrorContext
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throwIfTermsRequired(error, context);
    throw error;
  }
}

/** The API's 400 text names the argument to fix, so it reaches the agent as written. */
export function relayBadRequest(error: unknown): never {
  const response = (
    error as
      | { response?: { status?: number; data?: { error?: unknown } } }
      | undefined
  )?.response;
  const message = response?.data?.error;
  if (response?.status !== 400 || typeof message !== 'string') {
    throw error;
  }
  throw new UserError(message, { status: 400, error: message });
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

/** How an index tool names itself and its request in a relayed refusal. */
export interface IndexRefusalContext {
  /** The tool the agent called, named in the rate-limit guidance. */
  tool: string;
  /** The request as a noun phrase, such as "Government Index search". */
  subject: string;
  /** The request in one word, such as "search", for the timeout guidance. */
  noun: string;
}

/**
 * Relays an index endpoint's refusal other than a 400 or 401 with the API's
 * own message and code, the wait a Retry-After header asks for, and what the
 * agent should do next. A 400 keeps relayBadRequest's text; a 401 and an error
 * without an HTTP answer are rethrown unchanged.
 */
export function relayIndexRefusal(
  error: unknown,
  { tool, subject, noun }: IndexRefusalContext
): never {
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
        ? `The ${subject} timed out upstream.`
        : `The Firecrawl API could not complete this ${subject}.`),
    `(HTTP ${status}${code ? `, ${code}` : ''})`,
  ];
  if (retryAfter !== undefined)
    parts.push(`Retry after ${retryAfter} seconds.`);
  if (status === 429) {
    parts.push(
      retryAfter !== undefined
        ? `Do not call ${tool} again before then: calls in the meantime are refused the same way.`
        : `Do not keep calling ${tool}: calls are refused the same way until the limit resets.`,
      'Continue with other sources, or tell the user the limit was reached.'
    );
  } else if (status === 504) {
    parts.push(
      `One later retry of the same ${noun} is reasonable; if it times out again, continue with other sources.`
    );
  }
  throw new CoreHttpError(parts.join(' '), status, code);
}

// Exchange errors arrive as {success:false, error, code?, chargeId?} with the
// upstream status (403 without the team flag, 402/409 once billing lands, 5xx
// when the Exchange is unreachable). Relay the message, code, and any chargeId
// so the agent can act on them; a 401 is left to the credential recovery path.
const PRECHECK_RETRY_DELAY_MS = 300;
const PRECHECK_RETRY_JITTER_MS = 200;
/** The least a resend can be given: the API's minimum timeout plus the client's margin above it. */
const MIN_RESEND_BUDGET_MS = 6000;

/** Whether the API refused before any provider ran and said a resend may clear it. */
function retryableRefusal(error: unknown): boolean {
  const response = (error as { response?: { status?: number; data?: unknown } } | null)?.response;
  return response?.status === 503 && (response.data as { retryable?: unknown } | undefined)?.retryable === true;
}

/**
 * Runs an Exchange request and relays its refusal. A retryable refusal is sent once more when the
 * context allows a resend, after a short jittered delay, and only inside the caller's time budget
 * when it has one; the second attempt is told how much of that budget is left.
 */
export async function relayExchangeError(
  run: (attempt?: { remainingMs: number }) => Promise<any>,
  context: ExchangeErrorContext
): Promise<any> {
  const startedAt = Date.now();
  try {
    return await run();
  } catch (error) {
    if (!context.resend || !retryableRefusal(error)) throw relayed(error, context);
    const delay = PRECHECK_RETRY_DELAY_MS + Math.floor(Math.random() * PRECHECK_RETRY_JITTER_MS);
    // The budget left is measured again after the delay, since a timer can fire late.
    const remaining = () =>
      context.budgetMs === undefined ? undefined : context.budgetMs - (Date.now() - startedAt);
    const before = remaining();
    if (before !== undefined && before - delay < MIN_RESEND_BUDGET_MS) throw relayed(error, context);
    await new Promise((resolve) => setTimeout(resolve, delay));
    const remainingMs = remaining();
    if (remainingMs !== undefined && remainingMs < MIN_RESEND_BUDGET_MS) throw relayed(error, context);
    try {
      return await run(remainingMs === undefined ? undefined : { remainingMs });
    } catch (error) {
      throw relayed(error, context);
    }
  }
}

/** The error to throw for a failed Exchange request: the relayed refusal, or the error itself. */
function relayed(error: unknown, context: ExchangeErrorContext): unknown {
  throwIfTermsRequired(error, context);
  const response = (
    error as { response?: { status?: number; data?: unknown } } | null
  )?.response;
  if (!response || response.status === 401) return error;
  const data = response.data as
    { error?: unknown; code?: unknown; chargeId?: unknown; retryable?: unknown; retryAfterSeconds?: unknown } | undefined;
  const message =
    typeof data?.error === 'string'
      ? data.error
      : `Firecrawl request failed (HTTP ${response.status})`;
  const disabledProvider = response.status === 403
    ? context.providers?.find(provider => message === `Access to ${provider} is disabled for this organization.`)
    : undefined;
  if (disabledProvider) {
    return new UserError(
      `${message} Read the provider terms and status using nextTool and present them to the user. Never infer acceptance from a data request. Terms are accepted in the Firecrawl dashboard, not through this connection; acceptance may not restore disabled access, and an organization admin can review access at ${DATA_SOURCES_SETTINGS_URL}. Retry the original request only after access is restored.`,
      {
        code: typeof data?.code === 'string' ? data.code : 'exchange_error',
        status: 403,
        message,
        nextTool: showTerms(context, disabledProvider),
      }
    );
  }
  const code = typeof data?.code === 'string' ? data.code : undefined;
  const retryAfterSeconds =
    typeof data?.retryAfterSeconds === 'number' && data.retryAfterSeconds > 0 ? data.retryAfterSeconds : undefined;
  return new UserError(message, {
    code: code ?? 'exchange_error',
    status: response.status,
    message,
    ...(code !== undefined
      ? { error: { code, status: response.status, ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}) } }
      : {}),
    ...(typeof data?.chargeId === 'string'
      ? { chargeId: data.chargeId }
      : {}),
    ...(data?.retryable === true ? { retryable: true } : {}),
  });
}

/**
 * Whether an API base URL is the Firecrawl cloud: unset, or a host under
 * firecrawl.dev. Any other URL may be a self-hosted firecrawl/firecrawl API,
 * or a local API such as Firecrawl Local that passes search on to the cloud.
 */
export function isFirecrawlCloudApiUrl(apiUrl: string | undefined): boolean {
  const value = apiUrl?.trim();
  if (!value) return true;
  let host: string;
  try {
    host = new URL(value).hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return false;
  }
  return host === 'firecrawl.dev' || host.endsWith('.firecrawl.dev');
}

/**
 * /v2/search fields only the Firecrawl cloud accepts. A self-hosted
 * firecrawl/firecrawl API validates the body with a strict schema that has none
 * of them, and its `sources` take only web, images and news, so it answers 400
 * to these and to an alexandria source.
 */
export const CLOUD_ONLY_SEARCH_FIELDS = ['toolDetail', 'domainTools', 'enrichment'] as const;

/**
 * One server's view of its API's answer to the cloud-only search fields.
 * `selfHostedApi` says the API may refuse them; once it has, `refused` stays
 * set and later searches leave them out from the start.
 */
export type CloudSearchFieldsState = { selfHostedApi: boolean; refused: boolean };

/**
 * Whether a /v2/search error is a self-hosted API refusing the cloud-only
 * fields, or the alexandria source this server added (present in `body` but
 * not in the caller's `requestedSources`). Reads the API's validation
 * `details`: the API's top-level `error` is only "Invalid request body".
 */
export function refusesCloudOnlySearchFields(
  error: unknown,
  body: Record<string, unknown>,
  requestedSources: unknown[]
): boolean {
  const response = (error as { response?: { status?: unknown; data?: any } } | null)?.response;
  const details = response?.data?.details;
  if (response?.status !== 400 || !Array.isArray(details)) return false;
  const sources = Array.isArray(body.sources) ? body.sources : [];
  const addedAlexandria = hasAlexandria(sources) && !hasAlexandria(requestedSources);
  const cloudOnly: readonly unknown[] = CLOUD_ONLY_SEARCH_FIELDS;
  return details.some((detail: any) => {
    if (detail?.code === 'unrecognized_keys') {
      return Array.isArray(detail.keys) && detail.keys.some((key: unknown) => cloudOnly.includes(key));
    }
    if (!addedAlexandria || !Array.isArray(detail?.path) || detail.path[0] !== 'sources') return false;
    // The refused entry's index is on the detail itself, or, for a union of
    // source shapes, on the nested errors. Without one, the only source this
    // server can have sent that the API does not know is the one it added.
    const indexes = [
      detail.path[1],
      ...(Array.isArray(detail.errors) ? detail.errors.flat() : []).map((nested: any) => nested?.path?.[0]),
    ].filter((index): index is number => Number.isInteger(index));
    return indexes.length === 0 || indexes.some((index) => hasAlexandria([sources[index]]));
  });
}

/** The search body without the cloud-only fields, on the caller's own sources. */
export function withoutCloudOnlySearchFields(
  body: Record<string, unknown>,
  requestedSources: unknown[]
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...body, sources: requestedSources };
  for (const field of CLOUD_ONLY_SEARCH_FIELDS) delete out[field];
  return out;
}

/**
 * Posts a search. Retries without Alexandria, on fallbackSources, when tools
 * the caller did not ask for are refused. With `cloudFields` for an API that
 * may be self-hosted, a 400 refusing the cloud-only fields is retried without
 * them, and they are left out of later searches. The Firecrawl cloud never
 * takes that path.
 */
export async function postSearchWithFallback(
  client: any,
  body: Record<string, unknown>,
  implicitTools: boolean,
  fallbackSources: unknown[] = ['web'],
  cloudFields?: CloudSearchFieldsState
): Promise<any> {
  const selfHosted = cloudFields?.selfHostedApi === true;
  const withoutCloudFields = () =>
    client.http.post('/v2/search', withoutCloudOnlySearchFields(body, fallbackSources));
  if (selfHosted && cloudFields?.refused) return withoutCloudFields();
  try {
    return await postSearchWithDiscoveryFallback(client, body, implicitTools, fallbackSources);
  } catch (error) {
    if (!selfHosted || !refusesCloudOnlySearchFields(error, body, fallbackSources)) throw error;
    cloudFields!.refused = true;
    return withoutCloudFields();
  }
}

/** Retries without Alexandria, on fallbackSources, when tools the caller did not ask for are refused. */
async function postSearchWithDiscoveryFallback(
  client: any,
  body: Record<string, unknown>,
  implicitTools: boolean,
  fallbackSources: unknown[]
): Promise<any> {
  try {
    return await client.http.post('/v2/search', body);
  } catch (error) {
    const response = (error as any)?.response;
    const unavailable = [
      'Provider discovery requires access and does not support zero data retention.',
      'This endpoint is not enabled for this team.',
      'Exchange is not enabled for this team.',
    ].includes(response?.data?.error);
    if (!implicitTools || response?.status !== 403 || !unavailable) throw error;
    return client.http.post('/v2/search', {
      ...body,
      sources: fallbackSources,
      domainTools: false,
    });
  }
}

export const SEARCH_RESULT_SOURCES = ['web', 'images', 'news'] as const;

// Stamp each search result with its `source` and 1-indexed `position` so the
// model can copy both straight into search feedback's `valuableResults`
// without counting array elements (miscounts silently corrupt feedback data).
// Results come back grouped and each group is numbered from 1 independently, so
// the position alone does not identify a result — always carry the source with
// it. The stamps stay derived from each array's order, so never reorder or
// filter between here and the returned envelope. The stamps are spread last on
// purpose: they address the result for feedback, so they must win over any
// same-named field the API returns rather than being silently overwritten.
export function annotateResultPositions<T>(envelope: T): T {
  const data = (envelope as { data?: Record<string, unknown> } | null)?.data;
  if (!data) return envelope;

  for (const source of SEARCH_RESULT_SOURCES) {
    const results = data[source];
    if (!Array.isArray(results)) continue;
    data[source] = results.map((result, i) =>
      result && typeof result === 'object'
        ? { ...result, source, position: i + 1 }
        : result
    );
  }
  return envelope;
}
