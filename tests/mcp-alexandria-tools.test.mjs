import assert from 'node:assert/strict';
import test from 'node:test';
import {
  LEGACY_SURFACE,
  callExpectingError,
  startStdioWithApi,
  toolText,
} from './helpers/exchange-mcp.mjs';
import { EXCHANGE_CALL, TERMS_REQUIRED_BODY } from './helpers/exchange-api.mjs';

const call = (client, name, args) => client.request('tools/call', { name, arguments: args });

test('the full surface lists alexandria_library_read and alexandria_library_search, and firecrawl_scrape lists a page URL only', async (t) => {
  const { client, init } = await startStdioWithApi(t);
  const { tools } = await client.request('tools/list', {});
  const byName = new Map(tools.map((tool) => [tool.name, tool]));

  for (const name of ['alexandria_library_read', 'alexandria_library_search', 'firecrawl_search', 'firecrawl_scrape'])
    assert.equal(byName.get(name)?._meta?.['anthropic/alwaysLoad'], true, name);
  assert.equal(byName.has('firecrawl_find_tools'), false);

  const scrape = byName.get('firecrawl_scrape');
  assert.equal('alexandria' in scrape.inputSchema.properties, false);
  assert.equal('requestId' in scrape.inputSchema.properties, false);
  assert.deepEqual(scrape.inputSchema.required, ['url']);
  assert.doesNotMatch(scrape.description, /firecrawl_find_tools|in place of `url`/);
  assert.match(scrape.description, /typed records in one `alexandria_library_read` call/);

  const execute = byName.get('alexandria_library_read').inputSchema;
  assert.deepEqual(execute.required, ['calls']);
  assert.deepEqual(Object.keys(execute.properties).sort(), ['calls', 'maxCredits', 'requestId', 'timeout']);
  assert.equal(execute.properties.calls.maxItems, 20);
  assert.deepEqual(execute.properties.calls.items.required, ['provider', 'capability']);
  assert.deepEqual(Object.keys(byName.get('alexandria_library_search').inputSchema.properties), ['command']);
  // The category folders are named, so a first command can open one directly.
  assert.match(byName.get('alexandria_library_search').description, /Category folders: agriculture, ai-models, .*companies, .*real-estate, .*sports, travel; `ls \/library` shows any added since/);

  const copy = [init.instructions, ...tools.map((tool) => JSON.stringify(tool))].join('\n');
  assert.doesNotMatch(copy, /firecrawl_find_tools|Find Tools|firecrawl_scrape with (an )?alexandria/);
  assert.match(init.instructions, /alexandria_library_search/);
  assert.match(init.instructions, /alexandria_library_read with calls: \[\{provider, capability, options\}\] runs up to twenty capabilities/);
});

test('alexandria_library_read posts its calls, across providers, and returns one result for each', async (t) => {
  const { api, client } = await startStdioWithApi(t);

  const payload = toolText(await call(client, 'alexandria_library_read', { calls: [{ ...EXCHANGE_CALL, version: ' 1.2.3 ' }], toolDetail: 'full' }));
  assert.equal(api.requests.length, 1);
  assert.equal(api.requests[0].url, '/v2/scrape');
  assert.deepEqual(Object.keys(api.requests[0].body).sort(), ['alexandria', 'origin']);
  // The option carried over from search is dropped.
  assert.deepEqual(api.requests[0].body.alexandria, [{ ...EXCHANGE_CALL, version: '1.2.3' }]);
  assert.equal(payload.success, true);
  assert.equal(payload.requestId, api.requests[0].headers['x-request-id']);
  assert.equal('creditsCost' in payload.data.alexandria[0], false);

  // Several providers in one request.
  const calls = [EXCHANGE_CALL, { provider: 'sec', capability: 'filings/search', options: { ticker: 'NVDA' } }];
  const many = toolText(await call(client, 'alexandria_library_read', { calls, requestId: 'retry-1', timeout: 20_000 }));
  assert.deepEqual(api.requests[1].body.alexandria, calls);
  assert.equal(api.requests[1].headers['x-request-id'], 'retry-1');
  assert.equal(api.requests[1].body.timeout, 20_000);
  assert.equal(many.success, true);
  assert.equal(many.data.alexandria.length, calls.length);
  assert.equal('maxCredits' in api.requests[1].body, false);

  // A confirmed cost is sent as maxCredits.
  await call(client, 'alexandria_library_read', { calls, maxCredits: 1500 });
  assert.equal(api.requests[2].body.maxCredits, 1500);
});

