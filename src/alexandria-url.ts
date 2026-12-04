/**
 * Alexandria capability URLs: one capability call written as a URL,
 * `https://api.firecrawl.dev/v2/alexandria/<provider>/<capability>?<option>=<value>`.
 *
 * The capability is the path and its options are the query string. A key that is the
 * exact name of a declared option is that option, unsplit. Any other key uses dot notation
 * for nested options (`filters.country=US`), a repeated key builds a list (`tags=a&tags=b`),
 * `\.` keeps a literal dot, and `options.<name>` always reaches an option. `timeout` and
 * `version` are request fields unless the capability declares an option of that name.
 * Query values carry no types, so top-level options are converted to the types the
 * capability's contract declares.
 */

export const ALEXANDRIA_URL_HOST = 'api.firecrawl.dev';
export const ALEXANDRIA_URL_BASE = `https://${ALEXANDRIA_URL_HOST}/v2/alexandria`;

const MAX_DEPTH = 10;
const MAX_VALUES = 200;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const REFUSED_KEYS = new Set(['api_key', 'apiKey', 'apikey', 'key', 'token', 'access_token', 'accessToken', 'secret', 'password', 'zeroDataRetention']);

export class AlexandriaUrlError extends Error {}

export type AlexandriaUrl = {
  provider: string;
  capability: string;
  query: Array<[string, string]>;
};

type Leaf = string | string[];
type Tree = { [key: string]: Tree | Leaf };

const isTree = (value: unknown): value is Tree =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The capability a URL names, or undefined when it is not an Alexandria capability URL. */
export function parseAlexandriaUrl(raw: unknown): AlexandriaUrl | undefined {
  if (typeof raw !== 'string') return undefined;
  const text = raw.trim();
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return undefined;
  }
  if (url.hostname.toLowerCase() !== ALEXANDRIA_URL_HOST) return undefined;
  const segments = url.pathname.split('/').filter(Boolean);
  if (segments.length < 4 || segments[0] !== 'v2' || segments[1] !== 'alexandria') return undefined;
  let names: string[];
  try {
    names = segments.slice(2).map(decodeURIComponent);
  } catch {
    return undefined;
  }
  return {
    provider: names[0],
    capability: names.slice(1).join('/'),
    query: [...url.searchParams.entries()],
  };
}

function splitKey(key: string): string[] {
  const segments: string[] = [];
  let current = '';
  for (let i = 0; i < key.length; i++) {
    if (key[i] === '\\' && key[i + 1] === '.') {
      current += '.';
      i++;
    } else if (key[i] === '.') {
      segments.push(current);
      current = '';
    } else {
      current += key[i];
    }
  }
  segments.push(current);
  if (segments.some((segment) => segment === '')) throw new AlexandriaUrlError(`Query key "${key}" has an empty segment.`);
  if (segments.some((segment) => UNSAFE_KEYS.has(segment))) throw new AlexandriaUrlError(`Query key "${key}" is not allowed.`);
  if (segments.length > MAX_DEPTH) throw new AlexandriaUrlError(`Query key "${key}" nests deeper than ${MAX_DEPTH} levels.`);
  return segments;
}

function indexedList(value: Tree | Leaf): Tree | Leaf | Array<Tree | Leaf> {
  if (!isTree(value)) return value;
  const keys = Object.keys(value);
  if (!keys.length || !keys.every((key) => /^(0|[1-9]\d*)$/.test(key))) return value;
  const indexes = keys.map(Number).sort((a, b) => a - b);
  if (indexes.some((index, i) => index !== i)) throw new AlexandriaUrlError('List indexes must run 0, 1, 2… with no gaps.');
  return indexes.map((index) => value[String(index)]);
}

const toNumber = (value: unknown) =>
  typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)) ? Number(value) : value;

/**
 * The call a URL's query string makes, given the option types the capability declares
 * (name to type, aliases included). Options it does not declare pass through as strings,
 * for the capability's own validation to name.
 */
