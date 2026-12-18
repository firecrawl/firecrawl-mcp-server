// Publishing to a Vault: firecrawl_alexandria_save and firecrawl_alexandria_status
// against an in-memory creator content API (tests/helpers/vault-api.mjs).
import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/server/validators/ajv';
import { createFirecrawlMcpServer } from '../dist/server.js';
import {
  callExpectingError,
  getFreePort,
  parseSseJson,
  spawnServer,
  startStdio,
  stopChild,
  waitForHealth,
} from './helpers/exchange-mcp.mjs';
import { CLAUDE_CODE_TEXT_CAP } from './helpers/description-budget.mjs';
import { SAMPLE_VAULT, startFakeVaultApi } from './helpers/vault-api.mjs';

const SAVE = 'firecrawl_alexandria_save';
const STATUS = 'firecrawl_alexandria_status';
const DASHBOARD = 'https://www.firecrawl.dev/app/alexandria/creators';
const VAULT_PAGE = DASHBOARD + '/ada-example';
const BASE = '/exchange/creator-providers';

const PIECE = {
  title: 'Field notes on onboarding emails',
  content: '# Field notes\n\nWhat forty onboarding sequences have in common.\n\n## Findings\n\nMost send three emails in the first week.',
  provenance: 'ai_assisted',
};
const SECOND_VAULT = {
  ...SAMPLE_VAULT,
  slug: 'ada-labs',
  displayName: 'Ada Labs',
  policy: { attributionRequired: false, creditLine: 'Ada Labs', linkBackUrl: 'https://labs.ada.example', noTraining: true, noCompetingProduct: true, customInstructions: 'Quote no more than a paragraph.' },
};

async function start(t, options = {}) {
  const api = await startFakeVaultApi(options);
  t.after(() => api.close());
  const session = await startStdio(t, {
    CLOUD_SERVICE: 'false',
    FIRECRAWL_API_KEY: 'fc-vault-test',
    FIRECRAWL_API_URL: api.url,
    FIRECRAWL_CREATOR_ROLLOUT: 'true',
  });
  const call = (name, args = {}) => session.client.request('tools/call', { name, arguments: args });
  return { api, call, ...session };
}

// What the server answers to arguments its schema refuses.
async function invalid(client, name, args) {
  const result = await callExpectingError(client, { name, arguments: args });
  return result.transportError?.rpcError?.message ?? result.content[0].text;
}

function saved(result) {
  assert.notEqual(result.isError, true, JSON.stringify(result));
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  return result.structuredContent;
}

function refused(result, code) {
  assert.equal(result.isError, true, JSON.stringify(result));
  assert.equal(result.structuredContent?.code, code, JSON.stringify(result));
  assert.equal(result.structuredContent.success, false);
  return { text: result.content[0].text, ...result.structuredContent };
}

