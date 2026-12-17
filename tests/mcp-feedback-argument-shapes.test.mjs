// The rating tools take the argument shapes ChatGPT sends, and each call they
// still refuse says what to send instead. The arguments below are the ones
// ChatGPT sent; `objective` is listed by the hosted layer for
// firecrawl_search_feedback, so it is left out of that tool's schema check.
// firecrawl_feedback rates searches too: where it is served,
// firecrawl_search_feedback is not listed and still answers by name.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/server/validators/ajv';
import { startStdio } from './helpers/exchange-mcp.mjs';

const SEARCH_ID = '01a2459a-b54b-740d-b8b8-b8e7fdb1c808';
const MISSING_JOB_ID = '01a245d8-0000-740c-80cb-ad2a6e5b82a9';
const SIGNALS = ['issues', 'note', 'valuableSources', 'missingContent', 'querySuggestions', 'url', 'pageNumbers'];

async function startFeedbackApi(t) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
    requests.push({ url: req.url, body });
    const send = (status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    const invalid = (message) =>
      send(400, { success: false, error: 'Invalid request body', feedbackErrorCode: 'INVALID_BODY', details: [{ path: [], message }] });
    const unsubstantiveGood = () =>
      body.rating === 'good' && !body.valuableResults?.length && !body.valuableSources?.length;
    if (req.method === 'POST' && /^\/v2\/search\/[^/]+\/feedback$/.test(req.url)) {
      if (unsubstantiveGood()) {
        return invalid("Feedback must be substantive. 'good' requires valuableSources or valuableResults; 'partial' requires valuableSources, valuableResults, or at least one missingContent entry; 'bad' requires at least one missingContent entry or querySuggestions.");
      }
      return send(200, { success: true, feedbackId: 'fb-search', creditsRefunded: 1 });
    }
    if (req.method === 'POST' && req.url === '/v2/feedback') {
      if (body.endpoint !== 'alexandria') {
        if (body.jobId === MISSING_JOB_ID) {
          return send(404, { success: false, error: `${body.endpoint} job not found for this team`, feedbackErrorCode: 'JOB_NOT_FOUND' });
        }
        if ([...SIGNALS, 'valuableResults'].every((field) => body[field] === undefined)) {
          return invalid('Feedback must include at least one substantive signal: issues, note, sources, valuableResults, missingContent, querySuggestions, url, or pageNumbers.');
        }
        if (body.endpoint === 'search' && unsubstantiveGood()) {
          return invalid("Search feedback must be substantive. 'good' requires valuableSources or valuableResults; 'partial' requires valuableSources, valuableResults, or missingContent; 'bad' requires missingContent or querySuggestions.");
        }
      }
      return send(200, { success: true, feedbackId: 'fb-1', creditsRefunded: 1 });
    }
    send(404, { success: false, error: `Unhandled ${req.method} ${req.url}` });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

async function start(t, env = {}) {
  const api = await startFeedbackApi(t);
  const { client } = await startStdio(t, {
    CLOUD_SERVICE: '', HTTP_STREAMABLE_SERVER: '', SSE_LOCAL: '',
    FIRECRAWL_API_KEY: 'fc-test', FIRECRAWL_OAUTH_TOKEN: '', FIRECRAWL_API_URL: api.url,
    ...env,
  });
  const { tools } = await client.request('tools/list');
  const validator = new AjvJsonSchemaValidator();
  const validate = (name, args) => validator.getValidator(tools.find((tool) => tool.name === name).inputSchema)(args);
  const call = (name, args) => client.request('tools/call', { name, arguments: args });
  // A call the server's schema refuses comes back as a JSON-RPC error.
  const refusal = (name, args) =>
    call(name, args).then(
      (result) => assert.fail(`expected a refusal: ${JSON.stringify(result)}`),
      (error) => error.rpcError.message
    );
  return { api, tools, validate, call, refusal };
}

/** A server without firecrawl_feedback, where firecrawl_search_feedback is the listed feedback tool. */
const SEARCH_FEEDBACK_ONLY = { FIRECRAWL_NO_ENDPOINT_FEEDBACK: '1' };

test('firecrawl_search_feedback answers an empty or cut-off searchId and a good rating with no results', async (t) => {
  const { api, validate, call, refusal } = await start(t, SEARCH_FEEDBACK_ONLY);
  const objective = 'Find latest Terraform AWS provider release and authoritative major-version upgrade changes.';

  for (const args of [
    { rating: 'good', searchId: '', objective },
    { rating: 'good', searchId: '', objective, valuableResults: [{ reason: 'Official Tailwind Vite installation page', source: 'web', position: 1 }] },
  ]) {
    const { objective: _objective, ...listed } = args;
    assert.equal(validate('firecrawl_search_feedback', listed).valid, true, JSON.stringify(listed));
    const result = await call('firecrawl_search_feedback', args);
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.equal(result.structuredContent.success, false);
    assert.match(result.structuredContent.error, /No search was rated, because searchId is empty\. `searchId` is the top-level `id` of a `firecrawl_search` result\./);
  }
  assert.equal(api.requests.length, 0);

  const cut = { rating: 'partial', searchId: '01a24608-aad4-7099-a9c3-dc3f3d7bb1', missingContent: [{ topic: 'Direct official product announcement pages' }] };
  assert.equal(validate('firecrawl_search_feedback', cut).valid, true);
  assert.match(await refusal('firecrawl_search_feedback', { ...cut, objective }), /searchId must be the full 36-character id of a firecrawl_search result, copied exactly/);
  assert.equal(api.requests.length, 0);

  // A padded ID would reach the API's path with its whitespace, so it is refused like any other malformed ID.
  assert.match(
    await refusal('firecrawl_search_feedback', { rating: 'good', searchId: ` ${SEARCH_ID} `, valuableResults: [{ source: 'web', position: 1 }] }),
    /searchId must be the full 36-character id of a firecrawl_search result, copied exactly/
  );
  assert.equal(api.requests.length, 0);

  const unsupported = await call('firecrawl_search_feedback', { rating: 'good', searchId: SEARCH_ID, objective, valuableResults: [] });
  assert.equal(unsupported.structuredContent.success, false);
  assert.match(unsupported.structuredContent.error, /^Invalid request body: Feedback must be substantive\./);
  assert.match(unsupported.structuredContent.error, /This call rated the search good with no valuableResults: list the \{source, position\} of each result that helped, or rate it partial with missingContent\.$/);

  const accepted = await call('firecrawl_search_feedback', { rating: 'good', searchId: SEARCH_ID, valuableResults: [{ source: 'web', position: 1 }] });
  assert.equal(accepted.structuredContent.success, true);
  assert.equal(api.requests.at(-1).url, `/v2/search/${SEARCH_ID}/feedback`);
});

test('without firecrawl_feedback, firecrawl_search_feedback is listed with its own description', async (t) => {
  const { tools } = await start(t, SEARCH_FEEDBACK_ONLY);
  const names = tools.map((tool) => tool.name);
  assert.ok(names.includes('firecrawl_search_feedback'));
  assert.equal(names.includes('firecrawl_feedback'), false);
  const { description } = tools.find((tool) => tool.name === 'firecrawl_search_feedback');
  assert.match(description, /good.*valuable source.*partial.*missingContent.*bad.*missingContent.*query suggestion/is);
  assert.match(description, /50.*valuableSources.*20.*missingContent.*feedback age window.*idempotent.*daily-cap/is);
  assert.match(description, /eligible first feedback.*can refund 1 credit.*daily cap.*response reports whether a refund was applied/is);
  assert.doesNotMatch(description, /costs?\s+2\s+credits?/i);
});

test('firecrawl_search_feedback is not listed beside firecrawl_feedback and still answers a cached call', async (t) => {
  const { api, tools, call } = await start(t);
  assert.equal(tools.some((tool) => tool.name === 'firecrawl_search_feedback'), false);
  assert.ok(tools.some((tool) => tool.name === 'firecrawl_feedback'));

  const empty = await call('firecrawl_search_feedback', { rating: 'good', searchId: '' });
  assert.equal(empty.structuredContent.success, false);
  assert.match(empty.structuredContent.error, /^No search was rated, because searchId is empty\. `searchId` is the top-level `id` of a `firecrawl_search` result\. To rate a scrape, map or parse job, call `firecrawl_feedback` with that job's ID\.$/);
  assert.equal(api.requests.length, 0);

  const unsupported = await call('firecrawl_search_feedback', { rating: 'good', searchId: SEARCH_ID, valuableResults: [] });
  assert.equal(unsupported.structuredContent.success, false);
  assert.match(unsupported.structuredContent.error, /This call rated the search good with no valuableResults: list the \{source, position\} of each result that helped, or rate it partial with missingContent\.$/);

  const args = { rating: 'partial', searchId: SEARCH_ID, valuableResults: [{ source: 'news', position: 2 }], missingContent: [{ topic: 'prices' }] };
  const accepted = await call('firecrawl_search_feedback', args);
  assert.deepEqual(accepted.structuredContent, { success: true, feedbackId: 'fb-search', creditsRefunded: 1 });
  assert.equal(api.requests.at(-1).url, `/v2/search/${SEARCH_ID}/feedback`);
  assert.deepEqual(
    { rating: api.requests.at(-1).body.rating, valuableResults: api.requests.at(-1).body.valuableResults, missingContent: api.requests.at(-1).body.missingContent },
    { rating: 'partial', valuableResults: args.valuableResults, missingContent: args.missingContent }
  );
});

test('firecrawl_feedback rates a search with the results that helped', async (t) => {
  const { api, validate, call } = await start(t);
  const args = {
    endpoint: 'search',
    jobId: SEARCH_ID,
    rating: 'good',
    valuableResults: [{ source: 'web', position: 1, reason: 'official changelog' }, { source: 'news', position: 1 }],
    missingContent: [{ topic: 'migration guide' }],
  };
  assert.equal(validate('firecrawl_feedback', args).valid, true);
  const accepted = await call('firecrawl_feedback', args);
  assert.deepEqual(accepted.structuredContent, { success: true, feedbackId: 'fb-1', creditsRefunded: 1 });
  const { url, body } = api.requests.at(-1);
  assert.equal(url, '/v2/feedback');
  assert.deepEqual(
    { endpoint: body.endpoint, jobId: body.jobId, rating: body.rating, valuableResults: body.valuableResults, missingContent: body.missingContent },
    { endpoint: 'search', jobId: SEARCH_ID, rating: 'good', valuableResults: args.valuableResults, missingContent: args.missingContent }
  );

  // A good search rating that names no result is refused by the API; the answer says what to send.
  const unsupported = await call('firecrawl_feedback', { endpoint: 'search', jobId: SEARCH_ID, rating: 'good', note: 'helpful' });
  assert.equal(unsupported.structuredContent.success, false);
  assert.match(unsupported.structuredContent.error, /^Invalid request body: Search feedback must be substantive\./);
  assert.match(unsupported.structuredContent.error, /This call rated the search good with no valuableResults: list the \{source, position\} of each result that helped, or rate it partial with missingContent\.$/);

  // A search rating with an empty or missing ID is answered, not refused, as
  // firecrawl_search_feedback answers an empty searchId; nothing is sent.
  const sent = api.requests.length;
  for (const empty of [{ jobId: '' }, { jobId: '  ' }, {}]) {
    const rating = { endpoint: 'search', rating: 'good', valuableResults: [{ source: 'web', position: 1 }], ...empty };
    assert.equal(validate('firecrawl_feedback', rating).valid, true, JSON.stringify(rating));
    const answered = await call('firecrawl_feedback', rating);
    assert.notEqual(answered.isError, true, JSON.stringify(answered));
    assert.deepEqual(answered.structuredContent, {
      success: false,
      error: 'No search was rated, because jobId is empty. `jobId` is the top-level `id` of a `firecrawl_search` result.',
      retryable: false,
    });
  }
  assert.equal(api.requests.length, sent);

  // The same hint never reaches a job rating.
  const scrape = await call('firecrawl_feedback', { endpoint: 'scrape', jobId: SEARCH_ID, rating: 'good' });
  assert.doesNotMatch(scrape.structuredContent.error, /valuableResults:/);
});

test('firecrawl_feedback says where a missing job ID comes from and what a job rating needs', async (t) => {
  const { api, validate, call, refusal } = await start(t);
  const objective = 'Enumerate every Stripe blog post published during the six months ending December 5, 2026.';

  for (const args of [
    { url: 'https://stripe.com/blog/page/1', jobId: '', rating: 'good', endpoint: 'scrape', objective, rationale: 'The official archive page provided dated titles and URLs for the latest posts.' },
    { url: 'https://stripe.com/blog/page/2', rating: 'good', endpoint: 'scrape', objective, rationale: 'The official archive page provided the remaining in-range titles.' },
  ]) {
    assert.equal(validate('firecrawl_feedback', args).valid, true, JSON.stringify(args));
    assert.match(await refusal('firecrawl_feedback', args), /jobId: jobId is required for scrape feedback: send the metadata\.scrapeId of that firecrawl_scrape result\. /);
  }
  assert.equal(api.requests.length, 0);

  const noSignal = await call('firecrawl_feedback', { jobId: '01a245e5-7327-7107-94a9-41f1574d6f5a', rating: 'good', endpoint: 'map', objective: 'Inventory all Supabase pricing, documentation, and changelog URLs.' });
  assert.equal(noSignal.structuredContent.success, false);
  assert.match(noSignal.structuredContent.error, /^Invalid request body: Feedback must include at least one substantive signal/);
  assert.match(noSignal.structuredContent.error, /Add a note saying what the job got right or wrong, or issues, valuableSources, missingContent, querySuggestions, url or pageNumbers\.$/);

  const missing = await call('firecrawl_feedback', { jobId: MISSING_JOB_ID, rating: 'good', endpoint: 'scrape', note: 'Read the page.' });
  assert.equal(missing.structuredContent.success, false);
  assert.equal(missing.structuredContent.error, 'scrape job not found for this team jobId must be the metadata.scrapeId of that firecrawl_scrape result.');

  // The API takes no crawl feedback; the listed endpoints say which jobs can be rated.
  const crawl = { jobId: '01a245d8-60c7-740c-80cb-ad2a6e5b82a9', rating: 'good', endpoint: 'crawl', objective, rationale: 'The crawl identified the Concepts section.' };
  assert.equal(validate('firecrawl_feedback', crawl).valid, false);
});

test('firecrawl_feedback names a missing requestedWebsite and sends provider issues as providerFeedback', async (t) => {
  const { api, validate, call, refusal } = await start(t);
  const objective = 'Find Miami businesses that are plausible prospects for a website redesign.';
  const rationale = 'Local business records supplied names, addresses, website fields and review counts.';

  const noWebsite = { rating: 'good', endpoint: 'alexandria', objective, rationale, callRatings: [{ ref: 'auzV7U_m_Mu', rating: 'good' }] };
  assert.match(await refusal('firecrawl_feedback', noWebsite), /requestedWebsite is required for Alexandria feedback: \{url: the website the data was needed from, requestedFunctionality: what was needed from it\}/);
  const noRationale = { rating: 'good', endpoint: 'alexandria', objective, requestedWebsite: { url: 'https://example.com', requestedFunctionality: 'Local businesses' } };
  assert.match(await refusal('firecrawl_feedback', noRationale), /rationale is required for Alexandria feedback: why you gave this rating, from what the calls returned/);
  assert.equal(api.requests.length, 0);

  const why = 'City-filtered search missed Amsterdam city postings and returned no Lisbon postings.';
  const coverage = {
    rating: 'partial',
    endpoint: 'alexandria',
    objective: 'Compare current senior frontend developer compensation across London, Amsterdam and Lisbon.',
    rationale: 'The posting search returned one London job without disclosed pay and no Lisbon postings.',
    requestedWebsite: { url: 'https://hirebase.com', requestedFunctionality: 'Find recent senior frontend job advertisements with advertised compensation.' },
    capabilityFeedback: [
      { why, name: 'jobs/search', issue: 'insufficient_coverage', provider: 'hirebase' },
      { why: 'The search timed out.', name: 'jobs/search', issue: 'provider_unavailable', provider: 'hirebase' },
      { why: 'Salary filters are missing.', name: 'jobs/search', issue: 'missing_capability', provider: 'hirebase' },
    ],
  };
  assert.equal(validate('firecrawl_feedback', coverage).valid, true);
  const result = await call('firecrawl_feedback', coverage);
  assert.notEqual(result.isError, true, JSON.stringify(result));
  assert.equal(result.structuredContent.success, true);
  const body = api.requests.at(-1).body;
  assert.deepEqual(body.providerFeedback, [
    { name: 'hirebase', issue: 'insufficient_coverage', why: `jobs/search: ${why}` },
    { name: 'hirebase', issue: 'provider_unavailable', why: 'jobs/search: The search timed out.' },
  ]);
  assert.deepEqual(body.capabilityFeedback, [{ why: 'Salary filters are missing.', name: 'jobs/search', issue: 'missing_capability', provider: 'hirebase' }]);

  // Moved entries count toward providerFeedback's limit of 20.
  const sent = api.requests.length;
  const full = {
    ...coverage,
    providerFeedback: Array.from({ length: 20 }, (_, i) => ({ name: `provider-${i}`, issue: 'missing_provider', why: 'Not in the catalogue.' })),
    capabilityFeedback: [coverage.capabilityFeedback[0]],
  };
  assert.match(await refusal('firecrawl_feedback', full), /providerFeedback takes at most 20 entries, counting capabilityFeedback entries with a provider issue/);
  assert.equal(api.requests.length, sent);
});

test('each refusal of a rating names the field to add or drop, and a corrected retry is accepted', async (t) => {
  const { api, tools, call, refusal } = await start(t);
  const requestedWebsite = { url: 'https://sam.gov', requestedFunctionality: 'Open federal IT contract notices' };
  const rationale = 'The contract search returned current notices with deadlines.';
  const validCall = /A valid call: \{"endpoint": "alexandria", "rating": "partial", "requestedWebsite": \{"url": "<website the data was needed from>", "requestedFunctionality": "<what was needed from it>"\}, "objective": "<underlying goal>", "rationale": "<why, from what the calls returned>"\}/;

  // A session rating that carries job-feedback keys is told which ones to drop, and what it takes.
  const withJobKeys = { endpoint: 'alexandria', rating: 'good', requestedWebsite, rationale, jobId: SEARCH_ID, note: 'Good results.', issues: ['none'] };
  const extra = await refusal('firecrawl_feedback', withJobKeys);
  assert.match(extra, /endpoint "alexandria" does not take "jobId", "issues", "note": drop them \(put what the note said in rationale\)\. It takes rating, requestedWebsite, rationale, objective, providerFeedback, capabilityFeedback and callRatings\./);
  assert.match(extra, validCall);
  // A bare session rating is told both required fields, with one valid call after them.
  const bare = await refusal('firecrawl_feedback', { endpoint: 'alexandria', rating: 'good' });
  assert.match(bare, /requestedWebsite is required for Alexandria feedback.*rationale is required for Alexandria feedback.*A valid call: /s);
  assert.equal(bare.match(/A valid call: /g).length, 1);
  assert.equal(api.requests.length, 0);
  const { jobId: _jobId, note: _note, issues: _issues, ...corrected } = withJobKeys;
  const accepted = await call('firecrawl_feedback', corrected);
  assert.equal(accepted.structuredContent.success, true);

  // A job ID that is not one says where the ID comes from, and where a URL goes.
  assert.match(
    await refusal('firecrawl_feedback', { endpoint: 'scrape', jobId: 'https://stripe.com/blog', rating: 'good', note: 'Read the page.' }),
    /jobId: jobId is copied exactly from the result you rate: the metadata\.scrapeId of a firecrawl_scrape or firecrawl_parse result, or the top-level id of a firecrawl_search or firecrawl_map result\. A URL is not a job ID; send it in url/
  );
  // Enum refusals name the valid values.
  const enums = await refusal('firecrawl_feedback', { endpoint: 'firecrawl_scrape', jobId: SEARCH_ID, rating: 'excellent', note: 'x' });
  assert.match(enums, /endpoint: endpoint is the kind of result rated: "search", "scrape", "parse", "map", "jobs", or "alexandria" for an Alexandria session/);
  assert.match(enums, /rating: rating is "good", "partial" or "bad" \(one word\)/);
  assert.match(
    await refusal('firecrawl_feedback', { endpoint: 'scrape', jobId: SEARCH_ID, rating: 'bad', issues: ['Page was empty'] }),
    /Issue codes must use lowercase letters, numbers, underscores, or hyphens, such as "missing_content"; put sentences in note/
  );

  // The listed fields say the same before the first call.
  const props = tools.find((tool) => tool.name === 'firecrawl_feedback').inputSchema.properties;
  assert.match(props.jobId.description, /copied exactly.*Never empty and never a URL\. Omit it for alexandria\./s);
  assert.match(props.rating.description, /^Send it with at least one detail: requestedWebsite and rationale for alexandria/);
});

test('firecrawl_feedback supports endpoint "jobs" with opaque job_... IDs while keeping UUID validation for other endpoints', async (t) => {
  const { api, validate, call, refusal } = await start(t);

  for (const jobId of [
    'job_0123456789abcdef',
    'job_0123456789abcdef01234567',
    'job_0123456789abcdef0123456789abcdef',
  ]) {
    const args = {
      endpoint: 'jobs',
      jobId,
      rating: 'good',
      note: 'Parallel batch completed cleanly.',
    };
    assert.equal(validate('firecrawl_feedback', args).valid, true, jobId);
    const result = await call('firecrawl_feedback', args);
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.equal(result.structuredContent.success, true);
    const sent = api.requests.at(-1);
    assert.equal(sent.url, '/v2/feedback');
    assert.equal(sent.body.endpoint, 'jobs');
    assert.equal(sent.body.jobId, jobId);
    assert.equal(sent.body.rating, 'good');
    assert.equal(sent.body.note, 'Parallel batch completed cleanly.');
  }

  const beforeRefusals = api.requests.length;
  // Missing or empty jobId is refused for jobs.
  for (const args of [
    { endpoint: 'jobs', rating: 'good', note: 'Missing id' },
    { endpoint: 'jobs', jobId: '', rating: 'good', note: 'Empty id' },
  ]) {
    assert.match(
      await refusal('firecrawl_feedback', args),
      /jobId: jobId is required for jobs feedback: send the job\.id \(job_\.\.\.\)/
    );
  }

  // UUIDs and malformed job_... handles are refused for endpoint "jobs".
  for (const badJobId of [
    SEARCH_ID,
    'job_short',
    'job_0123456789abcdef0123456789abcdef0',
    'job_0123456789ABCDEF',
    'job_0123456789abcdeg',
    'https://example.com',
  ]) {
    assert.match(
      await refusal('firecrawl_feedback', { endpoint: 'jobs', jobId: badJobId, rating: 'bad', note: 'bad id' }),
      /jobId: jobId for jobs feedback must be the opaque job_... ID/,
      badJobId
    );
  }

  // Opaque job_... IDs remain refused on UUID-based endpoints.
  for (const endpoint of ['search', 'scrape', 'parse', 'map']) {
    assert.match(
      await refusal('firecrawl_feedback', {
        endpoint,
        jobId: 'job_0123456789abcdef01234567',
        rating: 'good',
        note: 'wrong endpoint',
      }),
      /jobId: jobId is copied exactly from the result you rate/,
      endpoint
    );
  }
  assert.equal(api.requests.length, beforeRefusals);
});

test('firecrawl_search_feedback says what a missingContent entry and a rating are', async (t) => {
  const { api, refusal } = await start(t, SEARCH_FEEDBACK_ONLY);
  const strings = await refusal('firecrawl_search_feedback', { searchId: SEARCH_ID, rating: 'partial', missingContent: ['pricing table'] });
  assert.match(strings, /missingContent\.0: each missingContent entry is an object \{"topic": "<what was missing>", "description": "<optional detail>"\}, not a string/);
  assert.match(
    await refusal('firecrawl_search_feedback', { searchId: SEARCH_ID, rating: 'partial', missingContent: Array.from({ length: 21 }, (_, i) => ({ topic: `topic ${i}` })) }),
    /missingContent takes at most 20 entries: keep the 20 most important topics/
  );
  assert.match(await refusal('firecrawl_search_feedback', { searchId: SEARCH_ID, rating: 4, missingContent: [{ topic: 'x' }] }), /rating is "good", "partial" or "bad" \(one word\)/);
  assert.equal(api.requests.length, 0);
});
