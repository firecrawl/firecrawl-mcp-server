/**
 * firecrawl_batch_fs: shell commands over a batch's results, read where they
 * are stored. Alexandria's firecrawl/bash workspace mounts the batch read-only
 * under batch/ and reads its results a page of 100 ops at a time, as a command
 * opens them, so a batch of any size can be searched without loading it into
 * context.
 */

import { z } from 'zod';
import type { ContentResult, McpRuntime, Tool } from './mcp/runtime.js';
import { UserError } from './mcp/runtime.js';
import { BATCH_TOOLS } from './job-runs.js';
import { batchFsOutputSchema, withStructured } from './tool-output.js';

export const BATCH_FS_TOOL = 'firecrawl_batch_fs';

/** Output an agent reads in one call; a longer stdout is cut and says so. */
export const BATCH_FS_STDOUT_MAX = 40_000;
const BATCH_FS_STDERR_MAX = 4_000;

export const BATCH_FS_DESCRIPTION =
  "Use this tool first to read batch results in place. Start with head -n 10 batch/index.jsonl, then read selected files. No download needed. Free. Works on any batch up to 10,000 ops, while it runs or after. " +
  'The batch is at batch/: README.md; index.jsonl, one line per op (index, op, target, tag, status, error, resultSizeBytes and its file paths), the place to start; ' +
  'ops/<index>/response.json, the op with its result under .data; ops/<index>/document.md, the page text of a completed scrape or pipe; ' +
  'pages/NNN.jsonl, 100 ops per page, one op per line. Commands: ls, cat, head, tail, grep, find, wc, sort, uniq, cut, tr, sed, awk, jq, with pipes and redirects; no network, python or node. ' +
  'Results load as a command reads them, up to 100 pages and 32 MiB per command. For more, work a range per call (batch/ops/000*/, then 001*) and append what you find to your own file outside batch/, ' +
  'then pass the returned workspaceId to read it; a workspace expires after 5 idle minutes. ' +
  `Output over ${BATCH_FS_STDOUT_MAX.toLocaleString('en-US')} characters is cut: narrow with head, grep or jq. For a downloadable file use ${BATCH_TOOLS.export}.`;

/** The tool's arguments. jobIdPattern is the one the Batch tools check, so all six accept the same IDs. */
export const batchFsSchema = (jobIdPattern: RegExp) => z
  .object({
    jobId: z
      .string()
      .regex(jobIdPattern, `Use the job_... ID returned by ${BATCH_TOOLS.create}.`)
      .describe(`Batch job_... ID returned by ${BATCH_TOOLS.create}.`),
    command: z
      .string()
      .trim()
      .min(1)
      .max(8192)
      .describe('Shell command run in the workspace, e.g. `jq -c \'select(.status=="failed")\' batch/index.jsonl` or `grep -il "pricing" batch/ops/*/document.md`.'),
    workspaceId: z
      .string()
      .regex(/^[A-Za-z0-9._:-]{1,128}$/)
      .optional()
      .describe('workspaceId from an earlier call, to keep the files you wrote there. Omit to start a new workspace.'),
  })
  .strict();

type BatchFsArgs = z.infer<ReturnType<typeof batchFsSchema>>;

/** Runs one firecrawl/bash call and answers its Alexandria envelope, as JSON text. */
export type RunBash = (
  options: Record<string, unknown>,
  context: Parameters<Tool<any>['execute']>[1]
) => Promise<string>;

function cut(text: string, max: number): { text: string; cut: boolean } {
  if (text.length <= max) return { text, cut: false };
  let end = max;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd8_00 && last <= 0xdb_ff) end -= 1;
  return { text: text.slice(0, end), cut: true };
}

export function batchFsText({ stdout, stderr, exitCode }: { stdout: string; stderr: string; exitCode: number }): string {
  return [stdout, stderr ? `[stderr]\n${stderr}` : '', exitCode === 0 ? '' : `[exit ${exitCode}]`]
    .filter(Boolean)
    .join('\n');
}

export function registerBatchFsTool<S extends Record<string, unknown> | undefined>(
  server: Pick<McpRuntime<S>, 'addTool'>,
  options: { canList: (session?: S) => boolean; runBash: RunBash; jobIdPattern: RegExp }
): void {
  server.addTool({
    name: BATCH_FS_TOOL,
    annotations: {
      title: 'Read Firecrawl batch results',
      // The batch is mounted read-only. A redirect can write to the tool's own private scratch
      // workspace, which expires after 5 idle minutes; nothing outside it changes.
      readOnlyHint: true,
      openWorldHint: false, // No network: commands see the batch and the workspace only.
      destructiveHint: false,
      idempotentHint: false,
    },
    canList: options.canList,
    description: BATCH_FS_DESCRIPTION,
    outputSchema: batchFsOutputSchema,
    parameters: batchFsSchema(options.jobIdPattern),
    execute: async (args: unknown, context): Promise<ContentResult> => {
      const { jobId, command, workspaceId } = args as BatchFsArgs;
      const envelope = JSON.parse(
        await options.runBash({ batchId: jobId, command, ...(workspaceId ? { workspaceId } : {}) }, context)
      );
      const entry = envelope?.data?.alexandria?.[0];
      const data = entry?.data;
      if (entry?.error || typeof data?.exitCode !== 'number') {
        const code = typeof entry?.error?.code === 'string' ? entry.error.code : undefined;
        let message = typeof entry?.error?.message === 'string' ? entry.error.message : 'The batch workspace returned no result.';
        if (code === 'workspace_unavailable' && workspaceId) {
          message += ' Call again without workspaceId to start a new workspace.';
        } else if (code === 'virtual_mount_budget') {
          message += ` One command reads up to 100 pages and 32 MiB of results: work a range of batch/ops/ or batch/pages/ per call and append to a file.`;
        }
        throw new UserError(message, { success: false, message, ...(code ? { error: { code } } : {}), requestId: envelope?.requestId });
      }
      const out = cut(typeof data.stdout === 'string' ? data.stdout : '', BATCH_FS_STDOUT_MAX);
      const err = cut(typeof data.stderr === 'string' ? data.stderr : '', BATCH_FS_STDERR_MAX);
      const notices = [
        err.cut
          ? `stderr was cut at ${BATCH_FS_STDERR_MAX.toLocaleString('en-US')} of ${data.stderr.length.toLocaleString('en-US')} characters; send 2> errors.txt and read it in parts.`
          : '',
        out.cut
          ? `stdout was cut at ${BATCH_FS_STDOUT_MAX.toLocaleString('en-US')} of ${data.stdout.length.toLocaleString('en-US')} characters. Narrow the command, or write the output to a file and read it in parts with sed -n or head.`
          : '',
      ].filter(Boolean);
      const stderr = [err.text, ...notices].filter(Boolean).join('\n');
      const result = { stdout: out.text, stderr, exitCode: data.exitCode as number };
      const workspace = typeof data.workspaceId === 'string' ? `\n[workspaceId: ${data.workspaceId}]` : '';
      return withStructured(batchFsText(result) + workspace, {
        ...result,
        ...(out.cut || err.cut ? { truncated: true } : {}),
        ...(typeof data.workspaceId === 'string' ? { workspaceId: data.workspaceId } : {}),
        ...(typeof data.expiresAt === 'string' ? { expiresAt: data.expiresAt } : {}),
      });
    },
  });
}
