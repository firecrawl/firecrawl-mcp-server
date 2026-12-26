// Agents send alexandria_library_search a search phrase as `query`. The tool
// takes a shell command, so the refusal names `command` and shows one built
// from the phrase. The phrases below are the ones ChatGPT sent.
import assert from 'node:assert/strict';
import test from 'node:test';
import { startStdioWithApi } from './helpers/exchange-mcp.mjs';

const call = (client, args) => client.request('tools/call', { name: 'alexandria_library_search', arguments: args });
const libraryCalls = (api) => api.requests.filter((request) => request.body?.alexandria?.capability === 'library');

test('a query sent to alexandria_library_search is refused with the command to send instead', async (t) => {
  const { api, client } = await startStdioWithApi(t);
  const { tools } = await client.request('tools/list');
  const library = tools.find((tool) => tool.name === 'alexandria_library_search');
  assert.deepEqual(Object.keys(library.inputSchema.properties), ['command']);

  for (const [args, word] of [
    [{ query: 'apollo companies/enrich company domain headcount headquarters founding year funding rounds investors', objective: 'Find the structured company enrichment capability for Datadog.' }, 'apollo'],
    [{ query: 'hirebase jobs/search search job postings by role, London location, fintech industry, posted date, salary and application URL' }, 'hirebase'],
    [{ query: 'PyPI package project metadata current version requires_python supported Python classifiers and exact release metadata for pandas' }, 'PyPI'],
    [{ query: 'clinicaltrials-gov clinical-trials/search capability schema search query condition CRISPR status recruiting active not recruiting' }, 'clinicaltrials-gov'],
    [{ query: '' }, '<word>'],
  ]) {
    const result = await call(client, args);
    assert.equal(result.isError, true, JSON.stringify(result));
    const message = `alexandria_library_search takes \`command\`, a shell command over the library, not \`query\`: for example {"command": "grep -ril \\"${word}\\" /library | head -20"}.`;
    assert.equal(result.content[0].text, message);
    assert.equal(result.structuredContent.message, message);
  }
  assert.equal(libraryCalls(api).length, 0);

  const result = await call(client, { command: 'grep -ril "apollo" /library | head -20' });
  assert.notEqual(result.isError, true, JSON.stringify(result));
  assert.deepEqual(libraryCalls(api).map((request) => request.body.alexandria.options), [{ command: 'grep -ril "apollo" /library | head -20' }]);
});
