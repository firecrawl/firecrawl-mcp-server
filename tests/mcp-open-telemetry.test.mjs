// The openTelemetry option: with it on, every request is recorded through the
// global OpenTelemetry API; with it off (the default), nothing is. The tool
// result is the same either way.
import assert from 'node:assert/strict';
import test from 'node:test';
import { trace } from '@opentelemetry/api';
import { z } from 'zod';
import { createFirecrawlMcpServer } from '../dist/server.js';
import { getFreePort, parseSseJson } from './helpers/exchange-mcp.mjs';

const spans = [];

trace.setGlobalTracerProvider({
  getTracer: () => ({
    startSpan(name, options = {}) {
      const span = {
        name,
        attributes: { ...options.attributes },
        ended: false,
        spanContext: () => ({ traceId: '0'.repeat(31) + '1', spanId: '0'.repeat(15) + '1', traceFlags: 1 }),
        setAttribute(key, value) {
          span.attributes[key] = value;
          return span;
        },
        setAttributes(values) {
          Object.assign(span.attributes, values);
          return span;
        },
        setStatus() {
          return span;
        },
        updateName(next) {
          span.name = next;
          return span;
        },
        recordException() {},
        addEvent() {
          return span;
        },
        isRecording: () => true,
        end() {
          span.ended = true;
        },
      };
      spans.push(span);
      return span;
    },
    startActiveSpan() {
      throw new Error('not used');
    },
  }),
});

const echo = {
  name: 'echo_structured',
  description: 'echo',
  parameters: z.object({ text: z.string() }),
  execute: async ({ text }) => ({
    content: [{ type: 'text', text: '1 item.' }],
    structuredContent: { length: text.length },
  }),
};

async function start(t, options) {
  const port = await getFreePort();
  const instance = createFirecrawlMcpServer({
    transport: 'httpStream',
    apiKey: 'fc-open-telemetry-test',
    ...options,
    unstable_hooks: {
      toolFilter: () => false,
      registerExtraTools: (registrar) => registrar.addTool(echo),
    },
  });
  await instance.start({
    transportType: 'httpStream',
    httpStream: { port, host: '127.0.0.1', endpoint: '/mcp', stateless: true },
  });
  t.after(() => instance.stop());
  return port;
}

async function callEcho(port) {
  const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      'mcp-protocol-version': '2025-11-25',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'echo_structured', arguments: { text: 'private words' } },
    }),
  });
  const text = await response.text();
  return (text.startsWith('{') ? JSON.parse(text) : parseSseJson(text)).result;
}

test('off by default: no spans, and the result is unchanged', async (t) => {
  spans.length = 0;
  const port = await start(t, {});
  assert.deepEqual(await callEcho(port), {
    content: [{ type: 'text', text: '1 item.' }],
    structuredContent: { length: 13 },
  });
  assert.equal(spans.length, 0);
});

test('openTelemetry: true records a server span per tools/call with the same result', async (t) => {
  spans.length = 0;
  const port = await start(t, { openTelemetry: true });
  assert.deepEqual(await callEcho(port), {
    content: [{ type: 'text', text: '1 item.' }],
    structuredContent: { length: 13 },
  });
  const call = spans.find((span) => span.name === 'tools/call echo_structured');
  assert.ok(call, JSON.stringify(spans.map((span) => span.name)));
  assert.equal(call.ended, true);
  assert.equal(call.attributes['mcp.method.name'], 'tools/call');
  assert.equal(call.attributes['gen_ai.tool.name'], 'echo_structured');
  assert.equal(call.attributes['gen_ai.operation.name'], 'execute_tool');
  assert.ok(!JSON.stringify(spans.map((span) => span.attributes)).includes('private words'));
});
