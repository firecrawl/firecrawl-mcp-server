import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createCreatorRolloutCache,
  isRolloutRefusal,
  lruAdd,
  lruGet,
  lruHas,
  lruSet,
  OPT_IN_CACHE_SIZE,
  SESSION_SEEN_CACHE_SIZE,
  UTC_DAY_MS,
  utcDay,
} from '../dist/vault-cache.js';

function fakeClock(start = Date.UTC(2026, 11, 20, 12, 0, 0)) {
  let now = start;
  return {
    now: () => now,
    advance: (ms) => {
      now += ms;
    },
    set: (ts) => {
      now = ts;
    },
  };
}

test('OPT_IN_CACHE_SIZE is 50,000, holds >1,000 entries up to 50,000 LRU, and preserves same-day session_seen past cohort eviction', async () => {
  assert.equal(OPT_IN_CACHE_SIZE, 50_000);
  assert.equal(SESSION_SEEN_CACHE_SIZE, 200_000);
  const clock = fakeClock();
  const cache = createCreatorRolloutCache({
    ttlMs: 15 * 60_000,
    retryMs: 60_000,
    now: clock.now,
  });

  let lookups = 0;
  let seen = 0;
  const load = async () => {
    lookups += 1;
    return 'control';
  };
  const onSeen = () => {
    seen += 1;
  };

  // Insert 50,000 unique keys: all stay cached with no premature eviction past 1,000.
  for (let i = 0; i < OPT_IN_CACHE_SIZE; i++) {
    await cache.get('k-' + i, load, onSeen);
  }
  assert.equal(cache.size, OPT_IN_CACHE_SIZE);
  assert.equal(cache.seenSize, OPT_IN_CACHE_SIZE);
  assert.equal(lookups, OPT_IN_CACHE_SIZE);
  assert.equal(seen, OPT_IN_CACHE_SIZE);

  // Reading key 0 promotes it to most recently used (LRU, not FIFO).
  await cache.get('k-0', load, onSeen);
  assert.equal(lookups, OPT_IN_CACHE_SIZE, 'key 0 is still cached');
  assert.equal(seen, OPT_IN_CACHE_SIZE);

  // Reading key 1,500 is also a cache hit (was previously evicted at 1,000).
  await cache.get('k-1500', load, onSeen);
  assert.equal(lookups, OPT_IN_CACHE_SIZE, 'key 1500 is still cached');

  // Inserting one more key past 50,000 evicts key 1 (the least recently used), not key 0.
  await cache.get('k-overflow', load, onSeen);
  assert.equal(cache.size, OPT_IN_CACHE_SIZE);
  assert.equal(cache.seenSize, OPT_IN_CACHE_SIZE + 1);
  assert.equal(lookups, OPT_IN_CACHE_SIZE + 1);
  assert.equal(seen, OPT_IN_CACHE_SIZE + 1);

  await cache.get('k-0', load, onSeen);
  assert.equal(lookups, OPT_IN_CACHE_SIZE + 1, 'promoted key 0 survived eviction');

  // Key 1 was evicted from cohort cache so it refreshes, but same-day session_seen stays deduplicated.
  await cache.get('k-1', load, onSeen);
  assert.equal(lookups, OPT_IN_CACHE_SIZE + 2, 'least recently used key 1 was evicted from cohort cache');
  assert.equal(seen, OPT_IN_CACHE_SIZE + 1, 'same-day session_seen survived cohort eviction');
  assert.equal(cache.size, OPT_IN_CACHE_SIZE);

  // Crossing UTC midnight clears the prior day's seen set and emits again.
  clock.set(Date.UTC(2026, 11, 21, 0, 1, 0));
  await cache.get('k-1', load, onSeen);
  assert.equal(cache.seenSize, 1);
  assert.equal(seen, OPT_IN_CACHE_SIZE + 2);
});

test('repeated calls within the same UTC day emit session_seen only once even across TTL expiry', async () => {
  const clock = fakeClock(Date.UTC(2026, 11, 20, 10, 0, 0));
  const cache = createCreatorRolloutCache({
    ttlMs: 15 * 60_000,
    retryMs: 60_000,
    now: clock.now,
  });

  let lookups = 0;
  let seen = 0;
  let nextCohort = 'control';
  const load = async () => {
    lookups += 1;
    return nextCohort;
  };
  const onSeen = () => {
    seen += 1;
  };

  assert.equal(await cache.get('team-a', load, onSeen), 'control');
  assert.equal(lookups, 1);
  assert.equal(seen, 1);

  // Within TTL: cached, no lookup, no session_seen.
  clock.advance(5 * 60_000);
  assert.equal(await cache.get('team-a', load, onSeen), 'control');
  assert.equal(lookups, 1);
  assert.equal(seen, 1);

  // Past 15-minute TTL on the same UTC day: cohort refreshes, session_seen stays deduplicated.
  nextCohort = 'treatment';
  clock.advance(11 * 60_000);
  assert.equal(await cache.get('team-a', load, onSeen), 'treatment');
  assert.equal(lookups, 2);
  assert.equal(seen, 1);

  // Multiple TTL refreshes throughout the same UTC day never re-emit session_seen.
  clock.advance(2 * 60 * 60_000);
  assert.equal(await cache.get('team-a', load, onSeen), 'treatment');
  clock.advance(3 * 60 * 60_000);
  assert.equal(await cache.get('team-a', load, onSeen), 'treatment');
  assert.equal(lookups, 4);
  assert.equal(seen, 1);
});

