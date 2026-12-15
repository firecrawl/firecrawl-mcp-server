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

/** retryable=true means a bounded backoff can help; everything else is terminal. */
export const POLICY = Object.freeze({
  400: { retryable: false, class: 'permanent', reason: 'malformed request; the agent must fix arguments' },
  401: { retryable: false, class: 'permanent', reason: 'missing/invalid API key' },
  402: { retryable: false, class: 'permanent', reason: 'payment or credit required' },
  403: { retryable: false, class: 'permanent', reason: 'forbidden; retry cannot change authorization' },
  404: { retryable: false, class: 'permanent', reason: 'resource does not exist' },
  408: { retryable: true,  class: 'transient', reason: 'request timeout' },
  409: { retryable: false, class: 'permanent', reason: 'conflict; needs an idempotency decision' },
  422: { retryable: false, class: 'permanent', reason: 'unprocessable arguments' },
  425: { retryable: true,  class: 'transient', reason: 'too early' },
  429: { retryable: true,  class: 'transient', reason: 'rate limited; honour Retry-After' },
  500: { retryable: true,  class: 'transient', reason: 'upstream server error' },
  502: { retryable: true,  class: 'transient', reason: 'bad gateway' },
  503: { retryable: true,  class: 'transient', reason: 'temporarily unavailable' },
  504: { retryable: true,  class: 'transient', reason: 'gateway timeout' },
});

/** Cap backoff so a flaky tool cannot stall an agent turn indefinitely. */
export const MAX_ATTEMPTS = 3;
export const BASE_DELAY_MS = 500;
export const MAX_DELAY_MS = 8000;

export function classify(status) {
  return POLICY[Number(status)] ?? { retryable: false, class: 'unknown', reason: 'unclassified status; treat as terminal' };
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
  for (const [code, rule] of Object.entries(POLICY)) {
    if (rule.class !== 'transient' && rule.class !== 'permanent') errors.push(`${code}: bad class ${rule.class}`);
    if (Boolean(rule.retryable) !== (rule.class === 'transient')) errors.push(`${code}: retryable disagrees with class`);
    if (!rule.reason) errors.push(`${code}: missing reason`);
  }
  const referenced = new Set();
  for (const f of sourceFiles(join(REPO, 'src'))) {
    const src = readFileSync(f, 'utf8');
    for (const m of src.matchAll(/\bstatus\s*(?:===|==)\s*(\d{3})\b|\b(?:statusCode|code)\s*[:=]\s*(\d{3})\b/g)) {
      const code = Number(m[1] ?? m[2]);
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
