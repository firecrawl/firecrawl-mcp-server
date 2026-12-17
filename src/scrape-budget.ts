import type { ContentResult } from './mcp/runtime.js';
import { structuredText } from './tool-output.js';

/**
 * A byte cap on `firecrawl_scrape` page results, for every client.
 *
 * A scrape result carries the page twice: as pretty-printed JSON in the text
 * block and as the same object in `structuredContent`. Some clients refuse a
 * message above a fixed size (the Python MCP SDK's default Server-Sent Event
 * limit is 1 MiB), so a page of about 500 KB of markdown failed there even
 * though it fits once. A result within the budget is sent as it always was.
 * Above it, the page is sent once, in `structuredContent`, which Claude Code
 * and Codex read in place of the text and which the hosted service turns into
 * an attached file; the text block keeps every small field and says where the
 * large ones are. A page too large to send even once has its content fields
 * cut to one shared length, marked where they were cut, with a `warning` on
 * how to read the rest.
 */
export const SCRAPE_RESULT_BYTE_BUDGET = 900_000;

/** Fields cut to fit, in the order the page content usually sits in them. */
const CUT_FIELDS = ['markdown', 'html', 'rawHtml', 'summary', 'links', 'linksWithText', 'images'];

/** A text-block value over this many bytes of JSON is replaced with a pointer to `structuredContent`. */
const TEXT_FIELD_MAX_BYTES = 1_000;

/** Page metadata stays in the text block; only in the last resort is metadata over this size left out. */
const METADATA_MAX_BYTES = 100_000;

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value ?? null));

export function resultBytes(result: ContentResult): number {
  return Buffer.byteLength(JSON.stringify(result));
}

function cutString(value: string, limit: number, url: string | undefined): string {
  let cut = value.slice(0, limit);
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  const where = url ? ` of ${url}` : '';
  return `${cut}\n\n[Truncated: ${cut.length} of ${value.length} characters${where} shown. See warning for how to read the rest.]`;
}

function cutArray(value: unknown[], limit: number): unknown[] {
  let used = 0;
  let kept = 0;
  for (const item of value) {
    used += JSON.stringify(item ?? null).length + 1;
    if (used > limit) break;
    kept += 1;
  }
  return value.slice(0, kept);
}

function pageUrl(data: Json): string | undefined {
  const metadata = isRecord(data.metadata) ? data.metadata : {};
  return [metadata.url, metadata.sourceURL].find((value): value is string => typeof value === 'string');
}

/** An unparsed file the API returned in rawHtml as base64: cutting it would leave bytes no one can use. */
function isBase64Body(value: string): boolean {
  return /^[A-Za-z0-9+/\r\n]+={0,2}$/.test(value.slice(0, 4096)) && !value.includes('<');
}

/**
 * The data with every cut field longer than `limit` characters (or JSON
 * characters, for a list) cut to it. A base64 file body in rawHtml is left out
 * (null) instead.
 */
function cutData(data: Json, limit: number): { data: Json; cut: string[]; omitted: string[] } {
  const url = pageUrl(data);
  const out: Json = { ...data };
  const cut: string[] = [];
  const omitted: string[] = [];
  for (const field of CUT_FIELDS) {
    const value = data[field];
    if (typeof value === 'string' && value.length > limit) {
      if (field === 'rawHtml' && isBase64Body(value)) {
        out[field] = null;
        omitted.push(field);
      } else {
        out[field] = cutString(value, limit, url);
        cut.push(field);
      }
    } else if (Array.isArray(value) && JSON.stringify(value).length > limit) {
      out[field] = cutArray(value, limit);
      cut.push(field);
    }
  }
  return { data: out, cut, omitted };
}

