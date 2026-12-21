// Query-matched page passages for firecrawl_search.
//
// A search result's description comes from the index and can lag the page:
// after a US market close, quote pages still showed the prior day's close in
// their descriptions while the live page body held the new one. For the first
// few HTML results this fetches the page text and adds the windows of it that
// hold the most query terms, so the answer can come from today's page.
//
// Cost is bounded per search: at most PASSAGE_RESULTS pages, each a plain
// markdown scrape on the basic proxy with PDF parsing off (1 credit a page),
// and documents (PDF, Office, archives) are never fetched. The fetch is cut at
// PASSAGE_DEADLINE_MS; a page not back by then keeps its description only.
// Passage selection is lexical, with no model.

export const PASSAGE_RESULTS = 3;
export const PASSAGE_WINDOW_CHARS = 600;
export const PASSAGE_CAP_CHARS = 4000;
export const PASSAGE_DEADLINE_MS = 8000;
/** A cached copy younger than this is good enough; older pages are fetched live. */
export const PASSAGE_MAX_AGE_MS = 10 * 60 * 1000;

const DOCUMENT_EXTENSION = /\.(pdf|docx?|xlsx?|pptx?|odt|ods|odp|rtf|csv|zip|gz|tgz|rar|7z|epub|mp3|mp4|mov|avi|png|jpe?g|gif|webp|svg)$/i;

const STOPWORDS = new Set(
  'a an and are as at be by for from has have how in is it its of on or that the this to was what when where which who why will with today current latest now'.split(' ')
);

/** The distinct query terms passages are scored on: words of 2+ characters, operators dropped. */
export function queryTerms(query: string): string[] {
  const terms: string[] = [];
  const text = query
    .replace(/\b(site|inurl|intitle|related|filetype):\S+/gi, ' ')
    .toLowerCase();
  for (const word of text.split(/[^\p{L}\p{N}]+/u)) {
    if (word.length < 2 || STOPWORDS.has(word) || terms.includes(word)) continue;
    terms.push(word);
  }
  return terms;
}