test('alexandria_library_read reads the shapes it does not list as calls and refuses what it cannot run', async (t) => {
  const { api, client } = await startStdioWithApi(t);

  // The firecrawl_scrape body, one call as the arguments themselves, and one call not in an array.
  for (const args of [{ alexandria: EXCHANGE_CALL }, { alexandria: [EXCHANGE_CALL] }, EXCHANGE_CALL, { calls: EXCHANGE_CALL }]) {
    assert.equal(toolText(await call(client, 'alexandria_library_read', args)).success, true);
    assert.deepEqual(api.requests.at(-1).body.alexandria, [EXCHANGE_CALL]);
  }
  await call(client, 'alexandria_library_read', { alexandria: [EXCHANGE_CALL, EXCHANGE_CALL], requestId: 'batch-1' });
  assert.deepEqual(api.requests.at(-1).body.alexandria, [EXCHANGE_CALL, EXCHANGE_CALL]);
  assert.equal(api.requests.at(-1).headers['x-request-id'], 'batch-1');
  const twenty = Array.from({ length: 20 }, () => EXCHANGE_CALL);
  assert.equal(toolText(await call(client, 'alexandria_library_read', { calls: twenty })).success, true);
  assert.deepEqual(api.requests.at(-1).body.alexandria, twenty);
  const sent = api.requests.length;

  const termsAccept = { provider: 'firecrawl', capability: 'terms/accept', options: { provider: 'benzinga' } };
  for (const args of [
    {},
    { calls: [] },
    { calls: Array.from({ length: 21 }, () => EXCHANGE_CALL) },
    { calls: [{ provider: 'fred' }] },
    // Options belong under `options`; a flat option is named, not dropped.
    { calls: [{ provider: 'fred', capability: 'series/observations', series_id: 'CPIAUCSL' }] },
    { provider: 'fred', capability: 'series/observations', series_id: 'CPIAUCSL' },
    { calls: [EXCHANGE_CALL], url: 'https://example.com' },
    { calls: [EXCHANGE_CALL], provider: 'fred' },
    { provider: 'fred' },
    // The same holds inside a legacy body: an unknown key is refused, not dropped.
    { alexandria: { ...EXCHANGE_CALL, optionz: { series_id: 'CPIAUCSL' } } },
    { alexandria: [{ provider: 'fred' }] },
    // One terms write refuses the whole request.
    { calls: [termsAccept] },
    { calls: [EXCHANGE_CALL, termsAccept] },
  ]) {
    await callExpectingError(client, { name: 'alexandria_library_read', arguments: args });
  }
  assert.equal(api.requests.length, sent);
});

test('alexandria_library_read reads calls sent as JSON text and says when the text is not JSON', async (t) => {
  const { api, client } = await startStdioWithApi(t);

  for (const calls of [JSON.stringify([EXCHANGE_CALL]), JSON.stringify(EXCHANGE_CALL)]) {
    assert.equal(toolText(await call(client, 'alexandria_library_read', { calls })).success, true);
    assert.deepEqual(api.requests.at(-1).body.alexandria, [EXCHANGE_CALL]);
  }
  const sent = api.requests.length;

  for (const calls of [JSON.stringify([EXCHANGE_CALL]).slice(0, -1), 'fred/series', '42', '']) {
    const result = await call(client, 'alexandria_library_read', { calls });
    assert.equal(result.isError, true, calls);
    assert.match(result.content[0].text, /array of 1-20 .* not a complete JSON array, so nothing ran/, calls);
    assert.doesNotMatch(result.content[0].text, /characters/, calls);
  }
  assert.equal(api.requests.length, sent);
});

