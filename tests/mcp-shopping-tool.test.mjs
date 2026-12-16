// shopping_search: registration, refusals, the one firecrawl-shopping call per
// input, the absent-provider and terms errors, and both response shapes of the
// provider against the listed output schema.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/server/validators/ajv';
import { createFirecrawlMcpServer } from '../dist/server.js';
import { getFreePort, startStdio } from './helpers/exchange-mcp.mjs';
import { CLAUDE_CODE_TEXT_CAP } from './helpers/description-budget.mjs';

const TOKEN = 'eyJzeW50aGV0aWMiOiJ0b2tlbiJ9';

// Synthetic answers in the shape products/search and products/offers return.
const SEARCH_ROW = {
  position: 1,
  title: 'Example Over-Ear Headphones',
  product_id: '1234567890',
  product_token: TOKEN,
  source: 'Example Store',
  multiple_sources: true,
  price: '$92.00',
  extracted_price: 92,
  old_price: '$120.00',
  extracted_old_price: 120,
  rating: 4.6,
  reviews: 1800,
  snippet: 'Good sound quality (512 user reviews)',
  extensions: ['23% OFF'],
  tag: '23% OFF',
  delivery: 'Free delivery by Wed',
  second_hand_condition: 'refurbished',
  thumbnail: 'https://images.example.com/headphones.jpg',
};
const SEARCH_DATA = {
  search_information: { query_displayed: 'headphones', total_results: 96, shopping_results_state: 'Results for exact spelling' },
  shopping_results: [SEARCH_ROW],
  filters: [{ type: 'Price', input_type: 'price_range', options: [{ text: 'Under $40', filter_token: 'CAESDRILEQAAAA' }] }],
  source_url: null,
};
const OFFERS_DATA = {
  found: true,
  product: {
    title: 'Example Over-Ear Headphones',
    brand: 'Example',
    rating: 4.6,
    reviews: 1800,
    price_range: '$749-$891',
    critic_ratings: [{ name: 'Example Reviews', rating: 4.5, link: 'https://reviews.example.com/headphones' }],
    stores: [
      {
        name: 'Example Store',
        link: 'https://store.example.com/p/headphones',
        title: 'Example Over-Ear Headphones (Black)',
        price: '$799.00',
        extracted_price: 799,
        original_price: '$891.00',
        extracted_original_price: 891,
        discount: '10% off',
        shipping: 'Free',
        estimated_tax: '$64.00',
        additional_costs: '+tax',
        total: '$863.00',
        extracted_total: 863,
        rating: 4.9,
        reviews: 110,
        details_and_offers: ['In stock online', 'Free 30-day returns'],
      },
    ],
    stores_next_page_token: 'c3RvcmVzLW5leHQtcGFnZQ',
    about_the_product: { title: 'Example headphones', description: 'Over-ear wireless headphones.', link: 'https://example.com/headphones', displayed_link: 'example.com', features: [{ title: 'Battery', value: '30 hours' }] },
    thumbnails: ['https://images.example.com/headphones-1.jpg'],
  },
  source_url: null,
};
const NOT_FOUND = { found: false, product: null, source_url: null };

async function startApi(t, respond) {
  const calls = [];
  const bodies = [];
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    requests.push(req.method + ' ' + req.url);
    bodies.push(body);
    calls.push(...body.alexandria);
    const { status = 200, json } = respond?.(body.alexandria) ?? {};
    const data = (call) => (call.capability === 'products/offers' ? OFFERS_DATA : SEARCH_DATA);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(json ?? { success: true, data: { alexandria: body.alexandria.map((call) => ({ provider: call.provider, capability: call.capability, data: data(call) })), creditsCost: 5 } }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { url: 'http://127.0.0.1:' + server.address().port, calls, bodies, requests };
}

const answerWith = (entry, creditsCost = 5) => (batch) => ({
  json: { success: true, data: { alexandria: batch.map((call) => ({ provider: call.provider, capability: call.capability, ...entry })), creditsCost } },
});

async function connect(t, { onToolResult, ...options }, session = { authType: 'api-key', firecrawlApiKey: 'fc-test' }) {
  const port = await getFreePort();
  const instance = createFirecrawlMcpServer({ transport: 'httpStream', ...options, unstable_hooks: { authenticate: async () => session, onToolResult } });
  await instance.start({ transportType: 'httpStream', httpStream: { port, host: '127.0.0.1', endpoint: '/mcp', stateless: true } });
  t.after(() => instance.stop());
  const client = new Client({ name: 'shopping-tool-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:' + port + '/mcp')));
  t.after(() => client.close());
  return client;
}

