#!/usr/bin/env node
/**
 * Retry classification policy for MCP tool failures.
 *
 * Root cause: when a scrape/search tool fails, the error is currently surfaced
 * to the agent as an opaque message. The agent then retries everything -
 * including 401/402/400 style permanent failures - which burns rate limit and
 * turns a deterministic error into a noisy, non-reproducible tool loop. There
 * is no single place stating which failures are retryable.
 *
 * This module is the policy, plus a check that every status/error code actually
 * referenced by src/ is covered by it. It matches the existing
 * scripts/*-policy.mjs convention: pure, dependency-free, CI-friendly.
 *
 *   node scripts/retry-classification-policy.mjs --check
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = join(fileURLToPath(new URL('.', import.meta.url)), '..');

const rule = (retryable, cls, reason) => Object.freeze({ retryable, class: cls, reason });

/** retryable=true means a bounded backoff can help; everything else is terminal. */
export const POLICY = Object.freeze({
  400: rule(false, 'permanent', 'malformed request; the agent must fix arguments'),
  401: rule(false, 'permanent', 'missing/invalid API key'),
  402: rule(false, 'permanent', 'payment or credit required'),
  403: rule(false, 'permanent', 'forbidden; retry cannot change authorization'),
  404: rule(false, 'permanent', 'resource does not exist'),
  405: rule(false, 'permanent', 'method not allowed; fix the call, do not retry'),
  408: rule(true, 'transient', 'request timeout'),
  409: rule(false, 'permanent', 'conflict; needs an idempotency decision'),
  413: rule(false, 'permanent', 'payload too large; split or shrink the request'),
  422: rule(false, 'permanent', 'unprocessable arguments'),
  425: rule(true, 'transient', 'too early'),
  // src/tool-helpers.ts explicitly tells agents not to call again until the
  // rate limit resets. A generic jittered backoff ignores Retry-After, so 429
  // is terminal here and the caller must honour the reset window.
  429: rule(false, 'permanent', 'rate limited; honour Retry-After / reset window before any new call'),
  500: rule(true, 'transient', 'upstream server error'),
  502: rule(true, 'transient', 'bad gateway'),
  503: rule(true, 'transient', 'temporarily unavailable'),
  504: rule(true, 'transient', 'gateway timeout'),
});

/** Cap backoff so a flaky tool cannot stall an agent turn indefinitely. */
export const MAX_ATTEMPTS = 3;
export const BASE_DELAY_MS = 500;
export const MAX_DELAY_MS = 8000;

const UNKNOWN = rule(false, 'unknown', 'unclassified status; treat as terminal');

export function classify(status) {
  return POLICY[Number(status)] ?? UNKNOWN;
}

/** Full jitter: avoids synchronised retries across parallel tool calls. */
export function delayFor(attempt, random = Math.random) {
  const ceiling = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** Math.max(0, attempt - 1));
  return Math.floor(random() * ceiling);
}

function sourceFiles(dir, out = []) {
  let entries;
  try { entries = readdirSync(dir); } catch { return out; }
  for (const e of entries) {
    const p = join(dir, e);
    let st;
    try { st = statSync(p); } catch { continue; }
    if (st.isDirectory()) sourceFiles(p, out);
    else if (/\.(ts|mjs|js)$/.test(e) && !/\.(test|spec)\./.test(e)) out.push(p);
  }
  return out;
}

/** Verify policy self-consistency, then report codes referenced in src/ but unclassified. */
export function check() {
  const errors = [];
  for (const [code, r] of Object.entries(POLICY)) {
    if (r.class !== 'transient' && r.class !== 'permanent') errors.push(`${code}: bad class ${r.class}`);
    if (Boolean(r.retryable) !== (r.class === 'transient')) errors.push(`${code}: retryable disagrees with class`);
    if (!Object.isFrozen(r)) errors.push(`${code}: rule object is mutable`);
    if (!r.reason) errors.push(`${code}: missing reason`);
  }
  // Cover the forms actually used in src/: comparisons, assignments,
  // `res.writeHead(413)` and `status: 503` object literals.
  const CODE_RE = /\bstatus\s*(?:===|==)\s*(\d{3})\b|\b(?:statusCode|code|status)\s*[:=]\s*(\d{3})\b|\bwriteHead\s*\(\s*(\d{3})\b/g;
  const referenced = new Set();
  for (const f of sourceFiles(join(REPO, 'src'))) {
    const src = readFileSync(f, 'utf8');
    for (const m of src.matchAll(CODE_RE)) {
      const code = Number(m[1] ?? m[2] ?? m[3]);
      if (code >= 400 && code < 600) referenced.add(code);
    }
  }
  const uncovered = [...referenced].filter((c) => !(c in POLICY)).sort();
  for (const c of uncovered) errors.push(`status ${c} referenced in src/ but missing from POLICY`);
  return { errors, referenced: [...referenced].sort(), uncovered, size: Object.keys(POLICY).length };
}

if (process.argv.includes('--check') || process.argv[1]?.endsWith('retry-classification-policy.mjs')) {
  const r = check();
  console.log(`Retry policy: ${r.size} statuses, ${r.referenced.length} referenced in src/`);
  if (r.errors.length) { for (const e of r.errors) console.error(`  - ${e}`); console.error(`\n${r.errors.length} problem(s).`); }
  else console.log('OK: policy self-consistent, all referenced statuses classified.');
  process.exitCode = r.errors.length ? 1 : 0;
}
