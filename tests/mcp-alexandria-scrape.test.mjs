import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { startStdioWithApi, callExpectingError, toolText } from './helpers/exchange-mcp.mjs';
import { EXCHANGE_CALL } from './helpers/exchange-api.mjs';

test('firecrawl_scrape with alexandria posts the v2 batch and returns the envelope untouched', async (t) => {
  const { api, client } = await startStdioWithApi(t);

  const result = await client.request('tools/call', {
    arguments: {
      alexandria: [
        { ...EXCHANGE_CALL, version: ' 1.2.3 ' },
        { provider: 'fred', capability: 'series/missing' },
      ],
    },
    name: 'firecrawl_scrape',
  });

  assert.equal(api.requests.length, 1);
  assert.equal(api.requests[0].method, 'POST');
  assert.equal(api.requests[0].url, '/v2/scrape');
  assert.equal(
    api.requests[0].headers.authorization,
    'Bearer fc-exchange-test'
  );
  assert.deepEqual(api.requests[0].body, {
    alexandria: [
      { ...EXCHANGE_CALL, version: '1.2.3' },
      { provider: 'fred', capability: 'series/missing' },
    ],
    origin: `mcp-firecrawl-mcp-exchange@${JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version}`,
  });
  assert.deepEqual(Object.keys(api.requests[0].body).sort(), [
    'alexandria',
    'origin',
  ]);

  const payload = toolText(result);
  assert.equal(payload.requestId, api.requests[0].headers['x-request-id']);
  assert.match(payload.requestId, /^[A-Za-z0-9._:-]{1,128}$/);
  const retry = await client.request('tools/call', {
    name: 'firecrawl_scrape',
    arguments: {
      alexandria: api.requests[0].body.alexandria,
      requestId: payload.requestId,
    },
  });
  assert.equal(toolText(retry).requestId, payload.requestId);
  assert.equal(api.requests[1].headers['x-request-id'], payload.requestId);
  assert.deepEqual(api.requests[1].body, api.requests[0].body);
  assert.equal(payload.success, true);
  assert.equal(payload.scrape_id, '11111111-1111-4111-8111-111111111111');
  assert.equal(payload.data.creditsCost, 1);
  assert.equal(payload.data.alexandria.length, 2);
  assert.equal('creditsCost' in payload.data.alexandria[0], false);
  assert.equal(payload.data.alexandria[0].records, 1);
  assert.equal(payload.data.alexandria[1].error.code, 'capability_not_found');
});

test('firecrawl_scrape rejects url with alexandria, neither, extra options, and oversized batches without calling the API', async (t) => {
  const { api, client } = await startStdioWithApi(t);

  const invalid = [
    { url: 'https://example.com/', alexandria: [EXCHANGE_CALL] },
    {},
    { alexandria: [EXCHANGE_CALL], formats: ['markdown'] },
    { alexandria: [] },
    { alexandria: Array.from({ length: 21 }, () => EXCHANGE_CALL) },
    { alexandria: [{ provider: 'fred' }] },
    { alexandria: [{ ...EXCHANGE_CALL, version: '   ' }] },
  ];
  for (const args of invalid) {
    await callExpectingError(client, {
      arguments: args,
      name: 'firecrawl_scrape',
    });
  }
  assert.equal(api.requests.length, 0);
});

const largeAlexandria = (text = 'x'.repeat(90_000)) => ({
  success: true,
  data: { creditsCost: 5, alexandria: [{ ...EXCHANGE_CALL, data: { text } }] },
});