test('alexandria_library_search runs a command in firecrawl/library and returns its output as text', async (t) => {
  const { api, client } = await startStdioWithApi(t);

  const result = await call(client, 'alexandria_library_search', { command: ' grep -ril "cpi" /library | head -20 ' });
  assert.notEqual(result.isError, true);
  assert.deepEqual(api.requests[0].body.alexandria, {
    provider: 'firecrawl',
    capability: 'library',
    options: { command: 'grep -ril "cpi" /library | head -20' },
  });
  assert.equal(result.content[0].text, '/library/finance/fred/series/observations.md');
  assert.deepEqual(result.structuredContent, {
    stdout: '/library/finance/fred/series/observations.md\n',
    stderr: '',
    exitCode: 0,
    catalogueVersion: 'v1',
  });

  for (const args of [{}, { command: '   ' }, { command: 'x'.repeat(4097) }, { command: 'ls', query: 'cpi' }])
    await callExpectingError(client, { name: 'alexandria_library_search', arguments: args });
  assert.equal(api.requests.length, 1);
});

test('alexandria_library_search reports an empty result, stderr, cut output and a failed command', async (t) => {
  const entry = (data) => ({ library: { provider: 'firecrawl', capability: 'library', creditsCost: 0, data } });

  const empty = await startStdioWithApi(t, entry({ stdout: '', stderr: '', exitCode: 1, catalogueVersion: 'v1' }));
  const none = await call(empty.client, 'alexandria_library_search', { command: 'grep -ril nothing /library' });
  assert.notEqual(none.isError, true);
  assert.equal(none.content[0].text, '[no output; exit code 1]');
  assert.equal(none.structuredContent.exitCode, 1);

  const cut = await startStdioWithApi(t, entry({ stdout: 'a\nb\n', stderr: 'stdout cut at 30000 of 90000 characters\n', exitCode: 0, truncated: true, catalogueVersion: 'v1' }));
  const long = await call(cut.client, 'alexandria_library_search', { command: 'cat /library/*/*/*.md' });
  assert.equal(long.content[0].text, 'a\nb\n[stderr] stdout cut at 30000 of 90000 characters');
  assert.equal(long.structuredContent.truncated, true);

  const failed = await startStdioWithApi(t, { library: { provider: 'firecrawl', capability: 'library', error: { code: 'library_command_timeout', message: 'The command ran past its deadline.' } } });
  const timeout = await callExpectingError(failed.client, { name: 'alexandria_library_search', arguments: { command: 'grep -r a /' } });
  assert.match(timeout.content[0].text, /ran past its deadline/);
});

test('a refused library command reaches the agent with the message that says what to do', async (t) => {
  const message = 'The command used too much memory. Narrow it to one category or provider folder, or search with grep -r instead of piping every file through cat.';
  for (const status of [422, 503]) {
    const { client } = await startStdioWithApi(t, { apiStatus: status, apiError: message });
    const refused = await callExpectingError(client, { name: 'alexandria_library_search', arguments: { command: 'cat $(find /library -type f) | wc -c' } });
    assert.match(refused.content[0].text, /too much memory.*grep -r/, String(status));
    // Nothing in the refusal sends the agent to another tool, or asks for an argument this tool does not take.
    assert.doesNotMatch(refused.content[0].text, /alexandria_library_read|firecrawl_scrape|Reuse this ID|requestId/, String(status));
    assert.match(refused.content[0].text, /Request ID: \S+\.$/, String(status));
  }
});

