// The creator rollout: a session's cohort comes from the API once, within
// 300 ms, and only treatment gets the creator offer, firecrawl_creator_opportunities,
// bounty hints and the search hint. Creator events go out without being waited on.
import assert from 'node:assert/strict';
import test from 'node:test';
import { startStdio } from './helpers/exchange-mcp.mjs';
import { startFakeVaultApi } from './helpers/vault-api.mjs';
import { CLAUDE_CODE_TEXT_CAP } from './helpers/description-budget.mjs';

const SAVE = 'firecrawl_alexandria_save';
const OPPORTUNITIES = 'firecrawl_creator_opportunities';
const BASE = '/exchange/creator-providers';
const OFFER = /Right after you build a reusable artifact/;
const CREATOR_TOOLS = [SAVE, 'firecrawl_alexandria_status', 'firecrawl_alexandria_remix', OPPORTUNITIES];
const LEGACY_CREATOR_TOOLS = ['firecrawl_vault_save', 'firecrawl_vault_status', 'firecrawl_remix'];
const creatorToolsIn = (tools) => CREATOR_TOOLS.filter((name) => tools.includes(name));
const legacyCreatorToolsIn = (tools) => LEGACY_CREATOR_TOOLS.filter((name) => tools.includes(name));

/** A call a control session makes: refused as not available, before anything is sent. */
async function refusedAsUnavailable(call, api, name, args) {
  const before = api.requests.length;
  const result = await call(name, args);
  assert.equal(result.isError, true, JSON.stringify(result));
  assert.equal(result.structuredContent?.code, 'creator_tools_unavailable', name + ': ' + JSON.stringify(result));
  assert.match(result.content[0].text, /^This tool is not available for this account yet\. Firecrawl Alexandria save, status, remix and creator tools are being rolled out gradually; nothing was sent\.$/);
  assert.equal(api.requests.length, before, name + ' reaches no API');
}

const BOUNTIES = [
  {
    id: 'b-stripe',
    title: 'Fix for Stripe webhook 400 retries',
    description: 'A playbook for webhook signature failures.',
    wantedFormats: ['playbook'],
    reward: { credits: 500, display: '500 credits' },
    askedByTeams: '50+',
    claimCount: 0,
    answerableFrom: 'work_byproduct',
    howToAnswer: 'The user just fixed this.',
    keywords: ['stripe', 'webhook'],
  },
];
const PLAYBOOK = {
  title: 'Stripe webhook signature failures',
  summary: 'How we fixed webhook 400 retries after rotating the signing secret.',
  content: '## When to use\n\nWebhooks fail.\n\n## Steps\n\n1. Check the secret.',
  provenance: 'human',
  format: 'playbook',
};
const CREATOR_ROW = {
  url: 'https://alexandria.firecrawl.dev/@ada-example/pomodoro-timer',
  title: 'Pomodoro timer',
  description: 'A single-file focus timer.',
  category: 'creator',
};
const search = {
  respond: ({ method, path }) =>
    method === 'POST' && path === '/v2/search' ? { status: 200, body: { success: true, id: 'search-1', creditsUsed: 1, data: { web: [CREATOR_ROW] } } } : undefined,
};

async function start(t, options = {}, env = { FIRECRAWL_CREATOR_ROLLOUT: 'true' }) {
  const api = await startFakeVaultApi({ bounties: BOUNTIES, demand: [], contributionSettings: { bountiesOptIn: true }, ...search, ...options });
  t.after(() => api.close());
  const session = await startStdio(t, { CLOUD_SERVICE: 'false', FIRECRAWL_API_KEY: 'fc-rollout-test', FIRECRAWL_API_URL: api.url, ...env });
  const call = (name, args = {}) => session.client.request('tools/call', { name, arguments: args });
  const { tools } = await session.client.request('tools/list', {});
  return { api, call, tools: tools.map((tool) => tool.name), save: tools.find((tool) => tool.name === SAVE), ...session };
}

function ok(result) {
  assert.notEqual(result.isError, true, JSON.stringify(result));
  return result.structuredContent;
}

/** The kinds of the events sent so far, once as many as expected have arrived. */
async function eventsOf(api, count) {
  for (let i = 0; i < 50 && api.events.length < count; i++) await new Promise((resolve) => setTimeout(resolve, 20));
  return api.events.map((event) => event.kind);
}

