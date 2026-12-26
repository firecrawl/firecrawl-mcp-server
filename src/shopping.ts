/**
 * Product search across online stores over Alexandria's Firecrawl Shopping
 * provider (firecrawl-shopping): one tool that searches products for a query and
 * reads every store's offer on one product found by that search. The input picks
 * the capability: query or filters run products/search, product_token runs
 * products/offers.
 */

import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { type ContentResult, type McpRuntime, type ToolExecuteContext, UserError } from './mcp/runtime.js';
import {
  type AssertCredential,
  type GetClient,
  type SessionData,
  RETRYABLE,
  checkArguments,
  compact,
  dropSessionFields,
  isPlain,
  repair,
  str,
} from './enrich.js';
import { requestOrigin } from './origin';
import { relayExchangeError } from './tool-helpers.js';
import { withStructured } from './tool-output';

export const SHOPPING_PROVIDER = 'firecrawl-shopping';
const SEARCH_CAPABILITY = 'products/search';
const OFFERS_CAPABILITY = 'products/offers';
const SHOPPING_TIMEOUT_MS = 60_000;
const CREDITS_PER_CALL = 5;

const COUNTRIES = ['us', 'uk', 'ca', 'au', 'de', 'fr', 'it', 'es', 'nl', 'in', 'jp', 'br', 'mx'] as const;
const SORTS = ['relevance', 'price_low_to_high', 'price_high_to_low'] as const;

const SEARCH_FIELDS = ['query', 'filters', 'country', 'language', 'location', 'min_price', 'max_price', 'sort', 'free_shipping', 'on_sale', 'condition'] as const;
const OFFERS_FIELDS = ['product_token', 'more_stores', 'next_page'] as const;
const OFFERS_IGNORED: readonly string[] = ['country', 'language', 'location'];
const EMPTY_STRING_FIELDS = ['query', 'filters', 'language', 'location', 'product_token', 'next_page'] as const;
const FALSE_DEFAULT_FIELDS = ['free_shipping', 'on_sale', 'more_stores'] as const;

const shoppingParameters = z.strictObject({
  query: z.string().max(300).optional().describe('What to shop for, e.g. "sony wh-1000xm5" or "standing desk". Up to 300 characters.'),
  filters: z.string().optional().describe('A filter token copied from filters[].options[].filter_token of an earlier search, to narrow it; joins several with ||. Replaces query or goes with it.'),
  country: z.enum(COUNTRIES).optional().describe('Shopping country, default "us". Prices are in its currency.'),
  language: z.string().optional().describe('Interface language code, e.g. "en" or "en-gb".'),
  location: z
    .string()
    .max(200)
    .optional()
    .describe(
      'A place name the search comes from, such as "New York, New York, United States" or "Austin, Texas, United States". Leave it out unless local stock or delivery matters: country already sets the market.'
    ),
  min_price: z.number().min(0).optional().describe("Lowest price, in the country's currency."),
  max_price: z.number().min(0).optional().describe("Highest price, in the country's currency."),
  sort: z.enum(SORTS).optional().describe('Result order, default relevance.'),
  free_shipping: z.boolean().optional().describe('true returns only products with free shipping.'),
  on_sale: z.boolean().optional().describe('true returns only products on sale.'),
  condition: z
    .enum(['new', 'used'])
    .optional()
    .describe(
      'Returns only new or only used products. Send it only when the user asks for new or used items; leave it out otherwise. English only, and not every query supports it: the tool then returns an error saying so, and you retry without condition.'
    ),
  product_token: z.string().optional().describe("A product_token from an earlier search's results: returns every store's offer on that product. Send it alone, with more_stores or next_page."),
  more_stores: z.boolean().optional().describe('With product_token: read up to 13 stores instead of the first 3 to 5.'),
  next_page: z.string().optional().describe('With product_token: the stores_next_page_token from an earlier answer, for more stores.'),
});

const SEARCH_EXAMPLE = { query: 'standing desk', max_price: 400, sort: 'price_low_to_high' };
const SHOPPING_POINTER =
  'Give query (what to shop for) or filters from an earlier search to search products, or a product_token from a search result for every store\'s offer on that product. Examples: ' +
  [SEARCH_EXAMPLE, { product_token: '<product_token from a search result>' }].map((example) => JSON.stringify(example)).join('; ');

// The advertised schema forbids undeclared keys, so every field the provider's
// contract returns is named here; a key that is not named is left out of the
// answer. Scalars are nullish so an absent value never fails a working call.
const text = (about?: string) => (about ? z.string().nullish().describe(about) : z.string().nullish());
const count = (about?: string) => (about ? z.number().nullish().describe(about) : z.number().nullish());