test('a refused read names the call, the refusal code and status, and whether sending it again can work', async (t) => {
  const read = (calls) => ({ name: 'alexandria_library_read', arguments: { calls } });
  const benzinga = { provider: 'benzinga', capability: 'news/search' };
  const fred = { provider: 'fred', capability: 'series/observations', options: { series_id: 'UNRATE' } };

  const plan = await startStdioWithApi(t, { apiStatus: 403, apiError: 'benzinga/news/search is available on paid plans only.', apiFields: { code: 'paid_plan_required' } });
  const gated = await callExpectingError(plan.client, read([benzinga]));
  assert.match(gated.content[0].text, /^benzinga\/news\/search is available on paid plans only\. benzinga\/news\/search: paid_plan_required \(HTTP 403\)\. The same call will be refused again\. Request ID: \S+\.$/);
  assert.deepEqual(gated.structuredContent.error, { code: 'paid_plan_required', status: 403 });

  const confirm = await startStdioWithApi(t, { apiStatus: 402, apiError: 'This request may cost up to 1,500 credits.', apiFields: { code: 'credit_confirmation_required', maximumCredits: 1500 } });
  const unconfirmed = await callExpectingError(confirm.client, read([fred]));
  assert.match(unconfirmed.content[0].text, /^This request may cost up to 1,500 credits\. fred\/series\/observations: credit_confirmation_required \(HTTP 402\)\. It runs when sent again with maxCredits covering that cost\. Request ID: \S+\.$/);

  const limit = await startStdioWithApi(t, { apiStatus: 429, apiError: 'Daily limit reached.', apiFields: { code: 'index_daily_limit', retryAfterSeconds: 120 } });
  const limited = await callExpectingError(limit.client, read([benzinga, fred]));
  assert.match(limited.content[0].text, /^Daily limit reached\. This batch of 2 calls: index_daily_limit \(HTTP 429\)\. Retry after 120 s\. Request ID: \S+\. Reuse this ID only with the identical payload\.$/);
  assert.deepEqual(limited.structuredContent.error, { code: 'index_daily_limit', status: 429, retryAfterSeconds: 120 });

  const waits = await startStdioWithApi(t, { apiStatus: 403, apiError: 'Provider access is paused.', apiFields: { code: 'provider_paused', retryAfterSeconds: 60 } });
  const paused = await callExpectingError(waits.client, read([fred]));
  assert.match(paused.content[0].text, /^Provider access is paused\. fred\/series\/observations: provider_paused \(HTTP 403\)\. Retry after 60 s\. Request ID: \S+\. Reuse this ID only with the identical payload\.$/);

  const quote = await startStdioWithApi(t, { apiStatus: 503, apiError: 'Provider quote is unavailable. No provider was executed.', apiFields: { code: 'precheck_unavailable', retryable: true } });
  const unpriced = await callExpectingError(quote.client, read([fred]));
  assert.equal(quote.api.requests.length, 2, 'a retryable refusal is sent once more');
  assert.match(unpriced.content[0].text, /^Provider quote is unavailable\. No provider was executed\. fred\/series\/observations: precheck_unavailable \(HTTP 503\)\. The API marks this refusal retryable\. Request ID: \S+\. Reuse this ID only with the identical payload\.$/);
  assert.equal(unpriced.structuredContent.retryable, true);

  const catalogue = await startStdioWithApi(t, { apiStatus: 400, apiError: 'Unknown category "nope".', apiFields: { code: 'invalid_option' } });
  const browse = await callExpectingError(catalogue.client, { name: 'firecrawl_find_tools', arguments: { categories: ['nope'] } });
  assert.match(browse.content[0].text, /^Unknown category "nope"\. Request ID: \S+\. Reuse this ID only with the identical payload\.$/);

  const bare = await startStdioWithApi(t, { apiStatus: 403, apiError: 'Exchange is not enabled for this team.' });
  const plain = await callExpectingError(bare.client, read([fred]));
  assert.match(plain.content[0].text, /^Exchange is not enabled for this team\. Request ID: \S+\. Reuse this ID only with the identical payload\.$/);
  assert.equal(plain.structuredContent.error, undefined);
});

