export const OPT_IN_CACHE_SIZE = 50_000;
export const SESSION_SEEN_CACHE_SIZE = 200_000;
export const UTC_DAY_MS = 24 * 60 * 60_000;

export type RolloutCohort = 'treatment' | 'control';

type RolloutCacheEntry = {
  cohort: RolloutCohort;
  until: number;
  ok: boolean;
  /** When the API last gave this cohort; absent for a control no answer backs. */
  answeredAt?: number;
};

export interface CreatorRolloutCacheOptions {
  ttlMs: number;
  retryMs: number;
  /** The longest one caller waits; the lookup goes on and its answer is kept. Unset waits for it. */
  waitMs?: number;
  /** How long after the API gave it a cohort still stands in for a slow or failed lookup. */
  staleMs?: number;
  /** Whether an error is the API turning the caller away, which no earlier answer stands in for. */
  isRefusal?: (error: unknown) => boolean;
  maxEntries?: number;
  maxSeenEntries?: number;
  now?: () => number;
}

/** Integer UTC day index corresponding to the UTC calendar date of `timestampMs`. */
export function utcDay(timestampMs: number): number {
  return Math.floor(timestampMs / UTC_DAY_MS);
}

/** Reads an entry and refreshes its recency for LRU eviction. */
export function lruGet<V>(cache: Map<string, V>, key: string): V | undefined {
  if (!cache.has(key)) return undefined;
  const value = cache.get(key) as V;
  cache.delete(key);
  cache.set(key, value);
  return value;
}

/** Inserts or updates an entry as most recently used, evicting the oldest past `maxEntries`. */
export function lruSet<V>(
  cache: Map<string, V>,
  key: string,
  value: V,
  maxEntries = OPT_IN_CACHE_SIZE
): void {
  if (!(maxEntries > 0)) {
    cache.delete(key);
    return;
  }
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > maxEntries) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/** Checks whether `key` is in `set` and refreshes its recency on a hit. */
export function lruHas(set: Set<string>, key: string): boolean {
  if (!set.has(key)) return false;
  set.delete(key);
  set.add(key);
  return true;
}

/** Inserts a key into a bounded set as most recently used, evicting the oldest past `maxEntries`. */
export function lruAdd(
  set: Set<string>,
  key: string,
  maxEntries = OPT_IN_CACHE_SIZE
): void {
  if (!(maxEntries > 0)) {
    set.delete(key);
    return;
  }
  set.delete(key);
  set.add(key);
  while (set.size > maxEntries) {
    const oldest = set.keys().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

function notify(fn: () => void): void {
  try {
    fn();
  } catch {
    // Best-effort event notification; never disrupt cohort resolution.
  }
}

/** The API turned the caller away, or has no rollout: a definite answer, unlike an outage. */
export function isRolloutRefusal(error: unknown): boolean {
  return [401, 403, 404].includes((error as { status?: number } | undefined)?.status ?? 0);
}

/**
 * Bounded LRU cache for creator rollout cohort lookups with decoupled
 * per-UTC-day `session_seen` deduplication. Concurrent lookups for the same key
 * share one upstream call, and settled entries store plain values rather than promises.
 */
export function createCreatorRolloutCache(options: CreatorRolloutCacheOptions) {
  const maxEntries = options.maxEntries ?? OPT_IN_CACHE_SIZE;
  const maxSeenEntries =
    options.maxSeenEntries ?? Math.max(maxEntries, SESSION_SEEN_CACHE_SIZE);
  const now = options.now ?? Date.now;
  const entries = new Map<string, RolloutCacheEntry>();
  const inflight = new Map<string, Promise<RolloutCohort>>();
  const seenKeys = new Set<string>();
  let seenDay: number | undefined;

  function recordSessionSeen(key: string, day: number): boolean {
    if (seenDay === undefined || day > seenDay) {
      seenDay = day;
      seenKeys.clear();
    }
    if (lruHas(seenKeys, key)) return false;
    lruAdd(seenKeys, key, maxSeenEntries);
    return true;
  }

  /** The cohort to use while the API gives none: its last answer if recent enough, else control. */
  function fallback(key: string, at: number): RolloutCohort {
    const last = entries.get(key);
    return last?.answeredAt !== undefined && at - last.answeredAt < (options.staleMs ?? 0) ? last.cohort : 'control';
  }

  function settledWithin(key: string, request: Promise<RolloutCohort>): Promise<RolloutCohort> {
    if (options.waitMs === undefined) return request;
    let timer: ReturnType<typeof setTimeout>;
    const late = new Promise<RolloutCohort>((resolve) => {
      timer = setTimeout(() => resolve(fallback(key, now())), options.waitMs);
    });
    return Promise.race([request, late]).finally(() => clearTimeout(timer));
  }

  return {
    get(
      key: string,
      load: () => Promise<RolloutCohort>,
      onSessionSeen: () => void
    ): Promise<RolloutCohort> {
      const at = now();
      const cached = entries.get(key);
      if (cached && at < cached.until) {
        entries.delete(key);
        entries.set(key, cached);
        if (cached.ok && recordSessionSeen(key, utcDay(at))) {
          notify(onSessionSeen);
        }
        return Promise.resolve(cached.cohort);
      }

      const pending = inflight.get(key);
      if (pending) return settledWithin(key, pending);

      let loaded: Promise<RolloutCohort>;
      try {
        loaded = load();
      } catch (error) {
        loaded = Promise.reject(error);
      }

      const request = loaded.then(
        (cohort) => {
          inflight.delete(key);
          const doneAt = now();
          lruSet(
            entries,
            key,
            { cohort, until: doneAt + options.ttlMs, ok: true, answeredAt: doneAt },
            maxEntries
          );
          if (recordSessionSeen(key, utcDay(doneAt))) notify(onSessionSeen);
          return cohort;
        },
        (error) => {
          inflight.delete(key);
          if (options.isRefusal?.(error)) entries.delete(key);
          const doneAt = now();
          const cohort = fallback(key, doneAt);
          const answeredAt = entries.get(key)?.answeredAt;
          const staleAt = (answeredAt ?? -Infinity) + (options.staleMs ?? 0);
          const retryAt = doneAt + options.retryMs;
          // An earlier answer still in use is not kept past its own limit.
          const until = doneAt < staleAt ? Math.min(retryAt, staleAt) : retryAt;
          lruSet(
            entries,
            key,
            { cohort, until, ok: false, answeredAt },
            maxEntries
          );
          return cohort;
        }
      );
      inflight.set(key, request);
      return settledWithin(key, request);
    },
    get size(): number {
      return entries.size;
    },
    get seenSize(): number {
      return seenKeys.size;
    },
  };
}