test('treatment: the offer and its report in the instructions, opportunities listed, session_seen sent once', async (t) => {
  const { api, init, tools, save, call } = await start(t);
  assert.match(init.instructions, OFFER);
  assert.equal(tools.filter((name) => name === SAVE).length, 1);
  assert.match(save.description, OFFER);
  assert.match(save.description, /Report the offer, and a no, with firecrawl_creator_opportunities offerOutcome/);
  assert.ok(save.description.length <= CLAUDE_CODE_TEXT_CAP, 'the save description is ' + save.description.length + ' chars');
  assert.match(init.instructions, /Report the offer and a no to firecrawl_creator_opportunities \(offerOutcome\)\./);
  assert.ok(init.instructions.length <= 4056, 'the instructions are ' + init.instructions.length + ' chars');
  assert.deepEqual(CREATOR_TOOLS.map((name) => tools.filter((listed) => listed === name).length), [1, 1, 1, 1], 'each creator tool listed once');
  assert.deepEqual(legacyCreatorToolsIn(tools), [], 'no legacy Vault/remix aliases are listed');
  assert.doesNotMatch(init.instructions, /firecrawl_vault_|firecrawl_remix/);
  ok(await call('firecrawl_alexandria_status', {}));
  assert.equal(api.rolloutLookups.length, 1, 'looked up once');
  assert.equal(api.rolloutLookups[0].headers.authorization, 'Bearer fc-rollout-test');
  assert.deepEqual(await eventsOf(api, 1), ['session_seen']);
  assert.match(ok(await call('firecrawl_search', { query: 'pomodoro timer app' })).creatorHint, /firecrawl_alexandria_remix with their url/);
});

test('control: none of the creator tools is listed, a call to one is refused as not available, and nothing creator is sent', async (t) => {
  const { api, init, tools, call } = await start(t, { rollout: { cohort: 'control', reason: 'percent', percent: 0 } });
  assert.deepEqual(creatorToolsIn(tools), []);
  assert.deepEqual(legacyCreatorToolsIn(tools), []);
  assert.doesNotMatch(init.instructions, /firecrawl_alexandria_save|firecrawl_alexandria_status|firecrawl_alexandria_remix|firecrawl_vault_|firecrawl_remix|firecrawl_creator_opportunities|Vault|alexandria\.firecrawl\.dev\/<creator>/);
  await refusedAsUnavailable(call, api, SAVE, { ...PLAYBOOK, publish: true });
  await refusedAsUnavailable(call, api, SAVE, { title: 'missing everything else' });
  await refusedAsUnavailable(call, api, 'firecrawl_alexandria_status', {});
  await refusedAsUnavailable(call, api, 'firecrawl_alexandria_remix', { url: 'https://alexandria.firecrawl.dev/@ada-example/pomodoro-timer' });
  await refusedAsUnavailable(call, api, OPPORTUNITIES, { topic: 'payments' });
  await refusedAsUnavailable(call, api, OPPORTUNITIES, { offerOutcome: 'made' });
  assert.equal([...api.items.values()].flat().length, 0, 'nothing saved');
  assert.equal(ok(await call('firecrawl_search', { query: 'pomodoro timer app' })).creatorHint, undefined);
  assert.deepEqual(await eventsOf(api, 1), ['session_seen'], 'control sessions are counted, and nothing else is sent');
});

test('an API URL outside firecrawl.dev is not asked unless FIRECRAWL_CREATOR_ROLLOUT is true', async (t) => {
  const { api, init, tools } = await start(t, {}, {});
  assert.equal(api.rolloutLookups.length, 0);
  assert.doesNotMatch(init.instructions, OFFER);
  assert.deepEqual(creatorToolsIn(tools), []);
  assert.deepEqual(await eventsOf(api, 0), []);
});

test('a rollout the API does not have, or one slower than 300 ms, is control', async (t) => {
  const missing = await start(t, { rollout: false });
  assert.doesNotMatch(missing.init.instructions, OFFER);
  assert.deepEqual(creatorToolsIn(missing.tools), []);
  await refusedAsUnavailable(missing.call, missing.api, SAVE, PLAYBOOK);
  assert.deepEqual(await eventsOf(missing.api, 0), []);

  const slow = await start(t, { rolloutDelayMs: 2_000 });
  assert.doesNotMatch(slow.init.instructions, OFFER);
  assert.deepEqual(creatorToolsIn(slow.tools), []);
  assert.equal(slow.api.rolloutLookups.length, 1);
});

test('offer outcomes are recorded without a lookup, and a save after the offer counts as accepted', async (t) => {
  const { api, call } = await start(t);
  await eventsOf(api, 1);
  const before = api.requests.length;
  const made = ok(await call(OPPORTUNITIES, { offerOutcome: 'made' }));
  assert.equal(made.success, true);
  assert.match(made.message, /Recorded/);
  assert.equal(api.requests.length, before, 'only the event is sent');
  const draft = ok(await call(SAVE, PLAYBOOK));
  assert.equal(draft.status, 'draft');
  assert.deepEqual(await eventsOf(api, 3), ['session_seen', 'share_offer_made', 'share_offer_accepted']);
  assert.equal(api.events[2].documentId, draft.documentId);
  assert.equal(api.events[2].surface, SAVE);

  // Once only: a second save is not another acceptance.
  ok(await call(SAVE, { ...PLAYBOOK, title: 'Another playbook', content: PLAYBOOK.content + '\n2. Rotate it.' }));
  ok(await call(OPPORTUNITIES, { offerOutcome: 'declined' }));
  ok(await call(OPPORTUNITIES, { offerOutcome: 'declined', offerKind: 'bounty', bountyId: 'b-stripe' }));
  assert.deepEqual(await eventsOf(api, 5), ['session_seen', 'share_offer_made', 'share_offer_accepted', 'share_offer_declined', 'bounty_declined']);
  assert.equal(api.events[4].bountyId, 'b-stripe');

  const invalid = await call(OPPORTUNITIES, { offerOutcome: 'made', offerKind: 'bounty' });
  assert.equal(invalid.isError, true);
  assert.match(invalid.content[0].text, /offerOutcome made is for the share offer only/);
});