test('oversized Alexandria results hand off only after retention is confirmed and nextTool works', async (t) => {
  const { api, client } = await startStdioWithApi(t, { largeResult: largeAlexandria(), bashRecovery: 'available' });
  const result = toolText(await client.request('tools/call', { name: 'firecrawl_scrape', arguments: { alexandria: EXCHANGE_CALL } }));
  assert.equal(result.delivery, 'retained');
  assert.equal(result.inlineTokenBudget, 20000);
  assert(result.estimatedTokens > 20000);
  assert(JSON.stringify(result).length < 6000);
  assert.equal(result.creditsCost, 5);
  assert.deepEqual(result.data.alexandria, [{
    provider: EXCHANGE_CALL.provider,
    capability: EXCHANGE_CALL.capability,
    type: 'object',
    fields: ['text'],
    lists: [],
    head: { text: `${'x'.repeat(2000)}…[+88000 chars]` },
  }]);
  assert.match(result.nextTool.arguments.calls[0].options.command, /^jq '\.data\.alexandria\[\] \| \{provider, capability/);
  assert.equal(api.requests.length, 2);
  assert.equal(api.requests[1].body.alexandria.options.requestId, result.requestId);
  assert.notEqual(api.requests[1].headers['x-request-id'], result.requestId);
  assert.equal(api.requests[1].headers.authorization, 'Bearer fc-exchange-test');
  const followup = toolText(await client.request('tools/call', result.nextTool));
  assert.equal(followup.data.alexandria[0].data.workspaceId, 'retained-workspace');
  assert.equal(api.requests.length, 3);
});

test('a retained preview keeps each call\'s warnings', async (t) => {
  const warnings = [{ code: 'few_filtered_results', message: 'only 3 rows matched the filters' }];
  const payload = largeAlexandria();
  payload.data.alexandria[0].warnings = warnings;
  const { client } = await startStdioWithApi(t, { largeResult: payload, bashRecovery: 'available' });
  const result = toolText(await client.request('tools/call', { name: 'firecrawl_scrape', arguments: { alexandria: EXCHANGE_CALL } }));
  assert.equal(result.delivery, 'retained');
  assert.deepEqual(result.data.alexandria[0].warnings, warnings);
});

test('a retained preview clips a large warnings list to its budget', async (t) => {
  const payload = largeAlexandria();
  payload.data.alexandria[0].warnings = Array.from({ length: 200 }, (_, i) => ({ code: `code_${i}`, message: 'm'.repeat(500) }));
  const { client } = await startStdioWithApi(t, { largeResult: payload, bashRecovery: 'available' });
  const result = toolText(await client.request('tools/call', { name: 'firecrawl_scrape', arguments: { alexandria: EXCHANGE_CALL } }));
  assert.equal(result.delivery, 'retained');
  assert(JSON.stringify(result.data.alexandria[0]).length <= 2_500 * 4);
  const preview = result.data.alexandria[0];
  assert.equal(preview.warnings[0].code, 'code_0');
  assert(preview.warnings.every((warning) => typeof warning.code === 'string' && typeof warning.message === 'string'));
  assert.equal(preview.warnings.length + preview.warningsOmitted, 200);
});

test('unavailable or partially retained responses remain intact', async (t) => {
  for (const bashRecovery of ['missing', 'partial']) {
    const payload = largeAlexandria();
    const { api, client } = await startStdioWithApi(t, { largeResult: payload, bashRecovery });
    const result = toolText(await client.request('tools/call', { name: 'firecrawl_scrape', arguments: { alexandria: EXCHANGE_CALL } }));
    assert.deepEqual(result.data, payload.data);
    assert.equal(result.delivery, undefined);
    assert.equal(api.requests.length, 2);
  }
});

test('below-budget results, errors, utility calls and URL scrapes bypass retention', async (t) => {
  for (const [payload, args] of [
    [largeAlexandria('small'), { alexandria: EXCHANGE_CALL }],
    [{ ...largeAlexandria(), success: false }, { alexandria: EXCHANGE_CALL }],
    [largeAlexandria(), { alexandria: { provider: 'firecrawl', capability: 'bash', options: { workspaceId: 'existing', command: 'cat response.json' } } }],
    [largeAlexandria(), { url: 'https://example.com' }],
  ]) {
    const { api, client } = await startStdioWithApi(t, { largeResult: payload, bashRecovery: 'available' });
    const result = toolText(await client.request('tools/call', { name: 'firecrawl_scrape', arguments: args }));
    const expectedData = args.alexandria?.capability === 'bash'
      ? { alexandria: [{ provider: 'firecrawl', capability: 'bash', data: {
          workspaceId: 'retained-workspace', exitCode: 0,
          stdout: JSON.stringify(payload.data.alexandria.map(item => [item.provider, item.capability])),
          idleTtlSeconds: 300,
        } }] }
      : payload.data;
    assert.deepEqual(args.url ? result : result.data, expectedData);
    assert.equal(result.delivery, undefined);
    assert.equal(api.requests.length, 1);
  }
});

test('alexandria execution ignores URL-mode discovery options instead of rejecting the call', async (t) => {
  const { api, client } = await startStdioWithApi(t);
  const result = await client.request('tools/call', {
    name: 'firecrawl_scrape',
    arguments: { alexandria: EXCHANGE_CALL, toolDetail: 'full', domainTools: true },
  });
  assert.notEqual(result.isError, true, JSON.stringify(result));
  const payload = toolText(result);
  assert.equal(payload.success, true);
  const sent = api.requests.find((request) => request.url === '/v2/scrape').body;
  assert.equal('toolDetail' in sent, false);
  assert.equal('domainTools' in sent, false);
  assert.deepEqual(Object.keys(sent).sort(), ['alexandria', 'origin']);
});

const scrapeBodies = (api) =>
  api.requests.filter((request) => request.url === '/v2/scrape').map((request) => request.body);

test('authenticated URL scrapes list domain-matched tools by default, compact', async (t) => {
  const { api, client } = await startStdioWithApi(t);
  const result = toolText(await client.request('tools/call', {
    name: 'firecrawl_scrape',
    arguments: { url: 'https://example.com' },
  }));
  const [sent] = scrapeBodies(api);
  assert.equal(sent.domainTools, true);
  assert.equal(sent.toolDetail, 'compact');
  assert.equal(result.tools.length, 1);
});

test('domainTools: false, zeroDataRetention and lockdown keep URL-scrape discovery off', async (t) => {
  for (const args of [
    { domainTools: false },
    { zeroDataRetention: true },
    { lockdown: true },
  ]) {
    const { api, client } = await startStdioWithApi(t);
    const result = toolText(await client.request('tools/call', {
      name: 'firecrawl_scrape',
      arguments: { url: 'https://example.com', ...args },
    }));
    const [sent] = scrapeBodies(api);
    assert.equal('domainTools' in sent, false, JSON.stringify(args));
    assert.equal('toolDetail' in sent, false, JSON.stringify(args));
    assert.equal(result.tools, undefined);
  }
});

test('an explicit toolDetail is kept when discovery is on by default', async (t) => {
  const { api, client } = await startStdioWithApi(t);
  await client.request('tools/call', {
    name: 'firecrawl_scrape',
    arguments: { url: 'https://example.com', toolDetail: 'full' },
  });
  const [sent] = scrapeBodies(api);
  assert.equal(sent.domainTools, true);
  assert.equal(sent.toolDetail, 'full');
});

test('a default-on scrape retries without discovery when the team cannot use it', async (t) => {
  const { api, client } = await startStdioWithApi(t, {
    scrapeRefusal: 'Provider discovery does not support zero data retention.',
  });
  const result = await client.request('tools/call', {
    name: 'firecrawl_scrape',
    arguments: { url: 'https://example.com' },
  });
  assert.notEqual(result.isError, true, JSON.stringify(result));
  assert.equal(toolText(result).markdown, '# hi');
  const bodies = scrapeBodies(api);
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].domainTools, true);
  assert.notEqual(bodies[1].domainTools, true);
});

