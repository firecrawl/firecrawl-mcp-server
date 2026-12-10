import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { alexandriaOutput, buildVaultNotice, extractVaultPolicy } from '../dist/alexandria-output.js';
import { VAULT_POLICY_INSTRUCTION } from '../dist/server.js';
import { startStdio, startStdioWithApi, toolText } from './helpers/exchange-mcp.mjs';
import { CLAUDE_CODE_TEXT_CAP } from './helpers/description-budget.mjs';

const SAMPLE_VAULT_POLICY = {
  creatorSlug: 'andrew-chen',
  creatorName: 'Andrew Chen',
  verified: true,
  attributionRequired: true,
  creditLine: 'Credit Andrew Chen (https://andrewchen.com)',
  linkBackUrl: 'https://andrewchen.com',
  usageControls: {
    noTraining: true,
    noCompetingProduct: true,
  },
  customInstructions: 'Link to the original essay when quoting.',
};

const SECOND_VAULT_POLICY = {
  creatorSlug: 'lenny-rachitsky',
  creatorName: 'Lenny Rachitsky',
  verified: true,
  attributionRequired: true,
  creditLine: 'Credit Lenny Rachitsky',
  linkBackUrl: 'https://www.lennysnewsletter.com',
  usageControls: {
    noTraining: true,
    noCompetingProduct: false,
  },
  customInstructions: 'Do not republish full paywalled posts.',
};