const productRow = z.object({
  position: count(),
  title: text(),
  product_id: text(),
  product_token: text('Pass as product_token for every store\'s offer on this product.'),
  source: text('Store showing this offer, e.g. "Walmart".'),
  multiple_sources: z.boolean().nullish().describe('true when more stores sell this product; read them with product_token.'),
  price: text('Displayed price, e.g. "$92.00".'),
  extracted_price: count('Price as a number.'),
  old_price: text('Previous price, when shown.'),
  extracted_old_price: count(),
  rating: count(),
  reviews: count(),
  snippet: text(),
  extensions: z.array(z.string()).nullish().describe('Badges such as "51% OFF" or "In store, 3 mi".'),
  tag: text(),
  delivery: text('Delivery text, e.g. "Free delivery by Wed".'),
  second_hand_condition: text('Set on used or refurbished offers.'),
  thumbnail: text(),
});

const storeOffer = z.object({
  name: text('The store.'),
  link: text("The offer's page on the store's site."),
  title: text(),
  price: text(),
  extracted_price: count(),
  original_price: text(),
  extracted_original_price: count(),
  discount: text(),
  shipping: text(),
  estimated_tax: text(),
  additional_costs: text(),
  total: text('Price with shipping and tax, when the store shows it.'),
  extracted_total: count(),
  rating: count(),
  reviews: count(),
  details_and_offers: z.array(z.string()).nullish().describe('Stock, delivery and return notes, e.g. "In stock online".'),
});

const shoppingResultSchema = z.object({
  mode: text('search (products/search) or offers (products/offers).'),
  search_information: z
    .object({ query_displayed: text(), total_results: count(), shopping_results_state: text() })
    .optional()
    .describe('Search: the query as run and how many products matched.'),
  shopping_results: z.array(productRow).optional().describe('Search: one page of products, about 40, each with a product_token for its store offers.'),
  filters: z
    .array(
      z.object({
        type: text(),
        input_type: text(),
        options: z.array(z.object({ text: text(), filter_token: text('Pass as filters to narrow the search to this option.') })).optional(),
      })
    )
    .optional()
    .describe('Search: the filters available to narrow it, such as price ranges, stores and condition.'),
  found: z.boolean().nullish().describe('Offers: false when the product_token matched nothing (not charged).'),
  product: z
    .object({
      title: text(),
      brand: text(),
      rating: count(),
      reviews: count(),
      price_range: text('Lowest to highest store price, e.g. "$1,797-$2,200".'),
      critic_ratings: z.array(z.object({ name: text(), rating: count(), link: text() })).optional(),
      stores: z.array(storeOffer).optional().describe("One offer per store."),
      stores_next_page_token: text('Pass as next_page, with the same product_token, for more stores.'),
      about_the_product: z
        .object({ title: text(), description: text(), link: text(), displayed_link: text(), features: z.array(z.object({ title: text(), value: text() })).optional() })
        .nullish()
        .describe("The maker's description and features."),
      thumbnails: z.array(z.string()).optional(),
    })
    .nullish()
    .describe("Offers: the product with every store's offer; null when the token matched nothing."),
  source_url: text('Always null: results link to the stores themselves.'),
  credits: count('Credits charged by the call.'),
});

type ShoppingResult = z.infer<typeof shoppingResultSchema>;

const unavailable = () =>
  new UserError('shopping_search is not available yet on this deployment: its Firecrawl API does not serve Firecrawl Shopping (firecrawl-shopping). Nothing was charged.', {
    code: 'shopping_search_unavailable',
  });

const UNAVAILABLE_CODES = new Set(['unknown_provider', 'unknown_capability']);

