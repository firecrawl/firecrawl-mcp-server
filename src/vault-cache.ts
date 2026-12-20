export const OPT_IN_CACHE_SIZE = 50_000;
export const UTC_DAY_MS = 24 * 60 * 60_000;

export type RolloutCohort = 'treatment' | 'control';

type RolloutCacheEntry = {
  cohort: RolloutCohort;
  until: number;
  ok: boolean;
  seenDay: number | undefined;
};

export interface CreatorRolloutCacheOptions {
  ttlMs: number;
  retryMs: number;
  maxEntries?: number;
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

function latestDay(
  a: number | undefined,
  b: number | undefined
): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.max(a, b);
}

function notify(fn: () => void): void {
  try {
    fn();
  } catch {
    // Best-effort event notification; never disrupt cohort resolution.
  }
}

/**
 * Bounded LRU cache for creator rollout cohort lookups with per-UTC-day
 * `session_seen` deduplication. Concurrent lookups for the same key share
 * one upstream call, and settled entries store plain values rather than promises.
 */
export function createCreatorRolloutCache(options: CreatorRolloutCacheOptions) {
  const maxEntries = options.maxEntries ?? OPT_IN_CACHE_SIZE;
  const now = options.now ?? Date.now;
  const entries = new Map<string, RolloutCacheEntry>();
  const inflight = new Map<string, Promise<RolloutCohort>>();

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
        if (cached.ok) {
          const day = utcDay(at);
          if (cached.seenDay === undefined || day > cached.seenDay) {
            cached.seenDay = day;
            notify(onSessionSeen);
          }
        }
        return Promise.resolve(cached.cohort);
      }

      const pending = inflight.get(key);
      if (pending) return pending;

      const prevSeenDay = cached?.seenDay;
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
          const day = utcDay(doneAt);
          const seenDay = latestDay(prevSeenDay, entries.get(key)?.seenDay);
          const alreadySeen = seenDay !== undefined && seenDay >= day;
          lruSet(
            entries,
            key,
            {
              cohort,
              until: doneAt + options.ttlMs,
              ok: true,
              seenDay: latestDay(seenDay, day),
            },
            maxEntries
          );
          if (!alreadySeen) notify(onSessionSeen);
          return cohort;
        },
        () => {
          inflight.delete(key);
          const doneAt = now();
          const seenDay = latestDay(prevSeenDay, entries.get(key)?.seenDay);
          lruSet(
            entries,
            key,
            {
              cohort: 'control',
              until: doneAt + options.retryMs,
              ok: false,
              seenDay,
            },
            maxEntries
          );
          return 'control' as const;
        }
      );
      inflight.set(key, request);
      return request;
    },
    get size(): number {
      return entries.size;
    },
  };
}
