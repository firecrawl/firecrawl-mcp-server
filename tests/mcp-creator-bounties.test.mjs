// Unmet demand and bounties for creators: firecrawl_creator_opportunities, the
// opt-in, bounty matches after a publish and submitting a published item to a
// bounty, against the in-memory creator content API (tests/helpers/vault-api.mjs).
import assert from 'node:assert/strict';
import test from 'node:test';
import { callExpectingError, startStdio } from './helpers/exchange-mcp.mjs';
import { CLAUDE_CODE_TEXT_CAP } from './helpers/description-budget.mjs';
import { startFakeVaultApi } from './helpers/vault-api.mjs';

const SAVE = 'firecrawl_alexandria_save';
const STATUS = 'firecrawl_alexandria_status';
const OPPORTUNITIES = 'firecrawl_creator_opportunities';
const BASE = '/exchange/creator-providers';

const DEMAND = [
  { theme: 'stripe webhook retry errors', askedByTeams: '50+', lastSeen: '2026-12-14', formatsHint: ['playbook'], bountyId: 'b-stripe' },
  { theme: 'pomodoro timers', askedByTeams: '10+', lastSeen: '2026-12-13' },
];
const card = (fields) => ({
  answerableFrom: 'work_byproduct',
  howToAnswer: 'The user just hit this problem and fixed it.',
  whatToInclude: ['The exact error', 'What changed', 'How it was verified'],
  demandTheme: null,
  revision: 1,
  endsAt: null,
  howToContribute: ['Publish it to your Vault', 'Submit it'],
  ...fields,
});
const BOUNTIES = [
  card({
    id: 'b-stripe',
    title: 'Fix for Stripe webhook 400 retries',
    description: 'A playbook for webhook signature failures that keep retrying.',
    wantedFormats: ['playbook'],
    reward: { credits: 500, display: '500 credits' },
    demandTheme: 'stripe webhook retry errors',
    askedByTeams: '50+',
    claimCount: 1,
    keywords: ['stripe', 'webhook'],
  }),
  card({ id: 'b-maps', title: 'Offline map tiles app', description: 'A single-file app.', wantedFormats: ['app'], answerableFrom: 'build', reward: { credits: null, display: 'Reward not set' }, askedByTeams: '5+', claimCount: 0, keywords: ['tiles'] }),
];
const PLAYBOOK = {
  title: 'Stripe webhook signature failures',
  summary: 'How we fixed webhook 400 retries after rotating the signing secret.',
  content: '## When to use\n\nWebhooks fail.\n\n## Steps\n\n1. Check the secret.',
  provenance: 'human',
  format: 'playbook',
};

async function start(t, options = {}) {
  const api = await startFakeVaultApi({ demand: DEMAND, bounties: BOUNTIES, contributionSettings: {}, ...options });
  t.after(() => api.close());
  const session = await startStdio(t, { CLOUD_SERVICE: 'false', FIRECRAWL_API_KEY: 'fc-vault-test', FIRECRAWL_API_URL: api.url, FIRECRAWL_CREATOR_ROLLOUT: 'true' });
  const call = (name, args = {}) => session.client.request('tools/call', { name, arguments: args });
  return { api, call, ...session };
}

function ok(result) {
  assert.notEqual(result.isError, true, JSON.stringify(result));
  return result.structuredContent;
}

const hits = (api, path) => api.requests.filter((request) => request.path === BASE + path);

test('firecrawl_creator_opportunities is listed with its rules, within the description cap', async (t) => {
  const { client } = await start(t);
  const { tools } = await client.request('tools/list', {});
  const tool = tools.find((entry) => entry.name === OPPORTUNITIES);
  assert.ok(tool, 'listed');
  assert.ok(tool.description.length <= CLAUDE_CODE_TEXT_CAP, 'description is ' + tool.description.length + ' chars');
  assert.deepEqual(tool.annotations, { title: 'Creator opportunities', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true });
  assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), ['bountyId', 'context', 'offerKind', 'offerOutcome', 'optIn', 'topic']);
  assert.match(tool.description, /do not call it unprompted more than once in a conversation/);
  assert.match(tool.description, /Bounties are shown only to users who opted in\. optIn: true or false records the user's explicit answer; never set it on your own/);
  assert.match(tool.description, /Never suggest unrelated new work/);
  assert.match(tool.description, /never promise payment: rewards are granted manually if a submission is accepted/);
  const save = tools.find((entry) => entry.name === SAVE);
  assert.ok(save.inputSchema.properties.bountyId && save.inputSchema.properties.contactEmail);
});