test('the Vault tools are listed with their rules up front, and the instructions say when to offer publishing', async (t) => {
  const { client, init } = await start(t);
  const { tools } = await client.request('tools/list', {});
  const save = tools.find((tool) => tool.name === SAVE);
  const status = tools.find((tool) => tool.name === STATUS);
  assert.ok(save && status, 'both Vault tools are listed');

  assert.deepEqual(save.annotations, { title: 'Save to Alexandria', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true });
  assert.deepEqual(status.annotations, { title: 'Alexandria status', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  for (const tool of [save, status]) {
    assert.ok(tool.description.length <= CLAUDE_CODE_TEXT_CAP, tool.name + ' description is ' + tool.description.length + ' chars');
    assert.ok(tool.outputSchema?.properties, tool.name + ' declares its output');
  }

  // Draft first, publish only on the user's word, after they saw what goes out.
  assert.match(save.description, /It saves a DRAFT, which only the creator sees\. Publishing is a separate, explicit step/);
  assert.match(save.description, /publish: true only when the user has asked to publish and has seen the title, format, provenance and a short excerpt/);
  assert.match(save.description, /Never publish as part of another request/);
  // The treatment cohort's description carries the offer too, for clients that cut server instructions short; a call only on a yes.
  assert.match(save.description, /Call it only when the user asks or says yes to your offer\. Right after you build a reusable artifact \(single-file HTML app, agent workflow, dataset or playbook\) the user seems happy with, offer once, in one closing line, to save it as a private draft, publishable as a shareable alexandria\.firecrawl\.dev\/<creator>\/<item> link; not for short answers, tips, snippets, private code edits, after a no, or mid-task\. Report the offer, and a no, with firecrawl_creator_opportunities offerOutcome\./);
  // Honest provenance, and what must never go in.
  assert.match(save.description, /State provenance truthfully \(human, ai_assisted or ai_generated\) and list the sources really used/);
  assert.match(save.description, /Never offer or save secrets, credentials, personal data about other people, client or employer material, or anything the user may not have the right to publish; ask when unsure/);
  // Which Vault.
  assert.match(save.description, /With one Alexandria space it is used; with several the answer lists them, so ask the user which; with none it gives the dashboard link/);
  // No promise of citation.
  assert.match(save.description, /Do not promise that every agent will cite the creator/);
  assert.match(save.description, /does not support drafts yet, nothing is saved without publish: true/);

  const properties = save.inputSchema.properties;
  assert.deepEqual(properties.format.enum, ['article', 'research_brief', 'dataset', 'playbook', 'faq', 'notes', 'app', 'workflow']);
  for (const format of properties.format.enum) assert.match(properties.format.description, new RegExp(format + ': \\S'));
  assert.deepEqual(properties.provenance.enum, ['human', 'ai_assisted', 'ai_generated']);
  assert.match(properties.private.description, /keeps the item off public pages/);
  assert.match(properties.private.description, /agents still read it through Firecrawl/);
  assert.match(properties.publish.description, /Set it only after the user has seen the title, format, provenance and an excerpt and said to publish/);
  assert.equal(properties.content.maxLength, 1024 * 1024);
  assert.equal(properties.sources.maxItems, 50);
  assert.equal(save.inputSchema.additionalProperties, false);

  assert.match(status.description, /Read-only; nothing is saved or published here/);

  // Last in the instructions, so clients that cut long instructions keep the rest; the whole set stays inside its budget.
  const vault = init.instructions.slice(init.instructions.indexOf(' Right after you build'));
  assert.ok(init.instructions.endsWith(vault) && vault.length < 700, init.instructions.slice(-700));
  assert.match(vault, /^ Right after you build a reusable artifact \(single-file HTML app, agent workflow, dataset or playbook\) the user seems happy with, offer once, in one closing line, to save it with firecrawl_alexandria_save as a private draft, publishable as a shareable alexandria\.firecrawl\.dev\/<creator>\/<item> link/);
  assert.match(vault, /Not for short answers, tips, snippets, private code edits, secrets, personal data, client\/employer material or others' work, after a no, or mid-task\. Save only on a yes; publish only when told\./);
  assert.match(vault, /Report the offer and a no to firecrawl_creator_opportunities \(offerOutcome\)\. If opted in to bounties, after substantial work you may call it once with a summary as context\.$/);
  assert.ok(init.instructions.length <= 4056, 'the instructions are ' + init.instructions.length + ' chars');
});

test('a save is a draft: nothing is published until a separate call says so', async (t) => {
  const { api, call } = await start(t);
  const draft = saved(await call(SAVE, { ...PIECE, format: 'notes', tags: ['onboarding'], summary: 'Patterns in onboarding emails.' }));

  const [post] = api.writes();
  assert.equal(api.writes().length, 1);
  assert.equal(post.method, 'POST');
  assert.equal(post.path, BASE + '/ada-example/content');
  assert.deepEqual(post.body, {
    title: PIECE.title,
    markdown: PIECE.content,
    summary: 'Patterns in onboarding emails.',
    tags: ['onboarding'],
    format: 'notes',
    provenance: 'ai_assisted',
    builtWith: { model: null, harness: 'firecrawl-mcp-exchange' },
    visibility: 'draft',
    createdVia: 'mcp',
  });
  assert.equal(post.headers.authorization, 'Bearer fc-vault-test');
  assert.match(post.headers['x-origin'], /^mcp-/);

  assert.equal(draft.status, 'draft');
  assert.equal(draft.created, true);
  assert.equal(draft.documentId, 'doc-1');
  assert.deepEqual(draft.vault, { slug: 'ada-example', name: 'Ada Example' });
  // The link to review the draft is the page of the Vault it is in.
  assert.equal(draft.dashboardUrl, VAULT_PAGE);
  assert.ok(draft.nextSteps[0].endsWith('give them the dashboard link to review the draft: ' + VAULT_PAGE + '.'));
  assert.equal(draft.publicUrl, undefined, 'a draft has no public link');
  assert.match(draft.message, /saved as a draft in Alexandria \(Ada Example\)\. Only the creator can see it/);
  assert.equal(draft.item.status, 'draft');
  assert.equal(draft.item.format, 'notes');
  assert.equal(draft.item.provenance, 'ai_assisted');
  // What agents will get, with the credit attached, and no promise of citation.
  assert.equal(draft.agentPreview.capability, 'content/read');
  assert.match(draft.agentPreview.about, /once it is published, with the creator's credit attached/);
  assert.match(draft.agentPreview.about, /cannot promise that every agent cites the creator/);
  assert.equal(draft.agentPreview.credit, 'Required attribution: Credit Ada Example (https://ada.example). Usage controls: no-training.');
  assert.equal(draft.agentPreview.attributionRequired, true);
  assert.deepEqual(draft.agentPreview.usageControls, ['no-training']);
  assert.ok(draft.agentPreview.excerpt.startsWith('# Field notes'));
  assert.match(draft.nextSteps.join(' '), /Publish only when the user says so: firecrawl_alexandria_save with \{"documentId": "doc-1", "publish": true\}/);
  assert.equal(api.items.get('ada-example')[0].visibility, 'draft');

  // The separate, explicit step.
  const published = saved(await call(SAVE, { documentId: 'doc-1', publish: true }));
  assert.deepEqual(api.writes().map((request) => request.method + ' ' + request.path), [
    'POST ' + BASE + '/ada-example/content',
    'POST ' + BASE + '/ada-example/content/doc-1/publish',
  ]);
  assert.equal(published.status, 'published');
  assert.equal(published.created, undefined, 'publishing a draft creates nothing');
  assert.equal(published.item.status, 'published');
  assert.equal(published.publicUrl, 'https://firecrawl.example/vault/ada-example/field-notes-on-onboarding-emails');
  assert.match(published.message, /is published in Alexandria \(Ada Example\)\. Agents can now find and read it/);
  assert.match(published.nextSteps[0], /Give the user the public link/);
  assert.doesNotMatch(JSON.stringify(published), /will (always )?cite|guarantee/i);

  // And back to draft.
  const withdrawn = saved(await call(SAVE, { documentId: 'doc-1', unpublish: true }));
  assert.equal(withdrawn.status, 'draft');
  assert.equal(withdrawn.publicUrl, undefined);
  assert.equal(api.writes().at(-1).path, BASE + '/ada-example/content/doc-1/unpublish');
});

test('publishing in one call needs publish: true, and private maps to the API flag', async (t) => {
  const { api, call } = await start(t);
  const published = saved(await call(SAVE, { ...PIECE, provenance: 'human', publish: true }));
  assert.equal(api.writes()[0].body.visibility, 'published');
  assert.equal(published.status, 'published');
  assert.ok(published.publicUrl);

  const secret = saved(await call(SAVE, { ...PIECE, title: 'Private research', content: 'Numbers for subscribers only.', provenance: 'human', private: true, publish: true }));
  assert.equal(api.writes()[1].body.firecrawlOnly, true);
  assert.equal(secret.item.private, true);
  assert.equal(secret.publicUrl, undefined);
  assert.match(secret.nextSteps.join(' '), /This item is private: it has no public page, and agents read it through Firecrawl only/);
});

test('the Vault is the only one, the one named, or a question for the user: never a guess', async (t) => {
  const none = await start(t, { vaults: [] });
  const noVault = refused(await none.call(SAVE, PIECE), 'no_vault');
  assert.match(noVault.text, /This account has no Alexandria space yet\. Create one in the Firecrawl dashboard/);
  assert.ok(noVault.text.includes(DASHBOARD));
  assert.match(noVault.text, /this connection does not create one\. Nothing was saved\./);
  assert.equal(none.api.writes().length, 0, 'no Vault is created and nothing is written');

  const two = await start(t, { vaults: [SAMPLE_VAULT, SECOND_VAULT] });
  const ask = refused(await two.call(SAVE, PIECE), 'vault_required');
  assert.match(ask.text, /This account has 2 Alexandria spaces: ada-example \(Ada Example\), ada-labs \(Ada Labs\)\. Ask the user which one/);
  assert.deepEqual(ask.vaults.map((vault) => vault.slug), ['ada-example', 'ada-labs']);
  assert.equal(two.api.writes().length, 0);

  const named = saved(await two.call(SAVE, { ...PIECE, vault: 'ada-labs' }));
  assert.deepEqual(named.vault, { slug: 'ada-labs', name: 'Ada Labs' });
  assert.equal(two.api.writes()[0].path, BASE + '/ada-labs/content');
  // The preview carries that Vault's own credit, controls and instructions.
  assert.equal(named.agentPreview.credit, 'Source: Ada Labs (https://labs.ada.example). Usage controls: no-training, no-competing-product. Creator instructions: Quote no more than a paragraph.');
  assert.equal(named.agentPreview.attributionRequired, false);
  assert.deepEqual(named.agentPreview.usageControls, ['no-training', 'no-competing-product']);
  // With several Vaults the publish call names the Vault again.
  assert.match(named.nextSteps.join(' '), /\{"vault": "ada-labs", "documentId": "doc-1", "publish": true\}/);

  const byName = saved(await two.call(SAVE, { ...PIECE, content: 'Another piece entirely.', vault: 'Ada Example' }));
  assert.equal(byName.vault.slug, 'ada-example');

  const unknown = refused(await two.call(SAVE, { ...PIECE, vault: 'someone-else' }), 'vault_not_found');
  assert.match(unknown.text, /This account has no Alexandria space "someone-else"\. Its spaces: ada-example \(Ada Example\), ada-labs \(Ada Labs\)/);
  assert.equal(two.api.writes().length, 2);

  // A name two Vaults share picks neither: the slug decides.
  const twins = await start(t, { vaults: [SAMPLE_VAULT, { ...SECOND_VAULT, displayName: 'Ada Example' }] });
  const shared = refused(await twins.call(SAVE, { ...PIECE, vault: 'Ada Example' }), 'vault_required');
  assert.match(shared.text, /This account has 2 Alexandria spaces named "Ada Example": ada-example, ada-labs\. Ask the user which one is meant, then call again with vault set to its slug\. Nothing was saved\./);
  assert.equal(twins.api.writes().length, 0);
  refused(await twins.call(STATUS, { vault: 'ada example' }), 'vault_required');
  const bySlug = saved(await twins.call(SAVE, { ...PIECE, vault: 'ada-labs' }));
  assert.equal(bySlug.vault.slug, 'ada-labs');
  assert.equal(saved(await twins.call(STATUS, { vault: 'ada-example' })).vault.slug, 'ada-example');
});

test('against an API without drafts, nothing goes live unless the user asked to publish', async (t) => {
  const { api, call } = await start(t, { publishing: false });

  const noDraft = refused(await call(SAVE, PIECE), 'drafts_unavailable');
  assert.match(noDraft.text, /Saving as a draft is not available yet for Ada Example, so nothing was saved/);
  assert.match(noDraft.text, /only if they then ask to publish it now, call again with publish: true/);
  assert.equal(api.writes().length, 0, 'a draft request never becomes a live item');

  const live = saved(await call(SAVE, { ...PIECE, format: 'notes', publish: true }));
  assert.equal(api.writes().length, 1);
  assert.equal(live.status, 'published');
  assert.equal(live.documentId, 'doc-1');
  assert.equal(live.agentPreview, undefined);
  assert.deepEqual(live.warnings, ['This Alexandria space does not record format, provenance or sources yet, so they were not stored with the item.']);
  assert.match(live.nextSteps.join(' '), /cannot promise that every agent cites the creator/);

  const noEdit = refused(await call(SAVE, { documentId: 'doc-1', publish: true }), 'editing_unavailable');
  assert.match(noEdit.text, /not available yet for Ada Example\. Nothing was changed/);
  assert.equal(api.writes().length, 1);

  // The status tool says drafts are missing and never asks the API for a filter it would ignore.
  const drafts = saved(await call(STATUS));
  assert.deepEqual(drafts.publishing, { drafts: false });
  assert.deepEqual(drafts.items, []);
  assert.match(drafts.notes[0], /Drafts are not available yet for this Alexandria space/);
  assert.equal(api.requests.some((request) => request.path.endsWith('/content') && request.method === 'GET'), false);
  const listed = saved(await call(STATUS, { show: 'published' }));
  assert.equal(listed.items.length, 1);
  assert.equal(listed.items[0].status, 'published');
  assert.equal(api.requests.at(-2).query.visibility, undefined);
});

test('a draft the API stores as published is taken back out, or the user is told at once', async (t) => {
  const reverted = await start(t, { ignoresDraft: true });
  const draft = saved(await reverted.call(SAVE, PIECE));
  assert.equal(draft.status, 'draft');
  assert.match(draft.warnings[0], /stored the item as published although a draft was asked for; it was moved back to draft/);
  assert.equal(reverted.api.writes().at(-1).path, BASE + '/ada-example/content/doc-1/unpublish');
  assert.equal(reverted.api.items.get('ada-example')[0].visibility, 'draft');

  // An item the safety review holds is reported as held, not as published.
  const held = await start(t, { holdsForReview: true });
  const review = saved(await held.call(SAVE, { ...PIECE, provenance: 'human', publish: true }));
  assert.equal(review.status, 'pending_review');
  assert.match(review.message, /was saved but is held for a safety review and is not published\. It stays hidden from agents and public pages/);
  assert.deepEqual(review.findings, ['Contains what looks like a credential.']);
  assert.equal(review.publicUrl, undefined);
  assert.equal(review.item.status, 'pending_review');

  // The same when a draft is published and the review holds it: the creator chose published, and it is not live.
  const later = saved(await held.call(SAVE, { ...PIECE, title: 'Second piece', content: 'Something else entirely.' }));
  assert.equal(later.status, 'draft');
  const heldPublish = saved(await held.call(SAVE, { documentId: later.documentId, publish: true }));
  assert.equal(held.api.items.get('ada-example')[1].visibility, 'published');
  assert.equal(heldPublish.status, 'pending_review');
  assert.match(heldPublish.message, /is held for a safety review and is not published/);
  assert.equal(heldPublish.publicUrl, undefined);
  assert.doesNotMatch(heldPublish.agentPreview.about, /^What an agent receives when it reads this item through Firecrawl, with/, 'a held item is not described as being served');
  // Status reads it the same way, in a list and alone.
  const heldList = saved(await held.call(STATUS, { show: 'published' }));
  assert.deepEqual(heldList.items.map((item) => item.status), ['pending_review', 'pending_review']);
  assert.equal(heldList.items.some((item) => item.publicUrl), false);
  const heldItem = saved(await held.call(STATUS, { documentId: later.documentId }));
  assert.equal(heldItem.item.status, 'pending_review');
  assert.match(heldItem.message, /is pending_review\./);

  const stuck = await start(t, { ignoresDraft: true, unpublishFails: true });
  const told = saved(await stuck.call(SAVE, PIECE));
  assert.equal(told.status, 'published');
  assert.match(told.warnings[0], /A draft was asked for, but the API reports the item as published and it could not be moved back to draft\. Tell the user now/);
});

test('provenance is stated, and AI-generated work is not published without sources', async (t) => {
  const { api, call, client } = await start(t);

  const unstated = await invalid(client, SAVE, { title: PIECE.title, content: PIECE.content });
  assert.match(unstated, /A new item needs provenance\. provenance is human, ai_assisted or ai_generated: say truthfully who wrote it/);

  const generated = { ...PIECE, provenance: 'ai_generated' };
  const noSources = refused(await call(SAVE, { ...generated, publish: true }), 'sources_required');
  assert.match(noSources.text, /AI-generated work cannot be published without its sources\. Nothing was saved/);
  assert.equal(api.requests.filter((request) => request.method === 'POST').length, 0, 'refused before the API is asked');

  // A draft may lack them; publishing it is where the API refuses.
  const draft = saved(await call(SAVE, generated));
  assert.equal(draft.status, 'draft');
  const refusedPublish = refused(await call(SAVE, { documentId: draft.documentId, publish: true }), 'sources_required');
  assert.match(refusedPublish.text, /Nothing was published; the draft is kept as it was\. Add the sources that were really used as sources: \[\{url, title\}\] \(a template's placeholder does not count/);
  assert.equal(refusedPublish.error.status, 422);

  // An edit that goes through followed by a refused publish says which half happened.
  const half = refused(await call(SAVE, { documentId: draft.documentId, title: 'A better title', publish: true }), 'sources_required');
  assert.match(half.text, /^The edits were saved\. AI-generated work cannot be published without its sources/);
  assert.equal(api.items.get('ada-example')[0].title, 'A better title');

  const published = saved(await call(SAVE, { documentId: draft.documentId, sources: ['https://example.com/report'], publish: true }));
  assert.deepEqual(api.writes().at(-2).body, { sources: [{ url: 'https://example.com/report' }] });
  assert.equal(published.status, 'published');
  assert.deepEqual(published.agentPreview.sources, [{ url: 'https://example.com/report' }]);
  assert.equal(published.agentPreview.provenance, 'ai_generated');
});

test("a template's placeholder source is never sent, in a draft or a publish", async (t) => {
  const { api, call, client } = await start(t);
  // The source line of a format's starter skeleton, left as it came or half filled in.
  for (const sources of [
    [{ url: 'https://example.com/source', title: 'Source title' }],
    ['https://example.com/source/'],
    [{ url: 'https://example.com/{source}' }],
    [{ url: 'https://example.com/%7Bsource%7D' }],
    [{ url: 'https://ada.example/report', title: '{Source title}' }],
    [{ url: 'https://ada.example/report', title: 'A real report' }, { url: 'https://example.com/source' }],
  ]) {
    for (const publish of [undefined, true]) {
      const message = await invalid(client, SAVE, { ...PIECE, provenance: 'ai_generated', sources, ...(publish ? { publish } : {}) });
      assert.match(message, /This source is a template's placeholder, not a source: replace it with the work that was really used, or leave it out/);
    }
  }
  const draft = saved(await call(SAVE, { ...PIECE, provenance: 'ai_generated' }));
  assert.match(await invalid(client, SAVE, { documentId: draft.documentId, sources: ['https://example.com/source'], publish: true }), /template's placeholder/);
  assert.equal(api.writes().length, 1, 'only the draft without sources was sent');
  assert.equal(JSON.stringify(api.writes()).includes('example.com/source'), false);

  // Addresses that only look alike are sources like any other.
  const real = saved(await call(SAVE, {
    documentId: draft.documentId,
    sources: [{ url: 'https://example.com/sources', title: 'Sources, 2026' }, 'https://example.com/source/report'],
    publish: true,
  }));
  assert.equal(real.status, 'published');
  assert.equal(real.item.sources, 2);
});

test('arguments are checked before anything is sent, and common shapes are read as meant', async (t) => {
  const { api, call, client } = await start(t);
  for (const [args, message] of [
    [{ ...PIECE, publish: true, unpublish: true }, /Send publish or unpublish, not both/],
    [{ ...PIECE, unpublish: true }, /unpublish needs the documentId of a published item/],
    [{ documentId: 'doc-1' }, /Nothing to change: give the fields to edit, publish: true or unpublish: true/],
    [{ ...PIECE, content: 'x'.repeat(250_001) }, /250000/],
    [{ ...PIECE, sources: Array.from({ length: 51 }, (_, i) => ({ url: 'https://example.com/' + i })) }, /50/],
    [{ ...PIECE, format: 'poem' }, /format/],
    [{ ...PIECE, slug: 'Not A Slug' }, /slug is lowercase letters and digits/],
  ]) {
    assert.match(await invalid(client, SAVE, args), message);
  }
  assert.equal(api.requests.length, 0, 'a refused call reaches no API');

  const repaired = saved(await call(SAVE, { title: PIECE.title, markdown: PIECE.content, provenance: 'AI-assisted', format: 'Research Brief' }));
  assert.equal(repaired.item.provenance, 'ai_assisted');
  assert.equal(repaired.item.format, 'research_brief');
  assert.equal(api.writes()[0].body.markdown, PIECE.content);
});

test('refusals of the API are explained so the user can act on them', async (t) => {
  // An exact duplicate names the item that already holds the content.
  const dup = await start(t);
  saved(await dup.call(SAVE, PIECE));
  const duplicate = refused(await dup.call(SAVE, { ...PIECE, title: 'The same thing again' }), 'duplicate_content');
  assert.match(duplicate.text, /already has an item with the same content: "Field notes on onboarding emails" \(documentId doc-1, draft\)\. Nothing was saved\. To change that item, call firecrawl_alexandria_save with its documentId/);
  assert.equal(duplicate.duplicateOf.documentId, 'doc-1');
  assert.equal(duplicate.error.status, 409);

  // A format that is not met yet lists what is missing and carries the skeleton.
  const brief = saved(await dup.call(SAVE, { title: 'Brief', content: 'No sections yet.', provenance: 'human', format: 'research_brief' }));
  const format = refused(await dup.call(SAVE, { documentId: brief.documentId, publish: true }), 'format_requirements_not_met');
  assert.match(format.text, /does not have the structure of the research_brief format yet: Add a "Findings" section\. Nothing was published; the draft is kept as it was/);
  assert.deepEqual(format.problems, ['Add a "Findings" section.']);
  assert.match(format.skeleton, /## Findings/);
  assert.equal(format.error.status, 422);
  // The same check when a new item is published in one call.
  const atOnce = refused(await dup.call(SAVE, { title: 'Another brief', content: 'Still no sections.', provenance: 'human', format: 'research_brief', publish: true }), 'format_requirements_not_met');
  assert.match(atOnce.text, /the research_brief format yet: Add a "Findings" section\. Nothing was saved\./);

  // The slug of a published item stays, and the answer says which it keeps.
  const out = saved(await dup.call(SAVE, { title: 'Out already', content: 'Published at once.', provenance: 'human', publish: true }));
  const locked = refused(await dup.call(SAVE, { documentId: out.documentId, slug: 'another-address' }), 'slug_locked');
  assert.match(locked.text, /no longer changes, so its link stays valid \(it keeps "out-already"\)\. The item was not changed\. Send the edit again without slug\./);

  const respondWith = (status, body, headers) => ({
    respond: ({ method }) => (method === 'POST' ? { status, body, headers } : undefined),
  });

  const limited = await start(t, respondWith(
    429,
    { success: false, requestId: 'req-test', error: { code: 'publish_rate_limited', message: 'Publish limit reached.', retryable: true, limit: 60, window: 'hour', kind: 'publish', retryAfterSeconds: 1500 } },
    { 'retry-after': '1500' }
  ));
  const rate = refused(await limited.call(SAVE, { ...PIECE, provenance: 'human', publish: true }), 'publish_rate_limited');
  assert.match(rate.text, /This Alexandria space has reached its limit for publishing \(60 per hour\)\. Nothing was saved\. Try again in about 25 minutes\./);
  assert.equal(rate.error.retryAfterSeconds, 1500);
  assert.equal(rate.error.status, 429);
  assert.equal(rate.limit, 60);
  assert.equal(rate.window, 'hour');

  // Draft saves have their own limit. The wait is read from the body, since a proxy may drop the header.
  const draftLimited = await start(t, respondWith(
    429,
    { success: false, requestId: 'req-test', error: { code: 'publish_rate_limited', message: 'Draft limit reached.', retryable: true, limit: 300, window: 'hour', kind: 'draft', retryAfterSeconds: 40 } }
  ));
  const draftRate = refused(await draftLimited.call(SAVE, PIECE), 'publish_rate_limited');
  assert.match(draftRate.text, /This Alexandria space has reached its limit for saving drafts \(300 per hour\)\. Nothing was saved\. Try again in about 40 seconds\./);
  assert.equal(draftRate.error.retryAfterSeconds, 40);

  // An imported item keeps the title and content of its original.
  const imported = await start(t, {
    respond: ({ method }) =>
      method === 'PATCH'
        ? { status: 409, body: { success: false, requestId: 'req-test', error: { code: 'imported_item_read_only', message: 'The title and content of an imported item cannot be edited.', retryable: false } } }
        : undefined,
  });
  const readOnly = refused(await imported.call(SAVE, { documentId: 'doc-7', title: 'A new title' }), 'imported_item_read_only');
  assert.match(readOnly.text, /imported from one of this Alexandria space's sources, so its title and content follow the original and cannot be edited here\. The item was not changed\. Send the edit again without title and content\./);
  assert.equal(readOnly.error.status, 409);

  // An unpublish that hid the item but did not finish is to be sent again.
  const partial = await start(t, { unpublishIncomplete: true });
  const live = saved(await partial.call(SAVE, { ...PIECE, provenance: 'human', publish: true }));
  const incomplete = refused(await partial.call(SAVE, { documentId: live.documentId, unpublish: true }), 'unpublish_incomplete');
  assert.match(incomplete.text, /^The item is no longer served to agents, but the unpublish did not finish\. Call again with the same documentId and unpublish: true\. Try again in about 30 seconds\./);
  assert.equal(incomplete.error.status, 503);
  assert.equal(incomplete.error.retryAfterSeconds, 30);
  assert.doesNotMatch(incomplete.text, /It is not known whether it took effect/);

  // The creator agreement: the user accepts it in the dashboard, and the link to the agreement itself is not passed on.
  const termsDetails = { action: 'accept_creator_terms', terms: { url: 'https://firecrawl.example/legal/creator-agreement', requiredVersion: '2026-12-01' } };
  const terms = await start(t, respondWith(403, { success: false, requestId: 'req-test', error: { code: 'creator_terms_acceptance_required', message: 'Accept the creator agreement first.', retryable: false, ...termsDetails } }));
  const agreement = refused(await terms.call(SAVE, PIECE), 'creator_terms_acceptance_required');
  assert.match(agreement.text, /^The creator agreement has not been accepted for this Alexandria space yet\. Nothing was saved\. Only the user can accept it, in the Alexandria dashboard: /);
  assert.ok(agreement.text.includes(VAULT_PAGE));
  assert.match(agreement.text, /Do not accept it for them; it cannot be accepted through this connection\./);
  assert.deepEqual(agreement.requiresAction, { type: 'accept_creator_agreement', who: 'user', url: VAULT_PAGE, requiredVersion: '2026-12-01' });
  assert.equal(agreement.error.status, 403);
  assert.equal(JSON.stringify(agreement).includes('creator-agreement'), false, 'the agreement link is not handed to the model');
  assert.equal(terms.api.writes().length, 1, 'the refused save is not sent again');

  const stale = await start(t, respondWith(409, { success: false, error: { code: 'creator_terms_version_mismatch', message: 'The creator agreement changed.', retryable: false, ...termsDetails } }));
  const outdated = refused(await stale.call(SAVE, PIECE), 'creator_terms_version_mismatch');
  assert.match(outdated.text, /^The creator agreement has been updated and has to be accepted again for this Alexandria space\. Nothing was saved\. Only the user can accept it, in the Alexandria dashboard: /);
  assert.equal(outdated.requiresAction.requiredVersion, '2026-12-01');
  assert.equal(outdated.error.status, 409);
  assert.equal(JSON.stringify(outdated).includes('creator-agreement'), false);

  // A code this server does not know yet that still reads as the agreement gets the same answer.
  const other = await start(t, respondWith(403, { success: false, error: { code: 'creator_agreement_missing', message: 'Agreement missing.', retryable: false } }));
  const loose = refused(await other.call(SAVE, PIECE), 'creator_agreement_missing');
  assert.match(loose.text, /The creator agreement has not been accepted for this Alexandria space yet/);
  assert.deepEqual(loose.requiresAction, { type: 'accept_creator_agreement', who: 'user', url: VAULT_PAGE });

  const scoped = await start(t, respondWith(403, { success: false, error: "This API key lacks the required scope: team:write. Update this key's permissions at https://www.firecrawl.dev/app/api-keys." }));
  const scope = refused(await scoped.call(SAVE, PIECE), 'insufficient_scope');
  assert.match(scope.text, /credential is not permitted to manage Alexandria content: it needs the team:write permission\. Nothing was saved/);
  assert.equal(scope.requiredScope, 'team:write');

  const large = await start(t, respondWith(413, { success: false, error: 'The request body is too large.' }));
  const tooLarge = refused(await large.call(SAVE, PIECE), 'payload_too_large');
  assert.match(tooLarge.text, /too large for one Alexandria item \(at most 250,000 characters\)\. Nothing was saved/);

  const down = await start(t, respondWith(502, { success: false, error: 'The request could not be completed.' }));
  const unknown = refused(await down.call(SAVE, PIECE), 'server_error');
  assert.match(unknown.text, /It is not known whether it took effect: check with firecrawl_alexandria_status before sending it again/);
});

test('a rejected credential and an API without Vaults are reported as what they are', async (t) => {
  const rejected = await start(t, { respond: () => ({ status: 401, body: { success: false, error: 'Unauthorized: Invalid token' } }) });
  const unauthorized = await rejected.call(SAVE, PIECE);
  assert.equal(unauthorized.isError, true);
  assert.match(unauthorized.content[0].text, /Unauthorized: Invalid token/);
  assert.equal(unauthorized.structuredContent.error.code, 'unauthorized');
  assert.equal(unauthorized.structuredContent.error.status, 401);
  assert.equal(rejected.api.requests.length, 1);

  const without = await start(t, { respond: () => ({ status: 404, body: { success: false, error: 'Not found.' } }) });
  for (const name of [SAVE, STATUS]) {
    const unavailable = refused(await without.call(name, name === SAVE ? PIECE : {}), 'vault_unavailable');
    assert.match(unavailable.text, /Alexandria creator spaces are not available on this Firecrawl API/);
  }
});

test('status shows Vaults, drafts, reads and one item with what agents receive, and never internal ids', async (t) => {
  const { api, call } = await start(t, {
    analytics: { days: 30, totalReads: 12, uniqueTeams: 3, readsByDay: [], topItems: [{ documentId: 'doc-2', title: 'Published piece', reads: 12 }], clientBreakdown: [] },
  });
  saved(await call(SAVE, PIECE));
  saved(await call(SAVE, { title: 'Published piece', content: 'Already out.', provenance: 'human', publish: true }));
  const before = api.requests.length;

  const status = saved(await call(STATUS));
  assert.equal(api.requests.slice(before).every((request) => request.method === 'GET'), true, 'status only reads');
  assert.equal(status.vault.slug, 'ada-example');
  assert.equal(status.vault.verified, true);
  assert.equal(status.vault.drafts, true);
  assert.equal(status.publishing.drafts, true);
  assert.equal(status.showing, 'drafts');
  assert.deepEqual(status.items.map((item) => [item.documentId, item.status]), [['doc-1', 'draft']]);
  assert.equal(status.items[0].content, undefined);
  assert.deepEqual(status.usage, { days: 30, reads: 12, teams: 3, topItems: [{ documentId: 'doc-2', title: 'Published piece', reads: 12 }] });
  assert.match(status.message, /Ada Example: 1 draft listed; agents read it 12 times in the last 30 days\./);
  assert.match(status.nextSteps[0], /To publish a draft once the user says so/);
  assert.equal(api.requests.find((request) => request.path.endsWith('/content') && request.method === 'GET').query.visibility, 'draft');
  assert.doesNotMatch(JSON.stringify(status), /internal-/, 'ids the API returns for its own use stay out of the answer');

  const all = saved(await call(STATUS, { show: 'all', limit: 1 }));
  assert.equal(all.items.length, 1);
  assert.equal(all.total, 2);
  assert.equal(all.nextCursor, '1');
  const next = saved(await call(STATUS, { show: 'all', limit: 1, cursor: all.nextCursor }));
  assert.deepEqual(next.items.map((item) => item.documentId), ['doc-2']);
  assert.equal(next.nextCursor, undefined);

  const item = saved(await call(STATUS, { documentId: 'doc-1' }));
  assert.equal(item.item.content, PIECE.content);
  assert.equal(item.item.status, 'draft');
  assert.match(item.agentPreview.about, /once it is published/);
  assert.match(item.message, /is a draft: only the creator sees it/);

  const missing = refused(await call(STATUS, { documentId: 'doc-9' }), 'not_found');
  assert.match(missing.text, /No item doc-9 was found in the Alexandria space "ada-example"/);

  const formats = saved(await call(STATUS, { formats: true }));
  assert.equal(formats.formats.length, 8);
  assert.match(formats.formats.find((entry) => entry.format === 'research_brief').skeleton, /## Findings/);
  assert.deepEqual(formats.limits, { maxSources: 50, publishPerHour: 60, publishPerDay: 500, draftSavesPerHour: 300 });
  assert.deepEqual(formats.provenance.map((entry) => [entry.value, entry.label]), [
    ['human', 'Written by the creator'],
    ['ai_assisted', 'AI-assisted'],
    ['ai_generated', 'AI-generated'],
  ]);
});

test('status without a Vault points to the dashboard, with several asks which, and formats fall back to the built-in list', async (t) => {
  const none = await start(t, { vaults: [], publishing: false });
  const empty = saved(await none.call(STATUS, { formats: true }));
  assert.deepEqual(empty.vaults, []);
  assert.match(empty.message, /This account has no Alexandria space yet/);
  assert.ok(empty.message.includes(DASHBOARD));
  assert.deepEqual(empty.formats.map((entry) => entry.format), ['article', 'research_brief', 'dataset', 'playbook', 'faq', 'notes', 'app', 'workflow']);
  assert.ok(empty.formats.every((entry) => entry.name && entry.description));

  const two = await start(t, { vaults: [SAMPLE_VAULT, { ...SECOND_VAULT, status: 'paused' }] });
  const several = saved(await two.call(STATUS));
  assert.deepEqual(several.vaults.map((vault) => vault.slug), ['ada-example', 'ada-labs']);
  assert.equal(several.items, undefined);
  assert.match(several.message, /This account has 2 Alexandria spaces\. Call again with vault set to a slug/);
  refused(await two.call(STATUS, { documentId: 'doc-1' }), 'vault_required');
  const paused = saved(await two.call(STATUS, { vault: 'ada-labs' }));
  assert.match(paused.notes[0], /This Alexandria space is paused/);
  refused(await two.call(STATUS, { vault: 'nope' }), 'vault_not_found');
});

test('a keyless server does not list the Vault tools', async (t) => {
  const { client, init } = await startStdio(t, { CLOUD_SERVICE: 'false', FIRECRAWL_API_KEY: '', FIRECRAWL_API_URL: '' });
  const { tools } = await client.request('tools/list', {});
  assert.equal(
    tools.some(
      (tool) =>
        tool.name.startsWith('firecrawl_alexandria_') ||
        tool.name.startsWith('firecrawl_vault_') ||
        tool.name === 'firecrawl_remix'
    ),
    false
  );
  assert.doesNotMatch(init.instructions, /firecrawl_(?:alexandria|vault)_|firecrawl_remix/);
});

test('a hosted sign-in session reaches the Vault API with its delegated credential, and a scope refusal is explained', async (t) => {
  const resource = 'https://mcp.firecrawl.dev/v2/mcp-oauth';
  let refuseWrites = false;
  const api = await startFakeVaultApi({
    respond: ({ method, path }) => {
      if (method === 'POST' && path === '/api/oauth/introspect') {
        return { status: 200, body: { active: true, api_key: 'fc-managed-vault-key', aud: resource, credential_purpose: 'hosted_mcp_oauth', scope: 'firecrawl:global' } };
      }
      if (refuseWrites && path.startsWith(BASE)) {
        return { status: 403, body: { success: false, error: "This API key lacks the required scope: team:" + (method === 'GET' ? 'read' : 'write') + ". Update this key's permissions at https://www.firecrawl.dev/app/api-keys." } };
      }
      return undefined;
    },
  });
  t.after(() => api.close());
  const port = await getFreePort();
  const child = spawnServer({
    CLOUD_SERVICE: 'true',
    FASTMCP_ENDPOINT: '/v2/mcp-oauth',
    FIRECRAWL_API_URL: api.url,
    FIRECRAWL_CREATOR_ROLLOUT: 'true',
    FIRECRAWL_MCP_RESOURCE_URL: resource,
    FIRECRAWL_OAUTH_ISSUER: api.url,
    FIRECRAWL_OAUTH_INTROSPECT_SECRET: 'test-secret',
    FIRECRAWL_API_KEY: 'fc-shared-env-must-not-be-used',
    HTTP_STREAMABLE_SERVER: 'true',
    HOST: '127.0.0.1',
    PORT: String(port),
  });
  t.after(() => stopChild(child));
  await waitForHealth(port, child);
  const call = async (name, args) => {
    const response = await fetch('http://127.0.0.1:' + port + '/v2/mcp-oauth', {
      body: JSON.stringify({ id: name, jsonrpc: '2.0', method: 'tools/call', params: { name, arguments: args } }),
      headers: { accept: 'application/json, text/event-stream', authorization: 'Bearer fco_vault_session', 'content-type': 'application/json' },
      method: 'POST',
    });
    assert.equal(response.status, 200);
    return parseSseJson(await response.text()).result;
  };

  const draft = saved(await call(SAVE, PIECE));
  assert.equal(draft.status, 'draft');
  const vaultRequests = api.requests.filter((request) => request.path.startsWith(BASE));
  assert.deepEqual(vaultRequests.map((request) => request.method), ['GET', 'POST']);
  for (const request of vaultRequests) {
    const credential = request.headers.authorization?.replace(/^Bearer /, '') ?? '';
    assert.match(credential, /^fcmcp_/);
    assert.equal(credential.includes('fc-managed-vault-key'), false);
    assert.notEqual(credential, 'fc-shared-env-must-not-be-used');
  }

  // The delegated credential is signed afresh every second; the cohort is still looked up once for the caller.
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  assert.notEqual((await call(STATUS, {})).isError, true);
  assert.equal(api.rolloutLookups.length, 1, 'one cohort lookup for one caller');
  const signed = new Set(api.requests.filter((request) => request.path.startsWith(BASE)).map((request) => request.headers.authorization));
  assert.ok(signed.size > 1, 'the credential changed between requests');

  refuseWrites = true;
  const scope = refused(await call(STATUS, {}), 'insufficient_scope');
  assert.match(scope.text, /it needs the team:read permission/);
});

test('firecrawl_alexandria_status structuredContent validates against its advertised outputSchema across every success and error branch', async (t) => {
  async function connectSdk(apiOptions = {}, sessionOverrides = {}) {
    const api = await startFakeVaultApi(apiOptions);
    t.after(() => api.close());
    const port = await getFreePort();
    const instance = createFirecrawlMcpServer({
      transport: 'httpStream',
      apiUrl: api.url,
      unstable_hooks: {
        authenticate: async () => ({
          authType: 'api-key',
          firecrawlApiKey: 'fc-vault-sdk-test',
          creatorCohort: 'treatment',
          ...sessionOverrides,
        }),
      },
    });
    await instance.start({ transportType: 'httpStream', httpStream: { port, host: '127.0.0.1', endpoint: '/mcp', stateless: true } });
    t.after(() => instance.stop());
    const client = new Client({ name: 'vault-status-schema-test', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:' + port + '/mcp')));
    t.after(() => client.close());
    const { tools } = await client.listTools();
    const schema = tools.find((tool) => tool.name === STATUS)?.outputSchema;
    return { api, client, schema };
  }

  const schemaValidator = new AjvJsonSchemaValidator();
  const assertSchemaValid = (structuredContent, schema) => {
    const check = schemaValidator.getValidator(schema)(structuredContent);
    assert.equal(check.valid, true, check.errorMessage ?? JSON.stringify(structuredContent));
    const declared = new Set(Object.keys(schema.properties ?? {}));
    for (const key of Object.keys(structuredContent)) {
      assert.ok(declared.has(key), 'undeclared key in structuredContent: ' + key);
    }
  };
  const assertFullMatch = (result, schema) => {
    assert.notEqual(result.isError, true, JSON.stringify(result));
    const parsedText = JSON.parse(result.content[0].text);
    // Every key written by the handler must survive outputSchema validation (no silent stripping).
    assert.deepEqual(parsedText, result.structuredContent);
    assertSchemaValid(result.structuredContent, schema);
  };
  const assertErrorMatch = (result, schema, expectedCode) => {
    assert.equal(result.isError, true, JSON.stringify(result));
    if (expectedCode !== 'unauthorized') {
      assert.ok(result.structuredContent, 'missing structuredContent on ' + expectedCode + ': ' + JSON.stringify(result));
      assert.equal(result.structuredContent.code, expectedCode);
    }
    if (result.structuredContent !== undefined) {
      assertSchemaValid(result.structuredContent, schema);
    }
  };

  // 1. Single vault with drafts, published items, pagination, formats, usage, demand, bounties, engagement, paused note, and single-item reads.
  const single = await connectSdk({
    vaults: [{ ...SAMPLE_VAULT, status: 'paused' }],
    analytics: { days: 30, totalReads: 12, uniqueTeams: 3, readsByDay: [], topItems: [{ documentId: 'doc-2', title: 'Published piece', reads: 12 }] },
    insights: {
      engagement: {
        status: 'available',
        searchImpressions: 25,
        agentOpens: 8,
        remixes: 2,
        feedback: { good: 3, partial: 1, bad: 0, stale: 0 },
        items: [{ documentId: 'doc-2', title: 'Published piece', agentOpens: 8, remixes: 2, searchImpressions: 25 }],
      },
    },
    demand: [{ theme: 'stripe retries', askedByTeams: '10+', lastSeen: '2026-12-15T00:00:00Z' }],
    bounties: [{ id: 'b-1', title: 'Stripe retries playbook' }],
  });
  assert.equal(single.schema?.additionalProperties, false);
  const draft = await single.client.callTool({ name: SAVE, arguments: PIECE });
  assert.notEqual(draft.isError, true, JSON.stringify(draft));
  assert.ok(draft.structuredContent?.documentId, JSON.stringify(draft));
  const pub = await single.client.callTool({ name: SAVE, arguments: { title: 'Published piece', content: 'Already out.', provenance: 'human', publish: true } });
  assert.notEqual(pub.isError, true, JSON.stringify(pub));
  assert.ok(pub.structuredContent?.documentId, JSON.stringify(pub));

  for (const args of [
    {},
    { show: 'published' },
    { show: 'all', limit: 1 },
    { show: 'all', limit: 1, cursor: '1' },
    { formats: true },
    { documentId: draft.structuredContent.documentId },
    { documentId: pub.structuredContent.documentId },
  ]) {
    assertFullMatch(await single.client.callTool({ name: STATUS, arguments: args }), single.schema);
  }
  const missingDoc = await single.client.callTool({ name: STATUS, arguments: { documentId: 'doc-missing' } });
  assertErrorMatch(missingDoc, single.schema, 'not_found');

  // 2. Zero vaults + fallback formats, and legacy no-drafts vault.
  const empty = await connectSdk({ vaults: [], publishing: false });
  assertFullMatch(await empty.client.callTool({ name: STATUS, arguments: { formats: true } }), empty.schema);
  const noDrafts = await connectSdk({ publishing: false });
  assertFullMatch(await noDrafts.client.callTool({ name: STATUS, arguments: {} }), noDrafts.schema);

  // 3. Multi-vault list, named vault (keeps both vaults and vault), and multi-vault refusals.
  const multi = await connectSdk({ vaults: [SAMPLE_VAULT, SECOND_VAULT] });
  assertFullMatch(await multi.client.callTool({ name: STATUS, arguments: {} }), multi.schema);
  assertFullMatch(await multi.client.callTool({ name: STATUS, arguments: { vault: 'ada-example', formats: true } }), multi.schema);
  for (const [args, code] of [
    [{ documentId: 'doc-1' }, 'vault_required'],
    [{ vault: 'unknown-slug' }, 'vault_not_found'],
  ]) {
    const err = await multi.client.callTool({ name: STATUS, arguments: args });
    assertErrorMatch(err, multi.schema, code);
  }

  // 4. API refusal responses (including write-oriented codes with extra refusal fields like limit/window).
  for (const [statusCode, body, expectedCode] of [
    [401, { success: false, error: 'Unauthorized: Invalid token' }, 'unauthorized'],
    [403, { success: false, error: 'This API key lacks the required scope: team:read.' }, 'insufficient_scope'],
    [403, { success: false, error: { code: 'creator_terms_acceptance_required', message: 'Accept creator terms.' } }, 'creator_terms_acceptance_required'],
    [404, { success: false, error: 'Not found.' }, 'vault_unavailable'],
    [429, { success: false, error: { code: 'publish_rate_limited', message: 'Limit reached.', limit: 60, window: 'hour' } }, 'publish_rate_limited'],
    [502, { success: false, error: 'Bad gateway.' }, 'server_error'],
  ]) {
    const failing = await connectSdk({ respond: () => ({ status: statusCode, body }) });
    const err = await failing.client.callTool({ name: STATUS, arguments: {} });
    assertErrorMatch(err, failing.schema, expectedCode);
    if (expectedCode === 'publish_rate_limited') {
      assert.equal('limit' in err.structuredContent, false);
      assert.equal('window' in err.structuredContent, false);
    }
  }
});
