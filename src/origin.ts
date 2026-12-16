import { createRequire } from 'node:module';

/**
 * The origin this server stamps on every request it makes to the Firecrawl
 * API, as the `origin` body field and the `X-Origin` header.
 *
 * It names the MCP client that connected, from the `clientInfo` the client
 * sends at initialize (fastmcp hands it to every tool call as
 * `context.client.version`), and this server's version:
 * `mcp-claude-code@3.24.1`. The `mcp-` prefix is what classifies the request
 * as MCP traffic downstream; the client name is what tells one MCP client from
 * another. A client that sends no name, or one this server cannot turn into a
 * token, reads as the server itself, which is what every request read before
 * the client name was carried.
 */

/** The origin of a request whose client is unknown, and the prefix every client origin carries. */
export const ORIGIN_SERVER = 'mcp-fastmcp';

/** The header a connection sets to name the integration it comes from. */
export const DECLARED_ORIGIN_HEADER = 'x-firecrawl-origin';

const NAME_MAX = 48;

/**
 * The slug Exobrain stamps, in its origin token and in a creator item's
 * `builtWith.harness`. Exobrain names itself `harness` in clientInfo and
 * `Harness` as its OAuth client.
 */
export const EXOBRAIN_SLUG = 'exobrain';

/** Client name slugs that stand for a product under another slug. */
const CLIENT_NAME_ALIASES: ReadonlyMap<string, string> = new Map([
  ['harness', EXOBRAIN_SLUG],
]);

/**
 * User-Agent products that name an HTTP runtime or library rather than an MCP
 * client. Their stamp is the last resort, after every other signal.
 */
const RUNTIME_PRODUCTS = new Set([
  'apache-httpasyncclient',
  'apache-httpclient',
  'aiohttp',
  'axios',
  'bun',
  'curl',
  'dart',
  'deno',
  'faraday',
  'go-http-client',
  'got',
  'guzzlehttp',
  'java-http-client',
  'ktor-client',
  'libcurl-agent',
  'mozilla',
  'node',
  'node-fetch',
  'okhttp',
  'python',
  'python-httpx',
  'python-httpx2',
  'python-requests',
  'python-urllib',
  'reqwest',
  'ruby',
  'undici',
  'wget',
]);

/** Client names SDKs send by default, which say nothing about the integration. */
const GENERIC_CLIENT_NAMES = new Set([
  'client',
  'example-client',
  'mcp',
  'mcp-client',
  'test',
  'test-client',
]);

export type ClientImplementation = {
  name?: string;
  version?: string;
};

/** What a connection says about its client besides the call's own clientInfo. */
export type ClientSignals = {
  /** The `X-Firecrawl-Origin` header. */
  declaredOrigin?: string | null;
  /** The client an earlier initialize named, for calls that do not carry it. */
  initializeClient?: ClientImplementation | null;
  /** The OAuth client id of the session, when its token resolved one. */
  oauthClientId?: string | null;
  /** The registered name of that client, read when its id is not a URL. */
  oauthClientName?: string | null;
  /** The `Origin` or `Referer` header. */
  referrer?: string | null;
};

function slugOf(name: string | undefined | null): string {
  return (name ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, NAME_MAX)
    .replace(/-+$/, '');
}

/** A client name's slug, with a product that names itself otherwise read as its own slug. */
function clientNameSlug(name: string | undefined | null): string {
  const slug = slugOf(name);
  return CLIENT_NAME_ALIASES.get(slug) ?? slug;
}

function isOwnSlug(slug: string): boolean {
  return slug === '' || slug === 'fastmcp' || slug === 'firecrawl-fastmcp';
}

/**
 * The product token of a User-Agent header (`python-httpx/0.28.1` reads as
 * `python-httpx`, `node` as `node`), slugified the same way a client name is.
 */
export function userAgentProduct(userAgent: string | null | undefined): string {
  const first = (userAgent ?? '').trim().split(/\s+/)[0] ?? '';
  return slugOf(first.split('/')[0]);
}

