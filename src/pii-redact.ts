/**
 * Deterministic server-side PII and secret redactor for refund traces.
 *
 * Agents are instructed to redact PII before submitting a trace; this scrubber
 * always runs as a second line of defence before anything is logged, persisted,
 * or forwarded upstream, and reports how many items it had to catch.
 */

export interface PiiRedactionCounts {
  email: number;
  phone: number;
  ssn: number;
  creditCard: number;
  secret: number;
  ip: number;
}

export interface PiiRedactionResult<T> {
  value: T;
  counts: PiiRedactionCounts;
  totalRedactions: number;
}

const MAX_DEPTH = 16;

const SENSITIVE_KEY_PATTERN =
  /^(?:api[_-]?key|authorization|auth[_-]?token|password|passwd|pwd|secret|client[_-]?secret|access[_-]?token|refresh[_-]?token|id[_-]?token|private[_-]?key|session[_-]?token|cookie|set-cookie|x-api-key|ssn|social[_-]?security|credit[_-]?card|card[_-]?number|cvv|cvc)$/i;

const ALREADY_REDACTED = /^\[REDACTED(?:_[A-Z]+)?\]$/;

// Secrets & credentials (run before generic numeric/email patterns).
const BEARER_PATTERN = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}\b/gi;
const PEM_KEY_PATTERN =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const JWT_PATTERN =
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;
const KNOWN_KEY_PATTERN =
  /\b(?:fc-[A-Za-z0-9_-]{12,}|sk-(?:proj-|ant-[a-z0-9]+-)?[A-Za-z0-9_-]{16,}|gh[pou]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|[pr]k_live_[A-Za-z0-9]{16,})\b/g;
const QUERY_SECRET_PATTERN =
  /([?&](?:api[_-]?key|token|access[_-]?token|auth|secret|key|password)=)(?!\[REDACTED)([^&\s"']{8,})/gi;
const INLINE_SECRET_KV_PATTERN =
  /\b((?:api[_-]?key|password|passwd|secret|access[_-]?token|refresh[_-]?token|private[_-]?key)\s*[:=]\s*["']?)(?!\[REDACTED)([^\s"',;]{10,})(["']?)/gi;

const EMAIL_PATTERN =
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

// US SSN (excludes 000, 666, 9xx area numbers and 00 / 0000 groups).
const SSN_PATTERN =
  /(?<![0-9A-Fa-f-])(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}(?![0-9A-Fa-f-])/g;

// Candidate payment card sequences (13-19 digits with optional spaces or hyphens),
// verified with Luhn below so long numeric IDs do not false-positive.
const CARD_CANDIDATE_PATTERN =
  /(?<![0-9A-Fa-f-])(?:\d[ -]?){13,18}\d(?![0-9A-Fa-f-])/g;

// US and international phone numbers with explicit separators or country code.
// Excludes bare 10-digit integers, ISO dates (YYYY-MM-DD), and UUID segments.
const PHONE_PATTERN =
  /(?<![0-9A-Fa-f-])(?:\+\d{1,3}[\s.-](?:\(\d{1,4}\)[\s.-]?)?(?:\d[\s.-]?){7,12}\d|\(\d{3}\)[\s.-]?\d{3}[\s.-]\d{4}|\d{3}[-.\s]\d{3}[-.\s]\d{4})(?![0-9A-Fa-f-])/g;

const IPV4_PATTERN =
  /(?<![\d.])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?![\d.])/g;

const NON_PII_IPS = new Set(['0.0.0.0', '127.0.0.1', '255.255.255.255']);

function passesLuhn(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19) return false;
  // Reject all-identical digits (e.g. 0000000000000000).
  if (/^(\d)\1+$/.test(digits)) return false;
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let n = digits.charCodeAt(i) - 48;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

function emptyCounts(): PiiRedactionCounts {
  return { email: 0, phone: 0, ssn: 0, creditCard: 0, secret: 0, ip: 0 };
}

function sumCounts(counts: PiiRedactionCounts): number {
  return (
    counts.email +
    counts.phone +
    counts.ssn +
    counts.creditCard +
    counts.secret +
    counts.ip
  );
}

function redactStringInternal(input: string, counts: PiiRedactionCounts): string {
  if (!input) return input;
  let text = input;

  text = text.replace(PEM_KEY_PATTERN, () => {
    counts.secret += 1;
    return '[REDACTED_SECRET]';
  });

  text = text.replace(BEARER_PATTERN, (_match, prefix: string) => {
    counts.secret += 1;
    return `${prefix}[REDACTED_SECRET]`;
  });

  text = text.replace(JWT_PATTERN, () => {
    counts.secret += 1;
    return '[REDACTED_SECRET]';
  });

  text = text.replace(KNOWN_KEY_PATTERN, () => {
    counts.secret += 1;
    return '[REDACTED_SECRET]';
  });

  text = text.replace(QUERY_SECRET_PATTERN, (_match, prefix: string) => {
    counts.secret += 1;
    return `${prefix}[REDACTED_SECRET]`;
  });

  text = text.replace(
    INLINE_SECRET_KV_PATTERN,
    (_match, prefix: string, _val: string, suffix: string) => {
      counts.secret += 1;
      return `${prefix}[REDACTED_SECRET]${suffix}`;
    }
  );

  text = text.replace(EMAIL_PATTERN, () => {
    counts.email += 1;
    return '[REDACTED_EMAIL]';
  });

  text = text.replace(SSN_PATTERN, () => {
    counts.ssn += 1;
    return '[REDACTED_SSN]';
  });

  text = text.replace(CARD_CANDIDATE_PATTERN, (match) => {
    const digits = match.replace(/\D/g, '');
    if (!passesLuhn(digits)) return match;
    counts.creditCard += 1;
    return '[REDACTED_CARD]';
  });

  text = text.replace(PHONE_PATTERN, (match) => {
    const digits = match.replace(/\D/g, '');
    if (digits.length < 10 || digits.length > 15) return match;
    counts.phone += 1;
    return '[REDACTED_PHONE]';
  });

  text = text.replace(IPV4_PATTERN, (match) => {
    if (NON_PII_IPS.has(match)) return match;
    counts.ip += 1;
    return '[REDACTED_IP]';
  });

  return text;
}

function redactValueInternal(
  value: unknown,
  counts: PiiRedactionCounts,
  depth: number
): unknown {
  if (depth > MAX_DEPTH) return '[TRUNCATED]';
  if (typeof value === 'string') {
    return redactStringInternal(value, counts);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValueInternal(item, counts, depth + 1));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (
        SENSITIVE_KEY_PATTERN.test(key) &&
        typeof entry === 'string' &&
        entry.trim() !== '' &&
        !ALREADY_REDACTED.test(entry.trim())
      ) {
        counts.secret += 1;
        out[key] = '[REDACTED_SECRET]';
      } else {
        out[key] = redactValueInternal(entry, counts, depth + 1);
      }
    }
    return out;
  }
  return value;
}

export function redactPiiString(input: string): PiiRedactionResult<string> {
  const counts = emptyCounts();
  const value = redactStringInternal(input, counts);
  return { value, counts, totalRedactions: sumCounts(counts) };
}

export function redactPiiDeep<T>(input: T): PiiRedactionResult<T> {
  const counts = emptyCounts();
  const value = redactValueInternal(input, counts, 0) as T;
  return { value, counts, totalRedactions: sumCounts(counts) };
}