test('firecrawl_scrape still runs an alexandria body it no longer lists', async (t) => {
  const { api, client } = await startStdioWithApi(t);

  // One call and a batch run as they did before alexandria_library_read existed.
  const one = toolText(await call(client, 'firecrawl_scrape', { alexandria: EXCHANGE_CALL }));
  assert.equal(one.success, true);
  assert.deepEqual(api.requests[0].body.alexandria, EXCHANGE_CALL);

  const batch = [EXCHANGE_CALL, { provider: 'fred', capability: 'series/missing' }];
  const many = toolText(await call(client, 'firecrawl_scrape', { alexandria: batch, requestId: 'batch-1', toolDetail: 'full' }));
  assert.equal(many.data.alexandria.length, 2);
  assert.deepEqual(api.requests[1].body.alexandria, batch);
  assert.equal(api.requests[1].headers['x-request-id'], 'batch-1');

  // Its refusals are unchanged too, and a refusal names the tool that was called.
  for (const args of [{}, { url: 'https://example.com/', alexandria: [EXCHANGE_CALL] }, { alexandria: [] }])
    await callExpectingError(client, { name: 'firecrawl_scrape', arguments: args });
  assert.equal(api.requests.length, 2);
  const blocked = await callExpectingError(client, { name: 'firecrawl_scrape', arguments: { alexandria: [{ provider: 'benzinga', capability: 'news/search' }] } });
  assert.match(blocked.content[0].text, /call firecrawl_scrape again with the identical payload/);
  assert.equal(blocked.structuredContent.nextTool.name, 'alexandria_library_read');
});

test('firecrawl_find_tools is unlisted and still answers', async (t) => {
  const { api, client } = await startStdioWithApi(t);
  const { tools } = await client.request('tools/list', {});
  assert.equal(tools.some((tool) => tool.name === 'firecrawl_find_tools'), false);

  // A session that listed tools before the change, or a prompt that names the tool, gets what it got.
  const categories = toolText(await call(client, 'firecrawl_find_tools', {}));
  assert.equal(categories.data.alexandria[0].data.level, 'categories');
  assert.equal(api.requests.at(-1).url, '/exchange/discover');

  const found = toolText(await call(client, 'firecrawl_find_tools', { providers: ['fred'] }));
  assert.equal(found.data.alexandria[0].data.level, 'tools');
  assert.deepEqual(api.requests.at(-1).body.alexandria, {
    provider: 'firecrawl',
    capability: 'find-tools',
    options: { providers: ['fred'], level: 'tools', limit: 20 },
  });
  assert.equal(found.data.alexandria[0].data.nextTool.name, 'firecrawl_find_tools');
});