test('without opt-in: demand and a bounty count, the question asked once, and no bounty details or matches', async (t) => {
  const { api, call } = await start(t);
  const first = ok(await call(OPPORTUNITIES, { topic: 'payments', context: 'Fixed Stripe webhook retries.' }));
  assert.equal(first.optedIn, false);
  assert.deepEqual(first.demand.map((theme) => [theme.theme, theme.askedByTeams]), [['stripe webhook retry errors', '50+'], ['pomodoro timers', '10+']]);
  assert.equal(first.openBounties, 2);
  assert.equal(first.bounties, undefined);
  assert.equal(first.bountyHint, undefined);
  assert.match(first.suggestion, /^Agents from 50\+ teams looked for "stripe webhook retry errors" and found nothing strong: a playbook on it would answer them\.$/);
  assert.match(first.optInQuestion, /Ask the user once whether they want that; call this tool with optIn: true only if they say yes/);
  assert.equal(hits(api, '/bounties/match').length, 0, 'nothing is matched for a user who has not opted in');
  assert.equal(hits(api, '/demand')[0].query.topic, 'payments');
  assert.equal(hits(api, '/contribution-settings').length, 1);

  const again = ok(await call(OPPORTUNITIES, {}));
  assert.equal(again.optInQuestion, undefined, 'the question is asked once');
  assert.equal(hits(api, '/contribution-settings').length, 1, 'the setting is read once and cached');
});

