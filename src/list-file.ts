/**
 * The list tools (jobs_search, people_company_search) answer Claude's apps with
 * the whole result as an attached JSON file and a short summary, and every
 * other client with the JSON answer inline, unchanged. The client decides it;
 * there is no setting.
 */

import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { type ContentResult } from './mcp/runtime.js';
import { type McpClient, type OriginSession, userAgentProduct } from './origin';
import { withStructured } from './tool-output';

// Claude Code names itself claude-code. Claude's chat apps, on the web and on the
// desktop, call tools from Anthropic's backend under the name claude-code too,
// and list tools as Anthropic/ClaudeAI or Anthropic/Toolbox. The User-Agent
// counts only when no name is known: claude-code, or Claude-User from that backend.
const CLAUDE_CLIENT_NAMES = ['claude-code', 'Anthropic/ClaudeAI', 'Anthropic/Toolbox'];
const CLAUDE_USER_AGENT_PRODUCTS = ['claude-code', 'claude-user'];

export function isClaudeApp(client: McpClient, session: OriginSession | undefined): boolean {
  const name = client?.version?.name ?? session?.initializeClient?.name;
  return name === undefined ? CLAUDE_USER_AGENT_PRODUCTS.includes(userAgentProduct(session?.clientUserAgent)) : CLAUDE_CLIENT_NAMES.includes(name);
}

export const columnsField = z.array(z.string()).optional().describe('When the rows come back as an attached JSON file: the columns of its rows; results then holds the first three rows.');

const PREVIEW_ROWS = 3;

function cell(value: unknown): string {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'string' ? value : typeof value === 'object' ? JSON.stringify(value) : String(value);
  return /[",\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
}

/** Columns are every key the rows carry, in the order they first appear. */
function toCsv(rows: Record<string, unknown>[]): { columns: string[]; csv: string } {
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
 * The tool's answer: inline JSON, or for a file, the JSON answer attached as
 * application/json with the other fields, the columns and the first three rows
 * in the text. An answer without a flat results list (a count, or rows grouped
 * by employer) always comes back inline.
 */
export function listResult(tool: string, data: any, file: boolean): ContentResult {
  if (!file || !isRow(data) || !Array.isArray(data.results) || !data.results.every(isRow) || data.employers !== undefined)
    return withStructured(JSON.stringify(data), data);
  const { results, ...rest } = data as { results: Record<string, unknown>[] } & Record<string, unknown>;
  const { columns } = toCsv(results);
  const filename = tool + '-' + randomUUID().slice(0, 8) + '.json';
  const summary = [
    metaLines(rest),
    results.length + ' rows, columns: ' + columns.join(', ') + '.',
    results.length > PREVIEW_ROWS ? 'First ' + PREVIEW_ROWS + ' rows:' : 'Rows:',
    toCsv(results.slice(0, PREVIEW_ROWS)).csv.trimEnd(),
    'The full result, all ' + results.length + ' rows as JSON, is in the attached file ' + filename + '.',
  ]
    .filter(Boolean)
    .join('\n');
  return {
    content: [
      { type: 'text', text: summary },
      { type: 'resource', resource: { uri: 'firecrawl://results/' + filename, mimeType: 'application/json', blob: Buffer.from(JSON.stringify(data)).toString('base64') } },
    ],
    structuredContent: { ...rest, columns, results: results.slice(0, PREVIEW_ROWS) },
  };
}
