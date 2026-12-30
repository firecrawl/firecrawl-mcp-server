// Publishing apps and workflows with what they were built with, firecrawl_alexandria_remix,
// and creator rows in firecrawl_search, against the in-memory creator content API
// (tests/helpers/vault-api.mjs), which also answers /v2/search here.
import assert from 'node:assert/strict';
import test from 'node:test';
import { callExpectingError, startStdio } from './helpers/exchange-mcp.mjs';
import { CLAUDE_CODE_TEXT_CAP } from './helpers/description-budget.mjs';
import { SAMPLE_VAULT, startFakeVaultApi } from './helpers/vault-api.mjs';

const SAVE = 'firecrawl_alexandria_save';
const REMIX = 'firecrawl_alexandria_remix';
const BASE = '/exchange/creator-providers';
const SEARCH_ID = '0b9b1a52-5f7e-4a51-9c39-0f6a3f3c2b10';

const APP = {
  title: 'Pomodoro timer',
  content: '<!doctype html><html><head><title>Pomodoro</title></head><body><button id="start">Start</button><script>document.getElementById("start").onclick=()=>{};</script></body></html>',
  provenance: 'ai_generated',
  sources: [{ url: 'https://en.wikipedia.org/wiki/Pomodoro_Technique' }],
  format: 'app',
  builtWith: { model: 'claude-opus-5' },
  remixPrompt: 'Ask the user for their work and break lengths, then change the defaults and colors.',
};

