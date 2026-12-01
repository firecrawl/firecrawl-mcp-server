/**
 * Output shapes for tools that return a list of rows (jobs_search,
 * people_company_search): the JSON answer as is, the rows as CSV text, or the
 * rows as an attached CSV file with a short summary.
 *
 * FIRECRAWL_MCP_LIST_OUTPUT set to json, csv or file sets the default shape and
 * offers the `output` parameter. Set to csv-only or file-only, every list result
 * takes that shape and `output` is not offered. Unset, the tools keep their JSON
 * answer and do not offer it.
 */

import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { type ContentResult } from './mcp/runtime.js';
import { withStructured } from './tool-output';

const SHAPES = ['json', 'csv', 'file'] as const;
export type ListOutput = (typeof SHAPES)[number];

const FIXED: Record<string, ListOutput> = { 'csv-only': 'csv', 'file-only': 'file' };

export interface ListOutputSetting {
  offered: boolean;
  fallback: ListOutput;
}

export function listOutputSetting(value = process.env.FIRECRAWL_MCP_LIST_OUTPUT): ListOutputSetting {
  const shape = value?.trim().toLowerCase() ?? '';
  if (FIXED[shape]) return { offered: false, fallback: FIXED[shape] };
  return SHAPES.includes(shape as ListOutput) ? { offered: true, fallback: shape as ListOutput } : { offered: false, fallback: 'json' };
}

/**
 * The output schema a list tool declares. A CSV answer carries its rows in the
 * text block alone, with no structured content, and a client refuses a result
 * without structured content from a tool that declares an output schema, so no
 * schema is declared wherever a CSV answer can be served. The file shape's
 * schema names its columns.
 */
export function listOutputSchema<T extends z.ZodObject>(setting: ListOutputSetting, schema: T) {
  if (setting.offered || setting.fallback === 'csv') return undefined;
  return setting.fallback === 'file' ? schema.extend({ columns: columnsField }) : schema;
}

export function outputParameter(setting: ListOutputSetting) {
  return z
    .enum(SHAPES)
    .optional()
    .describe(
      'How the rows come back, default "' + setting.fallback + '": "json" for full records, "csv" for a compact table in the text, or "file" for the table as an attached CSV file with a short preview, best for many rows to save or process rather than read.'
    );
}

export const columnsField = z.array(z.string()).optional().describe('When the rows come back as an attached CSV file: the columns of the table; results then holds its first three rows.');

const PREVIEW_ROWS = 3;
const RESULTS = 'firecrawl://results/';

/** The attached file is never stored: a read of its URI says where its contents went. */
export function unservedResultFile(uri: string): string | undefined {
  if (!uri.startsWith(RESULTS)) return undefined;
  const rows = new URL(uri).searchParams.get('rows');
  return 'This file is not stored on the server; its full contents' + (rows ? ' (' + rows + ' rows)' : '') + ' were embedded in the tool result that named it.';
}

function cell(value: unknown): string {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'string' ? value : typeof value === 'object' ? JSON.stringify(value) : String(value);
  return /[",\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
}

/** Columns are every key the rows carry, in the order they first appear. */
export function toCsv(rows: Record<string, unknown>[]): { columns: string[]; csv: string } {
  const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))];
  const lines = [columns.map(cell).join(','), ...rows.map((row) => columns.map((column) => cell(row[column])).join(','))];
  return { columns, csv: lines.join('\n') + '\n' };
}

function metaLines(rest: Record<string, unknown>): string {
  return Object.entries(rest)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => key + ': ' + (typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value)))
    .join('\n');
}

const isRow = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The tool's answer in the requested shape. JSON is the answer exactly as before.
 * An answer without a flat results list (a count, or rows grouped by employer)
 * always comes back as JSON.
 */
export function listResult(tool: string, data: any, output: ListOutput): ContentResult {
  if (output === 'json' || !isRow(data) || !Array.isArray(data.results) || !data.results.every(isRow) || data.employers !== undefined)
    return withStructured(JSON.stringify(data), data);
  const { results, ...rest } = data as { results: Record<string, unknown>[] } & Record<string, unknown>;
  const { columns, csv } = toCsv(results);
  const head = metaLines(rest);

  if (output === 'csv') return { content: [{ type: 'text', text: (head ? head + '\n\n' : '') + csv }] };

  const filename = tool + '-' + randomUUID().slice(0, 8) + '.csv';
  const summary = [
    head,
    results.length + ' rows, columns: ' + columns.join(', ') + '.',
    results.length > PREVIEW_ROWS ? 'First ' + PREVIEW_ROWS + ' rows:' : 'Rows:',
    toCsv(results.slice(0, PREVIEW_ROWS)).csv.trimEnd(),
    'The full table, all ' + results.length + ' rows, is in the attached file ' + filename + '.',
  ]
    .filter(Boolean)
    .join('\n');
  return {
    content: [
      { type: 'text', text: summary },
      { type: 'resource', resource: { uri: RESULTS + filename + '?rows=' + results.length, mimeType: 'text/csv', text: csv } },
    ],
    structuredContent: { ...rest, columns, results: results.slice(0, PREVIEW_ROWS) },
  };
}