test('rolling over to a new UTC day emits session_seen again after TTL expiry and on cache hits', async () => {
  const clock = fakeClock(Date.UTC(2026, 11, 20, 23, 50, 0));
  const cache = createCreatorRolloutCache({
    ttlMs: 15 * 60_000,
    retryMs: 60_000,
    now: clock.now,
  });

  let lookups = 0;
  let seen = 0;
  const load = async () => {
    lookups += 1;
    return 'treatment';
  };
  const onSeen = () => {
    seen += 1;
  };

  // Day 1 at 23:50 UTC.
  assert.equal(await cache.get('team-a', load, onSeen), 'treatment');
  assert.equal(lookups, 1);
  assert.equal(seen, 1);

  // Day 2 at 00:02 UTC (still within 15-min cohort TTL): cache hit emits session_seen for the new UTC day.
  clock.set(Date.UTC(2026, 11, 21, 0, 2, 0));
  assert.equal(await cache.get('team-a', load, onSeen), 'treatment');
  assert.equal(lookups, 1);
  assert.equal(seen, 2);

  // Subsequent TTL refresh later on Day 2 does not duplicate Day 2's session_seen.
  clock.set(Date.UTC(2026, 11, 21, 0, 20, 0));
  assert.equal(await cache.get('team-a', load, onSeen), 'treatment');
  assert.equal(lookups, 2);
  assert.equal(seen, 2);

  // Day 3 after TTL expiry emits session_seen once again.
  clock.set(Date.UTC(2026, 11, 22, 8, 0, 0));
  assert.equal(await cache.get('team-a', load, onSeen), 'treatment');
  assert.equal(lookups, 3);
  assert.equal(seen, 3);

  // Minor backward clock skew across midnight does not re-emit.
  clock.set(Date.UTC(2026, 11, 21, 23, 59, 59));
  assert.equal(await cache.get('team-a', load, onSeen), 'treatment');
  assert.equal(seen, 3);
});

test('failed lookups do not emit session_seen, retry after retryMs, and preserve prior same-day dedupe', async () => {
  const clock = fakeClock(Date.UTC(2026, 11, 20, 23, 59, 30));
  const cache = createCreatorRolloutCache({
    ttlMs: 15 * 60_000,
    retryMs: 60_000,
    now: clock.now,
  });

  let lookups = 0;
  let seen = 0;
  let fail = true;
  const load = async () => {
    lookups += 1;
    if (fail) throw new Error('timeout');
    return 'treatment';
  };
  const onSeen = () => {
    seen += 1;
  };

  assert.equal(await cache.get('team-err', load, onSeen), 'control');
  assert.equal(lookups, 1);
  assert.equal(seen, 0);

  // Crossing UTC midnight while still inside the retry window must not emit session_seen.
  clock.advance(40_000);
  assert.equal(await cache.get('team-err', load, onSeen), 'control');
  assert.equal(lookups, 1);
  assert.equal(seen, 0);

  // After retryMs, lookup succeeds and emits session_seen once.
  fail = false;
  clock.advance(25_000);
  assert.equal(await cache.get('team-err', load, onSeen), 'treatment');
  assert.equal(lookups, 2);
  assert.equal(seen, 1);

  // A later transient failure on the same UTC day does not clear the day's dedupe state.
  fail = true;
  clock.advance(16 * 60_000);
  assert.equal(await cache.get('team-err', load, onSeen), 'control');
  assert.equal(lookups, 3);
  assert.equal(seen, 1);

  fail = false;
  clock.advance(65_000);
  assert.equal(await cache.get('team-err', load, onSeen), 'treatment');
  assert.equal(lookups, 4);
  assert.equal(seen, 1);
});

test('a lookup slower than waitMs is control for its caller, and its answer serves the next one', async () => {
  const cache = createCreatorRolloutCache({ ttlMs: 15 * 60_000, retryMs: 60_000, waitMs: 20 });
  let answer;
  let lookups = 0;
  let seen = 0;
  const load = () => {
    lookups += 1;
    return new Promise((resolve) => {
      answer = resolve;
    });
  };
  const get = () => cache.get('team-slow', load, () => { seen += 1; });
  assert.equal(await get(), 'control');
  assert.equal(await get(), 'control', 'a caller during the same lookup waits no longer');
  answer('treatment');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await get(), 'treatment');
  assert.equal(lookups, 1);
  assert.equal(seen, 1);
});