/** The text block: the data with each large value replaced by a pointer to `structuredContent`. */
function pointerText(data: Json, warning: string): string {
  const text: Json = {};
  for (const [key, value] of Object.entries(data)) {
    if (key === 'warning' || key === 'metadata' || jsonBytes(value) <= TEXT_FIELD_MAX_BYTES) {
      text[key] = value;
    } else if (typeof value === 'string') {
      text[key] = `[${value.length} characters, in structuredContent.${key}]`;
    } else if (Array.isArray(value)) {
      text[key] = `[${value.length} items, in structuredContent.${key}]`;
    } else {
      text[key] = `[${jsonBytes(value)} bytes of JSON, in structuredContent.${key}]`;
    }
  }
  text.warning = warning;
  return JSON.stringify(text, null, 2);
}

function withWarning(data: Json, note: string): string {
  return typeof data.warning === 'string' && data.warning ? `${data.warning} ${note}` : note;
}

/** The largest n in [low, high] that fits, to within `step` (each try serializes the whole result). */
function largestFitting(low: number, high: number, fits: (n: number) => boolean, step = 1): number {
  while (high - low >= step) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(mid)) low = mid;
    else high = mid - 1;
  }
  return low;
}

/** A URL-mode scrape result that serializes to at most `budget` bytes. */
export function fitScrapeResult(data: unknown, budget = SCRAPE_RESULT_BYTE_BUDGET): ContentResult {
  const whole = structuredText(data);
  if (!isRecord(data) || resultBytes(whole) <= budget) return whole;

  const once = (structured: Json, note: string): ContentResult => {
    const warning = withWarning(structured, note);
    const withNote = { ...structured, warning };
    return {
      content: [{ type: 'text', text: pointerText(withNote, warning) }],
      structuredContent: withNote,
    };
  };
  const sentOnce = `This page is large, so its content is sent once, in this result's structuredContent, rather than also in the text block. The text block's bracketed values point to the structuredContent field that holds each one.`;
  const single = once(data, sentOnce);
  if (resultBytes(single) <= budget) return single;

  const url = pageUrl(data);
  const howToRead = `To read a part that was cut, call firecrawl_scrape on ${url ?? 'this URL'} again with includeTags set to CSS selectors for that part (or excludeTags for parts you do not need), or with onlyMainContent true; ask only for the formats you need.`;
  const fileNote = `rawHtml held the unparsed file as base64, which cannot be cut, so it was left out (null); call firecrawl_scrape on ${url ?? 'this URL'} with formats ["file"] for the file, or without an empty parsers list to read it as markdown.`;
  const build = (limit: number) => {
    const { data: cut, cut: fields, omitted } = cutData(data, limit);
    const notes = [sentOnce];
    if (fields.length) {
      notes.push(`The page is still larger than ${budget} bytes, so ${fields.join(', ')} ${fields.length > 1 ? 'were' : 'was'} cut to fit; a string that was cut ends with a [Truncated: ...] marker. ${howToRead}`);
    }
    if (omitted.length) notes.push(fileNote);
    return once(cut, notes.join(' '));
  };
  const longest = Math.max(
    0,
    ...CUT_FIELDS.map((field) => {
      const value = data[field];
      if (typeof value === 'string') return value.length;
      return Array.isArray(value) ? JSON.stringify(value).length : 0;
    })
  );
  const fits = (limit: number) => resultBytes(build(limit)) <= budget;
  if (fits(0)) return build(largestFitting(0, longest, fits, 1_000));

  // Even without page content the result is too large: leave out every other large field too.
  const { data: empty } = cutData(data, 0);
  const left: string[] = [];
  const kept: Json = {};
  for (const [key, value] of Object.entries(empty)) {
    const limit = key === 'metadata' ? METADATA_MAX_BYTES : TEXT_FIELD_MAX_BYTES;
    if (key !== 'warning' && jsonBytes(value) > limit) {
      kept[key] = null;
      left.push(key);
    } else {
      kept[key] = value;
    }
  }
  const leftOut = left.length ? ` ${left.join(', ')} ${left.length > 1 ? 'were' : 'was'} left out (null).` : '';
  return once(kept, `This page result was larger than ${budget} bytes even without its content, so its content was cut to nothing.${leftOut} ${howToRead}${isRecord(data) && typeof data.rawHtml === 'string' && isBase64Body(data.rawHtml) ? ` ${fileNote}` : ''}`);
}
