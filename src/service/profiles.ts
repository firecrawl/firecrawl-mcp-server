import {
  ALEXANDRIA_DEDICATED_SEARCH_INSTRUCTIONS,
  normalizeHeader,
  withoutTrailingSlash,
} from '../server.js';

export const DEFAULT_OAUTH_ISSUER = 'https://www.firecrawl.dev';
export const DEFAULT_MCP_RESOURCE_URL = 'https://mcp.firecrawl.dev/v2/mcp';
export const DEFAULT_MCP_OAUTH_RESOURCE_URL = 'https://mcp.firecrawl.dev/v2/mcp-oauth';
export const DEFAULT_MCP_SEARCH_RESOURCE_URL = 'https://mcp.firecrawl.dev/v2/mcp-search';
export const DEFAULT_MCP_SEARCH_ENDPOINT = '/v2/mcp-search';

/**
 * A server profile parameterizes how a server instance is constructed. Hosted
 * deployments run one primary identity (`full` or `account`) per process. The
 * existing search profile remains an in-process companion of `full` until its
 * deployment is migrated separately.
 */
export type ServerProfile = {
  id: 'full' | 'account' | 'search';
  /** OAuth protected-resource display name. */
  resourceName: string;
  /** OAuth protected-resource identifier for this surface. */
  resourceUrl: string;
  /** httpStream endpoint override (defaults to fastmcp's own default). */
  endpoint?: `/${string}`;
  /** TCP port this instance listens on. */
  port: number;
  /** When set, only these tool names may register on this instance. */
  toolAllowlist?: Set<string>;
  /**
   * Admit a hosted request whose credential is not a Firecrawl API key or
   * access token as a session that answers every tool call with recovery
   * guidance, instead of rejecting it with 401.
   */
  allowKeyless: boolean;
  /** Whether ordinary Firecrawl API keys are accepted for this identity. */
  acceptApiKeys: boolean;
  /** Require a managed hosted-MCP OAuth grant, never a legacy/general token. */
  requireManagedOAuth?: boolean;
  /** Whether this process's primary listener owns this profile. */
  primary?: boolean;
  /** Accept tokens minted for the legacy /v2/mcp resource during migration. */
  acceptLegacyAudience?: boolean;
  /** Publish OAuth discovery metadata for clients configuring this surface. */
  advertiseOAuth: boolean;
};

export function getOAuthIssuer(): string {
  return withoutTrailingSlash(
    normalizeHeader(process.env.FIRECRAWL_OAUTH_ISSUER) ?? DEFAULT_OAUTH_ISSUER
  );
}

// The search surface exposes web/developer/research search plus the two Alexandria
// library tools (library exploration and provider execution). Its instructions
// and tool copy describe just those tools and stay neutral about how a client
// uses them.
export const SEARCH_PROFILE_INSTRUCTIONS =
  `Route tasks to the narrowest read-only Firecrawl tool: firecrawl_search for web lookups (also returns matching Alexandria data providers in data.tools), firecrawl_scrape for one known URL, and alexandria_library_search ({"command": "<shell command>"}) + alexandria_library_read to inspect and run typed provider contracts. ` +
  ALEXANDRIA_DEDICATED_SEARCH_INSTRUCTIONS +
  ` Specialized indexes: firecrawl_developer_search for public repos, GitHub issues, PRs, READMEs, code docs, and agent skills (skills: "only"; firecrawl_search categories: ["developer"] reaches the same index beside web results without passages or skills filter); firecrawl_gov_search for US federal, state, and local statutes, regulations, and court opinions (firecrawl_search categories: ["gov"] reaches the same sources and cannot combine with other categories); firecrawl_research_* for PubMed, bioRxiv, medRxiv, and arXiv paper search, citation graphs, and full-text passages (distinct from firecrawl_search categories: ["research"]); people_company_search and people_company_enrich for people and companies; jobs_search for live job boards. All tools here are read-only; discovery and government search are free, while web/developer/research search, page scrapes, and executed Alexandria capabilities bill under your account plan.`;

// The exact set of tools the search surface exposes. Registration is filtered
// against this set, so anything not listed here can never appear on that
// instance's tools/list or be called through it.
//
// Why this set is frozen: /v2/mcp-search backs a published connector listing
// that declares these tool names to users. Editing this set changes what that
// listing advertises and leaves it wrong until the listing is updated by hand.
// Before adding, removing, renaming, or hiding anything here, tell partnerships
// so the listing and the server move at the same time. See
// docs/search-profile.md, "Why the tool set is fixed".
export const SEARCH_PROFILE_TOOLS = new Set<string>([
  'firecrawl_search',
  'firecrawl_developer_search',
  'firecrawl_gov_search',
  'firecrawl_research_search_papers',
  'firecrawl_research_inspect_paper',
  'firecrawl_research_related_papers',
  'firecrawl_research_read_paper',
  // Page retrieval. firecrawl_find_tools and the alexandria body of
  // firecrawl_scrape are unlisted and still answer.
  'firecrawl_find_tools',
  'firecrawl_scrape',
  // Alexandria library: explore the library and run capabilities.
  'alexandria_library_search',
  'alexandria_library_read',
  // Alexandria people and company search and enrichment.
  'people_company_search',
  'people_company_enrich',
  // Job postings over Alexandria's jobs route.
  'jobs_search',
  // Registered so cached sessions get a DEPRECATED_TOOL payload, hidden from
  // tools/list via canList. See registerResearchTools.
  'firecrawl_research_search_github',
]);

