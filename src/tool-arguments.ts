import { z } from 'zod';

/**
 * Normalizes argument shapes agents commonly send before schema validation,
 * in place: an optional field sent as null is dropped, a numeric string in a
 * number field becomes a number, a boolean string ("true"/"false") in a
 * boolean field becomes a boolean, a JSON-encoded array string in an array
 * field is parsed, a format or parser object the API accepts
 * ({type: 'markdown'}, {type: 'json', schema}) becomes the tool's own form,
 * an `httpUrl()` field sent without a scheme gets `https://`, and a
 * `placeName()` field sent as firecrawl_scrape's location object becomes text.
 * Validation still runs afterwards, so bounds and enums are unchanged.
 */

type Schema = {
  _zod?: { def?: Record<string, any> };
  safeParse?: (value: unknown) => { success: boolean };
};

const WRAPPER_TYPES = new Set([
  'optional',
  'default',
  'prefault',
  'nullable',
  'readonly',
  'catch',
  'nonoptional',
]);

const NUMERIC_STRING = /^-?\d+(?:\.\d+)?$/;
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
const HTTP_SCHEME = /^(https?:)\/*/i;
const HTTP_URL_FIELDS = new WeakSet<object>();

function isHttpUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * A page URL field advertised as a plain string, so clients that strip
 * schemes from full URLs can send `example.com/page`. Do not wrap it in
 * `.describe()`: the normalizer recognizes this exact instance.
 */
export function httpUrl() {
  const schema = z.string().trim().refine(isHttpUrl, 'Invalid URL');
  HTTP_URL_FIELDS.add(schema);
  return schema;
}

const PLACE_FIELDS = new WeakSet<object>();

/**
 * A place written as text ("Berlin,Germany"). firecrawl_scrape takes its
 * location as {country, languages}, so agents send that object here too; the
 * normalizer writes it as text. Do not wrap it in `.describe()`: the
 * normalizer recognizes this exact instance.
 */
export function placeName() {
  const schema = z.string();
  PLACE_FIELDS.add(schema);
  return schema;
}

// The search API infers the country from the last part of the location by its
// own list of English names. These are the ones Intl spells differently.
const API_COUNTRY_NAMES: Record<string, string> = {
  AX: 'Aland',
  BQ: 'Bonaire',
  CD: 'Democratic Republic of the Congo',
  CG: 'Republic of the Congo',
  CI: 'Ivory Coast',
  CZ: 'Czech Republic',
  GS: 'South Georgia and the South Sandwich Islands',
  HK: 'Hong Kong',
  HM: 'Heard Island and McDonald Islands',
  MO: 'Macao',
  PS: 'Palestine',
  TL: 'East Timor',
  TR: 'Turkey',
  UM: 'U.S. Minor Outlying Islands',
  VC: 'Saint Vincent and the Grenadines',
};
// The country codes the search API knows. Intl also names codes that are not
// countries (EU, UN) or are retired (SU, DD), so its answer alone is not enough.
const API_COUNTRY_CODES = new Set((
  'AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS ' +
  'BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE ' +
  'EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM ' +
  'HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC ' +
  'LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA ' +
  'NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW ' +
  'SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO ' +
  'TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS XK YE YT ZA ZM ZW'
).split(' '));
const REGION_NAMES = new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' });

/** The English name of a two-letter country code; any longer text is taken as a name. */
function countryName(country: string): string | undefined {
  if (country.length > 2) return country;
  const upper = country.toUpperCase();
  // UK is not the ISO code, but it can only mean one country.
  const code = upper === 'UK' ? 'GB' : upper;
  if (!API_COUNTRY_CODES.has(code)) return undefined;
  return (
    API_COUNTRY_NAMES[code] ??
    REGION_NAMES.of(code)
      ?.normalize('NFD')
      .replace(/\p{M}/gu, '')
      .replace(' & ', ' and ')
      .replace(/^St\. /, 'Saint ')
  );
}

/** A location object as "City,Region,Country", or undefined when it names no place or an unknown country. */
function placeText(value: Record<string, unknown>): string | undefined {
  const part = (key: string) => {
    const text = value[key];
    return typeof text === 'string' && text.trim() ? text.trim() : undefined;
  };
  const code = part('country');
  const country = code && countryName(code);
  if (code && !country) return undefined;
  return [part('city'), part('region'), country].filter(Boolean).join(',') || undefined;
}