const shoppingTool = async (client) => (await client.listTools()).tools.find((entry) => entry.name === 'shopping_search');

test('shopping_search is listed with a credential, read-only, within the description budget', async (t) => {
  const client = await connect(t, {});
  const tool = await shoppingTool(client);
  assert.ok(tool, 'shopping_search is listed');
  assert.ok(tool.description.length <= CLAUDE_CODE_TEXT_CAP, 'description is ' + tool.description.length + ' chars');
  assert.match(tool.description, /^Find products to buy and compare their prices across online stores, with Firecrawl Shopping\. Use it for shopping questions: products that meet a budget or constraints \(/);
  assert.match(tool.description, /the cheapest or nearest seller, and every store's offer on one product/);
  assert.match(tool.inputSchema.properties.location.description, /^A place name the search comes from, such as "New York, New York, United States" or "Austin, Texas, United States"\. Leave it out unless local stock or delivery matters: country already sets the market\.$/);
  assert.match(tool.description, /Each call is charged its listed price, reported in credits; an offers lookup whose product_token matches nothing is free\./);
  assert.match(tool.description, /Example: \{/);
  assert.deepEqual(tool.annotations, { title: 'Search products and store offers', readOnlyHint: true, openWorldHint: true, destructiveHint: false });
  assert.deepEqual(Object.keys(tool.inputSchema.properties), [
    'query', 'filters', 'country', 'language', 'location', 'min_price', 'max_price', 'sort', 'free_shipping', 'on_sale', 'condition', 'product_token', 'more_stores', 'next_page',
  ]);
  assert.deepEqual(tool.inputSchema.properties.condition.enum, ['new', 'used']);
  assert.match(tool.inputSchema.properties.condition.description, /^Returns only new or only used products. Send it only when the user asks for new or used items; leave it out otherwise. English only, and not every query supports it: the tool then returns an error saying so, and you retry without condition.$/);
  assert.ok(!tool.inputSchema.required?.includes('condition'));
  assert.equal(tool.inputSchema.additionalProperties, false);
  for (const key of Object.keys(tool.inputSchema.properties)) assert.ok(!('default' in tool.inputSchema.properties[key]), key);
  // Clients that take tool schemas as function definitions refuse a top-level combinator.
  for (const key of ['anyOf', 'oneOf', 'allOf']) assert.ok(!(key in tool.inputSchema), key);
});

test('shopping_search is listed over stdio with an API key and not to keyless sessions', async (t) => {
  const { client } = await startStdio(t, { CLOUD_SERVICE: 'false', FIRECRAWL_API_KEY: 'fc-test' });
  const { tools } = await client.request('tools/list', {});
  assert.ok(tools.some((tool) => tool.name === 'shopping_search'));
  const keyless = await connect(t, {}, { authType: 'keyless' });
  assert.ok(!(await keyless.listTools()).tools.some((tool) => tool.name === 'shopping_search'));
});

test('the listed output schema names every field and forbids others', async (t) => {
  const client = await connect(t, {});
  const { outputSchema } = await shoppingTool(client);
  assert.equal(outputSchema.additionalProperties, false);
  assert.deepEqual(Object.keys(outputSchema.properties), [
    'mode', 'search_information', 'shopping_results', 'filters', 'found', 'product', 'source_url', 'credits',
  ]);
  assert.deepEqual(Object.keys(outputSchema.properties.shopping_results.items.properties), Object.keys(SEARCH_ROW));
  const product = outputSchema.properties.product.anyOf.find((entry) => entry.type === 'object');
  assert.deepEqual(Object.keys(product.properties.stores.items.properties).sort(), Object.keys(OFFERS_DATA.product.stores[0]).sort());
});

test('a search sends one products/search call and an offers lookup one products/offers call', async (t) => {
  const api = await startApi(t);
  const client = await connect(t, { apiUrl: api.url });
  const search = { query: 'standing desk', country: 'uk', language: 'en-gb', location: 'London, England, United Kingdom', min_price: 100, max_price: 400, sort: 'price_low_to_high', free_shipping: true, on_sale: true };
  const inputs = [search, { filters: 'CAESDRILEQAAAA' }, { product_token: TOKEN }, { product_token: TOKEN, more_stores: true, next_page: 'c3RvcmVzLW5leHQtcGFnZQ' }];
  for (const input of inputs) {
    const result = await client.callTool({ name: 'shopping_search', arguments: input });
    assert.notEqual(result.isError, true, JSON.stringify(result));
  }
  assert.deepEqual(api.calls, [
    { provider: 'firecrawl-shopping', capability: 'products/search', options: search },
    { provider: 'firecrawl-shopping', capability: 'products/search', options: { filters: 'CAESDRILEQAAAA' } },
    { provider: 'firecrawl-shopping', capability: 'products/offers', options: { product_token: TOKEN } },
    { provider: 'firecrawl-shopping', capability: 'products/offers', options: { product_token: TOKEN, more_stores: true, next_page: 'c3RvcmVzLW5leHQtcGFnZQ' } },
  ]);
  assert.deepEqual(api.requests, inputs.map(() => 'POST /v2/scrape'));
  assert.equal(api.bodies[0].timeout, 60000);
});

test('condition is sent as given, and a call without it sends no condition', async (t) => {
  const api = await startApi(t);
  const client = await connect(t, { apiUrl: api.url });
  const inputs = [{ query: 'road bike', condition: 'used' }, { query: 'road bike', filters: 'CAESDRILEQAAAA', max_price: 900, condition: 'new' }, { filters: 'CAESDRILEQAAAA', condition: 'used' }, { query: 'road bike' }];
  for (const input of inputs) {
    const result = await client.callTool({ name: 'shopping_search', arguments: input });
    assert.notEqual(result.isError, true, JSON.stringify(result));
  }
  assert.deepEqual(api.calls.map((call) => call.options), inputs);
  assert.equal(api.calls[1].options.condition, 'new');
  assert.ok(!('condition' in api.calls[3].options));
  assert.ok(!JSON.stringify(api.bodies[3]).includes('condition'));
});

test('a condition other than new or used, or one sent with product_token, is refused and reaches no API', async (t) => {
  const api = await startApi(t);
  const client = await connect(t, { apiUrl: api.url });
  for (const condition of ['refurbished', 'New', '', true]) {
    const result = await client.callTool({ name: 'shopping_search', arguments: { query: 'road bike', condition } });
    assert.equal(result.isError, true, JSON.stringify(condition));
    assert.match(result.content[0].text, /condition/);
  }
  const offers = await client.callTool({ name: 'shopping_search', arguments: { product_token: TOKEN, condition: 'used' } });
  assert.equal(offers.isError, true);
  assert.equal(
    offers.content[0].text,
    "product_token reads one product's store offers and takes only more_stores and next_page; condition belong to a search. Send them in a separate call without product_token."
  );
  assert.equal(api.calls.length, 0);
});

const CONDITION_REFUSAL = 'condition is not available for this query. Retry without condition.';
for (const [where, respond] of [
  ['the API refuses the request with HTTP 400', () => ({ status: 400, json: { success: false, error: CONDITION_REFUSAL, code: 'invalid_request' } })],
  ['the call comes back with a 400 error', answerWith({ error: { code: 'invalid_request', message: CONDITION_REFUSAL, status: 400 } }, 0)],
]) {
  test('a refusal naming condition reaches the agent as written, sent once: ' + where, async (t) => {
    const api = await startApi(t, respond);
    const events = [];
    const client = await connect(t, { apiUrl: api.url, onToolResult: (event) => events.push(event) });
    await client.listTools();
    const result = await client.callTool({ name: 'shopping_search', arguments: { query: 'road bike', language: 'de', condition: 'used' } });
    assert.equal(result.isError, true);
    assert.equal(result.content.length, 1);
    assert.equal(result.content[0].text, CONDITION_REFUSAL);
    const extras = events.find((event) => event.status === 'error').error.extras;
    assert.equal(extras.code, 'invalid_request');
    assert.notEqual(extras.retryable, true);
    assert.deepEqual(api.calls, [{ provider: 'firecrawl-shopping', capability: 'products/search', options: { query: 'road bike', language: 'de', condition: 'used' } }]);
  });
}

test('both answers fit the listed output schema and come back with the mode and credits', async (t) => {
  const api = await startApi(t);
  const client = await connect(t, { apiUrl: api.url });
  const validate = new AjvJsonSchemaValidator().getValidator((await shoppingTool(client)).outputSchema);
  for (const [args, data, mode] of [
    [{ query: 'headphones' }, SEARCH_DATA, 'search'],
    [{ product_token: TOKEN }, OFFERS_DATA, 'offers'],
  ]) {
    const result = await client.callTool({ name: 'shopping_search', arguments: args });
    assert.notEqual(result.isError, true, JSON.stringify(result.content));
    const expected = { mode, ...data, credits: 5 };
    const listed = validate(expected);
    assert.ok(listed.valid, mode + ': ' + listed.errorMessage);
    assert.deepEqual(result.structuredContent, expected, mode);
    assert.equal(result.content[0].text, JSON.stringify(expected), mode);
  }
});

test('an offers lookup that matches nothing comes back found false, not as an error', async (t) => {
  const api = await startApi(t, answerWith({ data: NOT_FOUND }, 0));
  const client = await connect(t, { apiUrl: api.url });
  await client.listTools();
  const result = await client.callTool({ name: 'shopping_search', arguments: { product_token: TOKEN } });
  assert.notEqual(result.isError, true, JSON.stringify(result));
  assert.deepEqual(result.structuredContent, { mode: 'offers', ...NOT_FOUND, credits: 0 });
});

test('sections outside the contract are left out of the answer, in the text too', async (t) => {
  const extra = { title: 'Review', items: [{ snippet: 'x'.repeat(5000) }] };
  const data = {
    ...OFFERS_DATA,
    product: { ...OFFERS_DATA.product, top_insights: [extra], user_reviews: [extra], videos: [extra], stores: [{ ...OFFERS_DATA.product.stores[0], logo: 'https://images.example.com/logo.png' }] },
  };
  const api = await startApi(t, answerWith({ data }));
  const client = await connect(t, { apiUrl: api.url });
  await client.listTools();
  const result = await client.callTool({ name: 'shopping_search', arguments: { product_token: TOKEN } });
  assert.notEqual(result.isError, true, JSON.stringify(result));
  assert.deepEqual(result.structuredContent, { mode: 'offers', ...OFFERS_DATA, credits: 5 });
  assert.equal(result.content[0].text, JSON.stringify(result.structuredContent));
  assert.doesNotMatch(result.content[0].text, /top_insights|user_reviews|videos|logo/);
});

test('conversationId and objective are accepted and not sent, and near-miss shapes are repaired', async (t) => {
  const api = await startApi(t);
  const client = await connect(t, { apiUrl: api.url });
  const result = await client.callTool({ name: 'shopping_search', arguments: { conversationId: 'c-1', objective: 'Compare desk prices', query: 'standing desk', max_price: '400' } });
  assert.notEqual(result.isError, true, JSON.stringify(result));
  assert.deepEqual(api.calls[0].options, { query: 'standing desk', max_price: 400 });
  assert.ok(!JSON.stringify(api.bodies).includes('c-1') && !JSON.stringify(api.bodies).includes('Compare desk prices'));
});

test('an offers lookup that repeats the search country, language or location drops them and sends only the token', async (t) => {
  const api = await startApi(t);
  const client = await connect(t, { apiUrl: api.url });
  const inputs = [
    { product_token: TOKEN, location: 'Austin, Texas, United States' },
    { product_token: TOKEN, country: 'uk', language: 'en-gb', location: 'London, England, United Kingdom', more_stores: true },
  ];
  for (const input of inputs) {
    const result = await client.callTool({ name: 'shopping_search', arguments: input });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.equal(result.structuredContent.mode, 'offers');
  }
  assert.deepEqual(api.calls, [
    { provider: 'firecrawl-shopping', capability: 'products/offers', options: { product_token: TOKEN } },
    { provider: 'firecrawl-shopping', capability: 'products/offers', options: { product_token: TOKEN, more_stores: true } },
  ]);
});

test('an offers lookup with other search inputs is still refused, naming only those inputs', async (t) => {
  const api = await startApi(t);
  const client = await connect(t, { apiUrl: api.url });
  for (const [args, named] of [
    [{ product_token: TOKEN, location: 'Austin, Texas, United States', max_price: 400 }, 'max_price'],
    [{ product_token: TOKEN, country: 'us', query: 'desk', sort: 'price_low_to_high' }, 'query, sort'],
    [{ product_token: TOKEN, filters: 'CAESDRILEQAAAA', free_shipping: true, on_sale: true, min_price: 10 }, 'filters, min_price, free_shipping, on_sale'],
  ]) {
    const result = await client.callTool({ name: 'shopping_search', arguments: args });
    assert.equal(result.isError, true, JSON.stringify(args));
    assert.equal(
      result.content[0].text,
      "product_token reads one product's store offers and takes only more_stores and next_page; " + named + ' belong to a search. Send them in a separate call without product_token.'
    );
  }
  assert.equal(api.calls.length, 0);
});

test('a call with nothing to look for, or search and offers inputs mixed, is refused and reaches no API', async (t) => {
  const api = await startApi(t);
  const client = await connect(t, { apiUrl: api.url });
  for (const args of [{}, { objective: 'Find a desk' }, { max_price: 400, sort: 'price_low_to_high' }, { query: '  ' }]) {
    const result = await client.callTool({ name: 'shopping_search', arguments: args });
    assert.equal(result.isError, true, JSON.stringify(args));
    assert.match(result.content[0].text, /Give query \(what to shop for\) or filters from an earlier search to search products, or a product_token/);
  }
  const mixed = await client.callTool({ name: 'shopping_search', arguments: { product_token: TOKEN, query: 'desk', max_price: 400 } });
  assert.equal(mixed.isError, true);
  assert.match(mixed.content[0].text, /product_token reads one product's store offers and takes only more_stores and next_page; query, max_price belong to a search/);
  const paging = await client.callTool({ name: 'shopping_search', arguments: { query: 'desk', more_stores: true } });
  assert.equal(paging.isError, true);
  assert.match(paging.content[0].text, /more_stores needs product_token/);
  const unknown = await client.callTool({ name: 'shopping_search', arguments: { query: 'desk', store: 'Walmart' } });
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0].text, /unknown field store; takes query, filters, country/);
  const range = await client.callTool({ name: 'shopping_search', arguments: { query: 'desk', min_price: 300, max_price: 100 } });
  assert.equal(range.isError, true);
  assert.match(range.content[0].text, /min_price must not exceed max_price/);
  const country = await client.callTool({ name: 'shopping_search', arguments: { query: 'desk', country: 'zz' } });
  assert.equal(country.isError, true);
  assert.equal(api.calls.length, 0);
});

for (const [where, respond] of [
  ['the API refuses the request', () => ({ status: 404, json: { success: false, error: 'Unknown provider "firecrawl-shopping".', code: 'unknown_provider' } })],
  ['the call comes back with unknown_provider', answerWith({ error: { code: 'unknown_provider', message: 'Unknown provider "firecrawl-shopping".', status: 404 } }, 0)],
  ['the call comes back with unknown_capability', answerWith({ error: { code: 'unknown_capability', message: 'Unknown capability "products/search" on firecrawl-shopping.', status: 404 } }, 0)],
]) {
  test('an API without the provider gives a clear not-available error: ' + where, async (t) => {
    const api = await startApi(t, respond);
    const events = [];
    const client = await connect(t, { apiUrl: api.url, onToolResult: (event) => events.push(event) });
    // Listing first makes the client check the answer against the output schema, as agents' clients do.
    await client.listTools();
    const result = await client.callTool({ name: 'shopping_search', arguments: { query: 'standing desk' } });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /shopping_search is not available yet on this deployment/);
    assert.doesNotMatch(result.content[0].text, /output schema|structured/i);
    assert.equal(events.find((event) => event.status === 'error').error.extras.code, 'shopping_search_unavailable');
    assert.equal(api.calls.length, 1);
  });
}

test('a terms requirement reaches the agent with the provider terms to read', async (t) => {
  const terms = { success: false, error: 'Terms required.', code: 'THIRD_PARTY_DATA_TERMS_REQUIRED', requiresAction: { type: 'accept_terms', terms: 'firecrawl-shopping', version: '1', url: 'https://example.com/terms' } };
  const api = await startApi(t, () => ({ status: 403, json: terms }));
  const events = [];
  const client = await connect(t, { apiUrl: api.url, onToolResult: (event) => events.push(event) });
  await client.listTools();
  const result = await client.callTool({ name: 'shopping_search', arguments: { query: 'standing desk' } });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /An organization admin must accept the firecrawl-shopping provider's terms/);
  assert.match(result.content[0].text, /call shopping_search again with the identical payload/);
  const extras = events.find((event) => event.status === 'error').error.extras;
  assert.equal(extras.code, 'THIRD_PARTY_DATA_TERMS_REQUIRED');
  assert.deepEqual(extras.nextTool.arguments.alexandria, [{ provider: 'firecrawl', capability: 'terms/show', options: { provider: 'firecrawl-shopping' } }]);
  assert.equal(api.calls.length, 1);
});

test('a provider disabled for the organization points to its terms and access settings', async (t) => {
  const api = await startApi(t, () => ({ status: 403, json: { success: false, error: 'Access to firecrawl-shopping is disabled for this organization.' } }));
  const events = [];
  const client = await connect(t, { apiUrl: api.url, onToolResult: (event) => events.push(event) });
  await client.listTools();
  const result = await client.callTool({ name: 'shopping_search', arguments: { product_token: TOKEN } });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /^Access to firecrawl-shopping is disabled for this organization\. Read the provider terms/);
  const extras = events.find((event) => event.status === 'error').error.extras;
  assert.deepEqual(extras.nextTool.arguments.alexandria, [{ provider: 'firecrawl', capability: 'terms/show', options: { provider: 'firecrawl-shopping' } }]);
});

