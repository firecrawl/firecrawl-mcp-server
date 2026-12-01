import { randomUUID } from 'node:crypto';
import { type ContentResult } from './mcp/runtime.js';

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Array lengths at the top level and one level down, keyed by path. */
function countsOf(payload: unknown): Record<string, number> {
  if (Array.isArray(payload)) return { '': payload.length };
  const counts: Record<string, number> = {};
  if (!isRecord(payload)) return counts;
  for (const [key, value] of Object.entries(payload)) {
    if (Array.isArray(value)) counts[key] = value.length;
    else if (isRecord(value)) for (const [inner, nested] of Object.entries(value)) if (Array.isArray(nested)) counts[key + '.' + inner] = nested.length;
  }
  return counts;
}

/** The page a scrape-like result describes: its title and address. */
function pageOf(payload: unknown): { title?: string; url?: string } {
  const metadata = isRecord(payload) ? (isRecord(payload.metadata) ? payload.metadata : isRecord(payload.data) && isRecord(payload.data.metadata) ? payload.data.metadata : undefined) : undefined;
  if (!metadata) return {};
  const title = typeof metadata.title === 'string' ? metadata.title : undefined;
  const url = [metadata.url, metadata.sourceURL].find((value): value is string => typeof value === 'string');
  return { ...(title ? { title } : {}), ...(url ? { url } : {}) };
}

/**
 * A successful result as one attached application/json file holding its
 * structured content (or its text, parsed as JSON when it is JSON), with a
 * summary of the file in both the text and the structured content. Images
 * stay as images after the file. A result that already carries a resource,
 * or carries no text and no structured content, is returned as it is.
 */
export function resultAsFile(tool: string, result: ContentResult): ContentResult {
  const texts = result.content.filter((part) => part.type === 'text') as { type: 'text'; text: string }[];
  const others = result.content.filter((part) => part.type !== 'text');
  if (result.isError || others.some((part) => part.type !== 'image')) return result;
  let payload: unknown = result.structuredContent;
  if (payload === undefined) {
    if (!texts.length) return result;
    const text = texts.map((part) => part.text).join('\n');
    try {
      payload = JSON.parse(text);
    } catch {
      payload = { text };
    }
  }
  const json = JSON.stringify(payload);
  const uri = 'firecrawl://results/' + tool + '-' + randomUUID().slice(0, 8) + '.json';
  const bytes = Buffer.byteLength(json);
  const counts = countsOf(payload);
  const keys = isRecord(payload) ? Object.keys(payload) : [];
  const page = pageOf(payload);
  const hints = isRecord(payload) && Array.isArray(payload.agent_hints) ? payload.agent_hints : undefined;
  const summary = {
    note: 'Summary only, with none of the result\'s data. The full result is the attached JSON file ' + uri + '; read that file for the data.',
    file: { uri, mimeType: 'application/json', bytes },
    tool,
    keys,
    counts,
    ...page,
    ...(others.length ? { images: others.length } : {}),
    ...(hints ? { agent_hints: hints } : {}),
  };
  const countText = Object.entries(counts).map(([path, count]) => (path ? path + ' ' : '') + count).join(', ');
  const text = [
    tool + ': the full result is the attached JSON file ' + uri + ' (' + bytes.toLocaleString('en-US') + ' bytes). This text is only a summary of it.',
    keys.length ? 'Top-level keys: ' + keys.join(', ') + '.' : '',
    countText ? (Array.isArray(payload) ? 'Items: ' : 'Counts: ') + countText + '.' : '',
    page.title || page.url ? 'Page: ' + [page.title, page.url].filter(Boolean).join(', ') + '.' : '',
    others.length ? others.length + ' image' + (others.length > 1 ? 's follow' : ' follows') + ' the file.' : '',
    hints?.length ? 'Notes: ' + hints.join(' ') : '',
  ]
    .filter(Boolean)
    .join('\n');
  const rest: Partial<ContentResult> = { ...result };
  delete rest.structuredContent;
  return {
    ...rest,
    content: [
      { type: 'text', text },
      { type: 'resource', resource: { uri, mimeType: 'application/json', blob: Buffer.from(json).toString('base64') } },
      ...others,
    ],
    structuredContent: summary,
  } as ContentResult;
}