export function registerShoppingTools(
  server: Pick<McpRuntime<SessionData>, 'addTool'>,
  getClient: GetClient,
  assertCredential: AssertCredential,
  canList: (session?: SessionData) => boolean
): void {
  server.addTool({
    name: 'shopping_search',
    annotations: { title: 'Search products and store offers', readOnlyHint: true, openWorldHint: true, destructiveHint: false },
    canList,
    description:
      "Find products to buy and compare their prices across online stores, with Firecrawl Shopping. Use it for shopping questions: products that meet a budget or constraints (query with min_price, max_price, sort by price, free_shipping or on_sale, country and location), the cheapest or nearest seller, and every store's offer on one product (product_token from a search row, with price, shipping, tax, total, stock and a link to the store; more_stores reads up to 13 stores). " +
      'Each product in a search has title, store, price, previous price, rating, review count, delivery and a thumbnail; narrow a search with a filter_token from its filters (filters). ' +
      'A search returns one page of about 40 products; each has a product_token, and multiple_sources is true when more stores sell it. Links point to the stores; source_url is always null. ' +
      'Each call is charged ' + CREDITS_PER_CALL + ' credits; an offers lookup whose product_token matches nothing is free. ' +
      'Example: ' + JSON.stringify(SEARCH_EXAMPLE) + '.',
    outputSchema: shoppingResultSchema,
    parameters: shoppingParameters,
    beforeValidate: (args: unknown = {}) => {
      if (isPlain(args)) {
        dropSessionFields(args);
        repair(shoppingParameters, args);
        for (const field of EMPTY_STRING_FIELDS) {
          if (typeof args[field] === 'string' && args[field].trim() === '') delete args[field];
        }
        for (const field of FALSE_DEFAULT_FIELDS) {
          if (args[field] === false) delete args[field];
        }
        if (!Object.keys(args).length) throw new UserError('shopping_search finds products and store offers. ' + SHOPPING_POINTER, { code: 'invalid_input', example: SEARCH_EXAMPLE });
        checkArguments('shopping_search', shoppingParameters, args, SEARCH_EXAMPLE);
        const token = str(args.product_token);
        if (!token && !str(args.query) && !str(args.filters))
          throw new UserError('shopping_search needs something to look for. ' + SHOPPING_POINTER, { code: 'invalid_input', example: SEARCH_EXAMPLE });
        const searchFields = SEARCH_FIELDS.filter((field) => args[field] !== undefined && !(token && OFFERS_IGNORED.includes(field)));
        if (token && searchFields.length)
          throw new UserError(
            'product_token reads one product\'s store offers and takes only more_stores and next_page; ' + searchFields.join(', ') + ' belong to a search. Send them in a separate call without product_token.',
            { code: 'invalid_input', example: SEARCH_EXAMPLE }
          );
        const offersFields = OFFERS_FIELDS.filter((field) => field !== 'product_token' && args[field] !== undefined);
        if (!token && offersFields.length)
          throw new UserError(offersFields.join(', ') + ' needs product_token: they page through one product\'s store offers.', { code: 'invalid_input', example: SEARCH_EXAMPLE });
      }
      return undefined;
    },
    execute: async (args: unknown, context: ToolExecuteContext<SessionData>): Promise<ContentResult> => {
      const { session, client: mcpClient } = context;
      const a = shoppingParameters.parse(args);
      if (a.min_price !== undefined && a.max_price !== undefined && a.min_price > a.max_price)
        throw new UserError('min_price must not exceed max_price.', { code: 'invalid_input', example: SEARCH_EXAMPLE });
      const offers = Boolean(str(a.product_token));
      const capability = offers ? OFFERS_CAPABILITY : SEARCH_CAPABILITY;
      const options = offers
        ? compact({ product_token: a.product_token, more_stores: a.more_stores, next_page: a.next_page })
        : compact({ ...a, product_token: undefined, more_stores: undefined, next_page: undefined });
      assertCredential(session);
      const client = getClient(session) as any;
      const requestId = randomUUID();
      const response = await relayExchangeError(
        (attempt) => {
          // A resend gets the time left, keeping the 5 s margin above the API's deadline.
          const timeout = Math.floor(Math.min(SHOPPING_TIMEOUT_MS, (attempt?.remainingMs ?? Infinity) - 5000));
          return client.http.post(
            '/v2/scrape',
            { alexandria: [{ provider: SHOPPING_PROVIDER, capability, options }], origin: requestOrigin(mcpClient as any, session), timeout },
            { headers: { 'x-request-id': requestId }, timeoutMs: timeout + 5000 }
          );
        },
        // The API answers a repeat of this request id from its record, so a resend cannot run twice.
        { tool: 'shopping_search', requestId, providers: [SHOPPING_PROVIDER], resend: true, budgetMs: SHOPPING_TIMEOUT_MS + 5000 }
      ).catch((error: unknown) => {
        // An API without the provider refuses the whole request before anything runs.
        throw error instanceof UserError && UNAVAILABLE_CODES.has(String(error.extras?.code)) ? unavailable() : error;
      });
      const entry = response?.data?.data?.alexandria?.[0];
      if (!isPlain(entry)) throw new Error('Unexpected response shape.');
      if (isPlain(entry.error)) {
        const code = str(entry.error.code);
        if (UNAVAILABLE_CODES.has(code ?? '')) throw unavailable();
        throw new UserError(str(entry.error.message) ?? 'Shopping search failed.', compact({ code, retryable: RETRYABLE.has(code ?? '') || undefined }));
      }
      if (!isPlain(entry.data)) throw new Error('Unexpected response shape.');
      const credits = typeof response?.data?.data?.creditsCost === 'number' ? response.data.data.creditsCost : undefined;
      // The answer carries the contract's fields only: the provider's page also holds
      // reviews, videos and forum threads that would multiply its size.
      const result: ShoppingResult = shoppingResultSchema.parse({ mode: offers ? 'offers' : 'search', ...entry.data, ...(credits !== undefined ? { credits } : {}) });
      return withStructured(JSON.stringify(result), result);
    },
  });
}