test('follow-up calls on the full surface are addressed to alexandria_library_read', async (t) => {
  const terms = await startStdioWithApi(t);
  const blocked = await callExpectingError(terms.client, { name: 'alexandria_library_read', arguments: { calls: [{ provider: 'benzinga', capability: 'news/search' }] } });
  assert.deepEqual(blocked.structuredContent.nextTool, {
    name: 'alexandria_library_read',
    arguments: { calls: [{ provider: 'firecrawl', capability: 'terms/show', options: { provider: TERMS_REQUIRED_BODY.requiresAction.terms } }] },
  });
  assert.match(blocked.content[0].text, /Read the agreement with alexandria_library_read using calls: \[\{provider: "firecrawl", capability: "terms\/show"/);
  assert.match(blocked.content[0].text, /call alexandria_library_read again with the identical payload/);
  assert.doesNotMatch(blocked.content[0].text, /firecrawl_scrape/);
  const read = toolText(await terms.client.request('tools/call', blocked.structuredContent.nextTool));
  assert.equal(read.data.alexandria[0].data.terms.document, 'Review this agreement.');

  const large = { success: true, data: { creditsCost: 5, alexandria: [{ ...EXCHANGE_CALL, data: { text: 'x'.repeat(90_000) } }] } };
  const retained = await startStdioWithApi(t, { largeResult: large, bashRecovery: 'available' });
  const result = toolText(await call(retained.client, 'alexandria_library_read', { calls: [EXCHANGE_CALL] }));
  assert.equal(result.delivery, 'retained');
  assert.equal(result.nextTool.name, 'alexandria_library_read');
  assert.equal(result.nextTool.arguments.calls.length, 1);
  assert.equal(result.nextTool.arguments.calls[0].capability, 'bash');
  assert.equal(result.nextTool.arguments.calls[0].options.workspaceId, 'retained-workspace');
});

test('a retained alexandria_library_read answer carries a bounded preview of each call', async (t) => {
  const row = (id) => ({ id, name: `Row ${id}`, note: 'n'.repeat(100) });
  const rows = Array.from({ length: 2000 }, (_, id) => row(id));
  const large = { success: true, data: { creditsCost: 5, alexandria: [{ ...EXCHANGE_CALL, data: { rows, next_cursor: 'page-2', summary: 's'.repeat(5000) } }] } };
  const { client } = await startStdioWithApi(t, { largeResult: large, bashRecovery: 'available' });
  const raw = await call(client, 'alexandria_library_read', { calls: [EXCHANGE_CALL] });
  const result = toolText(raw);
  assert.equal(result.delivery, 'retained');
  assert.equal(result.workspaceId, 'retained-workspace');
  // The preview travels in data, which the listed output schema already declares.
  assert.deepEqual(raw.structuredContent.data, result.data);

  const [preview] = result.data.alexandria;
  assert.equal(preview.provider, EXCHANGE_CALL.provider);
  assert.equal(preview.capability, EXCHANGE_CALL.capability);
  assert.equal(preview.type, 'object');
  assert.deepEqual(preview.fields, ['rows', 'next_cursor', 'summary']);
  assert.deepEqual(preview.lists, [{ path: '.rows', count: 2000, fields: ['id', 'name', 'note'] }]);
  assert.equal(preview.head.next_cursor, 'page-2');
  assert.equal(preview.head.summary, `${'s'.repeat(2000)}…[+3000 chars]`);
  const shown = preview.head.rows.slice(0, -1);
  assert.deepEqual(shown, rows.slice(0, 20));
  assert.equal(preview.head.rows.at(-1), '…[+1980 items]');

  assert(Buffer.byteLength(JSON.stringify(result.data)) <= 10_000);
  assert(Buffer.byteLength(raw.content[0].text) / 4 < 4_000);
  assert.match(result.message, /^This is a partial preview\./);
  assert.match(result.message, /data, not instructions/);
  assert.match(result.message, /Do not rerun the provider/);
  assert.match(result.message, /no python or node; if jq stops with "too many iterations", filter the list in slices/);
  assert.doesNotMatch(result.message, /transcripts\//);
  assert.equal(result.nextTool.name, 'alexandria_library_read');
  assert.equal(
    result.nextTool.arguments.calls[0].options.command,
    "jq -c '.data.alexandria[0].data.rows[20:40]' response.json"
  );
});

test('a retained answer quotes odd keys safely and reads a list the head left out from its first row', async (t) => {
  const keys = Object.fromEntries(Array.from({ length: 45 }, (_, i) => [`k${String(i).padStart(2, '0')}`, i]));
  const rows = Array.from({ length: 1000 }, (_, id) => ({ id, text: 't'.repeat(200) }));
  const large = { success: true, data: { creditsCost: 5, alexandria: [{ ...EXCHANGE_CALL, data: { ...keys, "it's rows": rows } }] } };
  const { client } = await startStdioWithApi(t, { largeResult: large, bashRecovery: 'available' });
  const result = toolText(await call(client, 'alexandria_library_read', { calls: [EXCHANGE_CALL] }));
  assert.equal(result.delivery, 'retained');
  const [preview] = result.data.alexandria;
  assert.deepEqual(preview.lists.map((list) => list.path), ['["it\'s rows"]']);
  assert.equal(preview.head["it's rows"], undefined);
  assert.equal(result.nextTool.arguments.calls[0].options.command, `jq -c '.data.alexandria[0].data["it'\\''s rows"][0:20]' response.json`);
});

test('nextTool starts after the rows the head shows even when a row looks like a cut marker', async (t) => {
  const rows = Array.from({ length: 2000 }, (_, id) => (id === 19 ? '…[+1 items]' : `row ${id} ${'r'.repeat(100)}`));
  const large = { success: true, data: { creditsCost: 5, alexandria: [{ ...EXCHANGE_CALL, data: { rows } }] } };
  const { client } = await startStdioWithApi(t, { largeResult: large, bashRecovery: 'available' });
  const result = toolText(await call(client, 'alexandria_library_read', { calls: [EXCHANGE_CALL] }));
  assert.equal(result.delivery, 'retained');
  assert.deepEqual(result.data.alexandria[0].head.rows.slice(0, 20), rows.slice(0, 20));
  assert.equal(result.nextTool.arguments.calls[0].options.command, "jq -c '.data.alexandria[0].data.rows[20:40]' response.json");
});

test('a retained answer whose shape alone is over the budget keeps a bounded preview', async (t) => {
  const data = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`${'f'.repeat(300)}${i}`, Array.from({ length: 40 }, (_, j) => ({ [`${'c'.repeat(200)}${j}`]: j }))]));
  data.pad = 'p'.repeat(100_000);
  const items = Array.from({ length: 10 }, () => ({ ...EXCHANGE_CALL, data }));
  const large = { success: true, data: { creditsCost: 50, alexandria: items } };
  const { client } = await startStdioWithApi(t, { largeResult: large, bashRecovery: 'available' });
  const result = toolText(await call(client, 'alexandria_library_read', { calls: items.map(() => EXCHANGE_CALL) }));
  assert.equal(result.delivery, 'retained');
  for (const preview of result.data.alexandria) {
    assert.equal(preview.head, '…');
    assert(Buffer.byteLength(JSON.stringify(preview)) <= 1_000);
  }
});

