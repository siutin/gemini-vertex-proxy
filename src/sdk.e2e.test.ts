/**
 * E2E: the real @google/genai SDK against this proxy.
 *
 * This is the exact usage pattern the project exists for — an official
 * Gemini client with httpOptions.baseUrl pointed at the proxy, backed by a
 * scripted fake upstream. Exercises SDK-side request serialization, response
 * parsing, streaming iteration, and error mapping end to end.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { GoogleGenAI, ApiError } from '@google/genai';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createServer, type ProxyConfig } from './server.js';

let upstream: http.Server;
let proxy: http.Server;
let ai: GoogleGenAI;

let lastUpstream: { headers: http.IncomingHttpHeaders; body: string } | null = null;
let scripted: { status: number; body: string };

const TEXT_NDJSON = [
  '{"type":"text-start","id":"1"}',
  '{"type":"text-delta","id":"1","text":"Hello"}',
  '{"type":"text-delta","id":"1","text":" world"}',
  '{"type":"text-end","id":"1"}',
  '{"type":"finish-step","finishReason":"stop","usage":{"inputTokens":10,"outputTokens":5,"totalTokens":15}}',
  '{"type":"finish","finishReason":"stop","totalUsage":{"inputTokens":10,"outputTokens":5,"totalTokens":15}}',
].join('\n') + '\n';

const TOOL_NDJSON = [
  '{"type":"tool-input-start","id":"call1","toolName":"get_time"}',
  '{"type":"tool-input-delta","id":"call1","delta":"{\\"zone\\":\\"utc\\"}"}',
  '{"type":"tool-input-end","id":"call1"}',
  '{"type":"finish-step","finishReason":"tool-calls","usage":{"inputTokens":8,"outputTokens":3,"totalTokens":11}}',
  '{"type":"finish","totalUsage":{"inputTokens":8,"outputTokens":3,"totalTokens":11}}',
].join('\n') + '\n';

beforeAll(async () => {
  upstream = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      lastUpstream = { headers: req.headers, body };
      res.writeHead(scripted.status, {
        'Content-Type': scripted.status >= 400 ? 'application/json' : 'application/x-ndjson',
      });
      res.end(scripted.body);
    });
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  const upstreamPort = (upstream.address() as AddressInfo).port;

  const config: ProxyConfig = {
    port: 0,
    host: '127.0.0.1',
    upstreamHost: '127.0.0.1',
    upstreamPort,
    upstreamSecure: false,
    upstreamPath: '/alpha/generate',
    ccVersion: '0.41.1',
    debug: false,
    token: 'user_cfg_token',
    cliEnabled: false,
    cliRuntime: 'node',
    cliEntry: '/nonexistent/cli.mjs',
    cliHome: '/tmp/gvp-test-home',
    cliCwd: '/tmp/gvp-test-cwd',
  };
  proxy = createServer(config);
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
  const proxyPort = (proxy.address() as AddressInfo).port;

  ai = new GoogleGenAI({
    apiKey: 'sdk-test-key',
    httpOptions: { baseUrl: `http://127.0.0.1:${proxyPort}` },
  });
});

afterAll(async () => {
  await new Promise((r) => proxy.close(r));
  await new Promise((r) => upstream.close(r));
});

beforeEach(() => {
  scripted = { status: 200, body: TEXT_NDJSON };
  lastUpstream = null;
});

describe('e2e: real @google/genai SDK', () => {
  it('generateContent returns parsed text and usage', async () => {
    const resp = await ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: 'Hi',
    });
    expect(resp.text).toBe('Hello world');
    expect(resp.usageMetadata?.totalTokenCount).toBe(15);
    expect(resp.candidates?.[0]?.finishReason).toBe('STOP');

    // the SDK's key isn't a user_ token, so the configured token is sent upstream
    expect(lastUpstream!.headers['authorization']).toBe('Bearer user_cfg_token');
    const cc = JSON.parse(lastUpstream!.body) as { params: { model: string } };
    expect(cc.params.model).toBe('deepseek/deepseek-v4.1-flash');
  });

  it('generateContentStream iterates SSE chunks via the SDK', async () => {
    const stream = await ai.models.generateContentStream({
      model: 'gemini-2.5-flash',
      contents: 'Hi',
    });
    const chunks = [];
    let text = '';
    for await (const chunk of stream) {
      chunks.push(chunk);
      if (chunk.text) text += chunk.text;
    }
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(text).toBe('Hello world');
    // final chunk carries finish reason + usage
    const last = chunks[chunks.length - 1];
    expect(last.candidates?.[0]?.finishReason).toBe('STOP');
    expect(last.usageMetadata?.totalTokenCount).toBe(15);
  });

  it('countTokens round-trips through the SDK', async () => {
    const resp = await ai.models.countTokens({
      model: 'gemini-2.5-flash',
      contents: 'Hi',
    });
    expect(typeof resp.totalTokens).toBe('number');
    expect(resp.totalTokens).toBeGreaterThan(0);
    expect(lastUpstream).toBeNull(); // countTokens never reaches upstream
  });

  it('function calls surface via response.functionCalls', async () => {
    scripted.body = TOOL_NDJSON;
    const resp = await ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: 'What time is it in UTC?',
      config: {
        tools: [{
          functionDeclarations: [{
            name: 'get_time',
            description: 'Get the current time',
            parametersJsonSchema: { type: 'object', properties: { zone: { type: 'string' } } },
          }],
        }],
      },
    });
    const calls = resp.functionCalls;
    expect(calls).toBeDefined();
    expect(calls![0].name).toBe('get_time');
    expect(calls![0].args).toEqual({ zone: 'utc' });

    const cc = JSON.parse(lastUpstream!.body) as {
      params: { tools?: Array<{ name: string }> };
    };
    expect(cc.params.tools?.[0].name).toBe('get_time');
  });

  it('systemInstruction and maxOutputTokens pass through config', async () => {
    await ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: 'Hi',
      config: { systemInstruction: 'Be terse.', maxOutputTokens: 256 },
    });
    const cc = JSON.parse(lastUpstream!.body) as {
      params: { system?: string; max_tokens: number };
    };
    expect(cc.params.system).toBe('Be terse.');
    expect(cc.params.max_tokens).toBe(256);
  });

  it('upstream 429 surfaces as an SDK ApiError', async () => {
    scripted = { status: 429, body: '{"error":{"message":"rate limited"}}' };
    const err = await ai.models
      .generateContent({ model: 'gemini-2.5-flash', contents: 'Hi' })
      .then(() => null)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(429);
  });
});
