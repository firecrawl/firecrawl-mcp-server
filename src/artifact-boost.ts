/** A published creator artifact, as the artifact store returns it for one query. */
export type PublishedArtifact = {
  /** Stable artifact id in the store. */
  id: string;
  /** The shareable `/@handle/slug` link. */
  url: string;
  title: string;
  description: string;
  /** Creator handle, without the `@`. */
  handle: string;
  /** Model and agent app the artifact was built with. */
  builtWith: { model: string; harness?: string };
  /** ISO 8601 date the artifact was built or last re-verified. */
  builtAt: string;
  /** Query relevance in [0, 1], computed by the store. */
  relevance: number;
  /** Auto-mirrored copies of content already on the web; never boosted. */
  mirrored?: boolean;
};

/** Where the boost reads published artifacts from. */
export interface ArtifactSource {
  /** Best matches for a query, at most `limit`, each at or above `minRelevance`. */
  match(request: {
    query: string;
    limit: number;
    minRelevance: number;
    signal: AbortSignal;
  }): Promise<PublishedArtifact[]>;
  /** Called with the artifacts a search showed. Ids and positions only, never the query. Must not throw. */
  recordImpressions?(event: {
    searchId?: string;
    artifacts: Array<{ id: string; position: number }>;
  }): void;
}

export interface ArtifactBoostConfig {
  source: ArtifactSource;
  /** Share of eligible searches boosted, 0 to 100. Defaults to 0 (off). */
  trafficPercent?: number;
  /** Lowest relevance shown. Defaults to 0.75. */
  minRelevance?: number;
  /** Most artifacts added to one search, clamped to 1-3. Defaults to 3. */
  maxArtifacts?: number;
  /** Kill switch: the boost stops while `rate()` (0 to 1, undefined when unknown) is above `cap`. */
  badFeedback?: { rate: () => number | undefined; cap: number };
  /** How long a search waits for the store, from the start of the call. Defaults to 300 ms. */
  timeoutMs?: number;
  /** Random number in [0, 1) used for the traffic split. Defaults to Math.random. */
  sample?: () => number;
}

export const ARTIFACT_BOOST_MAX = 3;
export const ARTIFACT_BOOST_MIN_RELEVANCE = 0.75;
const ARTIFACT_BOOST_TIMEOUT_MS = 300;

/** Placeholder until the publish tool and Exchange query exist: matches nothing. */
export const unpublishedArtifactSource: ArtifactSource = { match: async () => [] };

/** The firecrawl_search arguments that decide whether a call may be boosted. */
export type ArtifactBoostSearch = {
  query: string;
  sources: unknown[];
  categories?: unknown;
  includeDomains?: unknown;
  excludeDomains?: unknown;
  enterprise?: unknown;
  scrapeOptions?: unknown;
};

export type ArtifactBoostRun = {
  /** Appends the matched artifacts to `data.web`; returns the envelope unchanged when none qualify. */
  apply<T>(envelope: T): Promise<T>;
};

function clampedMax(config: ArtifactBoostConfig): number {
  const max = Math.floor(config.maxArtifacts ?? ARTIFACT_BOOST_MAX);
  return Math.min(ARTIFACT_BOOST_MAX, Math.max(1, Number.isFinite(max) ? max : ARTIFACT_BOOST_MAX));
}

/** False when the traffic setting is 0 or the bad-feedback cap has tripped; an unreadable rate counts as tripped. */
export function artifactBoostEnabled(config: ArtifactBoostConfig | undefined): boolean {
  if (!config || !((config.trafficPercent ?? 0) > 0)) return false;
  if (!config.badFeedback) return true;
  let rate: number | undefined;
  try {
    rate = config.badFeedback.rate();
  } catch {
    return false;
  }
  if (rate === undefined) return true;
  return Number.isFinite(rate) && rate <= config.badFeedback.cap;
}

/** Only plain web searches are boosted: no category, domain allow-list, ZDR or page fetching. */
export function artifactBoostEligible(search: ArtifactBoostSearch): boolean {
  if (!search.query.trim()) return false;
  const web = search.sources.some(
    (source) => source === 'web' || (source as { type?: unknown } | null)?.type === 'web'
  );
  if (!web) return false;
  if (Array.isArray(search.categories) ? search.categories.length : search.categories) return false;
  if (Array.isArray(search.includeDomains) && search.includeDomains.length) return false;
  if (Array.isArray(search.enterprise) && search.enterprise.includes('zdr')) return false;
  return !search.scrapeOptions;
}

function hostOf(url: string): string | undefined {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return undefined;
  }
}

