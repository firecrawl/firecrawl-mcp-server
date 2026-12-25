import { z } from 'zod';
import {
  ALEXANDRIA_DEDICATED_SEARCH_INSTRUCTIONS,
  ALEXANDRIA_LIBRARY_TOOL,
  ALEXANDRIA_READ_TOOL,
  annotateResultPositions,
  assertExchangeCredential,
  dedicatedSearchToolFields,
  defaultDomainTools,
  enterpriseAllowsAlexandria,
  type ExtraToolsContext,
  type FirecrawlMcpServerHooks,
  hasAlexandria,
  normalizeSearchSources,
  postSearchWithFallback,
  relayExchangeError,
  removeEmptyTopLevel,
  requestOrigin,
  runMultiQuerySearch,
  SEARCH_CATEGORIES_CONFLICT_MESSAGE,
  SEARCH_DOMAINS_CONFLICT_MESSAGE,
  SEARCH_QUERIES_SOURCES_MESSAGE,
  SEARCH_QUERY_FIELDS_CONFLICT_MESSAGE,
  searchCategoriesAreCompatible,
  searchDomainsAreExclusive,
  searchOutputSchema,
  searchQueriesHaveResultSources,
  searchQueryFieldsAreExclusive,
  searchQueryIsValid,
  structuredCompact,
  type ToolRegistrar,
  type ToolResult,
  withAlexandriaSource,
} from '../server.js';
import {
  SEARCH_PROFILE_TOOLS,
  SEARCH_SURFACE_VARIANT_TOOLS,
} from './profiles.js';

// Search-surface copy of firecrawl_scrape.
// Same parameters and executor as the full-surface tools; only the
// descriptions differ, so they name nothing that surface does not register
// (no crawl, map, interact, monitor, parse or feedback references). Registered
// on the search surface in place of the module-level tools above.
function searchSurfaceScrapeDescription(safeMode: boolean): string {
  return `
Scrape one URL and return its content: markdown by default, or HTML, links (with optional anchor text via \`linksOptions.includeText\`), emails, phoneNumbers, deterministic CSS \`parse\` rules, captured \`network\` responses, screenshots or branding data. Use it when the request identifies a page and needs its content or defined fields: the user gives a URL or names a page or PDF and wants it read or summarized, or wants prices, specs, contact details or a table from it. When the user needs a PDF or Office document itself, to save, attach or edit it, \`formats: ["file"]\` returns the original file; to read a document or answer questions about it, use the default markdown. Use \`firecrawl_search\` when additional web sources are needed. \`url\` may omit the scheme (\`example.com/page\`); it is read as https.

Firecrawl may serve recently indexed content; set \`maxAge: 0\` for a live fetch or a smaller \`maxAge\` to bound staleness. A successful response does not by itself confirm the page is still current. ${safeMode ? 'A named browser profile loads saved session data without saving changes to it.' : 'Browser actions can change the live page, and a named browser profile can load saved session data and overwrite its stored state.'}

On an authenticated session, \`firecrawl_search\` and \`${ALEXANDRIA_LIBRARY_TOOL}\` can discover Alexandria providers for the same fields across several pages; a matching provider returns typed records in one \`${ALEXANDRIA_READ_TOOL}\` call.
`;
}