test('a self-hosted API that refuses the discovery fields is scraped without them from then on', async (t) => {
  const { api, client } = await startStdioWithApi(t, { scrapeRefusesCloudFields: true });
  for (let i = 0; i < 2; i++) {
    const result = await client.request('tools/call', {
      name: 'firecrawl_scrape',
      arguments: { url: 'https://example.com' },
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.equal(toolText(result).markdown, '# hi');
  }
  const bodies = scrapeBodies(api);
  assert.equal(bodies.length, 3);
  assert.equal(bodies[0].domainTools, true);
  for (const body of bodies.slice(1)) {
    assert.equal('domainTools' in body, false);
    assert.equal('toolDetail' in body, false);
  }
});

test('an explicit domainTools: true is not retried when discovery is refused', async (t) => {
  const { api, client } = await startStdioWithApi(t, {
    scrapeRefusal: 'Provider discovery does not support zero data retention.',
  });
  const result = await client.request('tools/call', {
    name: 'firecrawl_scrape',
    arguments: { url: 'https://example.com', domainTools: true },
  });
  assert.equal(result.isError, true);
  assert.equal(scrapeBodies(api).length, 1);
});

test('an explicit domainTools: true also defaults toolDetail to compact', async (t) => {
  const { api, client } = await startStdioWithApi(t);
  await client.request('tools/call', {
    name: 'firecrawl_scrape',
    arguments: { url: 'https://example.com', domainTools: true },
  });
  const [sent] = scrapeBodies(api);
  assert.equal(sent.domainTools, true);
  assert.equal(sent.toolDetail, 'compact');
});
