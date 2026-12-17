// Live-price provider ranking for firecrawl_search.
//
// For a question about a security's current or closing price, the web
// results' descriptions lag the market: after a US close, quote pages still
// showed the prior day's close for hours. Two Alexandria providers answer it
// from a live quote. A live-price search puts them first in `data.tools`:
// finance-yahoo-com equities/quote, then twelvedata prices/quote. When the
// search did not match them, their compact catalogue entries are read from
// the library (discovery is free) beside the search and added at the front.
// Nothing else in the response changes, and no provider is run.

export const LIVE_PRICE_PROVIDERS = [
  { provider: 'finance-yahoo-com', capability: 'equities/quote' },
  { provider: 'twelvedata', capability: 'prices/quote' },
] as const;

/** How long the catalogue read may add to a search before it is left out. */
export const LIVE_PRICE_LOOKUP_MS = 4000;

const PRICE_WORDS = /\b(prices?|quotes?|clos(e|ed|es|ing)|trading at|last (trade|sale)|share value)\b/i;
const SECURITY_WORDS = /\b(stocks?|shares?|equit(y|ies)|etfs?|tickers?|nasdaq|nyse|amex|otc|futures?)\b/i;
const NOT_LIVE = /\b(histor(y|ic|ical)|chart|since|annual|monthly|weekly|52[- ]?week|all[- ]time|ytd|year[- ]to[- ]date|forecasts?|predictions?|targets?|in (19|20)\d\d|(19|20)\d\d[- ](19|20)\d\d)\b/i;
// Upper-case words that look like tickers but rarely are, in a price question.
const NOT_TICKERS = new Set(['A', 'I', 'US', 'USA', 'UK', 'EU', 'AI', 'CEO', 'CFO', 'IPO', 'GDP', 'CPI', 'PPI', 'USD', 'EUR', 'GBP', 'JPY', 'ET', 'EST', 'EDT', 'PT', 'PST', 'UTC', 'AM', 'PM', 'Q1', 'Q2', 'Q3', 'Q4']);

/** Whether a search query asks for a security's current or closing price. */
export function isLivePriceQuery(query: unknown): boolean {
  if (typeof query !== 'string' || !query.trim()) return false;
  if (!PRICE_WORDS.test(query) || NOT_LIVE.test(query)) return false;
  if (SECURITY_WORDS.test(query)) return true;
  const tickers = query.match(/(?<![\p{L}\p{N}$])\$?[A-Z]{1,5}(\.[A-Z]{1,2})?(?![\p{L}\p{N}])/gu) ?? [];
  return tickers.some((token) => !NOT_TICKERS.has(token.replace(/^\$/, '')));
}

type ToolEntry = Record<string, unknown> & { provider?: unknown; capability?: unknown };

const key = (entry: { provider?: unknown; capability?: unknown }) => `${entry.provider}/${entry.capability}`;

/** A catalogue item as the compact entry `data.tools` carries: provider, capability and description. */
function compactEntry(item: ToolEntry): ToolEntry | undefined {
  if (typeof item?.provider !== 'string' || typeof item?.capability !== 'string') return undefined;
  return {
    provider: item.provider,
    capability: item.capability,
    ...(typeof item.description === 'string' ? { description: item.description } : {}),
  };
}

/**
 * Puts the live-price providers first in `envelope.data.tools`, in
 * LIVE_PRICE_PROVIDERS order: an entry the search returned keeps its own
 * fields; one it did not is taken from `catalogue` (compact items). Other
 * tools keep their order after them. Mutates and returns `envelope`.
 */
export function rankLivePriceProviders<T>(envelope: T, catalogue: ToolEntry[] = []): T {
  const env = envelope as { data?: Record<string, unknown> } | null;
  if (!env || typeof env !== 'object') return envelope;
  const data = env.data;
  if (!data || typeof data !== 'object') return envelope;
  // No tools group means Alexandria was not searched (or was refused and
  // dropped), so there is nothing to rank and nothing the caller could run.
  if (!Array.isArray(data.tools)) return envelope;
  const tools = data.tools as ToolEntry[];
  const wanted = new Set(LIVE_PRICE_PROVIDERS.map(key));
  const front: ToolEntry[] = [];
  for (const target of LIVE_PRICE_PROVIDERS) {
    const own = tools.find((tool) => tool && key(tool) === key(target));
    const listed = own ?? catalogue.map(compactEntry).find((item) => item && key(item) === key(target));
    if (listed) front.push(listed);
  }
  if (!front.length) return envelope;
  data.tools = [...front, ...tools.filter((tool) => !(tool && wanted.has(key(tool))))];
  return envelope;
}

/** Whether a search may rank the live-price providers: Alexandria in its sources, no category, not switched off. */
export function livePriceRankingAllowed({
  query,
  alexandria,
  categories,
}: {
  query: unknown;
  alexandria: boolean;
  categories?: unknown;
}): boolean {
  if (process.env.FIRECRAWL_SEARCH_PRICE_PROVIDERS === 'false') return false;
  if (!alexandria) return false;
  if (Array.isArray(categories) && categories.length) return false;
  return isLivePriceQuery(query);
}

/**
 * Reads the compact catalogue entries of the live-price providers through the
 * library's find-tools capability (free). Resolves to [] on any failure or
 * after LIVE_PRICE_LOOKUP_MS, so a search never waits on it for long.
 */
export async function fetchLivePriceEntries(client: any, origin: string): Promise<ToolEntry[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<ToolEntry[]>((resolve) => {
    timer = setTimeout(() => resolve([]), LIVE_PRICE_LOOKUP_MS);
  });
  const lookup = (async () => {
    const response = await client.http.post(
      '/v2/scrape',
      {
        alexandria: {
          provider: 'firecrawl',
          capability: 'find-tools',
          options: {
            providers: LIVE_PRICE_PROVIDERS.map((p) => p.provider),
            capabilities: LIVE_PRICE_PROVIDERS.map((p) => p.capability),
            expand: [],
            level: 'tools',
            limit: LIVE_PRICE_PROVIDERS.length,
          },
        },
        origin,
      },
      { timeoutMs: LIVE_PRICE_LOOKUP_MS }
    );
    const body = response?.data?.data ?? response?.data;
    const items = body?.alexandria?.[0]?.data?.items;
    return Array.isArray(items) ? (items as ToolEntry[]) : [];
  })().catch(() => [] as ToolEntry[]);
  try {
    return await Promise.race([lookup, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