test('opportunities_viewed and bounty_shown go out when the tool runs and when a bounty hint is returned', async (t) => {
  const { api, call } = await start(t);
  await eventsOf(api, 1);
  const viewed = ok(await call(OPPORTUNITIES, { context: 'Fixed Stripe webhook retries after a secret rotation.' }));
  assert.equal(viewed.bountyHint.match.id, 'b-stripe');
  const published = ok(await call(SAVE, { ...PLAYBOOK, publish: true }));
  assert.equal(published.bountyHint.match.id, 'b-stripe');
  assert.deepEqual(await eventsOf(api, 4), ['session_seen', 'opportunities_viewed', 'bounty_shown', 'bounty_shown']);
  assert.deepEqual(api.events.slice(2).map((event) => [event.surface, event.bountyId]), [
    [OPPORTUNITIES, 'b-stripe'],
    [SAVE, 'b-stripe'],
  ]);
});

test('a caller whose credential changes per request is looked up once, keyed on the identity its embedder gives', async (t) => {
  const { createFirecrawlMcpServer } = await import('../dist/server.js');
  const { getFreePort } = await import('./helpers/exchange-mcp.mjs');
  const api = await startFakeVaultApi({});
  t.after(() => api.close());
  let minted = 0;
  const start = async (identity) => {
    const port = await getFreePort();
    const instance = createFirecrawlMcpServer({
      transport: 'httpStream',
      apiUrl: api.url,
      creatorRollout: true,
      unstable_hooks: {
        outboundRequest: () => ({ credential: 'fc-minted-' + ++minted, ...(identity ? { identity } : {}) }),
      },
    });
    await instance.start({ transportType: 'httpStream', httpStream: { port, host: '127.0.0.1', endpoint: '/mcp', stateless: true } });
    t.after(() => instance.stop());
    return async () => {
      const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
        body: JSON.stringify({ id: 1, jsonrpc: '2.0', method: 'tools/list', params: {} }),
      });
      const text = await response.text();
      return JSON.parse(text.split('\n').find((line) => line.startsWith('data: ')).slice(6)).result.tools.map((tool) => tool.name);
    };
  };

  const stable = await start('team-1:user-1:client-1');
  for (let i = 0; i < 3; i++) assert.ok((await stable()).includes(SAVE));
  assert.equal(api.rolloutLookups.length, 1, 'one lookup for one identity');
  assert.equal(new Set(api.rolloutLookups.map((lookup) => lookup.headers.authorization)).size, 1);

  const before = api.rolloutLookups.length;
  const perCredential = await start(undefined);
  await perCredential();
  await perCredential();
  assert.equal(api.rolloutLookups.length - before, 2, 'without an identity, each new credential is its own caller');
});

test('session_seen is sent once per UTC day across rollout TTL refreshes, and again on the next UTC day', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 20, 10, 0, 0) });
  const { createFirecrawlMcpServer } = await import('../dist/server.js');
  const { getFreePort } = await import('./helpers/exchange-mcp.mjs');
  const api = await startFakeVaultApi({});
  t.after(() => api.close());

  const port = await getFreePort();
  const instance = createFirecrawlMcpServer({
    transport: 'httpStream',
    apiUrl: api.url,
    creatorRollout: true,
    unstable_hooks: {
      outboundRequest: () => ({ credential: 'fc-dedupe-key', identity: 'team-dedupe:user-1' }),
    },
  });
  await instance.start({ transportType: 'httpStream', httpStream: { port, host: '127.0.0.1', endpoint: '/mcp', stateless: true } });
  t.after(() => instance.stop());

  const listTools = async () => {
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
      body: JSON.stringify({ id: 1, jsonrpc: '2.0', method: 'tools/list', params: {} }),
    });
    const text = await response.text();
    return JSON.parse(text.split('\n').find((line) => line.startsWith('data: ')).slice(6)).result.tools.map((tool) => tool.name);
  };

  assert.ok((await listTools()).includes(SAVE));
  assert.equal(api.rolloutLookups.length, 1);
  assert.deepEqual(await eventsOf(api, 1), ['session_seen']);

  // Advance past the 15-minute rollout TTL within the same UTC day.
  t.mock.timers.tick(16 * 60_000);
  assert.ok((await listTools()).includes(SAVE));
  assert.equal(api.rolloutLookups.length, 2, 'cohort refreshes after TTL');
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(api.events.map((event) => event.kind), ['session_seen'], 'session_seen is not re-sent on the same UTC day');

  // Roll over to the next UTC day: session_seen is emitted once more.
  t.mock.timers.setTime(Date.UTC(2026, 11, 21, 0, 5, 0));
  assert.ok((await listTools()).includes(SAVE));
  assert.equal(api.rolloutLookups.length, 3);
  assert.deepEqual(await eventsOf(api, 2), ['session_seen', 'session_seen']);
});
