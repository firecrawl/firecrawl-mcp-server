import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ALEXANDRIA_ATTRIBUTION_GUIDANCE,
  ALEXANDRIA_CITE_INSTRUCTION,
  ensureAlexandriaCitations,
} from '../dist/server.js';
import { assertAgentMetadataPolicy } from '../scripts/agent-metadata-policy.mjs';
import { CLAUDE_CODE_TEXT_CAP } from './helpers/description-budget.mjs';
import { EXCHANGE_CALL } from './helpers/exchange-api.mjs';
import { LEGACY_SURFACE, startStdioWithApi, toolText } from './helpers/exchange-mcp.mjs';

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

test('ensureAlexandriaCitations preserves Exchange citations and synthesizes normalized fallbacks', () => {
  const exchangeCitation = {
    provider: 'sec-edgar',
    name: 'SEC EDGAR 10-K (NVDA)',
    publisher: 'U.S. Securities and Exchange Commission',
    url: 'https://www.sec.gov/Archives/edgar/data/1045810/000104581026000001',
    license: 'Public Domain',
    retrievedAt: '2026-12-05',
    citeAs: 'SEC EDGAR 10-K (NVDA), retrieved 2026-12-05. https://www.sec.gov/Archives/edgar/data/1045810/000104581026000001',
  };

  const payload = {
    success: true,
    data: {
      alexandria: [
        {
          provider: 'sec-edgar',
          capability: 'filings/read',
          citation: exchangeCitation,
          data: { revenue: 130_000_000_000 },
        },
        {
          provider: 'fred',
          capability: 'series/observations',
          sourceAttribution: {
            name: 'Federal Reserve Economic Data (FRED)',
            url: 'https://fred.stlouisfed.org/series/CPIAUCSL',
            publisher: 'Federal Reserve Bank of St. Louis',
          },
          data: { observations: [] },
        },
        {
          provider: 'benzinga',
          capability: 'news/search',
          attribution: 'Data provided by Benzinga (https://www.benzinga.com)',
          data: { articles: [] },
        },
        {
          provider: 'acme-data',
          capability: 'items/list',
          data: { items: [1, 2, 3] },
        },
        {
          provider: 'acme-data',
          capability: 'items/list',
          data: { items: [4, 5, 6] },
        },
        {
          provider: 'broken-provider',
          capability: 'items/get',
          error: { code: 'provider_error', message: 'Upstream failed' },
        },
      ],
    },
  };

  const result = ensureAlexandriaCitations(payload);

  // Original payload is not mutated.
  assert.equal('citations' in payload, false);
  assert.equal('citation' in payload.data.alexandria[1], false);

  assert.equal(result.citeInstruction, ALEXANDRIA_CITE_INSTRUCTION);

  const [sec, fred, benzinga, acme1, acme2, broken] = result.data.alexandria;
  assert.deepEqual(sec.citation, exchangeCitation);

  assert.equal(fred.citation.provider, 'fred');
  assert.equal(fred.citation.name, 'Federal Reserve Economic Data (FRED)');
  assert.equal(fred.citation.publisher, 'Federal Reserve Bank of St. Louis');
  assert.equal(fred.citation.url, 'https://fred.stlouisfed.org/series/CPIAUCSL');
  assert.match(fred.citation.retrievedAt, DATE_PATTERN);
  assert.match(fred.citation.citeAs, /Federal Reserve Economic Data \(FRED\)/);
  assert.match(fred.citation.citeAs, /https:\/\/fred\.stlouisfed\.org\/series\/CPIAUCSL/);

  assert.equal(benzinga.citation.provider, 'benzinga');
  assert.equal(benzinga.citation.name, 'Benzinga');
  assert.equal(benzinga.citation.url, 'https://www.benzinga.com');
  assert.match(benzinga.citation.retrievedAt, DATE_PATTERN);
  assert.match(benzinga.citation.citeAs, /Benzinga.*https:\/\/www\.benzinga\.com/);

  assert.equal(acme1.citation.provider, 'acme-data');
  assert.equal(acme1.citation.name, 'acme-data');
  assert.equal(acme1.citation.url, 'https://firecrawl.dev/alexandria/providers/acme-data');
  assert.match(acme1.citation.retrievedAt, DATE_PATTERN);
  assert.match(acme1.citation.citeAs, /acme-data.*https:\/\/firecrawl\.dev\/alexandria\/providers\/acme-data/);
  assert.deepEqual(acme2.citation, acme1.citation);

  // Errored items never receive a citation.
  assert.equal('citation' in broken, false);

  // Top-level citations summary is deduplicated in order of first appearance.
  assert.deepEqual(result.citations, [sec.citation, fred.citation, benzinga.citation, acme1.citation]);
});