/** Whether a User-Agent is absent or names an HTTP runtime rather than an MCP client. */
export function isRuntimeUserAgent(userAgent: string | null | undefined): boolean {
  const product = userAgentProduct(userAgent);
  return product === '' || RUNTIME_PRODUCTS.has(product);
}

/**
 * The token an initialize client name stamps when it reaches a call only
 * through `ClientSignals.initializeClient`; empty for the server's own names
 * and the defaults SDKs send when the integration sets none.
 */
export function initializeClientSlug(name: string | null | undefined): string {
  const slug = clientNameSlug(name);
  return isOwnSlug(slug) || GENERIC_CLIENT_NAMES.has(slug) ? '' : slug;
}

function publicHost(url: string | null | undefined): string {
  let parsed: URL;
  try {
    parsed = new URL(url ?? '');
  } catch {
    return '';
  }
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (
    !host.includes('.') ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    /^[\d.]+$/.test(host) ||
    host.startsWith('[')
  ) {
    return '';
  }
  return host.replace(/^www\./, '');
}

function referrerSlug(referrer: string | null | undefined): string {
  return slugOf(publicHost(referrer));
}

/** Hosts many unrelated projects share, so the first path segment tells them apart. */
const SHARED_STATIC_HOSTS = [
  'github.io',
  'gitlab.io',
  'pages.dev',
  'netlify.app',
  'vercel.app',
];

function isHttpUrl(value: string | null | undefined): boolean {
  try {
    return /^https?:$/.test(new URL(value ?? '').protocol);
  } catch {
    return false;
  }
}

/**
 * The product an OAuth client names: a URL id by its host
 * (`https://app.example.com/oauth/client.json` reads as `app-example-com`,
 * nothing for Firecrawl's own hosts), any other id by its registered name.
 */
function oauthClientSlug(
  clientId: string | null | undefined,
  clientName: string | null | undefined
): string {
  if (!isHttpUrl(clientId)) return initializeClientSlug(clientName);
  const host = publicHost(clientId);
  if (!host || host === 'firecrawl.dev' || host.endsWith('.firecrawl.dev')) {
    return '';
  }
  if (
    !SHARED_STATIC_HOSTS.some(
      (shared) => host === shared || host.endsWith(`.${shared}`)
    )
  ) {
    return slugOf(host);
  }
  const [first = ''] = new URL(clientId ?? '').pathname
    .split('/')
    .filter(Boolean);
  const segment = slugOf(first).slice(0, NAME_MAX / 2);
  if (!segment) return slugOf(host);
  const room = NAME_MAX - segment.length - 1;
  return slugOf(`${slugOf(host).slice(0, room)}-${segment}`);
}

/**
 * `mcp-<client>@<serverVersion>`: the client name lowercased and reduced to
 * letters, digits and single dashes, cut at 48 characters. The first signal
 * that yields a token wins:
 *
 * 1. `X-Firecrawl-Origin`, as `mcp-<origin>`;
 * 2. the call's own initialize client name, as `mcp-<client>`;
 * 3. a User-Agent that names a client, as `mcp-ua-<product>`;
 * 4. a client name an earlier initialize carried, as `mcp-<client>`;
 * 5. the host of a URL OAuth client id, or the registered name of any other
 *    client, as `mcp-oauth-<host or name>` (a shared static host adds the
 *    first path segment);
 * 6. the `Origin` or `Referer` host, as `mcp-ref-<host>`;
 * 7. a runtime User-Agent (`node`, `python-httpx`), as `mcp-ua-<product>`;
 * 8. otherwise `mcp-fastmcp`.
 *
 * Signals 4 to 6 only ever replace a runtime User-Agent or a missing one, so a
 * client that stamped `mcp-ua-<product>` for a named client keeps its token.
 */
export function originForClient(
  client: ClientImplementation | null | undefined,
  serverVersion: string,
  userAgent?: string | null,
  signals: ClientSignals = {}
): string {
  const { base } = clientToken(client, userAgent, signals);
  return serverVersion ? `${base}@${serverVersion}` : base;
}

