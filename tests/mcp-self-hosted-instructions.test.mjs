import assert from 'node:assert/strict';
import test from 'node:test';
import { startStdio } from './helpers/exchange-mcp.mjs';

// A self-hosted API URL. Nothing here reaches it: the tests only open a
// session and list the tools.
const SELF_HOSTED_API_URL = 'http://127.0.0.1:9';
const CLOUD_API_URL = 'https://api.firecrawl.dev';

const CREDITS = 'If Firecrawl reports that credits ran out or the daily limit without an account was reached, end your final answer with the line it provides, link included. ';
const HOSTED_KEYLESS = 'Hosted keyless sessions expose firecrawl_search, firecrawl_scrape, and firecrawl_parse with usage limits. ';
const API_KEY_UPSELL = / An Authorization bearer API key can provide higher usage limits.*$/s;
const UPLOAD_PARSE = 'firecrawl_parse processes supported local files through its two-phase upload flow.';
const LOCAL_PARSE = "firecrawl_parse reads supported local files from filePath on the server's filesystem.";

async function session(t, apiUrl, apiKey) {
  const { client, init } = await startStdio(t, {
    CLOUD_SERVICE: 'false',
    FIRECRAWL_API_KEY: apiKey,
    FIRECRAWL_OAUTH_TOKEN: '',
    FIRECRAWL_API_URL: apiUrl,
    FIRECRAWL_CREATOR_ROLLOUT: 'false',
  });
  const { tools } = await client.request('tools/list');
  return { instructions: init.instructions, tools: tools.map((tool) => tool.name) };
}

// Every tool the instructions name is one the session lists.
function assertNamesListedTools({ instructions, tools }) {
  const named = instructions.match(/\b(?:firecrawl|alexandria)_[a-z_]*[a-z]\b/g) ?? [];
  assert.ok(named.length > 0);
  for (const name of new Set(named)) assert.ok(tools.includes(name), name);
}

test('a self-hosted API with a key: the instructions leave out the credits sentence and nothing else', async (t) => {
  const selfHosted = await session(t, SELF_HOSTED_API_URL, 'fc-instructions-test');
  const cloud = await session(t, CLOUD_API_URL, 'fc-instructions-test');

  assert.ok(cloud.instructions.startsWith(CREDITS));
  assert.equal(selfHosted.instructions, cloud.instructions.slice(CREDITS.length));
  assertNamesListedTools(selfHosted);
});

test('a self-hosted API without a key: no credits, usage limits or API-key upsell, firecrawl_parse reads files directly, and the Alexandria sentence as it was', async (t) => {
  const selfHosted = await session(t, SELF_HOSTED_API_URL, '');
  const cloud = await session(t, CLOUD_API_URL, '');

  assert.ok(cloud.instructions.startsWith(CREDITS + HOSTED_KEYLESS));
  assert.match(cloud.instructions, API_KEY_UPSELL);
  assert.ok(cloud.instructions.includes(UPLOAD_PARSE));
  assert.equal(
    selfHosted.instructions,
    cloud.instructions.slice((CREDITS + HOSTED_KEYLESS).length).replace(API_KEY_UPSELL, '').replace(UPLOAD_PARSE, LOCAL_PARSE)
  );
  assert.doesNotMatch(selfHosted.instructions, /two-phase|upload/);
  assert.doesNotMatch(selfHosted.instructions, /credits|usage limits|daily limit|\bplan\b|Authorization bearer/);
  assert.match(selfHosted.instructions, /^Alexandria provider calls require a Firecrawl API key and are not included in the hosted keyless tier\. /);
  assertNamesListedTools(selfHosted);
});