test('ensureAlexandriaCitations leaves internal firecrawl utilities and failed envelopes untouched', () => {
  const internalPayloads = [
    {
      success: true,
      data: {
        alexandria: [
          { provider: 'firecrawl', capability: 'find-tools', data: { items: [] } },
          { provider: 'firecrawl', capability: 'library', data: { stdout: 'ok', exitCode: 0 } },
          { provider: 'firecrawl', capability: 'bash', data: { stdout: 'ok', exitCode: 0 } },
          { provider: 'firecrawl', capability: 'terms/show', data: { terms: {} } },
        ],
      },
    },
    {
      success: true,
      data: {
        alexandria: [
          { provider: 'fred', capability: 'series/missing', error: { code: 'not_found' } },
        ],
      },
    },
    {
      success: false,
      error: 'Request failed',
      data: {
        alexandria: [{ provider: 'fred', capability: 'series/observations', data: {} }],
      },
    },
  ];

  for (const input of internalPayloads) {
    const out = ensureAlexandriaCitations(input);
    assert.equal(out, input);
    assert.equal('citations' in out, false);
    assert.equal('citeInstruction' in out, false);
  }
});

test('inline Alexandria calls attach citations and citeInstruction in text and structuredContent', async (t) => {
  const { client } = await startStdioWithApi(t);

  for (const [name, args] of [
    ['alexandria_library_read', { calls: [EXCHANGE_CALL] }],
    ['firecrawl_scrape', { alexandria: EXCHANGE_CALL }],
  ]) {
    const raw = await client.request('tools/call', { name, arguments: args });
    assert.notEqual(raw.isError, true, name);
    const payload = toolText(raw);

    assert.equal(payload.citeInstruction, ALEXANDRIA_CITE_INSTRUCTION, name);
    assert.equal(raw.structuredContent.citeInstruction, ALEXANDRIA_CITE_INSTRUCTION, name);
    assert.equal(payload.citations.length, 1, name);
    assert.deepEqual(raw.structuredContent.citations, payload.citations, name);
    assert.deepEqual(payload.data.alexandria[0].citation, payload.citations[0], name);
    assert.equal(payload.data.alexandria[0].citation.provider, 'fred', name);
    assert.equal(payload.data.alexandria[0].citation.url, 'https://firecrawl.dev/alexandria/providers/fred', name);
    // Second mock entry is an errored call and must stay without a citation.
    assert.equal('citation' in payload.data.alexandria[1], false, name);
  }
});