/**
 * The origin token of `originForClient` without the server version, and the
 * agent harness the winning signal names: null for a referring website, a
 * runtime User-Agent or the server itself.
 */
function clientToken(
  client: ClientImplementation | null | undefined,
  userAgent: string | null | undefined,
  signals: ClientSignals
): { base: string; harness: string | null } {
  const declared = slugOf(signals.declaredOrigin);
  const slug = clientNameSlug(client?.name);
  const product = userAgentProduct(userAgent);
  const remembered = initializeClientSlug(signals.initializeClient?.name);
  const oauthClient = oauthClientSlug(
    signals.oauthClientId,
    signals.oauthClientName
  );
  const referrer = referrerSlug(signals.referrer);
  if (!isOwnSlug(declared)) return { base: `mcp-${declared}`, harness: declared };
  if (!isOwnSlug(slug)) return { base: `mcp-${slug}`, harness: slug };
  if (product && !RUNTIME_PRODUCTS.has(product)) return { base: `mcp-ua-${product}`, harness: product };
  if (remembered) return { base: `mcp-${remembered}`, harness: remembered };
  if (oauthClient) return { base: `mcp-oauth-${oauthClient}`, harness: oauthClient };
  if (referrer) return { base: `mcp-ref-${referrer}`, harness: null };
  return { base: product ? `mcp-ua-${product}` : ORIGIN_SERVER, harness: null };
}

/** The header form of an origin, for the requests that reach the API without a body. */
export function originHeaders(origin: string): Record<string, string> {
  return { 'X-Origin': origin };
}

const { version: serverVersion } = createRequire(import.meta.url)(
  '../package.json'
) as { version: string };

/**
 * The client as fastmcp hands it to a tool call (`context.client`); its
 * `version` is the `clientInfo` the client sent at initialize, or, with
 * `perRequest` set, the `clientInfo` a protocol revision 2026-07-28 call
 * carries in its own `_meta`.
 */
export type McpClient =
  | { version?: ClientImplementation | undefined; perRequest?: boolean }
  | undefined;

/** The client signals the authenticated session carries (see SessionData). */
export type OriginSession = {
  clientUserAgent?: string;
  clientOrigin?: string;
  clientReferrer?: string;
  initializeClient?: ClientImplementation;
  oauthClientId?: string;
  oauthClientName?: string;
};

/**
 * The origin of every request a tool call makes: the call's client, the
 * client signals of the request the session was authenticated with
 * (stateless HTTP calls carry no client name), and this server's version.
 * A 2026-07-28 call's own `clientInfo` ranks with an earlier initialize's
 * client name, below a User-Agent that names a client, so a client keeps the
 * origin it had on the 2025 revisions.
 */
export function requestOrigin(
  client: McpClient,
  session?: OriginSession | undefined
): string {
  const { callClient, userAgent, signals } = requestSignals(client, session);
  return originForClient(callClient, serverVersion, userAgent, signals);
}

/** The agent harness a tool call's client names, from the same signals as its origin; null when none names one. */
export function requestHarness(
  client: McpClient,
  session?: OriginSession | undefined
): string | null {
  const { callClient, userAgent, signals } = requestSignals(client, session);
  return clientToken(callClient, userAgent, signals).harness;
}

function requestSignals(client: McpClient, session: OriginSession | undefined) {
  const perRequest = client?.perRequest === true;
  return {
    callClient: perRequest ? null : (client?.version ?? null),
    userAgent: session?.clientUserAgent,
    signals: {
      declaredOrigin: session?.clientOrigin,
      initializeClient: perRequest
        ? (client?.version ?? session?.initializeClient)
        : session?.initializeClient,
      oauthClientId: session?.oauthClientId,
      oauthClientName: session?.oauthClientName,
      referrer: session?.clientReferrer,
    } satisfies ClientSignals,
  };
}