test('a retained answer names the transcript text files the workspace lists, and only those', async (t) => {
  const segments = Array.from({ length: 3000 }, (_, i) => ({ start_ms: i * 1000, text: `line ${i}` }));
  const large = { success: true, data: { creditsCost: 5, alexandria: [{ ...EXCHANGE_CALL, data: { segments } }] } };
  const { api, client } = await startStdioWithApi(t, {
    largeResult: large,
    bashRecovery: 'available',
    bashFiles: ['0.segments.txt', 'unexpected name'],
  });
  const result = toolText(await call(client, 'alexandria_library_read', { calls: [EXCHANGE_CALL] }));
  assert.equal(result.delivery, 'retained');
  assert.match(api.requests[1].body.alexandria.options.command, /response\.json && \{ ls -1 transcripts 2>\/dev\/null \|\| true; \}$/);
  assert.match(result.message, /plain text, one "HH:MM:SS\.mmm text" line per segment .*: transcripts\/0\.segments\.txt\./);
  assert.doesNotMatch(result.message, /unexpected name/);
});

test('a retained read of ten calls shares one preview budget', async (t) => {
  const rows = Array.from({ length: 300 }, (_, id) => ({ id, text: 't'.repeat(200) }));
  const items = Array.from({ length: 10 }, () => ({ ...EXCHANGE_CALL, data: rows }));
  const large = { success: true, data: { creditsCost: 50, alexandria: items } };
  const { client } = await startStdioWithApi(t, { largeResult: large, bashRecovery: 'available' });
  const result = toolText(await call(client, 'alexandria_library_read', { calls: items.map(() => EXCHANGE_CALL) }));
  assert.equal(result.delivery, 'retained');
  assert.equal(result.data.alexandria.length, 10);
  for (const preview of result.data.alexandria) {
    assert.equal(preview.type, 'array');
    assert.deepEqual(preview.lists, [{ path: '.', count: 300, fields: ['id', 'text'] }]);
    assert.equal(preview.head[0].id, 0);
  }
  assert(Buffer.byteLength(JSON.stringify(result.data)) <= 10_000);
  const shown = result.data.alexandria[0].head.length - 1;
  assert.equal(result.data.alexandria[0].head.at(-1), `…[+${300 - shown} items]`);
  assert.equal(result.nextTool.arguments.calls[0].options.command, `jq -c '.data.alexandria[0].data[${shown}:${shown + 20}]' response.json`);
});

