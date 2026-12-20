export const OPT_IN_CACHE_SIZE = 50_000;
export const SESSION_SEEN_CACHE_SIZE = 200_000;
export const UTC_DAY_MS = 24 * 60 * 60_000;

export type RolloutCohort = 'treatment' | 'control';

type RolloutCacheEntry = {
  cohort: RolloutCohort;
  until: number;
  ok: boolean;
};

export interface CreatorRolloutCacheOptions {
  ttlMs: number;
  retryMs: number;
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
      if (pending) return pending;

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
            { cohort, until: doneAt + options.ttlMs, ok: true },
            maxEntries
          );
          if (recordSessionSeen(key, utcDay(doneAt))) notify(onSessionSeen);
          return cohort;
        },
        () => {
          inflight.delete(key);
          const doneAt = now();
          lruSet(
            entries,
            key,
            { cohort: 'control', until: doneAt + options.retryMs, ok: false },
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
    get seenSize(): number {
      return seenKeys.size;
    },
  };
}