test('the last answer stands in for a slow or failed refresh until staleMs', async () => {
  const clock = fakeClock();
  const cache = createCreatorRolloutCache({ ttlMs: 15 * 60_000, retryMs: 60_000, waitMs: 20, staleMs: 60 * 60_000, now: clock.now });
  const seen = () => {};
  assert.equal(await cache.get('team', async () => 'treatment', seen), 'treatment');
  clock.advance(16 * 60_000);
  let fail;
  const slow = () => new Promise((_, reject) => { fail = reject; });
  assert.equal(await cache.get('team', slow, seen), 'treatment', 'a slow refresh');
  fail(new Error('timeout'));
  await new Promise((resolve) => setImmediate(resolve));
  const failing = async () => { throw new Error('down'); };
  assert.equal(await cache.get('team', failing, seen), 'treatment', 'the failed refresh, kept for retryMs');
  clock.advance(2 * 60_000);
  assert.equal(await cache.get('team', failing, seen), 'treatment', 'a second failure');
  clock.advance(60 * 60_000);
  assert.equal(await cache.get('team', failing, seen), 'control', 'an answer older than staleMs');
  clock.advance(2 * 60_000);
  assert.equal(await cache.get('team', async () => 'control', seen), 'control');
  clock.advance(16 * 60_000);
  assert.equal(await cache.get('team', failing, seen), 'control', 'a control answer stands in as control');
});

for (const status of [401, 403, 404]) {
  test(`a ${status} drops the last answer, and a later outage does not bring it back`, async () => {
    const clock = fakeClock();
    const cache = createCreatorRolloutCache({
      ttlMs: 15 * 60_000,
      retryMs: 60_000,
      staleMs: 60 * 60_000,
      isRefusal: isRolloutRefusal,
      now: clock.now,
    });
    const get = (load) => cache.get('team', load, () => {});
    const failWith = (code) => async () => { throw Object.assign(new Error('no'), { status: code }); };
    assert.equal(await get(async () => 'treatment'), 'treatment');
    clock.advance(16 * 60_000);
    assert.equal(await get(failWith(503)), 'treatment');
    clock.advance(2 * 60_000);
    assert.equal(await get(failWith(status)), 'control');
    clock.advance(2 * 60_000);
    assert.equal(await get(failWith(503)), 'control');
  });
}

test('an earlier answer is not kept past staleMs by a long retry', async () => {
  const clock = fakeClock();
  const cache = createCreatorRolloutCache({ ttlMs: 1_000, retryMs: 60_000, staleMs: 5_000, now: clock.now });
  let lookups = 0;
  const failing = async () => { lookups += 1; throw new Error('down'); };
  await cache.get('team', async () => 'treatment', () => {});
  clock.advance(2_000);
  assert.equal(await cache.get('team', failing, () => {}), 'treatment');
  clock.advance(3_000);
  assert.equal(await cache.get('team', failing, () => {}), 'control');
  clock.advance(59_000);
  assert.equal(await cache.get('team', failing, () => {}), 'control');
  assert.equal(lookups, 2, 'without an answer to use, retryMs holds');
});

test('concurrent lookups for the same key share one upstream load and emit session_seen once', async () => {
  const clock = fakeClock();
  const cache = createCreatorRolloutCache({
    ttlMs: 15 * 60_000,
    retryMs: 60_000,
    now: clock.now,
  });

  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let lookups = 0;
  let seen = 0;
  const load = async () => {
    lookups += 1;
    await gate;
    return 'treatment';
  };

  const pending = Promise.all([
    cache.get('team-c', load, () => {
      seen += 1;
    }),
    cache.get('team-c', load, () => {
      seen += 1;
    }),
    cache.get('team-c', load, () => {
      seen += 1;
    }),
  ]);
  release();

  assert.deepEqual(await pending, ['treatment', 'treatment', 'treatment']);
  assert.equal(lookups, 1);
  assert.equal(seen, 1);
});

test('lruGet, lruSet, lruHas, and lruAdd promote on access/update and evict least recently used', () => {
  const map = new Map();
  lruSet(map, 'a', 1, 2);
  lruSet(map, 'b', 2, 2);
  assert.equal(lruGet(map, 'a'), 1);
  lruSet(map, 'c', 3, 2);
  assert.equal(map.has('a'), true, 'read-promoted entry survives');
  assert.equal(map.has('b'), false, 'least recently used entry evicted');
  assert.equal(map.get('c'), 3);

  // Updating an existing key at capacity does not evict another key.
  lruSet(map, 'a', 10, 2);
  assert.deepEqual([...map.entries()], [
    ['c', 3],
    ['a', 10],
  ]);

  const set = new Set();
  lruAdd(set, 'x', 2);
  lruAdd(set, 'y', 2);
  assert.equal(lruHas(set, 'x'), true, 'hit promotes x to most recently used');
  assert.equal(lruHas(set, 'missing'), false);
  lruAdd(set, 'z', 2);
  assert.deepEqual([...set], ['x', 'z']);

  assert.equal(utcDay(Date.UTC(2026, 11, 20, 23, 59, 59, 999)) + 1, utcDay(Date.UTC(2026, 11, 21, 0, 0, 0, 0)));
  assert.equal(UTC_DAY_MS, 86_400_000);
});