// Option-bearing objects keyed by the list they appear in, mapped to the
// sibling field this server carries those options in.
const OPTION_FIELDS: Record<string, Record<string, string>> = {
  formats: {
    json: 'jsonOptions',
    query: 'queryOptions',
    parse: 'parseOptions',
    links: 'linksOptions',
    network: 'networkOptions',
    screenshot: 'screenshotOptions',
  },
  parsers: { pdf: 'pdfOptions' },
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJsonArrayString(value: unknown): unknown[] | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed.startsWith('[')) return undefined;
  try {
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function unwrap(schema: Schema | undefined): Schema | undefined {
  let current = schema;
  while (current?._zod?.def) {
    const def = current._zod.def;
    if (WRAPPER_TYPES.has(def.type)) {
      current = def.innerType;
    } else if (def.type === 'pipe' && def.in?._zod?.def?.type === 'transform') {
      current = def.out;
    } else {
      break;
    }
  }
  return current;
}

function accepts(schema: Schema, value: unknown): boolean {
  try {
    return schema.safeParse?.(value).success ?? false;
  } catch {
    return false;
  }
}

function liftTypedObjects(
  value: Record<string, unknown>,
  shape: Record<string, Schema>
): void {
  for (const [listKey, optionFields] of Object.entries(OPTION_FIELDS)) {
    if (!(listKey in shape)) continue;
    const raw = value[listKey];
    const list = Array.isArray(raw) ? raw : parseJsonArrayString(raw);
    if (!list) continue;
    value[listKey] = list.map((item) => {
      if (!isPlainObject(item) || typeof item.type !== 'string') return item;
      const { type, ...options } = item;
      if (Object.keys(options).length === 0) return type;
      const optionsKey = optionFields[type];
      if (!optionsKey || value[optionsKey] != null) return item;
      const optionsShape = unwrap(shape[optionsKey])?._zod?.def?.shape;
      if (
        !optionsShape ||
        Object.keys(options).some((key) => !(key in optionsShape))
      ) {
        return item;
      }
      value[optionsKey] = options;
      return type;
    });
  }
}

function normalizeObject(
  shape: Record<string, Schema>,
  value: Record<string, unknown>
): void {
  liftTypedObjects(value, shape);
  for (const [key, field] of Object.entries(shape)) {
    if (!(key in value)) continue;
    if (value[key] === null) {
      if (!accepts(field, null) && accepts(field, undefined)) delete value[key];
      continue;
    }
    value[key] = normalizeValue(field, value[key]);
  }
}

function normalizeValue(schema: Schema, value: unknown): unknown {
  const inner = unwrap(schema);
  if (inner && HTTP_URL_FIELDS.has(inner) && typeof value === 'string') {
    const url = value.trim();
    if (HTTP_SCHEME.test(url)) return url.replace(HTTP_SCHEME, '$1//');
    if (!url || URL_SCHEME.test(url) || /^\/(?!\/)/.test(url)) return value;
    return `https://${url.replace(/^\/\//, '')}`;
  }
  if (inner && PLACE_FIELDS.has(inner) && isPlainObject(value)) {
    return placeText(value) ?? value;
  }
  const def = inner?._zod?.def;
  if (!def) return value;
  if (
    def.type === 'number' &&
    typeof value === 'string' &&
    NUMERIC_STRING.test(value.trim())
  ) {
    return Number(value);
  }
  if (def.type === 'boolean' && typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true') return true;
    if (normalized === 'false') return false;
  }
  if (def.type === 'array') {
    const list = Array.isArray(value) ? value : parseJsonArrayString(value);
    if (list) {
      return list.map((item) => normalizeValue(def.element, item));
    }
  }
  if (def.type === 'object' && isPlainObject(value)) {
    normalizeObject(def.shape, value);
  }
  return value;
}

// Microsoft 365 Copilot Chat replaces the host of every URL that has a scheme
// with this placeholder before calling a tool; URLs without a scheme arrive intact.
const REDACTED_HOST = '<scrubbed-url-domain>';

export const REDACTED_URL_MESSAGE =
  `The client replaced the website's domain in this URL with ${REDACTED_HOST} before sending it, so Firecrawl cannot tell which site to use. Call the tool again with the same URL written without "https://" (for example www.example.com/page); Firecrawl reads it as an https URL.`;

/** True when any string in the arguments carries a URL host the client redacted. */
export function hasRedactedUrlHost(args: unknown): boolean {
  if (typeof args === 'string') return args.includes(REDACTED_HOST);
  if (Array.isArray(args)) return args.some(hasRedactedUrlHost);
  return isPlainObject(args) && Object.values(args).some(hasRedactedUrlHost);
}

/** Normalizes a tool call's arguments in place against its zod object schema. */
export function normalizeToolArguments(schema: unknown, args: unknown): void {
  const def = unwrap(schema as Schema)?._zod?.def;
  if (def?.type !== 'object' || !isPlainObject(args)) return;
  normalizeObject(def.shape, args);
}