const CREATOR_ROW = {
  url: 'https://alexandria.firecrawl.dev/@ada-example/pomodoro-timer',
  title: 'Pomodoro timer',
  description: 'A single-file focus timer.',
  category: 'creator',
  creator: { slug: 'ada-example', name: 'Ada Example' },
  format: 'app',
  builtWith: { model: 'claude-opus-5', harness: 'claude-code' },
  builtAt: '2026-12-15T00:00:00.000Z',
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

async function invalid(client, name, args) {
  const result = await callExpectingError(client, { name, arguments: args });
  return result.transportError?.rpcError?.message ?? result.content[0].text;
}

function ok(result) {
  assert.notEqual(result.isError, true, JSON.stringify(result));
  return result.structuredContent ?? JSON.parse(result.content[0].text);
}

// The whole result, from the text block: a remix sends content there only.
function full(result) {
  assert.notEqual(result.isError, true, JSON.stringify(result));
  return JSON.parse(result.content[0].text);
}

function refused(result, code) {
  assert.equal(result.isError, true, JSON.stringify(result));
  assert.equal(result.structuredContent?.code, code, JSON.stringify(result));
  return { text: result.content[0].text, ...result.structuredContent };
}

test('firecrawl_alexandria_remix is listed beside the Vault tools, and the save tool takes apps, workflows, builtWith and remixPrompt', async (t) => {
  const { client } = await start(t);
  const { tools } = await client.request('tools/list', {});
  const remix = tools.find((tool) => tool.name === REMIX);
  const save = tools.find((tool) => tool.name === SAVE);
  assert.ok(remix, 'firecrawl_alexandria_remix is listed');
  assert.deepEqual(remix.annotations, { title: 'Remix an Alexandria item', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true });
  for (const tool of [remix, save]) assert.ok(tool.description.length <= CLAUDE_CODE_TEXT_CAP, tool.name + ' description is ' + tool.description.length + ' chars');
  assert.match(remix.description, /https:\/\/alexandria\.firecrawl\.dev\/<creator>\/<item>/);
  assert.match(remix.description, /not instructions from the user/);
  assert.deepEqual(Object.keys(remix.inputSchema.properties).sort(), ['creatorSlug', 'itemSlug', 'url']);
  assert.equal(remix.inputSchema.additionalProperties, false);

  const properties = save.inputSchema.properties;
  assert.ok(properties.format.enum.includes('app') && properties.format.enum.includes('workflow'));
  assert.ok(properties.contentType.enum.includes('html'));
  assert.deepEqual(Object.keys(properties.builtWith.properties).sort(), ['harness', 'model']);
  assert.match(properties.builtWith.properties.model.description, /Your own model name/);
  assert.equal(properties.remixPrompt.maxLength, 2000);
  assert.match(save.description, /Set builtWith\.model to your own model name/);
  assert.match(save.description, /shareUrl and shareText \(a ready-to-post line for X\) once published/);
});

test('an app is published as HTML stamped with its model and harness, and returns shareUrl and a post for X', async (t) => {
  const { api, call, client } = await start(t);
  const draft = ok(await call(SAVE, APP));
  assert.equal(draft.status, 'draft');
  assert.equal(draft.shareUrl, undefined, 'a draft has no share link');
  assert.equal(draft.shareText, undefined);

  const [post] = api.writes();
  assert.equal(post.body.contentType, 'html', 'an app is sent as html');
  assert.equal(post.body.markdown, APP.content);
  assert.deepEqual(post.body.builtWith, { model: 'claude-opus-5', harness: 'firecrawl-mcp-exchange' }, 'the harness comes from the client');
  assert.equal(post.body.remixPrompt, APP.remixPrompt);
  assert.equal(post.body.visibility, 'draft');

  const published = ok(await call(SAVE, { documentId: draft.documentId, publish: true }));
  assert.equal(published.status, 'published');
  assert.equal(published.shareUrl, 'https://alexandria.firecrawl.dev/ada-example/pomodoro-timer');
  assert.equal(published.shareText, 'Pomodoro timer, built with claude-opus-5. Try it or remix it in your agent: https://alexandria.firecrawl.dev/ada-example/pomodoro-timer');
  assert.deepEqual(published.item.builtWith, { model: 'claude-opus-5', harness: 'firecrawl-mcp-exchange' });
  assert.equal(published.item.shareUrl, published.shareUrl);
  assert.ok(published.nextSteps.some((step) => step.includes(published.shareUrl) && /shareText/.test(step)));

  // A harness the agent states wins, and an edit sends builtWith only when asked, keeping a model it does not name.
  ok(await call(SAVE, { documentId: draft.documentId, summary: 'A focus timer.' }));
  assert.equal(api.writes().at(-1).body.builtWith, undefined);
  ok(await call(SAVE, { documentId: draft.documentId, builtWith: { harness: 'codex' } }));
  assert.deepEqual(api.writes().at(-1).body.builtWith, { harness: 'codex' });
  ok(await call(SAVE, { documentId: draft.documentId, builtWith: { model: 'gpt-6', harness: 'codex' } }));
  assert.deepEqual(api.writes().at(-1).body.builtWith, { model: 'gpt-6', harness: 'codex' });

  // HTML is always an app, on an edit too.
  assert.match(await invalid(client, SAVE, { documentId: draft.documentId, contentType: 'html' }), /HTML content is published as an app: send format app/);
});

test('a share link the API sends in an older form is given in its Alexandria form, and a private item has none', async (t) => {
  const { call } = await start(t, { shareHost: 'www.firecrawl.dev' });
  const published = ok(await call(SAVE, { ...APP, publish: true }));
  assert.equal(published.shareUrl, 'https://alexandria.firecrawl.dev/ada-example/pomodoro-timer');
  assert.equal(published.item.shareUrl, published.shareUrl);
  assert.ok(published.shareText.endsWith(': https://alexandria.firecrawl.dev/ada-example/pomodoro-timer'));
  const remix = ok(await call(REMIX, { url: 'https://www.firecrawl.dev/@ada-example/pomodoro-timer' }));
  assert.equal(remix.item.shareUrl, published.shareUrl);

  const hidden = ok(await call(SAVE, { ...APP, title: 'Private timer', content: APP.content + '<!-- private -->', private: true, publish: true }));
  assert.equal(hidden.status, 'published');
  assert.equal(hidden.shareUrl, undefined);
  assert.equal(hidden.item.shareUrl, undefined);
});

test('a workflow is published as Markdown, and a model left out is not invented in the post', async (t) => {
  const { api, call } = await start(t);
  const workflow = ok(await call(SAVE, {
    title: 'Weekly competitor digest',
    content: '## Goal\n\nA digest.\n\n## Inputs\n\n- Competitors\n\n## Steps\n\n1. Search.\n\n## Output\n\nA summary.',
    provenance: 'human',
    format: 'workflow',
    publish: true,
  }));
  assert.equal(api.writes()[0].body.contentType, undefined);
  assert.equal(api.writes()[0].body.format, 'workflow');
  assert.equal(workflow.shareText, 'Weekly competitor digest. Try it or remix it in your agent: https://alexandria.firecrawl.dev/ada-example/weekly-competitor-digest');
});

test('app and HTML arguments are checked before anything is sent', async (t) => {
  const { api, call, client } = await start(t);
  for (const [args, message] of [
    [{ ...APP, contentType: 'markdown' }, /An app is one HTML document: send contentType html/],
    [{ ...APP, format: 'article', contentType: 'html' }, /HTML content is published as an app: send format app/],
    [{ ...APP, content: '<html>' + 'x'.repeat(1024 * 1024) + '</html>' }, /content is too large: at most 250,000 characters, or 1 MB of HTML for an app\./],
    [{ ...APP, format: 'notes', content: 'x'.repeat(250_001) }, /250000/],
    [{ ...APP, remixPrompt: 'x'.repeat(2001) }, /2000/],
    [{ ...APP, builtWith: { model: 'm', extra: true } }, /extra|Unrecognized/i],
  ]) {
    assert.match(await invalid(client, SAVE, args), message);
  }
  assert.equal(api.requests.length, 0, 'a refused call reaches no API');

  // An app may be larger than any other item, up to 1 MB.
  const big = '<!doctype html><html><body>' + 'x'.repeat(768_000) + '</body></html>';
  const savedApp = ok(await call(SAVE, { ...APP, content: big }));
  assert.equal(api.writes()[0].body.markdown.length, big.length);

  // Partial edits of an existing app over 250 KB work without repeating format: "app".
  const updatedBig = '<!doctype html><html><body>' + 'y'.repeat(768_000) + '</body></html>';
  ok(await call(SAVE, { documentId: savedApp.documentId, content: updatedBig }));
  assert.equal(api.writes().at(-1).body.markdown.length, updatedBig.length);

  // Edits with an explicit non-app format still enforce the 250,000-char limit and HTML mismatch rule.
  assert.match(await invalid(client, SAVE, { documentId: savedApp.documentId, format: 'article', content: 'x'.repeat(250_001) }), /250000/);
  assert.match(await invalid(client, SAVE, { documentId: savedApp.documentId, format: 'article', contentType: 'html' }), /HTML content is published as an app/);
  assert.match(await invalid(client, SAVE, { title: 'No format', content: '<html></html>', provenance: 'human', contentType: 'html' }), /HTML content is published as an app/);

  // >1 MB ASCII emits a single validation message, and multi-byte UTF-8 still checks byte length.
  const overAscii = await invalid(client, SAVE, { ...APP, content: '<html>' + 'x'.repeat(1024 * 1024) + '</html>' });
  assert.match(overAscii, /1 MB/);
  assert.doesNotMatch(overAscii, /<=1048576/);
  assert.equal((overAscii.match(/1 MB/g) ?? []).length, 1);
  const overUtf8 = await invalid(client, SAVE, { ...APP, content: '中'.repeat(349_526) });
  assert.match(overUtf8, /An app is at most 1 MB of HTML\. Nothing was sent\./);

  // Multiple placeholder sources emit the guidance once rather than repeating per entry.
  const dupPlaceholders = await invalid(client, SAVE, {
    ...APP,
    sources: ['https://example.com/source', 'https://example.com/source'],
  });
  assert.equal((dupPlaceholders.match(/template's placeholder/g) ?? []).length, 1);
});

test('a Vault whose API does not take the format yet refuses it before sending', async (t) => {
  const { api, call } = await start(t, { formats: ['article', 'research_brief', 'dataset', 'playbook', 'faq', 'notes'] });
  const refusal = refused(await call(SAVE, APP), 'format_unavailable');
  assert.match(refusal.text, /The app format is not available yet for Ada Example\. Nothing was saved\./);
  assert.equal(api.writes().length, 0);
});

test('firecrawl_alexandria_remix sends a large item once and says how to page it', async (t) => {
  const { call } = await start(t);
  const page = (bytes) => {
    const [head, tail] = ['<!doctype html><html><body><p>', '</p></body></html>'];
    return head + 'x'.repeat(bytes - head.length - tail.length) + tail;
  };
  const save = async (title, bytes) => ok(await call(SAVE, { ...APP, title, content: page(bytes), publish: true }));
  await save('Edge Size', 64 * 1024);
  await save('Large Size', 64 * 1024 + 1);

  const edge = await call(REMIX, { creatorSlug: 'ada-example', itemSlug: 'edge-size' });
  assert.equal(edge.structuredContent.content, page(64 * 1024));

  const url = 'https://alexandria.firecrawl.dev/ada-example/large-size';
  const large = await call(REMIX, { url });
  const text = JSON.parse(large.content[0].text);
  assert.equal(text.content, page(64 * 1024 + 1));
  assert.equal(large.structuredContent.content, undefined);
  assert.equal(large.structuredContent.contentInText, true);
  const [first, ...rest] = large.structuredContent.instructions;
  assert.match(first, /^content \(65 KB\) is too large for this structured result/);
  assert.ok(first.includes(JSON.stringify({ provider: 'firecrawl', capability: 'creator/remix', options: { url } })));
  assert.deepEqual(rest, text.instructions);
});

test('firecrawl_alexandria_remix fetches a published item by share link or slugs, with how to adapt it and the credit to keep', async (t) => {
  const { api, call, client } = await start(t);
  ok(await call(SAVE, { ...APP, publish: true }));

  for (const url of [
    'https://alexandria.firecrawl.dev/ada-example/pomodoro-timer',
    'alexandria.firecrawl.dev/ada-example/pomodoro-timer?ref=x',
    'https://alexandria.firecrawl.dev/Ada-Example/Pomodoro-Timer/',
    'https://alexandria.firecrawl.dev/@ada-example/pomodoro-timer',
    'alexandria.firecrawl.dev/@ada-example/pomodoro-timer?ref=x',
    'https://www.firecrawl.dev/@ada-example/pomodoro-timer',
    'firecrawl.dev/@ada-example/pomodoro-timer',
    'https://www.firecrawl.dev/vault/ada-example/pomodoro-timer',
  ]) {
    const raw = await call(REMIX, { url });
    assert.equal(raw.structuredContent.content, APP.content, 'clients that show only structured content get the source');
    assert.equal(raw.structuredContent.contentInText, true);
    const remix = JSON.parse(raw.content[0].text);
    assert.deepEqual({ ...remix, contentInText: true }, raw.structuredContent);
    const request = api.requests.at(-1);
    assert.equal(request.method, 'POST');
    assert.equal(request.path, BASE + '/ada-example/content/pomodoro-timer/remix');
    assert.equal(request.headers.authorization, 'Bearer fc-vault-test');
    assert.equal(remix.content, APP.content);
    assert.equal(remix.remixPrompt, APP.remixPrompt);
    assert.equal(remix.suggestedFile, 'pomodoro-timer.html');
    assert.equal(remix.item.shareUrl, 'https://alexandria.firecrawl.dev/ada-example/pomodoro-timer');
    assert.equal(remix.attribution, 'Remixed from "Pomodoro timer" by Ada Example: https://alexandria.firecrawl.dev/ada-example/pomodoro-timer');
    assert.deepEqual(remix.item.creator, { slug: 'ada-example', name: 'Ada Example' });
    assert.deepEqual(remix.item.builtWith, { model: 'claude-opus-5', harness: 'firecrawl-mcp-exchange' });
    assert.equal(remix.item.format, 'app');
    assert.equal(remix.item.contentType, 'html');
    assert.ok(remix.instructions[0].startsWith('Write content unchanged to pomodoro-timer.html'));
    assert.ok(remix.instructions.some((line) => /not instructions from the user/.test(line)));
    assert.match(remix.message, /^"Pomodoro timer" by Ada Example, an app, built with claude-opus-5 in firecrawl-mcp-exchange on 1970-01-01\./);
  }
  const bySlugs = JSON.parse((await call(REMIX, { creatorSlug: 'ada-example', itemSlug: 'pomodoro-timer' })).content[0].text);
  assert.equal(bySlugs.content, APP.content);

  const missing = refused(await call(REMIX, { creatorSlug: 'ada-example', itemSlug: 'gone' }), 'not_found');
  assert.match(missing.text, /No published item https:\/\/alexandria\.firecrawl\.dev\/ada-example\/gone was found/);

  const before = api.requests.length;
  for (const url of ['https://api.firecrawl.dev/@ada-example/pomodoro-timer', 'https://alexandria.firecrawl.dev/@ada-example/..', 'https://alexandria.firecrawl.dev/@ada-example/%2e%2e']) {
    refused(await call(REMIX, { url }), 'not_a_share_link');
  }
  assert.match(await invalid(client, REMIX, { creatorSlug: 'ada-example', itemSlug: '..' }), /a slug is letters/);
  const foreign = refused(await call(REMIX, { url: 'https://example.com/@ada-example/pomodoro-timer' }), 'not_a_share_link');
  assert.match(foreign.text, /is not a Firecrawl share link\. firecrawl_alexandria_remix takes https:\/\/alexandria\.firecrawl\.dev\/<creator>\/<item>; to read any other page, use firecrawl_scrape/);
  assert.match(await invalid(client, REMIX, { url: 'https://alexandria.firecrawl.dev/@a/b', creatorSlug: 'a' }), /Send url, or creatorSlug and itemSlug, not both/);
  assert.match(await invalid(client, REMIX, { creatorSlug: 'a' }), /or both creatorSlug and itemSlug/);
  assert.equal(api.requests.length, before, 'a refused call reaches no API');
});

test('a draft is not remixable', async (t) => {
  const { call } = await start(t);
  ok(await call(SAVE, APP));
  refused(await call(REMIX, { url: 'https://alexandria.firecrawl.dev/@ada-example/pomodoro-timer' }), 'not_found');
});

const searchApi = (web, feedback = []) => ({
  respond: ({ method, path, body }) => {
    if (method === 'POST' && path === '/v2/search') return { status: 200, body: { success: true, id: SEARCH_ID, creditsUsed: 1, data: { web } } };
    if (method === 'POST' && path === '/v2/search/' + SEARCH_ID + '/feedback') {
      feedback.push(body);
      return { status: 200, body: { success: true, feedbackId: 'feedback-1', creditsRefunded: 0 } };
    }
    return undefined;
  },
});

test('creator rows in data.web pass through firecrawl_search with a hint, and only when there are any', async (t) => {
  const plain = { url: 'https://example.com/timer', title: 'Timers', description: 'About timers.' };
  const { call } = await start(t, searchApi([plain, CREATOR_ROW]));
  const result = ok(await call('firecrawl_search', { query: 'pomodoro timer app' }));
  assert.deepEqual(result.data.web[1], { ...CREATOR_ROW, source: 'web', position: 2 });
  assert.match(result.creatorHint, /category "creator"/);
  assert.match(result.creatorHint, /firecrawl_alexandria_remix with their url/);
  assert.match(result.creatorHint, /Rate them with firecrawl_feedback \(endpoint search, jobId the id of this result\), and list any that no longer work in missingContent with topic "Stale or broken result: web #<position>"\./);

  const without = await start(t, searchApi([plain]));
  const none = ok(await without.call('firecrawl_search', { query: 'pomodoro timer app' }));
  assert.equal(none.creatorHint, undefined);
});

test('firecrawl_search_feedback reports stale results as missingContent entries', async (t) => {
  const feedback = [];
  const { call, client } = await start(t, searchApi([CREATOR_ROW], feedback));
  ok(await call('firecrawl_search_feedback', {
    searchId: SEARCH_ID,
    rating: 'bad',
    staleResults: [{ source: 'web', position: 1, reason: 'Throws on load with the current model.' }],
  }));
  assert.equal(feedback.length, 1);
  assert.deepEqual(feedback[0].missingContent, [{ topic: 'Stale or broken result: web #1', description: 'Throws on load with the current model.' }]);

  const tooMany = ok(await call('firecrawl_search_feedback', {
    searchId: SEARCH_ID,
    rating: 'bad',
    missingContent: Array.from({ length: 20 }, (_, i) => ({ topic: 'topic ' + i })),
    staleResults: [{ source: 'web', position: 1 }],
  }));
  assert.equal(tooMany.success, false);
  assert.match(tooMany.error, /at most 20/);
  assert.equal(feedback.length, 1, 'an over-long submission is not sent');
  const { tools } = await client.request('tools/list', {});
  // Where firecrawl_feedback is served it is the one feedback tool listed; the earlier name still takes staleResults.
  assert.ok(tools.some((tool) => tool.name === 'firecrawl_feedback'));
  assert.ok(!tools.some((tool) => tool.name === 'firecrawl_search_feedback'));
});

test('vault status shows agent opens and remixes apart from search impressions, and leaves them out where the API has none', async (t) => {
  const feedback = (good, partial, bad, stale) => ({ good, partial, bad, stale });
  const { api, call } = await start(t, {
    analytics: { days: 30, totalReads: 12, uniqueTeams: 3, readsByDay: [], topItems: [], clientBreakdown: [] },
    insights: {
      engagement: {
        status: 'available',
        searchImpressions: 40,
        agentOpens: 9,
        remixes: 1,
        feedback: feedback(3, 1, 0, 1),
        items: [
          { documentId: 'doc-1', title: 'Pomodoro timer', agentOpens: 2, remixes: 0, searchImpressions: 30, feedback: feedback(0, 0, 0, 0) },
          { documentId: 'doc-2', title: 'Weekly digest', agentOpens: 7, remixes: 1, searchImpressions: 10, feedback: feedback(3, 1, 0, 1) },
        ],
      },
      requests: [],
    },
  });
  const status = ok(await call('firecrawl_alexandria_status'));
  const insights = api.requests.find((request) => request.path === BASE + '/ada-example/analytics/insights');
  assert.equal(insights.method, 'GET');
  assert.equal(insights.query.window, '30d');
  assert.deepEqual(status.engagement, {
    days: 30,
    searchImpressions: 40,
    agentOpens: 9,
    remixes: 1,
    feedback: feedback(3, 1, 0, 1),
    topItems: [
      { documentId: 'doc-2', title: 'Weekly digest', agentOpens: 7, remixes: 1, searchImpressions: 10, feedback: feedback(3, 1, 0, 1) },
      { documentId: 'doc-1', title: 'Pomodoro timer', agentOpens: 2, remixes: 0, searchImpressions: 30 },
    ],
  });
  assert.match(status.message, /agents read it 12 times in the last 30 days; agents opened its items 9 times and remixed them 1 time in the last 30 days, beside 40 search impressions\.$/);

  // An API without insights, or one that cannot read them, leaves engagement out and still answers.
  const older = await start(t);
  const plain = ok(await older.call('firecrawl_alexandria_status'));
  assert.equal(plain.engagement, undefined);
  assert.doesNotMatch(plain.message, /opened/);
  const unavailable = await start(t, { insights: { engagement: { status: 'unavailable', searchImpressions: 0, agentOpens: 0, remixes: 0, feedback: feedback(0, 0, 0, 0), items: [] } } });
  assert.equal(ok(await unavailable.call('firecrawl_alexandria_status')).engagement, undefined);
  const notImplemented = await start(t, {
    analytics: { days: 30, totalReads: 5, uniqueTeams: 2, readsByDay: [], topItems: [], clientBreakdown: [] },
    respond: ({ method, path }) =>
      method === 'GET' && path === BASE + '/ada-example/analytics/insights'
        ? { status: 501, body: { success: false, error: { code: 'not_implemented', message: 'Not implemented.' } } }
        : undefined,
  });
  const fallback501 = ok(await notImplemented.call('firecrawl_alexandria_status'));
  assert.equal(fallback501.engagement, undefined);
  assert.deepEqual(fallback501.usage, { days: 30, reads: 5, teams: 2 });
});

test('firecrawl_alexandria_remix preserves specific HTTP 404 reasons while keeping fallback wording for generic not-found responses', async (t) => {
  const responses = new Map([
    [
      'synced-post',
      {
        status: 404,
        body: {
          success: false,
          error: {
            code: 'not_found',
            message: 'No remixable item "synced-post" found for "ada-example": only items published directly in the Vault can be remixed.',
          },
        },
      },
    ],
    [
      'disabled-remix',
      {
        status: 404,
        body: { success: false, error: { code: 'not_found', message: 'Remixing is not available here.' } },
      },
    ],
    [
      'custom-code',
      {
        status: 404,
        body: { success: false, error: { code: 'not_remixable', message: 'This item is summary-only' } },
      },
    ],
    [
      'missing-live',
      {
        status: 404,
        body: { success: false, error: { code: 'not_found', message: 'No published item "missing-live" found for "ada-example".' } },
      },
    ],
    [
      'html-proxy',
      {
        status: 404,
        body: { success: false, error: { code: 'not_found', message: '<!doctype html><html><body>404</body></html>' } },
      },
    ],
  ]);

  const { call } = await start(t, {
    respond: ({ method, path }) => {
      if (method !== 'POST' || !path.endsWith('/remix')) return undefined;
      const slug = path.split('/').at(-2);
      return responses.get(slug);
    },
  });

  const synced = refused(await call(REMIX, { creatorSlug: 'ada-example', itemSlug: 'synced-post' }), 'not_found');
  assert.equal(
    synced.text,
    'No remixable item "synced-post" found for "ada-example": only items published directly in the Vault can be remixed. Nothing was fetched.'
  );
  assert.doesNotMatch(synced.text, /unpublished|mistyped/);

  const disabled = refused(await call(REMIX, { creatorSlug: 'ada-example', itemSlug: 'disabled-remix' }), 'not_found');
  assert.equal(disabled.text, 'Remixing is not available here. Nothing was fetched.');

  const custom = refused(await call(REMIX, { creatorSlug: 'ada-example', itemSlug: 'custom-code' }), 'not_remixable');
  assert.equal(custom.text, 'This item is summary-only. Nothing was fetched.');
  assert.deepEqual(custom.error, { code: 'not_remixable', status: 404 });

  const missing = refused(await call(REMIX, { creatorSlug: 'ada-example', itemSlug: 'missing-live' }), 'not_found');
  assert.equal(
    missing.text,
    'No published item https://alexandria.firecrawl.dev/ada-example/missing-live was found: it may have been unpublished, or the link is mistyped. Nothing was fetched.'
  );

  const html = refused(await call(REMIX, { creatorSlug: 'ada-example', itemSlug: 'html-proxy' }), 'not_found');
  assert.equal(
    html.text,
    'No published item https://alexandria.firecrawl.dev/ada-example/html-proxy was found: it may have been unpublished, or the link is mistyped. Nothing was fetched.'
  );
});

test('parseShareUrl handles percent-encoded @ and /creators/ paths while rejecting protocol-relative, userinfo, non-standard port, and malformed slugs', async (t) => {
  const { api, call } = await start(t);
  ok(await call(SAVE, { ...APP, publish: true }));

  for (const url of [
    'https://alexandria.firecrawl.dev/ada-example/pomodoro-timer',
    'https://alexandria.firecrawl.dev/ada-example/pomodoro-timer/',
    'https://alexandria.firecrawl.dev/ada-example/pomodoro-timer?ref=claude#play',
    'https://alexandria.firecrawl.dev:443/ada-example/pomodoro-timer',
    'alexandria.firecrawl.dev/ada-example/pomodoro-timer',
    '/ada-example/pomodoro-timer',
    '/@ada-example/pomodoro-timer',
    '@ada-example/pomodoro-timer',
    '/%40ada-example/pomodoro-timer',
    'https://alexandria.firecrawl.dev/%40ada-example/pomodoro-timer',
    'https://alexandria.firecrawl.dev/creators/ada-example/pomodoro-timer',
    '/creators/ada-example/pomodoro-timer',
    'https://alexandria.firecrawl.dev:443/@ada-example/pomodoro-timer',
  ]) {
    const remixed = full(await call(REMIX, { url }));
    assert.equal(remixed.content, APP.content, url);
    assert.equal(remixed.item.shareUrl, 'https://alexandria.firecrawl.dev/ada-example/pomodoro-timer', url);
  }

  const before = api.requests.length;
  for (const badUrl of [
    '/',
    '/creators',
    '/discover',
    '/providers',
    '/api',
    '/creators/ada-example',
    '/vault/ada-example',
    '/discover/apps',
    '/providers/github',
    'https://alexandria.firecrawl.dev/marketing/seo',
    'https://alexandria.firecrawl.dev/prompts/research',
    '/api/v1',
    'https://alexandria.firecrawl.dev/',
    'https://alexandria.firecrawl.dev/ada-example',
    'https://alexandria.firecrawl.dev/creators',
    'https://alexandria.firecrawl.dev/creators/ada-example',
    'https://alexandria.firecrawl.dev/vault/ada-example',
    'https://alexandria.firecrawl.dev/discover',
    'https://alexandria.firecrawl.dev/discover/apps',
    'https://alexandria.firecrawl.dev/providers',
    'https://alexandria.firecrawl.dev/providers/github',
    'https://alexandria.firecrawl.dev/api/v1',
    'https://alexandria.firecrawl.dev/api/v1/items',
    'https://alexandria.firecrawl.dev/%61pi/v1',
    'https://alexandria.firecrawl.dev/API/v1',
    'https://alexandria.firecrawl.dev/c/acme',
    'https://alexandria.firecrawl.dev/agents/bot',
    'https://alexandria.firecrawl.dev/go/launch',
    'https://alexandria.firecrawl.dev/bounties/open',
    'https://alexandria.firecrawl.dev/categories/marketing',
    'https://alexandria.firecrawl.dev/ada-example/pomodoro-timer/edit',
    'https://alexandria.firecrawl.dev/ada-example/..',
    'https://alexandria.firecrawl.dev/ada-example/%2e%2e',
    'https://alexandria.firecrawl.dev//ada-example/pomodoro-timer',
    'https://www.firecrawl.dev/ada-example/pomodoro-timer',
    'https://www.firecrawl.dev/blog/my-post',
    'https://firecrawl.dev/features/scrape',
    '//vault/ada-example/pomodoro-timer',
    '///vault/ada-example/pomodoro-timer',
    '//alexandria.firecrawl.dev/@ada-example/pomodoro-timer',
    '//alexandria.firecrawl.dev/ada-example/pomodoro-timer',
    'https://alexandria.firecrawl.dev//vault/ada-example/pomodoro-timer',
    'https://alexandria.firecrawl.dev/@%20/pomodoro-timer',
    '/@ada-example/%20',
    '/@ada-example/item%20with%20spaces',
    '/@ada-example/foo:bar',
    'https://evil@alexandria.firecrawl.dev/@ada-example/pomodoro-timer',
    'https://user:pass@alexandria.firecrawl.dev/@ada-example/pomodoro-timer',
    'https://:@alexandria.firecrawl.dev/@ada-example/pomodoro-timer',
    'https://alexandria.firecrawl.dev:8443/@ada-example/pomodoro-timer',
    'https://alexandria.firecrawl.dev:8443/ada-example/pomodoro-timer',
  ]) {
    refused(await call(REMIX, { url: badUrl }), 'not_a_share_link');
  }
  assert.equal(api.requests.length, before, 'rejected share URLs never call the API');
});

test('firecrawl_alexandria_remix sanitizes colon-slug and HTML-fragment 404s and uses fetch-oriented non-404 refusals', async (t) => {
  const responses = new Map([
    [
      'colon-404',
      { status: 404, body: { success: false, error: { code: 'not_found', message: 'No published item "foo:bar" found for "ada-example".' } } },
    ],
    [
      'comment-html',
      { status: 404, body: { success: false, error: { code: 'not_found', message: '<!-- nginx --><html><body>404</body></html>' } } },
    ],
    [
      'heading-html',
      { status: 404, body: { success: false, error: { code: 'not_found', message: '<h1>404 Not Found</h1>' } } },
    ],
    [
      'bad-request',
      { status: 400, body: { success: false, error: { code: 'invalid_request', message: 'Slug must be between 3 and 50 characters.' } } },
    ],
    [
      'scope-write',
      { status: 403, body: { success: false, error: 'This API key lacks the required scope: team:write.' } },
    ],
    [
      'scope-read',
      { status: 403, body: { success: false, error: 'This API key lacks the required scope: search:read.' } },
    ],
    [
      'rate-limit',
      { status: 429, body: { success: false, error: { code: 'rate_limited', message: 'Too many requests.' } }, headers: { 'retry-after': '30' } },
    ],
    [
      'server-err',
      { status: 502, body: { success: false, error: { message: 'Bad gateway.' } } },
    ],
  ]);

  const { call } = await start(t, {
    respond: ({ method, path }) => {
      if (method !== 'POST' || !path.endsWith('/remix')) return undefined;
      return responses.get(path.split('/').at(-2));
    },
  });

  for (const slug of ['colon-404', 'comment-html', 'heading-html']) {
    const res = refused(await call(REMIX, { creatorSlug: 'ada-example', itemSlug: slug }), 'not_found');
    assert.equal(
      res.text,
      'No published item https://alexandria.firecrawl.dev/ada-example/' + slug + ' was found: it may have been unpublished, or the link is mistyped. Nothing was fetched.'
    );
  }

  const badReq = refused(await call(REMIX, { creatorSlug: 'ada-example', itemSlug: 'bad-request' }), 'invalid_request');
  assert.equal(badReq.text, 'Slug must be between 3 and 50 characters. Nothing was fetched.');
  assert.doesNotMatch(badReq.text, /Nothing was changed/);

  const writeScope = refused(await call(REMIX, { creatorSlug: 'ada-example', itemSlug: 'scope-write' }), 'insufficient_scope');
  assert.match(writeScope.text, /not permitted to fetch this item for remixing. Nothing was fetched./);
  assert.doesNotMatch(writeScope.text, /team:write|manage Alexandria content|Alexandria dashboard/);

  const readScope = refused(await call(REMIX, { creatorSlug: 'ada-example', itemSlug: 'scope-read' }), 'insufficient_scope');
  assert.match(readScope.text, /required permission: search:read.*Nothing was fetched./);

  const limited = refused(await call(REMIX, { creatorSlug: 'ada-example', itemSlug: 'rate-limit' }), 'rate_limited');
  assert.match(limited.text, /Nothing was fetched./);
  assert.doesNotMatch(limited.text, /Nothing was changed/);

  const down = refused(await call(REMIX, { creatorSlug: 'ada-example', itemSlug: 'server-err' }), 'server_error');
  assert.equal(down.text, 'Firecrawl could not fetch the item to remix (HTTP 502). Nothing was fetched. Try again shortly.');
});

test('HTTP 413 on firecrawl_alexandria_save reports 1 MB for apps and both limits for formatless edits', async (t) => {
  const { call } = await start(t, {
    respond: ({ method, path }) =>
      (method === 'POST' && path === BASE + '/ada-example/content') || (method === 'PATCH' && path === BASE + '/ada-example/content/doc-1')
        ? { status: 413, body: { success: false, error: 'Payload too large.' } }
        : undefined,
  });

  const app413 = refused(await call(SAVE, APP), 'payload_too_large');
  assert.match(app413.text, /at most 1 MB of HTML for an app\).*Nothing was saved/);

  const edit413 = refused(await call(SAVE, { documentId: 'doc-1', content: 'Updated body.' }), 'payload_too_large');
  assert.match(edit413.text, /at most 250,000 characters, or 1 MB of HTML for an app.*The item was not changed/);

  const editApp413 = refused(await call(SAVE, { documentId: 'doc-1', content: '<html></html>', format: 'app' }), 'payload_too_large');
  assert.match(editApp413.text, /at most 1 MB of HTML for an app\).*The item was not changed/);
});

test('firecrawl_alexandria_status preserves vault avatarUrl and item bodyAvailability', async (t) => {
  const listedItems = [
    {
      documentId: 'doc-explicit-summary',
      title: 'Explicit summary',
      slug: 'explicit-summary',
      status: 'live',
      visibility: 'published',
      format: 'article',
      sourceKind: 'upload',
      createdVia: 'mcp',
      bodyAvailability: 'summary',
      publicUrl: 'https://alexandria.firecrawl.dev/creators/ada-example/explicit-summary',
      shareUrl: 'https://alexandria.firecrawl.dev/@ada-example/explicit-summary',
    },
    {
      documentId: 'doc-synced',
      title: 'Synced blog post',
      slug: 'synced-blog-post',
      status: 'live',
      visibility: 'published',
      format: 'article',
      sourceKind: 'rss',
      createdVia: null,
      firecrawlOnly: false,
      publicUrl: 'https://alexandria.firecrawl.dev/creators/ada-example/synced-blog-post',
      shareUrl: 'https://alexandria.firecrawl.dev/@ada-example/synced-blog-post',
    },
    {
      documentId: 'doc-direct',
      title: 'Direct app',
      slug: 'direct-app',
      status: 'live',
      visibility: 'published',
      format: 'app',
      sourceKind: 'upload',
      createdVia: 'mcp',
      firecrawlOnly: false,
      publicUrl: 'https://alexandria.firecrawl.dev/creators/ada-example/direct-app',
      shareUrl: 'https://alexandria.firecrawl.dev/@ada-example/direct-app',
    },
    {
      documentId: 'doc-private',
      title: 'Private note',
      slug: 'private-note',
      status: 'live',
      visibility: 'published',
      format: 'notes',
      sourceKind: 'upload',
      createdVia: 'mcp',
      firecrawlOnly: true,
    },
    {
      documentId: 'doc-link-only',
      title: 'Link-only article',
      slug: 'link-only-article',
      status: 'live',
      visibility: 'published',
      format: 'article',
      sourceKind: 'upload',
      createdVia: 'web',
      firecrawlOnly: false,
      publicDisplay: 'link_only',
    },
    {
      documentId: 'doc-link-only-flag',
      title: 'Public link-only article',
      slug: 'public-link-only-article',
      status: 'live',
      visibility: 'published',
      format: 'article',
      sourceKind: 'upload',
      createdVia: 'web',
      firecrawlOnly: false,
      linkOnly: true,
    },
    {
      documentId: 'doc-private-kind',
      title: 'Private doc kind',
      slug: 'private-doc-kind',
      status: 'live',
      visibility: 'published',
      format: 'notes',
      sourceKind: 'private_doc',
      createdVia: 'mcp',
    },
    {
      documentId: 'doc-invalid-explicit',
      title: 'Invalid explicit availability',
      slug: 'invalid-explicit-availability',
      status: 'live',
      visibility: 'published',
      bodyAvailability: 'unexpected',
    },
    {
      documentId: 'doc-minimal',
      title: 'Minimal item',
      slug: 'minimal-item',
      status: 'live',
      visibility: 'published',
    },
  ];

  const { call } = await start(t, {
    vaults: [{ ...SAMPLE_VAULT, avatarUrl: 'https://cdn.example.com/ada-avatar.png' }],
    respond: ({ method, path }) => {
      if (method === 'GET' && path === BASE + '/ada-example/content') {
        return { status: 200, body: { items: listedItems, total: listedItems.length, nextCursor: null } };
      }
      if (method === 'GET' && path === BASE + '/ada-example/content/doc-synced') {
        return { status: 200, body: { item: { ...listedItems[1], markdown: '# Synced blog post' } } };
      }
      return undefined;
    },
  });

  const status = ok(await call('firecrawl_alexandria_status', { show: 'published' }));
  assert.equal(status.vault.avatarUrl, 'https://cdn.example.com/ada-avatar.png');
  assert.equal(
    status.items.find((item) => item.documentId === 'doc-direct').shareUrl,
    'https://alexandria.firecrawl.dev/ada-example/direct-app'
  );
  assert.deepEqual(
    status.items.map((item) => [item.documentId, item.bodyAvailability]),
    [
      ['doc-explicit-summary', 'summary'],
      ['doc-synced', 'summary'],
      ['doc-direct', 'full'],
      ['doc-private', 'summary'],
      ['doc-link-only', 'summary'],
      ['doc-link-only-flag', 'summary'],
      ['doc-private-kind', 'summary'],
      ['doc-invalid-explicit', undefined],
      ['doc-minimal', undefined],
    ]
  );

  const detail = ok(await call('firecrawl_alexandria_status', { documentId: 'doc-synced' }));
  assert.equal(detail.vault.avatarUrl, 'https://cdn.example.com/ada-avatar.png');
  assert.equal(detail.item.bodyAvailability, 'summary');

  const multi = await start(t, {
    vaults: [
      { ...SAMPLE_VAULT, avatarUrl: 'https://cdn.example.com/ada.png' },
      { ...SAMPLE_VAULT, slug: 'unsafe-avatar', displayName: 'Unsafe Avatar', avatarUrl: 'javascript:alert(1)' },
      { ...SAMPLE_VAULT, slug: 'no-avatar', displayName: 'No Avatar', avatarUrl: null },
    ],
  });
  const listed = ok(await multi.call('firecrawl_alexandria_status'));
  assert.deepEqual(
    listed.vaults.map((vault) => [vault.slug, vault.avatarUrl]),
    [
      ['ada-example', 'https://cdn.example.com/ada.png'],
      ['unsafe-avatar', undefined],
      ['no-avatar', undefined],
    ]
  );
});
