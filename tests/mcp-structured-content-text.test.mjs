// Tool-result shapes with structuredContent, pinned across SDK upgrades. The
// runtime answers tools/call itself on the low-level Server, so a result keeps
// exactly the content blocks its tool returned: the SDK adds no text block of
// its own, and a result an extension answers without content is sent with
// `content: []`. Each shape is checked on protocol revisions 2025-11-25 and
// 2026-07-28.
import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import { createFirecrawlMcpServer, UserError } from '../dist/server.js';
import { getFreePort, parseSseJson } from './helpers/exchange-mcp.mjs';

const PAYLOAD = { success: true, data: { id: 'abc', count: 2 } };
const PAYLOAD_JSON = JSON.stringify(PAYLOAD);
const OUTPUT_SCHEMA = z.object({
  success: z.boolean(),
  data: z.object({ id: z.string(), count: z.number() }),
});
const EXTENSION = 'com.example/answers';

const tool = (name, fields) => ({
  name,
  description: name,
  parameters: z.object({}),
  ...fields,
});

const tools = [
  tool('text_and_structured', {
    outputSchema: OUTPUT_SCHEMA,
    execute: async () => ({ content: [{ type: 'text', text: PAYLOAD_JSON }], structuredContent: PAYLOAD }),
  }),
  tool('summary_and_structured', {
    outputSchema: OUTPUT_SCHEMA,
    execute: async () => ({ content: [{ type: 'text', text: '2 items.' }], structuredContent: PAYLOAD }),
  }),
  tool('empty_content_structured', {
    outputSchema: OUTPUT_SCHEMA,
    execute: async () => ({ content: [], structuredContent: PAYLOAD }),
  }),
  tool('object_with_output_schema', {
    outputSchema: OUTPUT_SCHEMA,
    execute: async () => PAYLOAD,
  }),
  tool('user_error_extras', {
    execute: async () => {
      throw new UserError('Refused.', { code: 'REFUSED', message: 'Refused.' });
    },
  }),
  tool('early_refusal', {
    beforeValidate: () => ({
      content: [{ type: 'text', text: 'Refused early.' }],
      isError: true,
      structuredContent: { code: 'EARLY', message: 'Refused early.' },
    }),
    execute: async () => 'unreachable',
  }),
  tool('extension_answered', {
    execute: async () => 'unreachable',
  }),
];

const answeringExtension = {
  id: EXTENSION,
  callTool: async (call) =>
    call.name === 'extension_answered' ? { structuredContent: PAYLOAD } : undefined,
};

const EXPECTED = {
  text_and_structured: {
    content: [{ type: 'text', text: PAYLOAD_JSON }],
    structuredContent: PAYLOAD,
  },
  summary_and_structured: {
    content: [{ type: 'text', text: '2 items.' }],
    structuredContent: PAYLOAD,
  },
  empty_content_structured: { content: [], structuredContent: PAYLOAD },
  object_with_output_schema: {
    content: [{ type: 'text', text: PAYLOAD_JSON }],
    structuredContent: PAYLOAD,
  },
  user_error_extras: {
    content: [{ type: 'text', text: 'Refused.' }],
    isError: true,
    structuredContent: { code: 'REFUSED', message: 'Refused.' },
  },
  early_refusal: {
    content: [{ type: 'text', text: 'Refused early.' }],
    isError: true,
    structuredContent: { code: 'EARLY', message: 'Refused early.' },
  },
};

async function start(t) {
  const port = await getFreePort();
  const instance = createFirecrawlMcpServer({
    transport: 'httpStream',
    apiKey: 'fc-structured-content-test',
    modernProtocol: true,
    unstable_hooks: {
      toolFilter: () => false,
      registerExtraTools: (registrar) => tools.forEach((entry) => registrar.addTool(entry)),
      extensions: [answeringExtension],
    },
  });
  await instance.start({
    transportType: 'httpStream',
    httpStream: { port, host: '127.0.0.1', endpoint: '/mcp', stateless: true },
  });
  t.after(() => instance.stop());
  return port;
}

async function callTool(port, name, { modern }) {
  const params = modern
    ? {
        name,
        arguments: {},
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'structured-content-test', version: '1.0.0' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      }
    : { name, arguments: {} };
  const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      'mcp-method': 'tools/call',
      'mcp-name': name,
      'mcp-protocol-version': modern ? '2026-07-28' : '2025-11-25',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params }),
  });
  const text = await response.text();
  const body = text.startsWith('{') ? JSON.parse(text) : parseSseJson(text);
  assert.equal(response.status, 200, text);
  assert.equal(body.error, undefined, text);
  const { resultType: _resultType, _meta: _resultMeta, ...result } = body.result;
  return result;
}

for (const modern of [false, true]) {
  const era = modern ? '2026-07-28' : '2025-11-25';
  for (const [name, expected] of Object.entries(EXPECTED)) {
    test(`${era}: ${name} keeps the content blocks the tool returned`, async (t) => {
      const port = await start(t);
      assert.deepEqual(await callTool(port, name, { modern }), expected);
    });
  }
}

test('2026-07-28: a result an extension answers with only structuredContent gets no text block', async (t) => {
  const port = await start(t);
  assert.deepEqual(await callTool(port, 'extension_answered', { modern: true }), {
    content: [],
    structuredContent: PAYLOAD,
  });
});