function excludedHost(host: string, excludeDomains: unknown): boolean {
  if (!Array.isArray(excludeDomains)) return false;
  return excludeDomains.some((domain) => {
    if (typeof domain !== 'string') return false;
    const d = domain.toLowerCase().replace(/^www\./, '');
    return host === d || host.endsWith(`.${d}`);
  });
}

/**
 * Appends qualifying artifacts to the end of `data.web` as `category: "creator"`
 * rows, so `data.web` holds at most `max` creator rows in all. Existing results
 * keep their order, so stamped positions stay valid.
 */
export function appendArtifacts<T>(
  envelope: T,
  artifacts: PublishedArtifact[],
  {
    max = ARTIFACT_BOOST_MAX,
    minRelevance = ARTIFACT_BOOST_MIN_RELEVANCE,
    excludeDomains,
  }: { max?: number; minRelevance?: number; excludeDomains?: unknown } = {}
): { envelope: T; added: Array<{ id: string; position: number }> } {
  const data = (envelope as { data?: unknown } | null)?.data as Record<string, unknown> | undefined;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { envelope, added: [] };
  const web = data.web === undefined ? [] : data.web;
  if (!Array.isArray(web)) return { envelope, added: [] };

  const seen = new Set(
    web.map((result) => (result as { url?: unknown } | null)?.url).filter((url): url is string => typeof url === 'string')
  );
  const room =
    Math.min(ARTIFACT_BOOST_MAX, max) -
    web.filter((result) => (result as { category?: unknown } | null)?.category === 'creator').length;
  if (room <= 0) return { envelope, added: [] };
  const picked = artifacts
    .filter((artifact) => {
      if (artifact.mirrored) return false;
      if (!(artifact.relevance >= minRelevance)) return false;
      if (!artifact.builtWith?.model || !artifact.builtAt || seen.has(artifact.url)) return false;
      const host = hostOf(artifact.url);
      return host !== undefined && !excludedHost(host, excludeDomains);
    })
    .sort((a, b) => b.relevance - a.relevance)
    .filter((artifact) => !seen.has(artifact.url) && (seen.add(artifact.url), true))
    .slice(0, room);
  if (!picked.length) return { envelope, added: [] };

  const added = picked.map((artifact, i) => ({ id: artifact.id, position: web.length + i + 1 }));
  const boosted = {
    ...(envelope as object),
    data: {
      ...data,
      web: [
        ...web,
        ...picked.map((artifact) => ({
          url: artifact.url,
          title: artifact.title,
          description: artifact.description,
          category: 'creator',
          creator: `@${artifact.handle}`,
          builtWith: artifact.builtWith,
          builtAt: artifact.builtAt,
        })),
      ],
    },
  } as T;
  return { envelope: boosted, added };
}

/**
 * Starts the artifact lookup for one firecrawl_search call, in parallel with the
 * search itself. Undefined when the boost is off, the call is ineligible, or the
 * call falls outside the traffic share.
 */
export function startArtifactBoost(
  config: ArtifactBoostConfig | undefined,
  search: ArtifactBoostSearch
): ArtifactBoostRun | undefined {
  if (!config || !artifactBoostEnabled(config) || !artifactBoostEligible(search)) return undefined;
  const percent = Math.min(100, config.trafficPercent ?? 0);
  if (!((config.sample ?? Math.random)() * 100 < percent)) return undefined;

  const max = clampedMax(config);
  const minRelevance = config.minRelevance ?? ARTIFACT_BOOST_MIN_RELEVANCE;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<PublishedArtifact[]>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve([]);
    }, config.timeoutMs ?? ARTIFACT_BOOST_TIMEOUT_MS);
    timer.unref?.();
  });
  const matched = Promise.race([
    config.source
      .match({ query: search.query, limit: max, minRelevance, signal: controller.signal })
      .then((artifacts) => (Array.isArray(artifacts) ? artifacts : []))
      .catch(() => [] as PublishedArtifact[]),
    timedOut,
  ]).finally(() => clearTimeout(timer));

  return {
    async apply<T>(envelope: T): Promise<T> {
      const artifacts = await matched;
      if (!artifacts.length || (envelope as { success?: unknown } | null)?.success === false) return envelope;
      const result = appendArtifacts(envelope, artifacts, {
        max,
        minRelevance,
        excludeDomains: search.excludeDomains,
      });
      if (result.added.length) {
        const searchId = (result.envelope as { id?: unknown }).id;
        try {
          config.source.recordImpressions?.({
            searchId: typeof searchId === 'string' ? searchId : undefined,
            artifacts: result.added,
          });
        } catch {
          // Impression logging never fails a search.
        }
      }
      return result.envelope;
    },
  };
}