/** Page markdown as plain readable text: images dropped, links reduced to their text. */
export function plainPageText(markdown: string): string {
  return markdown
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Every whole-word occurrence of a query term: its offset and which term it is. */
function termHits(text: string, terms: string[]): Array<{ at: number; term: number }> {
  const lower = text.toLowerCase();
  const hits: Array<{ at: number; term: number }> = [];
  terms.forEach((term, index) => {
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(term)}(?![\\p{L}\\p{N}])`, 'gu');
    for (const match of lower.matchAll(pattern)) hits.push({ at: match.index ?? 0, term: index });
  });
  return hits.sort((a, b) => a.at - b.at);
}

/**
 * The windows of `text` with the most query terms, in page order, at most
 * `cap` characters together. Candidate windows are `size` characters, laid on
 * a half-window grid and also opened a quarter window before each term
 * occurrence, so a cluster of terms is never split by the grid. A window is
 * scored by its distinct terms, then its occurrences, then how central they
 * sit; chosen windows never
 * overlap, and each holds at least one term.
 */
export function selectPassages(
  text: string,
  terms: string[],
  size = PASSAGE_WINDOW_CHARS,
  cap = PASSAGE_CAP_CHARS
): string[] {
  if (!text || !terms.length) return [];
  const hits = termHits(text, terms);
  if (!hits.length) return [];
  const lastStart = Math.max(0, text.length - size);
  const starts = new Set<number>();
  for (let start = 0; start < lastStart; start += Math.max(1, Math.floor(size / 2))) starts.add(start);
  starts.add(lastStart);
  for (const hit of hits) starts.add(Math.min(lastStart, Math.max(0, hit.at - Math.floor(size / 4))));

  const windows: Array<{ start: number; distinct: number; total: number; offCentre: number }> = [];
  let first = 0;
  for (const start of [...starts].sort((a, b) => a - b)) {
    while (first < hits.length && hits[first].at < start) first += 1;
    const seen = new Set<number>();
    let total = 0;
    let sum = 0;
    for (let i = first; i < hits.length && hits[i].at < start + size; i += 1) {
      seen.add(hits[i].term);
      total += 1;
      sum += hits[i].at;
    }
    if (total) windows.push({ start, distinct: seen.size, total, offCentre: Math.abs(sum / total - (start + size / 2)) });
  }
  // Ties go to the window whose terms sit nearest its middle, so a passage keeps the text around them.
  windows.sort((a, b) => b.distinct - a.distinct || b.total - a.total || a.offCentre - b.offCentre || a.start - b.start);
  const chosen: number[] = [];
  let used = 0;
  for (const window of windows) {
    const length = Math.min(size, text.length - window.start);
    if (used + length > cap) break;
    if (chosen.some((start) => Math.abs(start - window.start) < size)) continue;
    chosen.push(window.start);
    used += length;
  }
  return chosen
    .sort((a, b) => a - b)
    .map((start) => text.slice(start, start + size).replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

/** Whether a result URL is an HTML page worth fetching (not a document or media file). */
export function isHtmlCandidate(url: unknown): url is string {
  if (typeof url !== 'string') return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  return !DOCUMENT_EXTENSION.test(parsed.pathname);
}

type ScrapePage = (url: string, timeoutMs: number) => Promise<{ markdown?: string; creditsUsed?: number } | undefined>;

/**
 * Adds `passages` (query-matched windows of the live page text) and
 * `passagesFetchedAt` to the first PASSAGE_RESULTS HTML results in `data.web`,
 * and adds the pages' credits to `creditsUsed`. Fetch failures and pages not
 * back by the deadline are left as they were. Mutates and returns `envelope`.
 */
export async function addPagePassages<T>(envelope: T, query: string, scrapePage: ScrapePage): Promise<T> {
  const env = envelope as { data?: { web?: unknown }; creditsUsed?: unknown } | null;
  const web = env?.data?.web;
  const terms = queryTerms(query);
  if (!Array.isArray(web) || !terms.length) return envelope;
  const targets = web
    .filter(
      (result): result is Record<string, unknown> =>
        !!result &&
        typeof result === 'object' &&
        isHtmlCandidate((result as Record<string, unknown>).url) &&
        typeof (result as Record<string, unknown>).markdown !== 'string' &&
        !['developer', 'gov'].includes(String((result as Record<string, unknown>).category ?? ''))
    )
    .slice(0, PASSAGE_RESULTS);
  if (!targets.length) return envelope;

  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<'deadline'>((resolve) => {
    timer = setTimeout(() => resolve('deadline'), PASSAGE_DEADLINE_MS);
  });
  let credits = 0;
  const fetchedAt = new Date().toISOString();
  await Promise.all(
    targets.map(async (result) => {
      const page = await Promise.race([
        scrapePage(result.url as string, PASSAGE_DEADLINE_MS).catch(() => undefined),
        deadline,
      ]);
      if (!page || page === 'deadline') return;
      // The API reports a page's credits; a page that came back without a body is not counted.
      credits += typeof page.creditsUsed === 'number' ? page.creditsUsed : typeof page.markdown === 'string' ? 1 : 0;
      const passages = selectPassages(plainPageText(page.markdown ?? ''), terms);
      if (passages.length) {
        result.passages = passages;
        result.passagesFetchedAt = fetchedAt;
      }
    })
  );
  if (timer) clearTimeout(timer);
  if (credits && env) {
    env.creditsUsed = (typeof env.creditsUsed === 'number' ? env.creditsUsed : 0) + credits;
  }
  return envelope;
}

/** The /v2/scrape request one passage page costs: markdown, main content, basic proxy, no PDF parsing. */
export function passageScrapeBody(url: string, origin: string, timeoutMs: number): Record<string, unknown> {
  return {
    url,
    formats: ['markdown'],
    onlyMainContent: true,
    maxAge: PASSAGE_MAX_AGE_MS,
    proxy: 'basic',
    parsers: [],
    blockAds: true,
    timeout: timeoutMs,
    origin,
  };
}

/** A ScrapePage over the SDK's HTTP layer, reading the page markdown and its credits. */
export function httpScrapePage(client: any, origin: string): ScrapePage {
  return async (url, timeoutMs) => {
    const response = await client.http.post('/v2/scrape', passageScrapeBody(url, origin, timeoutMs), {
      timeoutMs: timeoutMs + 2000,
    });
    const data = response?.data?.data ?? response?.data;
    if (!data || typeof data !== 'object') return undefined;
    const credits = data.metadata?.creditsUsed;
    return {
      markdown: typeof data.markdown === 'string' ? data.markdown : undefined,
      ...(typeof credits === 'number' ? { creditsUsed: credits } : {}),
    };
  };
}

/** Whether a search may carry passages: an authenticated, non-ZDR, non-anonymous Firecrawl cloud search without its own page fetch. */
export function passagesAllowed({
  authenticated,
  enterprise,
  scrapeOptions,
  selfHosted,
}: {
  authenticated: boolean;
  enterprise?: unknown;
  scrapeOptions?: unknown;
  /** A self-hosted API searches live, so its results do not lag an index. */
  selfHosted?: boolean;
}): boolean {
  if (!authenticated || scrapeOptions || selfHosted) return false;
  if (process.env.FIRECRAWL_SEARCH_PASSAGES === 'false') return false;
  if (Array.isArray(enterprise) && enterprise.some((mode) => mode === 'zdr' || mode === 'anon')) return false;
  return true;
}
