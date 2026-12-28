// firecrawl_batch_fs runs a shell command over a batch's results through
// Alexandria's firecrawl/bash, which mounts the batch under batch/.
import assert from 'node:assert/strict';
import test from 'node:test';
import { startStdioWithApi } from './helpers/exchange-mcp.mjs';

const call = (client, args) => client.request('tools/call', { name: 'firecrawl_batch_fs', arguments: args });
const bashCalls = (api) => api.requests.filter((request) => request.body?.alexandria?.capability === 'bash');
const answer = (data) => ({ provider: 'firecrawl', capability: 'bash', creditsCost: 0, data });

test('firecrawl_batch_fs is listed beside the other Batch tools and is not always loaded', async (t) => {
  const { client } = await startStdioWithApi(t);
  const { tools } = await client.request('tools/list');
  const fs = tools.find((tool) => tool.name === 'firecrawl_batch_fs');
  assert.ok(fs, 'firecrawl_batch_fs is listed');
  assert.ok(tools.some((tool) => tool.name === 'firecrawl_batch_export'));
  assert.deepEqual(Object.keys(fs.inputSchema.properties), ['jobId', 'command', 'workspaceId']);
  assert.deepEqual(fs.inputSchema.required, ['jobId', 'command']);
  assert.equal(fs.annotations.readOnlyHint, true);
  assert.equal(fs._meta?.['anthropic/alwaysLoad'], undefined);
});

test('a command mounts the batch and answers its output with the workspace to reuse', async (t) => {
  const { api, client } = await startStdioWithApi(t, {
    bash: () => answer({ stdout: '3\n', stderr: '', exitCode: 0, workspaceId: 'ws_1', expiresAt: '2026-12-28T20:05:00Z' }),
  });
  const result = await call(client, { jobId: 'job_0123456789abcdef', command: 'wc -l < batch/index.jsonl' });
  assert.notEqual(result.isError, true, JSON.stringify(result));
  assert.deepEqual(result.structuredContent, {
    stdout: '3\n',
    stderr: '',
    exitCode: 0,
    workspaceId: 'ws_1',
    expiresAt: '2026-12-28T20:05:00Z',
  });
  assert.equal(result.content[0].text, '3\n\n[workspaceId: ws_1]');

  const reused = await call(client, { jobId: 'job_0123456789abcdef', command: 'cat found.txt', workspaceId: 'ws_1' });
  assert.notEqual(reused.isError, true, JSON.stringify(reused));
  assert.deepEqual(bashCalls(api).map((request) => request.body.alexandria), [
    { provider: 'firecrawl', capability: 'bash', options: { batchId: 'job_0123456789abcdef', command: 'wc -l < batch/index.jsonl' } },
    { provider: 'firecrawl', capability: 'bash', options: { batchId: 'job_0123456789abcdef', command: 'cat found.txt', workspaceId: 'ws_1' } },
  ]);
});

test('a long stdout is cut and says how to read the rest', async (t) => {
  const { client } = await startStdioWithApi(t, {
    bash: () => answer({ stdout: 'x'.repeat(50_000), stderr: '', exitCode: 0, workspaceId: 'ws_1' }),
  });
  const result = await call(client, { jobId: 'job_0123456789abcdef', command: 'cat batch/pages/000.jsonl' });
  assert.equal(result.structuredContent.truncated, true);
  assert.equal(result.structuredContent.stdout.length, 40_000);
  assert.match(result.structuredContent.stderr, /cut at 40,000 of 50,000 characters/);
});

test('a refusal from the workspace is relayed with what to do next', async (t) => {
  const { client } = await startStdioWithApi(t, {
    bash: (options) =>
      options.workspaceId
        ? { provider: 'firecrawl', capability: 'bash', error: { code: 'workspace_unavailable', message: 'Workspace expired or is unavailable to this caller.' } }
        : { provider: 'firecrawl', capability: 'bash', error: { code: 'virtual_mount_budget', message: 'Command exceeded virtual mount read budget; narrow your query to fewer items.' } },
  });
  const expired = await call(client, { jobId: 'job_0123456789abcdef', command: 'ls', workspaceId: 'ws_old' });
  assert.equal(expired.isError, true);
  assert.match(expired.content[0].text, /Call again without workspaceId/);

  const budget = await call(client, { jobId: 'job_0123456789abcdef', command: 'cat batch/pages/*.jsonl' });
  assert.equal(budget.isError, true);
  assert.match(budget.content[0].text, /up to 100 pages and 32 MiB/);
});

test('a malformed batch ID is refused before any call', async (t) => {
  const { api, client } = await startStdioWithApi(t, { bash: () => answer({ stdout: '', stderr: '', exitCode: 0 }) });
  const result = await call(client, { jobId: 'my-batch', command: 'ls' }).catch((error) => ({ isError: true, error }));
  assert.equal(result.isError, true);
  assert.equal(bashCalls(api).length, 0);
});

test('a well-formed batch ID the caller cannot see is relayed as unavailable', async (t) => {
  const { client } = await startStdioWithApi(t, {
    bash: () => ({ provider: 'firecrawl', capability: 'bash', error: { code: 'batch_unavailable', message: 'No batch with this ID is available to this caller.' } }),
  });
  const result = await call(client, { jobId: 'job_0123456789abcdef', command: 'ls' });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /No batch with this ID is available/);
});

test('a cut stderr says so and marks the result truncated', async (t) => {
  const { client } = await startStdioWithApi(t, {
    bash: () => answer({ stdout: 'ok\n', stderr: 'e'.repeat(5_000), exitCode: 2, workspaceId: 'ws_1' }),
  });
  const result = await call(client, { jobId: 'job_0123456789abcdef', command: 'grep -r x batch' });
  assert.equal(result.structuredContent.truncated, true);
  assert.equal(result.structuredContent.stdout, 'ok\n');
  assert.match(result.structuredContent.stderr, /stderr was cut at 4,000 of 5,000 characters/);
});