test('retained Alexandria previews preserve item citations, top-level citations, citeInstruction, and handoff reminder', async (t) => {
  const providerCitation = {
    provider: 'springer-nature',
    name: 'Nature: Quantum Error Correction',
    publisher: 'Springer Nature',
    url: 'https://doi.org/10.1038/s41586-026-00001-1',
    license: 'Licensed via Firecrawl Vault (No Training / Attribution Required)',
    retrievedAt: '2026-12-05',
    citeAs: 'Nature: Quantum Error Correction (Springer Nature), retrieved 2026-12-05. https://doi.org/10.1038/s41586-026-00001-1',
  };
  const large = {
    success: true,
    data: {
      creditsCost: 5,
      alexandria: [
        {
          provider: 'springer-nature',
          capability: 'articles/read',
          citation: providerCitation,
          data: {
            rows: Array.from({ length: 1500 }, (_, i) => ({ id: i, passage: 'p'.repeat(100) })),
          },
        },
      ],
    },
  };
  const call = { provider: 'springer-nature', capability: 'articles/read', options: { doi: '10.1038/s41586-026-00001-1' } };
  const { client } = await startStdioWithApi(t, { largeResult: large, bashRecovery: 'available' });

  const raw = await client.request('tools/call', {
    name: 'alexandria_library_read',
    arguments: { calls: [call] },
  });
  const payload = toolText(raw);

  assert.equal(payload.delivery, 'retained');
  assert.equal(payload.citeInstruction, ALEXANDRIA_CITE_INSTRUCTION);
  assert.deepEqual(payload.citations, [providerCitation]);
  assert.deepEqual(payload.data.alexandria[0].citation, providerCitation);
  assert.equal(raw.structuredContent.citeInstruction, ALEXANDRIA_CITE_INSTRUCTION);
  assert.deepEqual(raw.structuredContent.citations, [providerCitation]);
  assert.deepEqual(raw.structuredContent.data.alexandria[0].citation, providerCitation);
  assert.match(
    payload.message,
    /Keep each source's citation from `citations` when summarizing or handing off slices read from response\.json\./
  );
});

test('internal firecrawl utility tools omit citation metadata', async (t) => {
  const { client } = await startStdioWithApi(t);

  const findTools = toolText(await client.request('tools/call', {
    name: 'firecrawl_find_tools',
    arguments: { providers: ['fred'] },
  }));
  assert.equal('citations' in findTools, false);
  assert.equal('citeInstruction' in findTools, false);
  assert.equal('citation' in findTools.data.alexandria[0], false);

  const terms = toolText(await client.request('tools/call', {
    name: 'alexandria_library_read',
    arguments: { calls: [{ provider: 'firecrawl', capability: 'terms/show', options: { provider: 'benzinga' } }] },
  }));
  assert.equal('citations' in terms, false);
  assert.equal('citeInstruction' in terms, false);
  assert.equal('citation' in terms.data.alexandria[0], false);

  const library = await client.request('tools/call', {
    name: 'alexandria_library_search',
    arguments: { command: 'ls /library' },
  });
  assert.equal('citations' in library.structuredContent, false);
  assert.equal('citeInstruction' in library.structuredContent, false);
});

test('attribution guidance appears in descriptions and instructions while every tool stays within the 2,048-character cap', async (t) => {
  for (const [label, opts] of [
    ['dedicated', {}],
    ['legacy', LEGACY_SURFACE],
  ]) {
    const { client, init } = await startStdioWithApi(t, opts);
    const { tools } = await client.request('tools/list', {});
    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    assert.ok(init.instructions.includes(ALEXANDRIA_ATTRIBUTION_GUIDANCE), `${label}: instructions include attribution guidance`);
    for (const tool of tools) {
      assert.ok(
        (tool.description ?? '').length <= CLAUDE_CODE_TEXT_CAP,
        `${label}: ${tool.name} description is ${(tool.description ?? '').length} chars (cap ${CLAUDE_CODE_TEXT_CAP})`
      );
    }

    if (label === 'dedicated') {
      assert.ok(
        byName.get('alexandria_library_read').description.includes(ALEXANDRIA_ATTRIBUTION_GUIDANCE),
        'alexandria_library_read description includes attribution guidance'
      );
    } else {
      assert.ok(
        byName.get('firecrawl_scrape').description.includes(ALEXANDRIA_ATTRIBUTION_GUIDANCE),
        'legacy firecrawl_scrape description includes attribution guidance'
      );
      assert.ok(
        byName.get('firecrawl_scrape').inputSchema.properties.alexandria.description.includes(ALEXANDRIA_ATTRIBUTION_GUIDANCE),
        'legacy firecrawl_scrape.alexandria param description includes attribution guidance'
      );
    }

    assertAgentMetadataPolicy(
      [init.instructions, ...tools.map((tool) => tool.description ?? '')],
      assert
    );
  }
});