// Tools whose search-surface registration is a variant with surface-scoped
// copy. Their module-level registration is suppressed on a primary search
// process and the variant is registered explicitly at startup.
export const SEARCH_SURFACE_VARIANT_TOOLS = new Set<string>([
  'firecrawl_search',
  'firecrawl_scrape',
]);


export function resolveCredentialFromEnv(): string | undefined {
  return (
    normalizeHeader(process.env.FIRECRAWL_OAUTH_TOKEN) ??
    normalizeHeader(process.env.FIRECRAWL_API_KEY)
  );
}

function getMcpResourceUrl(): string {
  return (
    normalizeHeader(process.env.FIRECRAWL_MCP_RESOURCE_URL) ??
    DEFAULT_MCP_RESOURCE_URL
  );
}

export function getPrimaryEndpoint(): '/v2/mcp' | '/v2/mcp-oauth' | '/v2/mcp-search' {
  const endpoint = normalizeHeader(process.env.FASTMCP_ENDPOINT) ?? '/v2/mcp';
  if (
    endpoint === '/v2/mcp' ||
    endpoint === '/v2/mcp-oauth' ||
    endpoint === '/v2/mcp-search'
  ) {
    return endpoint;
  }
  throw new Error(
    `Unsupported FASTMCP_ENDPOINT: ${endpoint}. Expected /v2/mcp, /v2/mcp-oauth, or /v2/mcp-search.`
  );
}

function getSearchMcpResourceUrl(): string {
  return (
    normalizeHeader(process.env.FIRECRAWL_MCP_SEARCH_RESOURCE_URL) ??
    DEFAULT_MCP_SEARCH_RESOURCE_URL
  );
}

function getSearchMcpEndpoint(): `/${string}` {
  const configured = normalizeHeader(process.env.FIRECRAWL_MCP_SEARCH_ENDPOINT);
  if (configured && configured.startsWith('/')) {
    return configured as `/${string}`;
  }
  return DEFAULT_MCP_SEARCH_ENDPOINT;
}

function makeFullProfile(): ServerProfile {
  const account = getPrimaryEndpoint() === '/v2/mcp-oauth';
  return {
    id: account ? 'account' : 'full',
    resourceName: account ? 'Firecrawl MCP Account' : 'Firecrawl MCP',
    resourceUrl: account
      ? (normalizeHeader(process.env.FIRECRAWL_MCP_RESOURCE_URL) ??
        DEFAULT_MCP_OAUTH_RESOURCE_URL)
      : getMcpResourceUrl(),
    endpoint: account ? '/v2/mcp-oauth' : undefined,
    port: Number(process.env.PORT || 3000),
    allowKeyless: !account,
    acceptApiKeys: true,
    acceptLegacyAudience:
      account && process.env.MCP_OAUTH_ACCEPT_LEGACY_V2_MCP_AUD !== 'false',
    advertiseOAuth: account,
    primary: true,
  };
}

function searchOAuthOnly(): boolean {
  return process.env.FIRECRAWL_MCP_SEARCH_OAUTH_ONLY === 'true';
}

export function makeSearchProfile({
  primary = false,
}: { primary?: boolean } = {}): ServerProfile {
  const oauthOnly = searchOAuthOnly();
  if (primary && !oauthOnly) {
    throw new Error(
      'FASTMCP_ENDPOINT=/v2/mcp-search requires FIRECRAWL_MCP_SEARCH_OAUTH_ONLY=true'
    );
  }
  return {
    id: 'search',
    resourceName: 'Firecrawl Search',
    resourceUrl: getSearchMcpResourceUrl(),
    endpoint: primary ? DEFAULT_MCP_SEARCH_ENDPOINT : getSearchMcpEndpoint(),
    port: primary
      ? Number(process.env.PORT || 3000)
      : Number(process.env.FIRECRAWL_MCP_SEARCH_PORT || 3001),
    toolAllowlist: SEARCH_PROFILE_TOOLS,
    allowKeyless: false,
    // This is deliberately default-false because the image auto-deploys: the
    // existing in-process companion remains API-key compatible unless its
    // deployment explicitly enables the same profile flag used by primary.
    acceptApiKeys: !oauthOnly,
    requireManagedOAuth: oauthOnly,
    advertiseOAuth: true,
    primary,
  };
}

export function makePrimaryProfile(): ServerProfile {
  return getPrimaryEndpoint() === '/v2/mcp-search'
    ? makeSearchProfile({ primary: true })
    : makeFullProfile();
}