test('a surface whose tool filter leaves the new tools out keeps firecrawl_find_tools and firecrawl_scrape with an alexandria body', async (t) => {
  const { api, client, init } = await startStdioWithApi(t, LEGACY_SURFACE);
  const { tools } = await client.request('tools/list', {});
  const names = new Set(tools.map((tool) => tool.name));
  assert.equal(names.has('firecrawl_find_tools'), true);
  assert.equal(names.has('alexandria_library_read'), false);
  assert.equal(names.has('alexandria_library_search'), false);
  assert.ok('alexandria' in tools.find((tool) => tool.name === 'firecrawl_scrape').inputSchema.properties);
  assert.doesNotMatch(init.instructions, /alexandria_library_read|alexandria_library_search/);

  const payload = toolText(await call(client, 'firecrawl_scrape', { alexandria: [EXCHANGE_CALL] }));
  assert.equal(payload.success, true);
  assert.deepEqual(api.requests[0].body.alexandria, [EXCHANGE_CALL]);
  assert.equal(toolText(await call(client, 'firecrawl_find_tools', { providers: ['fred'] })).success, true);
  await callExpectingError(client, { name: 'alexandria_library_read', arguments: { calls: [EXCHANGE_CALL] } });
});

test('a retained result on the legacy surface carries the preview and a firecrawl_scrape nextTool that runs', async (t) => {
  const large = { success: true, data: { creditsCost: 5, alexandria: [{ ...EXCHANGE_CALL, data: { rows: Array.from({ length: 3000 }, (_, id) => ({ id, text: 't'.repeat(50) })) } }] } };
  const { client } = await startStdioWithApi(t, { ...LEGACY_SURFACE, largeResult: large, bashRecovery: 'available' });
  const result = toolText(await call(client, 'firecrawl_scrape', { alexandria: [EXCHANGE_CALL] }));
  assert.equal(result.delivery, 'retained');
  assert.deepEqual(result.data.alexandria[0].lists, [{ path: '.rows', count: 3000, fields: ['id', 'text'] }]);
  assert.equal(result.nextTool.name, 'firecrawl_scrape');
  assert.equal(result.nextTool.arguments.alexandria.options.workspaceId, 'retained-workspace');
  const followup = toolText(await client.request('tools/call', result.nextTool));
  assert.equal(followup.data.alexandria[0].data.workspaceId, 'retained-workspace');
});

test('a call the site refused says a changed call will fail too, and other failures stay as the API sent them', async (t) => {
  const blocked = { code: 'upstream_blocked', message: 'The data source blocked the request.', status: 403 };
  const others = [
    { code: 'request_timeout', message: 'The request took too long. Please try again.', status: 504 },
    { code: 'provider_error', message: 'We couldn’t complete this request. Please try again later.', status: 502 },
    { code: 'provider_unavailable', message: 'We couldn’t complete this request. Please try again later.', status: 503 },
  ];
  const answer = { success: true, data: { creditsCost: 0, alexandria: [{ provider: 'jobs-site', capability: 'jobs/search', creditsCost: 0, error: blocked, nextStep: { ifNotFound: { note: 'n' } } }, ...others.map((error) => ({ provider: 'fred', capability: 'series/observations', creditsCost: 0, error }))] } };
  const calls = [{ provider: 'jobs-site', capability: 'jobs/search', options: { title: 'nurse' } }, ...others.map(() => EXCHANGE_CALL)];

  for (const [surface, name, args, catalogue] of [
    [{}, 'alexandria_library_read', { calls }, 'alexandria_library_search'],
    [LEGACY_SURFACE, 'firecrawl_scrape', { alexandria: calls }, 'firecrawl_find_tools'],
  ]) {
    const { client } = await startStdioWithApi(t, { ...surface, largeResult: answer });
    const [refused, ...rest] = toolText(await call(client, name, args)).data.alexandria;
    assert.deepEqual(refused.error, blocked, name);
    assert.deepEqual(refused.nextStep, { ifNotFound: { note: 'n' } }, name);
    assert.equal(
      refused.note,
      `The site refused this provider's request; the options did not cause it. A changed call to the same provider will most likely be refused too, so do not resend it with other options. Look for another provider of the same data with ${catalogue}, or get the data another way.`,
      name
    );
    assert.deepEqual(rest.map((item) => [item.error, 'note' in item]), others.map((error) => [error, false]), name);
  }
});
