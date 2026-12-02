// A paper search row carries authors as a list of names or a comma-joined
// string, and dates as YYYY-MM-DD. The text block has to print both, a long
// list has to end in "et al." because it has no total, and sort has to reach
// the request as a query parameter.
import assert from 'node:assert/strict';
import test from 'node:test';
import { startFakeExchangeApi } from './helpers/exchange-api.mjs';
import {
  getFreePort,
  parseSseJson,
  spawnServer,
  stopChild,
  waitForHealth,
} from './helpers/exchange-mcp.mjs';

const PAPER = {
  paperId: 'arxiv:1706.03762',
  primaryId: 'arxiv:1706.03762',
  title: 'Attention Is All You Need',
  abstract: 'We propose a new network architecture.',
  authors: ['Ashish Vaswani', 'Noam Shazeer'],
  createdDate: '2017-06-12',
  updateDate: '2017-06-12',
};

const names = Array.from({ length: 16 }, (_, i) => `Author ${i + 1}`);
const LONG_LIST = { ...PAPER, primaryId: 'arxiv:2001.00001', authors: names };
const LONG_STRING = {
  ...PAPER,
  primaryId: 'arxiv:2001.00002',
  authors: names.join(', '),
};

async function searchPapers(t, args) {
  const api = await startFakeExchangeApi({
    papers: { results: [PAPER, LONG_LIST, LONG_STRING] },
  });
  t.after(() => api.close());
  const port = await getFreePort();
  const child = spawnServer({
    HTTP_STREAMABLE_SERVER: 'true',
    FASTMCP_ENDPOINT: '/v2/mcp',
    HOST: '127.0.0.1',
    FIRECRAWL_API_KEY: 'fc-test',
    FIRECRAWL_API_URL: api.url,
    PORT: String(port),
  });
  t.after(() => stopChild(child));
  await waitForHealth(port, child);

  const response = await fetch(`http://127.0.0.1:${port}/v2/mcp`, {
    body: JSON.stringify({
      id: 1,
      jsonrpc: '2.0',
      method: 'tools/call',
      params: { name: 'firecrawl_research_search_papers', arguments: args },
    }),
    headers: {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      'x-api-key': 'fc-test',
    },
    method: 'POST',
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(response.status, 200);
  const message = parseSseJson(await response.text());
  assert.equal(message.error, undefined, JSON.stringify(message.error));
  assert.notEqual(message.result.isError, true, JSON.stringify(message.result));
  const request = api.requests.find(
    (entry) =>
      entry.method === 'GET' &&
      entry.url.startsWith('/v2/search/research/papers')
  );
  return {
    text: message.result.content.map((part) => part.text).join('\n'),
    url: new URL(request.url, 'http://127.0.0.1'),
  };
}

test('a paper search prints authors and dates, and sends sort', async (t) => {
  const { text, url } = await searchPapers(t, {
    query: 'transformer attention',
    sort: 'date_desc',
  });

  assert.match(text, /Authors: Ashish Vaswani; Noam Shazeer/);
  assert.match(text, /Dates: created 2017-06-12; updated 2017-06-12/);
  assert.match(text, /Author 15; et al\.\nDates:/);
  assert.match(text, /Author 15; \+1 more\nDates:/);
  assert.doesNotMatch(text, /Author 16/);
  assert.equal(url.searchParams.get('sort'), 'date_desc');
  assert.equal(url.searchParams.get('query'), 'transformer attention');
});

async function callResearchTool(t, apiOptions, name, args, env = {}) {
  const api = await startFakeExchangeApi(apiOptions);
  t.after(() => api.close());
  const port = await getFreePort();
  const child = spawnServer({
    HTTP_STREAMABLE_SERVER: 'true',
    FASTMCP_ENDPOINT: '/v2/mcp',
    HOST: '127.0.0.1',
    FIRECRAWL_API_KEY: 'fc-test',
    FIRECRAWL_API_URL: api.url,
    FIRECRAWL_RESEARCH_PUBLISHER_SAFE: '',
    PORT: String(port),
    ...env,
  });
  t.after(() => stopChild(child));
  await waitForHealth(port, child);

  const response = await fetch(`http://127.0.0.1:${port}/v2/mcp`, {
    body: JSON.stringify({
      id: 1,
      jsonrpc: '2.0',
      method: 'tools/call',
      params: { name, arguments: args },
    }),
    headers: {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      'x-api-key': 'fc-test',
    },
    method: 'POST',
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(response.status, 200);
  const message = parseSseJson(await response.text());
  assert.equal(message.error, undefined, JSON.stringify(message.error));
  assert.notEqual(message.result.isError, true, JSON.stringify(message.result));
  const request = api.requests.find(
    (entry) =>
      entry.method === 'GET' &&
      entry.url.startsWith('/v2/search/research/papers')
  );
  return {
    text: message.result.content.map((part) => part.text).join('\n'),
    structured: message.result.structuredContent,
    url: new URL(request.url, 'http://127.0.0.1'),
  };
}

test('search_papers renders fullTextLicensed flag clearly when present and omits when absent', async (t) => {
  const { text, structured } = await callResearchTool(
    t,
    {
      papers: {
        results: [
          { ...PAPER, primaryId: 'pmcid:PMC100', fullTextLicensed: true },
          { ...PAPER, primaryId: 'pmcid:PMC200', fullTextLicensed: false },
          { ...PAPER, primaryId: 'web:https://example.org/p3' },
        ],
      },
    },
    'firecrawl_research_search_papers',
    { query: 'crispr' }
  );

  const blocks = text.split('\n\n');
  assert.equal(blocks.length, 3);
  assert.match(blocks[0], /^## \[pmcid:PMC100\]/);
  assert.match(blocks[0], /\nFull text: licensed\n/);
  assert.match(blocks[1], /^## \[pmcid:PMC200\]/);
  assert.match(blocks[1], /\nFull text: not licensed \(abstract only\)\n/);
  assert.match(blocks[2], /^## \[web:https:\/\/example\.org\/p3\]/);
  assert.doesNotMatch(blocks[2], /Full text:/);
  assert.equal(structured.results[0].fullTextLicensed, true);
  assert.equal(structured.results[1].fullTextLicensed, false);
  assert.equal(structured.results[2].fullTextLicensed, undefined);
});

test('read_paper surfaces not_licensed and not_indexed plainly without retry loop', async (t) => {
  const notLicensed = await callResearchTool(
    t,
    {
      paperRead: {
        success: true,
        paper: {
          paperId: '101',
          title: 'Paywalled Study',
          abstract: 'Short served abstract...',
          createdDate: '2025-02-01',
        },
        paperId: '101',
        query: 'methods',
        passages: [],
        fullText: 'not_licensed',
        textOffset: 0,
      },
    },
    'firecrawl_research_read_paper',
    { paperId: 'pmcid:PMC123456', question: 'What methods were used?' }
  );
  assert.match(notLicensed.text, /not licensed for commercial serving/i);
  assert.match(notLicensed.text, /Do not retry firecrawl_research_read_paper/);
  assert.match(notLicensed.text, /Title: Paywalled Study/);
  assert.equal(notLicensed.structured.fullText, 'not_licensed');
  assert.deepEqual(notLicensed.structured.passages, []);
  assert.equal(notLicensed.structured.paper.title, 'Paywalled Study');

  const notIndexed = await callResearchTool(
    t,
    {
      paperRead: {
        success: true,
        paper: {
          paperId: '102',
          title: 'Unindexed Preprint',
          abstract: 'Preprint abstract.',
        },
        paperId: '102',
        query: 'results',
        passages: [],
        fullText: 'not_indexed',
        textOffset: 0,
      },
    },
    'firecrawl_research_read_paper',
    { paperId: 'pmid:99999', question: 'What were the results?' }
  );
  assert.match(notIndexed.text, /not indexed yet/i);
  assert.equal(notIndexed.structured.fullText, 'not_indexed');
});

test('read_paper keeps reading-order text opt-in and supports includeText + offset pagination', async (t) => {
  const fullBody = 'Table 1: Concentration values 42.5 uM across cohorts.';
  const paperRead = (url) => {
    const offset = Number(url.searchParams.get('offset') ?? '0');
    return {
      success: true,
      paper: {
        paperId: '103',
        title: 'Open Access Study',
        abstract: 'Full open access abstract.',
      },
      paperId: '103',
      query: 'table 1',
      passages: [{ text: 'Matched passage snippet.', score: 0.95 }],
      fullText: 'indexed',
      text: offset === 0 ? fullBody : 'Page 2 discussion text.',
      textOffset: offset,
      ...(offset === 0 ? { textNextOffset: 12 } : {}),
      textSource: 'pmc',
      textVersion: 'PMC12345.1',
    };
  };

  // Default call: compact passages only, no 20K-100K text blob, brief hint that includeText is available.
  const defaultRes = await callResearchTool(
    t,
    { paperRead },
    'firecrawl_research_read_paper',
    { paperId: 'pmcid:PMC12345', question: 'table 1' }
  );
  assert.match(defaultRes.text, /Matched passage snippet\./);
  assert.doesNotMatch(defaultRes.text, /42\.5 uM/);
  assert.match(defaultRes.text, /pass includeText: true/);
  assert.equal(defaultRes.structured.fullText, 'indexed');
  assert.equal(defaultRes.structured.textSource, 'pmc');
  assert.equal(defaultRes.structured.textVersion, 'PMC12345.1');
  assert.equal(defaultRes.structured.paper, undefined);
  assert.equal(defaultRes.structured.text, undefined);
  assert.equal(defaultRes.url.searchParams.get('offset'), null);

  // Opt-in includeText=true: returns full reading-order text and next offset hint.
  const withText = await callResearchTool(
    t,
    { paperRead },
    'firecrawl_research_read_paper',
    { paperId: 'pmcid:PMC12345', question: 'table 1', includeText: true }
  );
  assert.match(withText.text, /Matched passage snippet\./);
  assert.match(withText.text, /## Full text \(offset 0, source pmc, version PMC12345\.1\)/);
  assert.match(withText.text, /42\.5 uM/);
  assert.match(withText.text, /offset: 12/);
  assert.equal(withText.structured.text, fullBody);
  assert.equal(withText.structured.textOffset, 0);
  assert.equal(withText.structured.textNextOffset, 12);

  // Pagination via offset=12 implies includeText and sends offset query param.
  const page2 = await callResearchTool(
    t,
    { paperRead },
    'firecrawl_research_read_paper',
    { paperId: 'pmcid:PMC12345', question: 'table 1', offset: 12 }
  );
  assert.equal(page2.url.searchParams.get('offset'), '12');
  assert.doesNotMatch(page2.text, /Matched passage snippet\./);
  assert.match(page2.text, /Page 2 discussion text\./);
  assert.equal(page2.structured.text, 'Page 2 discussion text.');
  assert.equal(page2.structured.textOffset, 12);
  assert.equal(page2.structured.textNextOffset, undefined);

  // Legacy backend response without fullText still returns the fallback text.
  const legacy = await callResearchTool(
    t,
    { paperRead: { passages: [] } },
    'firecrawl_research_read_paper',
    { paperId: 'pmid:12345', question: 'methods' }
  );
  assert.equal(legacy.text, '(no full-text passages available for this paper)');
  assert.deepEqual(legacy.structured, { passages: [] });
});

const LOCKED_PAPER_RESPONSE = {
  fullText: 'not_licensed',
  paper: {
    paperId: '1752231982595791087',
    title: 'Genome-wide target specificities of CRISPR RNA-guided programmable deaminases.',
    authors: 'Daesik Kim, Kayeong Lim, Sang-Tae Kim',
    abstract: 'Cas9-linked deaminases enable targeted single-nucleotide mutations.',
    createdDate: '2017-05-01',
    ids: { doi: ['10.1038/nbt.3852'] },
  },
  passages: [],
};

const INDEXED_PMC_RESPONSE = {
  fullText: 'indexed',
  textSource: 'pmc',
  textVersion: 'PMC8371605.2',
  paper: {
    paperId: '123456',
    title: 'Highly accurate protein structure prediction with AlphaFold',
    authors: 'John Jumper, Richard Evans, Alexander Pritzel',
    createdDate: '2021-07-15',
    ids: { doi: ['10.1038/s41586-021-03819-2'] },
  },
  passages: [{ text: 'AlphaFold structures had a median backbone accuracy of 0.96 A.', score: 0.9 }],
};

test('read_paper keeps existing default output when publisher-safe flag is off', async (t) => {
  const locked = await callResearchTool(
    t,
    { paperRead: LOCKED_PAPER_RESPONSE },
    'firecrawl_research_read_paper',
    { paperId: 'doi:10.1038/nbt.3852', question: 'What is the main finding?' }
  );
  assert.match(locked.text, /not licensed for commercial serving/i);
  assert.equal(locked.structured.fullText, 'not_licensed');
  assert.deepEqual(locked.structured.passages, []);
  assert.equal(locked.structured.status, undefined);
  assert.equal(locked.structured.access, undefined);

  const indexed = await callResearchTool(
    t,
    { paperRead: INDEXED_PMC_RESPONSE },
    'firecrawl_research_read_paper',
    { paperId: 'doi:10.1038/s41586-021-03819-2', question: 'How accurate is AlphaFold?' }
  );
  assert.equal(
    indexed.text,
    'AlphaFold structures had a median backbone accuracy of 0.96 A.'
  );
  assert.equal(indexed.structured.status, undefined);
  assert.equal(indexed.structured.citation, undefined);
  assert.equal(indexed.structured.provenance, undefined);
});

test('read_paper returns citation, provenance, and cite instruction when flag is on', async (t) => {
  const { text, structured } = await callResearchTool(
    t,
    { paperRead: INDEXED_PMC_RESPONSE },
    'firecrawl_research_read_paper',
    { paperId: 'doi:10.1038/s41586-021-03819-2', question: 'How accurate is AlphaFold?' },
    { FIRECRAWL_RESEARCH_PUBLISHER_SAFE: 'true' }
  );

  assert.equal(structured.status, 'ok');
  assert.equal(structured.citation.doi, '10.1038/s41586-021-03819-2');
  assert.equal(structured.provenance.textSource, 'pmc');
  assert.equal(structured.provenance.bodySource, 'PubMed Central (open-access copy)');
  assert.equal(structured.provenance.crawledFromPublisherSite, false);
  assert.match(structured.citeInstruction, /Attribution required/);
  assert.match(text, /Citation: Jumper et al\./);
  assert.match(text, /PubMed Central \(open-access copy\)/);
  assert.match(text, /0\.96 A/);
});

test('read_paper returns structured locked state for not_licensed when flag is on', async (t) => {
  const { text, structured } = await callResearchTool(
    t,
    { paperRead: LOCKED_PAPER_RESPONSE },
    'firecrawl_research_read_paper',
    { paperId: 'doi:10.1038/nbt.3852', question: 'What is the main finding?' },
    { FIRECRAWL_RESEARCH_PUBLISHER_SAFE: '1' }
  );

  assert.equal(structured.status, 'locked');
  assert.equal(structured.reason, 'not_licensed');
  assert.deepEqual(structured.passages, []);
  assert.equal(structured.citation.doi, '10.1038/nbt.3852');
  assert.equal(structured.access.requiresLicense, true);
  assert.match(structured.access.pricingSlot, /Publisher-set/);
  assert.equal(structured.provenance.crawledFromPublisherSite, false);
  assert.match(text, /Status: LOCKED \(not_licensed\)/);
  assert.match(text, /Abstract \(public metadata only\)/);
});

test('read_paper does not mislabel not_indexed or zero-passage indexed papers as locked when flag is on', async (t) => {
  const notIndexed = await callResearchTool(
    t,
    {
      paperRead: {
        fullText: 'not_indexed',
        paper: {
          paperId: '202',
          title: 'Unindexed Preprint',
          authors: 'Ada Lovelace',
          abstract: 'Preprint abstract.',
          createdDate: '2025-03-01',
          ids: { doi: ['10.1101/2025.03.01.000001'] },
        },
        passages: [],
      },
    },
    'firecrawl_research_read_paper',
    { paperId: 'doi:10.1101/2025.03.01.000001', question: 'What are the methods?' },
    { FIRECRAWL_RESEARCH_PUBLISHER_SAFE: '1' }
  );

  assert.equal(notIndexed.structured.status, 'unavailable');
  assert.equal(notIndexed.structured.reason, 'not_indexed');
  assert.equal(notIndexed.structured.access, undefined);
  assert.equal(notIndexed.structured.provenance.fullTextStatus, 'not_indexed');
  assert.match(notIndexed.structured.provenance.bodySource, /not indexed/i);
  assert.match(notIndexed.text, /Status: UNAVAILABLE \(not_indexed\)/);
  assert.doesNotMatch(notIndexed.text, /publisher licence/i);

  const longAbstract = 'A'.repeat(1200);
  const cappedLocked = await callResearchTool(
    t,
    {
      paperRead: {
        ...LOCKED_PAPER_RESPONSE,
        paper: { ...LOCKED_PAPER_RESPONSE.paper, abstract: longAbstract },
      },
    },
    'firecrawl_research_read_paper',
    { paperId: 'doi:10.1038/nbt.3852', question: 'What is the main finding?' },
    { FIRECRAWL_RESEARCH_PUBLISHER_SAFE: '1' }
  );
  assert.equal(cappedLocked.structured.abstract.length, 600);
  assert.doesNotMatch(cappedLocked.text, /A{601}/);

  const cappedUnavailable = await callResearchTool(
    t,
    {
      paperRead: {
        fullText: 'not_indexed',
        paper: { ...LOCKED_PAPER_RESPONSE.paper, abstract: longAbstract },
        passages: [],
      },
    },
    'firecrawl_research_read_paper',
    { paperId: 'doi:10.1038/nbt.3852', question: 'What is the main finding?' },
    { FIRECRAWL_RESEARCH_PUBLISHER_SAFE: '1' }
  );
  assert.equal(cappedUnavailable.structured.abstract.length, 600);
  assert.doesNotMatch(cappedUnavailable.text, /A{601}/);
  assert.match(cappedUnavailable.structured.citeInstruction, /not indexed yet/i);

  const legacyUnavailable = await callResearchTool(
    t,
    {
      paperRead: {
        paper: { ...LOCKED_PAPER_RESPONSE.paper },
        passages: [],
      },
    },
    'firecrawl_research_read_paper',
    { paperId: 'doi:10.1038/nbt.3852', question: 'What is the main finding?' },
    { FIRECRAWL_RESEARCH_PUBLISHER_SAFE: '1' }
  );
  assert.equal(legacyUnavailable.structured.status, 'unavailable');
  assert.equal(legacyUnavailable.structured.reason, 'unavailable');
  assert.match(legacyUnavailable.structured.citeInstruction, /Full text is unavailable for this paper/i);
  assert.doesNotMatch(legacyUnavailable.structured.citeInstruction, /not indexed yet/i);

  const zeroPassages = await callResearchTool(
    t,
    {
      paperRead: {
        ...INDEXED_PMC_RESPONSE,
        passages: [],
      },
    },
    'firecrawl_research_read_paper',
    { paperId: 'doi:10.1038/s41586-021-03819-2', question: 'Unrelated question?' },
    { FIRECRAWL_RESEARCH_PUBLISHER_SAFE: '1' }
  );

  assert.equal(zeroPassages.structured.status, 'ok');
  assert.equal(zeroPassages.structured.access, undefined);
  assert.deepEqual(zeroPassages.structured.passages, []);
  assert.equal(zeroPassages.structured.provenance.bodySource, 'PubMed Central (open-access copy)');
  assert.match(zeroPassages.text, /no matching full-text passages/i);
  assert.doesNotMatch(zeroPassages.text, /LOCKED|publisher licence/i);
});

test('read_paper supports includeText and offset pagination when publisher-safe flag is on', async (t) => {
  const fullBody = 'Table 1: Backbone accuracy 0.96 A across test set.';
  const paperRead = (url) => {
    const offset = Number(url.searchParams.get('offset') ?? '0');
    return {
      ...INDEXED_PMC_RESPONSE,
      text: offset === 0 ? fullBody : 'Page 2 methods section.',
      textOffset: offset,
      ...(offset === 0 ? { textNextOffset: 10 } : {}),
    };
  };

  const withText = await callResearchTool(
    t,
    { paperRead },
    'firecrawl_research_read_paper',
    { paperId: 'doi:10.1038/s41586-021-03819-2', question: 'Table 1', includeText: true },
    { FIRECRAWL_RESEARCH_PUBLISHER_SAFE: '1' }
  );

  assert.equal(withText.structured.status, 'ok');
  assert.equal(withText.structured.citation.doi, '10.1038/s41586-021-03819-2');
  assert.equal(withText.structured.text, fullBody);
  assert.equal(withText.structured.textOffset, 0);
  assert.equal(withText.structured.textNextOffset, 10);
  assert.match(withText.text, /Citation: Jumper et al\./);
  assert.match(withText.text, /## Full text \(offset 0, source pmc, version PMC8371605\.2\)/);
  assert.match(withText.text, /offset: 10/);

  const page2 = await callResearchTool(
    t,
    { paperRead },
    'firecrawl_research_read_paper',
    { paperId: 'doi:10.1038/s41586-021-03819-2', question: 'Table 1', offset: 10 },
    { FIRECRAWL_RESEARCH_PUBLISHER_SAFE: '1' }
  );

  assert.equal(page2.url.searchParams.get('offset'), '10');
  assert.equal(page2.structured.status, 'ok');
  assert.equal(page2.structured.text, 'Page 2 methods section.');
  assert.equal(page2.structured.textOffset, 10);
  assert.equal(page2.structured.textNextOffset, undefined);
  assert.doesNotMatch(page2.text, /median backbone accuracy/);
  assert.match(page2.text, /Page 2 methods section\./);
});

test('read_paper hides publisher-safe output schema fields when flag is off', async (t) => {
  const api = await startFakeExchangeApi({});
  t.after(() => api.close());
  const port = await getFreePort();
  const child = spawnServer({
    HTTP_STREAMABLE_SERVER: 'true',
    FASTMCP_ENDPOINT: '/v2/mcp',
    HOST: '127.0.0.1',
    FIRECRAWL_API_KEY: 'fc-test',
    FIRECRAWL_API_URL: api.url,
    FIRECRAWL_RESEARCH_PUBLISHER_SAFE: '',
    PORT: String(port),
  });
  t.after(() => stopChild(child));
  await waitForHealth(port, child);

  const response = await fetch(`http://127.0.0.1:${port}/v2/mcp`, {
    body: JSON.stringify({ id: 1, jsonrpc: '2.0', method: 'tools/list', params: {} }),
    headers: {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      'x-api-key': 'fc-test',
    },
    method: 'POST',
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(response.status, 200);
  const message = parseSseJson(await response.text());
  const readPaper = message.result.tools.find((tool) => tool.name === 'firecrawl_research_read_paper');
  assert.ok(readPaper?.outputSchema?.properties, 'firecrawl_research_read_paper should expose outputSchema.properties');
  const props = readPaper.outputSchema.properties;
  assert.ok(props.passages);
  assert.equal(props.access, undefined);
  assert.equal(props.citation, undefined);
  assert.equal(props.provenance, undefined);
  assert.equal(props.citeInstruction, undefined);
  assert.equal(props.status, undefined);
});
