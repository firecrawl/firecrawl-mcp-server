import assert from 'node:assert/strict';
import test from 'node:test';
import { redactPiiDeep, redactPiiString } from '../dist/pii-redact.js';

test('redactPiiString scrubs emails, phones, SSNs, Luhn cards, secrets, and public IPs', () => {
  const raw = [
    'Contact alice.smith+ops@example.com or +1 (415) 555-2671.',
    'SSN 123-45-6789 and card 4111-1111-1111-1111.',
    'Auth: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
    'Key fc-1234567890abcdef and AWS AKIAIOSFODNN7EXAMPLE from 203.0.113.42',
  ].join('\n');

  const result = redactPiiString(raw);
  assert.doesNotMatch(result.value, /alice\.smith/);
  assert.doesNotMatch(result.value, /555-2671/);
  assert.doesNotMatch(result.value, /123-45-6789/);
  assert.doesNotMatch(result.value, /4111-1111-1111-1111/);
  assert.doesNotMatch(result.value, /eyJhbGci/);
  assert.doesNotMatch(result.value, /fc-1234567890abcdef/);
  assert.doesNotMatch(result.value, /AKIAIOSFODNN7EXAMPLE/);
  assert.doesNotMatch(result.value, /203\.0\.113\.42/);

  assert.equal(result.counts.email, 1);
  assert.equal(result.counts.phone, 1);
  assert.equal(result.counts.ssn, 1);
  assert.equal(result.counts.creditCard, 1);
  assert.equal(result.counts.ip, 1);
  assert.ok(result.counts.secret >= 3, `expected >=3 secrets, got ${result.counts.secret}`);
  assert.equal(
    result.totalRedactions,
    result.counts.email +
      result.counts.phone +
      result.counts.ssn +
      result.counts.creditCard +
      result.counts.secret +
      result.counts.ip
  );
});

test('redactPiiString preserves UUIDs, ISO dates, non-Luhn IDs, URLs, and localhost', () => {
  const safe =
    'Job 01a245e5-7327-7107-94a9-41f1574d6f5a on 2026-12-14 at https://docs.firecrawl.dev/v2/search (order 1234567890123457) via 127.0.0.1';
  const result = redactPiiString(safe);
  assert.equal(result.value, safe);
  assert.equal(result.totalRedactions, 0);
});

test('redactPiiDeep scrubs sensitive object keys while keeping already-redacted placeholders', () => {
  const input = {
    explanation: 'Search returned unrelated pages for bob@corp.io.',
    trace: {
      userGoal: 'Find pricing for Acme.',
      turns: [
        {
          role: 'assistant',
          content: 'Calling scrape',
          toolName: 'firecrawl_scrape',
          toolArgs: {
            url: 'https://example.com',
            authorization: 'raw-secret-value-12345',
            apiKey: '[REDACTED_SECRET]',
            nested: { password: 'super-secret-password' },
          },
        },
      ],
    },
  };

  const result = redactPiiDeep(input);
  assert.equal(result.value.explanation, 'Search returned unrelated pages for [REDACTED_EMAIL].');
  assert.equal(result.value.trace.turns[0].toolArgs.authorization, '[REDACTED_SECRET]');
  assert.equal(result.value.trace.turns[0].toolArgs.apiKey, '[REDACTED_SECRET]');
  assert.equal(result.value.trace.turns[0].toolArgs.nested.password, '[REDACTED_SECRET]');
  assert.equal(result.counts.email, 1);
  assert.equal(result.counts.secret, 2);
});

test('redactPiiString scrubs PEM private keys and URL query secrets', () => {
  const raw =
    'Fetched https://api.example.com/export?api_key=supersecret12345&format=csv and -----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----';
  const result = redactPiiString(raw);
  assert.doesNotMatch(result.value, /supersecret12345/);
  assert.doesNotMatch(result.value, /MIIEowIBAAKCAQEA/);
  assert.match(result.value, /api_key=\[REDACTED_SECRET\]&format=csv/);
  assert.equal(result.counts.secret, 2);
});