// Search-surface variant of firecrawl_search. It takes no scrapeOptions and
// builds the outbound /v2/search body from an explicit set of fields, so the
// surface never asks the API to fetch page content. The omission is enforced
// by the schema and the body construction, not a runtime filter.
function registerMarketplaceSearchTool(
  registrar: ToolRegistrar,
  { getClient: getClientFn, hasCredential, cloudSearchFields }: ExtraToolsContext
): void {
  registrar.addTool({
    name: 'firecrawl_search',
    _meta: { 'anthropic/alwaysLoad': true },
    annotations: {
      title: 'Firecrawl web search',
      readOnlyHint: true,
      openWorldHint: true,
      destructiveHint: false,
    },
    description: `
Use this when you need current or specific information from the web: recent events, latest releases and versions, prices, people and companies, statistics, or any fact that may have changed since your training data or that you are not sure of. Returns ranked results with query-relevant highlights; each web result is a title, URL, and description. Operators include quoted phrases, \`-term\`, \`site:host\`, \`inurl:term\`, \`intitle:term\`, and \`related:host\`; the set is non-exhaustive. \`includeDomains\` and \`excludeDomains\` are mutually exclusive hostname filters; categories limit result types to \`research\`, \`pdf\`, \`developer\`, or \`gov\`.

For a programming question, add \`categories: ["developer"]\`. It searches an index of public repositories, GitHub issues, merged pull requests, repository READMEs, and code documentation, and returns the results in \`data.web\` with \`category: "developer"\`.

For a legal or regulatory question, \`categories: ["gov"]\` returns results in \`data.web\` with \`category: "gov"\` and cannot be combined with other categories; authenticated sessions also have \`firecrawl_gov_search\` as the dedicated tool. Verify gov results' issuer, jurisdiction, status, and version before citing current law.

${ALEXANDRIA_DEDICATED_SEARCH_INSTRUCTIONS}

Returns result groups in \`data\` and an operation \`id\`. \`queries\` runs 2 to 5 searches at once, each billed as one search.
`,
    outputSchema: searchOutputSchema,
    beforeValidate: args => {
      if (args && typeof args === 'object') {
        delete (args as Record<string, unknown>).objective;
        delete (args as Record<string, unknown>).clientModel;
      }
      return undefined;
    },
    parameters: z
      .object({ ...dedicatedSearchToolFields })
      // Reject unknown fields (notably scrapeOptions): this surface exposes no
      // way to request page-content fetching, and an unexpected field is an
      // error rather than being silently dropped.
      .strict()
      .refine(searchDomainsAreExclusive, SEARCH_DOMAINS_CONFLICT_MESSAGE)
      .refine(searchCategoriesAreCompatible, SEARCH_CATEGORIES_CONFLICT_MESSAGE)
      .refine(searchQueryFieldsAreExclusive, SEARCH_QUERY_FIELDS_CONFLICT_MESSAGE)
      .refine(searchQueriesHaveResultSources, SEARCH_QUERIES_SOURCES_MESSAGE)
      .refine(
        searchQueryIsValid,
        `A query is required. Use ${ALEXANDRIA_LIBRARY_TOOL} to browse the library.`
      ),
    execute: async (args: unknown, { session, log, client: mcpClient }): Promise<ToolResult> => {
      const {
        query,
        queries,
        includeDomains,
        excludeDomains,
        limit,
        tbs,
        filter,
        location,
        sources,
        categories,
        highlights,
        enterprise,
        domainTools,
        toolDetail,
      } = args as {
        query?: string;
        queries?: string[];
        domainTools?: boolean;
        toolDetail?: 'compact' | 'summary' | 'full';
        includeDomains?: string[];
        excludeDomains?: string[];
        limit?: number;
        tbs?: string;
        filter?: string;
        location?: string;
        sources?: Array<string | { type: string }>;
        categories?: string[];
        highlights?: boolean;
        enterprise?: string[];
      };

      const searchQuery = query ?? '';
      const requestedSources = normalizeSearchSources(
        sources?.length ? sources : ['web']
      ) as unknown[];
      const addsAlexandria =
        hasCredential(session) &&
        enterpriseAllowsAlexandria(enterprise) &&
        !hasAlexandria(requestedSources);
      const searchSources = addsAlexandria
        ? withAlexandriaSource(requestedSources)
        : requestedSources;

      // Build the outbound body from allowed fields only. Never spread the raw
      // arguments, so no scrape/content-fetch options can reach the API.
      const searchBody = {
        query: searchQuery,
        ...removeEmptyTopLevel({
          limit,
          includeDomains,
          excludeDomains,
          tbs,
          filter,
          location,
          sources: searchSources,
          categories,
          highlights,
          enterprise,
          toolDetail: toolDetail ?? 'compact',
          domainTools:
            domainTools ?? defaultDomainTools(searchSources),
        }),
        origin: requestOrigin(mcpClient, session),
      };

      log.info('Searching', queries?.length ? { queries } : { query: searchQuery });
      const exchangeSource = hasAlexandria(searchBody.sources);
      if (exchangeSource || searchBody.domainTools)
        assertExchangeCredential(hasCredential(session));
      const client = getClientFn(session);
      if (queries?.length) {
        return structuredCompact(
          await runMultiQuerySearch(
            queries,
            searchBody,
            async (body, index) => {
              const httpRes = await relayExchangeError(
                () =>
                  postSearchWithFallback(
                    client,
                    body,
                    index === 0 && addsAlexandria && domainTools !== true,
                    index === 0 ? requestedSources : (body.sources as unknown[]),
                    cloudSearchFields
                  ),
                { tool: 'firecrawl_search' }
              );
              return httpRes?.data ?? {};
            },
            annotateResultPositions
          )
        );
      }
      const postSearch = () =>
        postSearchWithFallback(
          client,
          searchBody,
          addsAlexandria && domainTools !== true,
          requestedSources,
          cloudSearchFields
        );
      const httpRes = await relayExchangeError(postSearch, { tool: 'firecrawl_search' });
      return structuredCompact(annotateResultPositions(httpRes?.data ?? {}));
    },
  });
}

/**
 * The search surface's frozen tool set: built-in tools pass only when they are
 * listed and are not replaced by a surface variant.
 */
export function searchSurfaceToolFilter(name: string): boolean {
  return SEARCH_PROFILE_TOOLS.has(name) && !SEARCH_SURFACE_VARIANT_TOOLS.has(name);
}

/**
 * Registers the search-surface variants: the strict search tool and a copy of
 * firecrawl_scrape with a surface-scoped description. Only names in the frozen
 * set ever register.
 */
export function searchSurfaceTools({
  safeMode,
}: {
  /** Must match the server's `safeMode` option, which the scrape copy describes. */
  safeMode: boolean;
}): NonNullable<FirecrawlMcpServerHooks['registerExtraTools']> {
  return (registrar, context) => {
    const surface: ToolRegistrar = {
      addTool: ((tool: { name: string }) => {
        if (SEARCH_PROFILE_TOOLS.has(tool.name)) {
          registrar.addTool(tool as Parameters<ToolRegistrar['addTool']>[0]);
        }
      }) as ToolRegistrar['addTool'],
    };
    registerMarketplaceSearchTool(surface, context);
    const scrape = context.builtInTool('firecrawl_scrape');
    if (scrape) {
      surface.addTool({
        ...scrape,
        _meta: { 'anthropic/alwaysLoad': true },
        description: searchSurfaceScrapeDescription(safeMode),
      });
    }
  };
}