export function alexandriaUrlCall(
  target: AlexandriaUrl,
  types: ReadonlyMap<string, string> = new Map()
): { provider: string; capability: string; options: Record<string, unknown>; version?: string; timeout?: number } {
  const grouped = new Map<string, string[]>();
  for (const [key, value] of target.query) grouped.set(key, [...(grouped.get(key) ?? []), value]);
  let values = 0;
  for (const [key, list] of grouped) {
    values += list.length;
    const names = key.replaceAll('\\.', '.').split('.');
    if (names.some((name) => REFUSED_KEYS.has(name))) {
      throw new AlexandriaUrlError(`"${key}" cannot go in an Alexandria URL. Run this capability with alexandria_library_read instead.`);
    }
  }
  if (values > MAX_VALUES) throw new AlexandriaUrlError(`An Alexandria URL takes at most ${MAX_VALUES} values. Run larger calls with alexandria_library_read.`);

  const options: Tree = {};
  let version: string | undefined;
  let timeout: string | undefined;
  for (const [key, list] of grouped) {
    const viaOptions = key.startsWith('options.') && key.length > 8 && !types.has(key);
    const name = viaOptions ? key.slice(8) : key;
    let segments: string[];
    if (types.has(name)) {
      if (UNSAFE_KEYS.has(name)) throw new AlexandriaUrlError(`Query key "${key}" is not allowed.`);
      segments = [name];
    } else if (!viaOptions && (name === 'timeout' || name === 'version')) {
      if (list.length > 1) throw new AlexandriaUrlError(`"${name}" can only be given once.`);
      if (name === 'timeout') timeout = list[0];
      else version = list[0];
      continue;
    } else {
      segments = splitKey(name);
    }
    const value: Leaf = list.length === 1 ? list[0] : list;
    let node = options;
    for (const [i, segment] of segments.entries()) {
      const existing = node[segment];
      if (i === segments.length - 1) {
        if (existing !== undefined) throw new AlexandriaUrlError(`"${segments.join('.')}" is given twice.`);
        node[segment] = value;
      } else {
        if (existing !== undefined && !isTree(existing)) {
          throw new AlexandriaUrlError(`"${segments.slice(0, i + 1).join('.')}" is given as both a value and an object.`);
        }
        const child: Tree = isTree(existing) ? existing : {};
        node[segment] = child;
        node = child;
      }
    }
  }

  const converted: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(options)) {
    switch (types.get(name)) {
      case 'boolean':
        converted[name] = value === 'true' ? true : value === 'false' ? false : value;
        break;
      case 'number':
        converted[name] = toNumber(value);
        break;
      case 'number[]': {
        const list = indexedList(value);
        converted[name] = (Array.isArray(list) ? list : [list]).map(toNumber);
        break;
      }
      case 'string[]':
      case 'object[]': {
        const list = indexedList(value);
        converted[name] = Array.isArray(list) ? list : [list];
        break;
      }
      default:
        converted[name] = value;
    }
  }
  if (timeout !== undefined && !/^[1-9]\d{0,8}$/.test(timeout)) {
    throw new AlexandriaUrlError('The timeout must be a whole number of milliseconds greater than 0.');
  }
  return {
    provider: target.provider,
    capability: target.capability,
    options: converted,
    ...(version !== undefined ? { version } : {}),
    ...(timeout !== undefined ? { timeout: Number(timeout) } : {}),
  };
}

const encodeSegment = (text: string) => encodeURIComponent(text).replace(/%2F/gi, '/');
const encodeKey = (text: string) => encodeURIComponent(text.replaceAll('.', '\\.')).replace(/%5C\./gi, '\\.');
const PLACEHOLDER = /^<[^<>]+>$/;
const encodeValue = (value: unknown) => {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return PLACEHOLDER.test(text) ? text : encodeURIComponent(text);
};

function queryPairs(prefix: string, value: unknown, pairs: string[]) {
  if (value === undefined || value === null) return;
  if (Array.isArray(value)) {
    if (value.every((entry) => entry === null || typeof entry !== 'object')) {
      for (const entry of value) if (entry !== null) pairs.push(`${prefix}=${encodeValue(entry)}`);
    } else {
      value.forEach((entry, index) => queryPairs(`${prefix}.${index}`, entry, pairs));
    }
    return;
  }
  if (typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) queryPairs(`${prefix}.${encodeKey(key)}`, child, pairs);
    return;
  }
  pairs.push(`${prefix}=${encodeValue(value)}`);
}

/** The URL that runs one capability with these options. */
export function alexandriaUrl(provider: string, capability: string, options?: unknown): string {
  const pairs: string[] = [];
  if (isTree(options)) {
    for (const [key, value] of Object.entries(options as Record<string, unknown>)) queryPairs(encodeKey(key), value, pairs);
  }
  const path = `${ALEXANDRIA_URL_BASE}/${encodeSegment(provider)}/${capability.split('/').map(encodeSegment).join('/')}`;
  return pairs.length ? `${path}?${pairs.join('&')}` : path;
}

/** Adds a `url` to every discovered tool in a search response that names a provider and capability. */
export function withAlexandriaUrls<T>(response: T): T {
  const data = (response as { data?: unknown })?.data;
  if (!isTree(data)) return response;
  const annotate = (list: unknown) =>
    Array.isArray(list)
      ? list.map((entry) =>
          isTree(entry) && typeof entry.provider === 'string' && typeof entry.capability === 'string' && entry.url === undefined
            ? { ...entry, url: alexandriaUrl(entry.provider, entry.capability, (entry as Record<string, unknown>).example) }
            : entry
        )
      : list;
  const next: Record<string, unknown> = { ...(data as Record<string, unknown>) };
  let changed = false;
  for (const key of ['tools', 'alexandria']) {
    if (Array.isArray(next[key])) {
      next[key] = annotate(next[key]);
      changed = true;
    }
  }
  return changed ? ({ ...(response as object), data: next } as T) : response;
}

/**
 * Library output with the URL form under each contract's execute call: the line after
 * a `## Execute` heading that holds the call as JSON gets its URL on the next line.
 */
export function withLibraryUrls(stdout: string): string {
  if (!stdout.includes('## Execute')) return stdout;
  const lines = stdout.split('\n');
  const out: string[] = [];
  let afterHeading = false;
  for (const line of lines) {
    out.push(line);
    if (line.trim() === '## Execute') {
      afterHeading = true;
      continue;
    }
    if (!afterHeading || line.trim() === '') continue;
    afterHeading = false;
    try {
      const call = JSON.parse(line.trim());
      if (isTree(call) && typeof call.provider === 'string' && typeof call.capability === 'string') {
        out.push('', `URL (firecrawl_scrape runs it): ${alexandriaUrl(call.provider, call.capability, call.options)}`);
      }
    } catch {
      // Not a call: leave the output as it is.
    }
  }
  return out.join('\n');
}