test('fullProfileInstructions leads with VAULT_POLICY_INSTRUCTION near the start and mentions /library/creators/', async (t) => {
  const { client, init } = await startStdioWithApi(t);
  const instructions = init.instructions;
  assert.ok(instructions.includes(VAULT_POLICY_INSTRUCTION), 'expected VAULT_POLICY_INSTRUCTION in fullProfileInstructions');
  const vaultIndex = instructions.indexOf(VAULT_POLICY_INSTRUCTION);
  assert.ok(vaultIndex > 0 && vaultIndex < 300, `VAULT_POLICY_INSTRUCTION should sit right after OUT_OF_CREDITS_INSTRUCTION (found at ${vaultIndex})`);
  assert.ok(
    vaultIndex + VAULT_POLICY_INSTRUCTION.length <= CLAUDE_CODE_TEXT_CAP,
    'VAULT_POLICY_INSTRUCTION must land inside the 2,048-char truncation cap'
  );
  assert.match(instructions, /\/library\/creators\//);

  const { tools } = await client.request('tools/list', {});
  const librarySearch = tools.find((tool) => tool.name === 'alexandria_library_search');
  assert.ok(librarySearch, 'alexandria_library_search must be registered');
  assert.match(librarySearch.description, /\/library\/creators\//);
  assert.match(librarySearch.description, /Category folders:[^;]*\bcreators\b/);
  assert.ok(
    librarySearch.description.length <= CLAUDE_CODE_TEXT_CAP,
    `alexandria_library_search description is ${librarySearch.description.length} chars (cap ${CLAUDE_CODE_TEXT_CAP})`
  );
});

test('inline Creator Vault response surfaces vaultNotice with creditLine, linkBackUrl, usageControls, and customInstructions', async () => {
  const payload = {
    success: true,
    requestId: 'req-inline-1',
    scrape_id: 'scrape-1',
    data: {
      creditsCost: 0,
      alexandria: [
        {
          provider: 'andrew-chen',
          capability: 'content/read',
          attribution: SAMPLE_VAULT_POLICY.creditLine,
          vaultPolicy: SAMPLE_VAULT_POLICY,
          data: {
            documentId: 'doc-1',
            title: 'The Cold Start Problem',
            markdown: '# Cold Start\nNetwork effects take time.',
          },
        },
      ],
    },
  };

  const raw = await alexandriaOutput(
    payload,
    [{ provider: 'andrew-chen', capability: 'content/read' }],
    async () => {
      throw new Error('inline response should not probe workspace');
    },
    'recovery-1',
    {},
    'dedicated'
  );
  const parsed = JSON.parse(raw);
  assert.equal(parsed.delivery, undefined);
  assert.ok(parsed.vaultNotice, 'top-level vaultNotice must be present');
  assert.equal(parsed.vaultNotice.attributionRequired, true);
  assert.equal(parsed.vaultNotice.creditLine, SAMPLE_VAULT_POLICY.creditLine);
  assert.equal(parsed.vaultNotice.linkBackUrl, SAMPLE_VAULT_POLICY.linkBackUrl);
  assert.deepEqual(parsed.vaultNotice.usageControls, ['no-training', 'no-competing-product']);
  assert.equal(parsed.vaultNotice.customInstructions, SAMPLE_VAULT_POLICY.customInstructions);
  assert.match(parsed.vaultNotice.summary, /Credit Andrew Chen/);
  assert.match(parsed.vaultNotice.summary, /no-training, no-competing-product/);
  assert.match(parsed.vaultNotice.summary, /Link to the original essay when quoting\./);
  assert.deepEqual(parsed.data.alexandria[0].vaultNotice, parsed.vaultNotice);
});

test('inline Creator Vault response detects item.data.vaultPolicy and aggregates multiple Vault items', async () => {
  const payload = {
    success: true,
    requestId: 'req-multi-1',
    data: {
      creditsCost: 0,
      alexandria: [
        {
          provider: 'andrew-chen',
          capability: 'content/read',
          data: {
            title: 'Essay 1',
            vaultPolicy: SAMPLE_VAULT_POLICY,
          },
        },
        {
          provider: 'lenny-rachitsky',
          capability: 'content/read',
          vaultPolicy: SECOND_VAULT_POLICY,
          data: { title: 'Essay 2' },
        },
      ],
    },
  };

  const parsed = JSON.parse(
    await alexandriaOutput(
      payload,
      [
        { provider: 'andrew-chen', capability: 'content/read' },
        { provider: 'lenny-rachitsky', capability: 'content/read' },
      ],
      async () => {
        throw new Error('inline response should not probe workspace');
      },
      'recovery-multi',
      {},
      'dedicated'
    )
  );

  assert.equal(parsed.vaultNotice.multiple, true);
  assert.equal(parsed.vaultNotice.notices.length, 2);
  assert.match(parsed.vaultNotice.summary, /Credit Andrew Chen/);
  assert.match(parsed.vaultNotice.summary, /Credit Lenny Rachitsky \(https:\/\/www\.lennysnewsletter\.com\)/);
  assert.equal(parsed.data.alexandria[0].vaultNotice.creatorSlug, 'andrew-chen');
  assert.equal(parsed.data.alexandria[1].vaultNotice.creatorSlug, 'lenny-rachitsky');
  assert.deepEqual(parsed.data.alexandria[1].vaultNotice.usageControls, ['no-training']);
});

test('large truncated/previewed Creator Vault response STILL preserves vaultNotice and vaultPolicy', async () => {
  const hugeBody = Array.from({ length: 400 }, (_, i) => ({
    id: `post-${i}`,
    title: `Essay ${i}`,
    markdown: 'Deep product growth insights and cohort analysis. '.repeat(20),
  }));
  const payload = {
    success: true,
    requestId: 'req-large-1',
    scrape_id: 'scrape-large-1',
    data: {
      creditsCost: 0,
      alexandria: [
        {
          provider: 'andrew-chen',
          capability: 'content/list',
          vaultPolicy: SAMPLE_VAULT_POLICY,
          data: { items: hugeBody },
        },
      ],
    },
  };

  const raw = await alexandriaOutput(
    payload,
    [{ provider: 'andrew-chen', capability: 'content/list' }],
    async () => ({
      success: true,
      data: {
        alexandria: [
          {
            provider: 'firecrawl',
            capability: 'bash',
            data: {
              workspaceId: 'ws-vault-1',
              idleTtlSeconds: 300,
              exitCode: 0,
              stdout: JSON.stringify([['andrew-chen', 'content/list']]),
            },
          },
        ],
      },
    }),
    'recovery-large',
    {},
    'dedicated'
  );

  const parsed = JSON.parse(raw);
  assert.equal(parsed.delivery, 'retained');
  assert.equal(parsed.workspaceId, 'ws-vault-1');
  assert.ok(parsed.vaultNotice, 'retained envelope must preserve top-level vaultNotice');
  assert.equal(parsed.vaultNotice.creditLine, SAMPLE_VAULT_POLICY.creditLine);
  assert.equal(parsed.vaultNotice.linkBackUrl, SAMPLE_VAULT_POLICY.linkBackUrl);
  assert.deepEqual(parsed.vaultNotice.usageControls, ['no-training', 'no-competing-product']);
  assert.equal(parsed.vaultNotice.customInstructions, SAMPLE_VAULT_POLICY.customInstructions);
  assert.deepEqual(parsed.data.alexandria[0].vaultNotice, parsed.vaultNotice);
  assert.deepEqual(parsed.data.alexandria[0].vaultPolicy, SAMPLE_VAULT_POLICY);
  assert.match(parsed.message, /Credit Andrew Chen/);
  assert.match(parsed.message, /no-training, no-competing-product/);
  assert.match(parsed.message, /Link to the original essay when quoting\./);
});

test('end-to-end alexandria_library_read exposes vaultNotice in both text and structuredContent for inline and retained Vault responses', async (t) => {
  const largeItems = Array.from({ length: 400 }, (_, i) => ({
    id: `doc-${i}`,
    title: `Research Note ${i}`,
    markdown: 'Proprietary founder benchmarks and retention data. '.repeat(20),
  }));
  const server = createServer(async (req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    const calls = Array.isArray(body.alexandria) ? body.alexandria : [body.alexandria];
    const respond = (payload) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (calls[0]?.provider === 'firecrawl' && calls[0]?.capability === 'bash') {
      return respond({
        success: true,
        scrape_id: 'scrape-bash',
        data: {
          creditsCost: 0,
          alexandria: [
            {
              provider: 'firecrawl',
              capability: 'bash',
              data: {
                workspaceId: 'ws-e2e-vault',
                idleTtlSeconds: 300,
                exitCode: 0,
                stdout: JSON.stringify([['andrew-chen', 'content/list']]),
              },
            },
          ],
        },
      });
    }
    if (calls[0]?.capability === 'content/list') {
      return respond({
        success: true,
        scrape_id: 'scrape-vault-large',
        data: {
          creditsCost: 0,
          alexandria: [
            {
              provider: 'andrew-chen',
              capability: 'content/list',
              vaultPolicy: SAMPLE_VAULT_POLICY,
              data: { items: largeItems },
            },
          ],
        },
      });
    }
    return respond({
      success: true,
      scrape_id: 'scrape-vault-inline',
      data: {
        creditsCost: 0,
        alexandria: [
          {
            provider: 'andrew-chen',
            capability: 'content/read',
            vaultPolicy: SAMPLE_VAULT_POLICY,
            data: { documentId: 'doc-1', title: 'Cold Start', markdown: 'Short essay.' },
          },
        ],
      },
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const apiUrl = `http://127.0.0.1:${server.address().port}`;
  const { client } = await startStdio(t, {
    FIRECRAWL_API_KEY: 'fc-vault-test',
    FIRECRAWL_API_URL: apiUrl,
  });

  const inlineResult = await client.request('tools/call', {
    name: 'alexandria_library_read',
    arguments: {
      calls: [{ provider: 'andrew-chen', capability: 'content/read', options: { documentId: 'doc-1' } }],
    },
  });
  const inlinePayload = toolText(inlineResult);
  assert.equal(inlinePayload.vaultNotice.creditLine, SAMPLE_VAULT_POLICY.creditLine);
  assert.deepEqual(inlineResult.structuredContent.vaultNotice, inlinePayload.vaultNotice);

  const retainedResult = await client.request('tools/call', {
    name: 'alexandria_library_read',
    arguments: {
      calls: [{ provider: 'andrew-chen', capability: 'content/list', options: {} }],
    },
  });
  const retainedPayload = toolText(retainedResult);
  assert.equal(retainedPayload.delivery, 'retained');
  assert.equal(retainedPayload.vaultNotice.creditLine, SAMPLE_VAULT_POLICY.creditLine);
  assert.equal(retainedPayload.data.alexandria[0].vaultNotice.linkBackUrl, SAMPLE_VAULT_POLICY.linkBackUrl);
  assert.deepEqual(retainedResult.structuredContent.vaultNotice, retainedPayload.vaultNotice);
});

test('non-creator Alexandria responses remain completely unchanged (both inline and retained)', async () => {
  assert.equal(extractVaultPolicy({ provider: 'fred', capability: 'series/observations', data: { observations: [] } }), undefined);
  const inlinePayload = {
    success: true,
    requestId: 'req-non-vault-1',
    data: {
      creditsCost: 1,
      alexandria: [
        {
          provider: 'fred',
          capability: 'series/observations',
          data: { observations: [{ date: '2026-01-01', value: '3.1' }] },
        },
      ],
    },
  };
  const inlineRaw = await alexandriaOutput(
    inlinePayload,
    [{ provider: 'fred', capability: 'series/observations' }],
    async () => {
      throw new Error('inline response should not probe workspace');
    },
    'recovery-non-vault',
    {},
    'dedicated'
  );
  assert.equal(inlineRaw, JSON.stringify(inlinePayload));
  const inlineParsed = JSON.parse(inlineRaw);
  assert.equal('vaultNotice' in inlineParsed, false);
  assert.equal('vaultNotice' in inlineParsed.data.alexandria[0], false);

  const hugeNonVault = Array.from({ length: 400 }, (_, i) => ({
    date: `2026-01-${String((i % 28) + 1).padStart(2, '0')}`,
    series: 'CPIAUCSL',
    note: 'Standard macroeconomic observation payload text. '.repeat(20),
  }));
  const retainedParsed = JSON.parse(
    await alexandriaOutput(
      {
        success: true,
        requestId: 'req-non-vault-large',
        data: {
          creditsCost: 1,
          alexandria: [
            { provider: 'fred', capability: 'series/observations', data: { observations: hugeNonVault } },
          ],
        },
      },
      [{ provider: 'fred', capability: 'series/observations' }],
      async () => ({
        success: true,
        data: {
          alexandria: [
            {
              provider: 'firecrawl',
              capability: 'bash',
              data: {
                workspaceId: 'ws-non-vault',
                idleTtlSeconds: 300,
                exitCode: 0,
                stdout: JSON.stringify([['fred', 'series/observations']]),
              },
            },
          ],
        },
      }),
      'recovery-non-vault-large',
      {},
      'dedicated'
    )
  );
  assert.equal(retainedParsed.delivery, 'retained');
  assert.equal('vaultNotice' in retainedParsed, false);
  assert.equal('vaultNotice' in retainedParsed.data.alexandria[0], false);
  assert.doesNotMatch(retainedParsed.message, /Creator Vault/);
  assert.equal(buildVaultNotice({ attributionRequired: false }).attributionRequired, false);
});