test('a refusal from the provider reaches the agent with its code and retryable', async (t) => {
  const api = await startApi(t, answerWith({ error: { code: 'provider_unavailable', message: 'Shopping is unavailable right now.' } }, 0));
  const events = [];
  const client = await connect(t, { apiUrl: api.url, onToolResult: (event) => events.push(event) });
  await client.listTools();
  const result = await client.callTool({ name: 'shopping_search', arguments: { query: 'standing desk' } });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Shopping is unavailable right now\./);
  const extras = events.find((event) => event.status === 'error').error.extras;
  assert.deepEqual([extras.code, extras.retryable], ['provider_unavailable', true]);
});

test('empty strict-mode default placeholders are stripped without breaking real mutual-exclusivity checks', async (t) => {
  const api = await startApi(t);
  const client = await connect(t, { apiUrl: api.url });

  const searchResult = await client.callTool({
    name: 'shopping_search',
    arguments: {
      query: 'standing desk',
      filters: '',
      language: '',
      location: '   ',
      product_token: '',
      more_stores: false,
      next_page: '',
      free_shipping: false,
      on_sale: false,
    },
  });
  assert.notEqual(searchResult.isError, true, JSON.stringify(searchResult));
  assert.deepEqual(api.calls[0], {
    provider: 'firecrawl-shopping',
    capability: 'products/search',
    options: { query: 'standing desk' },
  });

  const offersResult = await client.callTool({
    name: 'shopping_search',
    arguments: {
      product_token: TOKEN,
      query: '',
      filters: '',
      language: '',
      location: '',
      free_shipping: false,
      on_sale: false,
      more_stores: false,
      next_page: '',
    },
  });
  assert.notEqual(offersResult.isError, true, JSON.stringify(offersResult));
  assert.deepEqual(api.calls[1], {
    provider: 'firecrawl-shopping',
    capability: 'products/offers',
    options: { product_token: TOKEN },
  });

  const withMoreStores = await client.callTool({
    name: 'shopping_search',
    arguments: { query: 'standing desk', product_token: '', more_stores: true, next_page: '' },
  });
  assert.equal(withMoreStores.isError, true);
  assert.match(withMoreStores.content[0].text, /more_stores needs product_token/);

  const withNextPage = await client.callTool({
    name: 'shopping_search',
    arguments: { query: 'standing desk', product_token: '', more_stores: false, next_page: 'c3RvcmVzLW5leHQtcGFnZQ' },
  });
  assert.equal(withNextPage.isError, true);
  assert.match(withNextPage.content[0].text, /next_page needs product_token/);

  const allEmpty = await client.callTool({
    name: 'shopping_search',
    arguments: { query: '', filters: '', product_token: '', more_stores: false, next_page: '' },
  });
  assert.equal(allEmpty.isError, true);
  assert.match(allEmpty.content[0].text, /Give query \(what to shop for\) or filters from an earlier search/);

  assert.equal(api.calls.length, 2);
});