test('opting in saves the answer, and context finds bounties the work already answers, with how to raise them', async (t) => {
  const { api, call } = await start(t);
  const opted = ok(await call(OPPORTUNITIES, { optIn: true }));
  const put = api.requests.find((request) => request.method === 'PUT');
  assert.equal(put.path, BASE + '/contribution-settings');
  assert.deepEqual(put.body, { bountiesOptIn: true });
  assert.equal(opted.optedIn, true);
  assert.match(opted.message, /^The user opted in: bounties related to their work will be shown\./);
  assert.deepEqual(opted.bounties.map((bounty) => [bounty.id, bounty.reward, bounty.wantedFormats[0], bounty.claimCount]), [['b-stripe', '500 credits', 'playbook', 1], ['b-maps', 'Reward not set', 'app', 0]]);
  assert.equal(JSON.stringify(opted).includes('keywords'), false);

  const matched = ok(await call(OPPORTUNITIES, { context: 'Diagnosed and fixed Stripe webhook 400 retries after a secret rotation.' }));
  const match = hits(api, '/bounties/match').at(-1);
  assert.equal(match.method, 'POST');
  assert.deepEqual(match.body, { q: 'Diagnosed and fixed Stripe webhook 400 retries after a secret rotation.', limit: 1 });
  assert.deepEqual(match.query, {}, 'the summary never goes in the URL');
  assert.equal(matched.bountyHint.match.type, 'bounty');
  assert.equal(matched.bountyHint.match.id, 'b-stripe');
  assert.equal(matched.bountyHint.match.reward, '500 credits');
  assert.equal(matched.bountyHint.match.howToAnswer, 'The user just hit this problem and fixed it.');
  assert.deepEqual(matched.bountyHint.match.whatToInclude, ['The exact error', 'What changed', 'How it was verified']);
  assert.match(matched.bountyHint.match.askUser, /Would you like to publish it to your Vault and submit it\?$/);
  assert.match(matched.bountyHint.instructions, /^First check, from this conversation and the user's workspace, whether what they already have answers it \(howToAnswer says what would\); raise it only if it does, never as new work\./);
  assert.match(matched.bountyHint.instructions, /show them exactly what would be shared before anything leaves this chat/);
  assert.match(matched.bountyHint.instructions, /Rewards are granted manually if a submission is accepted; never promise payment\./);
  assert.equal(matched.bounties, undefined, 'with context, only the matches are shown');

  const theme = ok(await call(OPPORTUNITIES, { context: 'Built a little pomodoro timers page for the team.' }));
  assert.equal(theme.bountyHint.match.type, 'demand');
  assert.equal(theme.bountyHint.match.theme, 'pomodoro timers');
  assert.equal(theme.bountyHint.match.answerableFrom, 'build');

  const none = ok(await call(OPPORTUNITIES, { context: 'Wrote a haiku.' }));
  assert.equal(none.bountyHint, undefined);
  assert.ok(none.nextSteps.some((step) => /Do not suggest new work for a bounty/.test(step)));
});

test('after a publish, an opted-in user gets a bounty hint for what they published; nobody else is checked', async (t) => {
  const opted = await start(t, { contributionSettings: { bountiesOptIn: true } });
  const published = ok(await opted.call(SAVE, { ...PLAYBOOK, publish: true }));
  assert.equal(published.status, 'published');
  assert.equal(published.bountyHint.match.id, 'b-stripe');
  assert.match(hits(opted.api, '/bounties/match')[0].body.q, /^Stripe webhook signature failures\. How we fixed webhook 400 retries/);
  const draft = ok(await opted.call(SAVE, { ...PLAYBOOK, title: 'A draft', content: PLAYBOOK.content + '\n2. Again.' }));
  assert.equal(draft.bountyHint, undefined, 'a draft is not checked');
  assert.equal(hits(opted.api, '/bounties/match').length, 1);

  const plain = await start(t);
  const notOpted = ok(await plain.call(SAVE, { ...PLAYBOOK, publish: true }));
  assert.equal(notOpted.bountyHint, undefined);
  assert.equal(hits(plain.api, '/bounties/match').length, 0, 'nothing is matched without opt-in');

  // A slow match is skipped: the publish answers within its budget.
  const slow = await start(t, { contributionSettings: { bountiesOptIn: true }, matchDelayMs: 1_500 });
  const began = Date.now();
  const quick = ok(await slow.call(SAVE, { ...PLAYBOOK, publish: true }));
  assert.equal(quick.status, 'published');
  assert.equal(quick.bountyHint, undefined);
  assert.ok(Date.now() - began < 1_400, 'the publish did not wait for the slow match');
});

test('bountyId claims and submits the published item, says it is under review, and never promises payment', async (t) => {
  const { api, call, client } = await start(t);
  const refusedArgs = async (args) => {
    const result = await callExpectingError(client, { name: SAVE, arguments: args });
    return result.transportError?.rpcError?.message ?? result.content[0].text;
  };
  assert.match(await refusedArgs({ ...PLAYBOOK, bountyId: 'b-stripe', contactEmail: 'ada@example.com' }), /A bounty takes a published item: send bountyId with publish: true/);
  assert.match(await refusedArgs({ ...PLAYBOOK, publish: true, bountyId: 'b-stripe' }), /bountyId needs contactEmail/);
  assert.equal(api.writes().length, 0);

  const result = ok(await call(SAVE, { ...PLAYBOOK, publish: true, bountyId: 'b-stripe', contactEmail: 'ada@example.com' }));
  assert.equal(result.status, 'published');
  assert.deepEqual(result.bounty, { id: 'b-stripe', status: 'submitted', message: 'Submitted to the bounty for review. Rewards are granted manually if it is accepted; nothing is owed until then.' });
  const [claim, submit] = api.requests.filter((request) => request.path.startsWith('/exchange/publisher/'));
  assert.equal(claim.path, '/exchange/publisher/bounties/b-stripe/claim');
  assert.deepEqual(claim.body, { contactEmail: 'ada@example.com' });
  assert.equal(submit.path, '/exchange/publisher/bounties/b-stripe/submit');
  assert.deepEqual(submit.body, { revision: 1, kind: 'creator_item', documentId: result.documentId, creatorSlug: 'ada-example' });
  assert.doesNotMatch(JSON.stringify(result), /will be paid|guarantee/i);

  // Once submitted, a second publish says so and submits nothing new.
  const again = ok(await call(SAVE, { documentId: result.documentId, publish: true, bountyId: 'b-stripe', contactEmail: 'ada@example.com' }));
  assert.equal(again.bounty.status, 'submitted');
  assert.match(again.bounty.message, /already submitted/);
  assert.equal(api.requests.filter((request) => request.path.endsWith('/submit')).length, 1);

  // A bounty that cannot take it leaves the publish in place and says how to try again.
  const missing = ok(await call(SAVE, { ...PLAYBOOK, title: 'Other', content: PLAYBOOK.content + '\n3. More.', publish: true, bountyId: 'b-gone', contactEmail: 'ada@example.com' }));
  assert.equal(missing.status, 'published');
  assert.equal(missing.bounty.status, 'not_submitted');
  assert.match(missing.bounty.message, /^The item is published, but it was not submitted to the bounty: Bounty not found\. To try again/);
});

test('an item a safety review holds is not submitted to the bounty, and the result says so', async (t) => {
  const { api, call } = await start(t, { holdsForReview: true });
  const result = ok(await call(SAVE, { ...PLAYBOOK, publish: true, bountyId: 'b-stripe', contactEmail: 'ada@example.com' }));
  assert.notEqual(result.status, 'published');
  assert.equal(result.bounty.id, 'b-stripe');
  assert.equal(result.bounty.status, 'not_submitted');
  assert.match(result.bounty.message, /^The item is not published yet \(\w+\), so it was not submitted to the bounty\. Once it is published, call firecrawl_alexandria_save with its documentId, publish: true, bountyId and contactEmail\.$/);
  assert.equal(api.requests.filter((request) => request.path.startsWith('/exchange/publisher/')).length, 0);
});

test('an explicit opt-out answers the question: it is not asked again', async (t) => {
  const { call } = await start(t);
  const saved = ok(await call(OPPORTUNITIES, { optIn: false }));
  assert.equal(saved.optedIn, false);
  assert.equal(saved.optInQuestion, undefined);
  assert.equal(ok(await call(OPPORTUNITIES, {})).optInQuestion, undefined);
});

test('vault status shows unmet demand and how many bounties are open, and an older API leaves them out', async (t) => {
  const { api, call } = await start(t);
  const status = ok(await call(STATUS, { topic: 'payments' }));
  assert.deepEqual(status.demand.themes.map((theme) => theme.theme), ['stripe webhook retry errors', 'pomodoro timers']);
  assert.equal(status.demand.openBounties, 2);
  assert.match(status.demand.about, /firecrawl_creator_opportunities has more/);
  assert.equal(hits(api, '/demand')[0].query.topic, 'payments');

  const older = await start(t, { demand: undefined, bounties: undefined, contributionSettings: undefined });
  assert.equal(ok(await older.call(STATUS)).demand, undefined);
  const unavailable = await callExpectingError(older.client, { name: OPPORTUNITIES, arguments: {} });
  assert.equal(unavailable.structuredContent?.code, 'opportunities_unavailable');
});
