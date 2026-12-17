/**
 * End-to-end tests: real HTTP proxy + scripted fake upstream.
 * The proxy is started with upstreamSecure:false pointing at a local
 * http server that replays canned /alpha/generate NDJSON.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createServer, type ProxyConfig } from './server.js';

let upstream: http.Server;
let proxy: http.Server;
let proxyPort: number;

let lastUpstream: { headers: http.IncomingHttpHeaders; body: string } | null = null;
let scripted: { status: number; body: string };

const TEXT_NDJSON = [
  '{"type":"start"}',
  '{"type":"start-step"}',
  '{"type":"text-start","id":"1"}',
  '{"type":"text-delta","id":"1","text":"Hello"}',
  '{"type":"text-delta","id":"1","text":" world"}',
  '{"type":"text-end","id":"1"}',
  '{"type":"finish-step","finishReason":"stop","usage":{"inputTokens":10,"outputTokens":5,"totalTokens":15}}',
  '{"type":"finish","finishReason":"stop","totalUsage":{"inputTokens":10,"outputTokens":5,"totalTokens":15}}',
].join('\n') + '\n';

const TOOL_NDJSON = [
  '{"type":"tool-input-start","id":"call1","toolName":"get_time"}',
  '{"type":"tool-input-delta","id":"call1","delta":"{\\"zone\\":"}',
  '{"type":"tool-input-delta","id":"call1","delta":"\\"utc\\"}"}',
  '{"type":"tool-input-end","id":"call1"}',
  '{"type":"finish-step","finishReason":"tool-calls","usage":{"inputTokens":8,"outputTokens":3,"totalTokens":11}}',
  '{"type":"finish","totalUsage":{"inputTokens":8,"outputTokens":3,"totalTokens":11}}',
].join('\n') + '\n';

const REASONING_NDJSON = [
  '{"type":"reasoning-start","id":"r1"}',
  '{"type":"reasoning-delta","id":"r1","text":"let me think"}',
  '{"type":"reasoning-end","id":"r1"}',
  '{"type":"text-start","id":"t1"}',
  '{"type":"text-delta","id":"t1","text":"answer"}',
  '{"type":"text-end","id":"t1"}',
  '{"type":"finish","finishReason":"stop","totalUsage":{"inputTokens":4,"outputTokens":2,"totalTokens":6}}',
].join('\n') + '\n';

beforeAll(async () => {
  upstream = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      lastUpstream = { headers: req.headers, body };
      if (scripted.status >= 400) {
        res.writeHead(scripted.status, { 'Content-Type': 'application/json' });
      } else {
        res.writeHead(scripted.status, { 'Content-Type': 'application/x-ndjson' });
      }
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
  proxyPort = (proxy.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise((r) => proxy.close(r));
  await new Promise((r) => upstream.close(r));
});

beforeEach(() => {
  scripted = { status: 200, body: TEXT_NDJSON };
  lastUpstream = null;
});

function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(`http://127.0.0.1:${proxyPort}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

const GEN_PATH = '/v1/projects/p/locations/us-central1/publishers/google/models/gemini-3.8-flash:generateContent';
const STREAM_PATH = '/v1/publishers/google/models/gemini-3.8-flash:streamGenerateContent';
const COUNT_PATH = '/v1/publishers/google/models/gemini-3.8-flash:countTokens';
const GEN_BODY = { contents: [{ role: 'user', parts: [{ text: 'Hi' }] }] };

describe('ops endpoints', () => {
  it('GET /health returns ok and tokenConfigured', async () => {
    const r = await fetch(`http://127.0.0.1:${proxyPort}/health`);
    expect(r.status).toBe(200);
    const j = (await r.json()) as { status: string; tokenConfigured: boolean };
    expect(j.status).toBe('ok');
    expect(j.tokenConfigured).toBe(true);
  });

  it('GET /usage reports both per-model and per-alias stats', async () => {
    await post(GEN_PATH, GEN_BODY);
    const r = await fetch(`http://127.0.0.1:${proxyPort}/usage`);
    expect(r.status).toBe(200);
    const j = (await r.json()) as {
      calls: number;
      perModel: Record<string, { calls: number }>;
      perAlias: Record<string, { calls: number }>;
    };
    expect(j.calls).toBeGreaterThan(0);
    expect(j.perModel['deepseek/deepseek-v4.1-flash'].calls).toBeGreaterThan(0);
    expect(j.perAlias['gemini-3.8-flash'].calls).toBeGreaterThan(0);
  });

  it('GET model metadata under publishers path', async () => {
    const r = await fetch(
      `http://127.0.0.1:${proxyPort}/v1/publishers/google/models/gemini-3.8-flash`,
    );
    expect(r.status).toBe(200);
    const j = (await r.json()) as { version: string; supportedGenerationMethods: string[] };
    expect(j.version).toBe('gemini-3.8-flash');
    expect(j.supportedGenerationMethods).toContain('generateContent');
  });

  it('GET models list', async () => {
    const r = await fetch(
      `http://127.0.0.1:${proxyPort}/v1/projects/p/locations/l/publishers/google/models`,
    );
    const j = (await r.json()) as { models: Array<{ version: string }> };
    expect(j.models.some((m) => m.version === 'gemini-3.8-flash')).toBe(true);
  });

  it('POST :countTokens returns estimate without hitting upstream', async () => {
    const r = await post(COUNT_PATH, GEN_BODY);
    const j = (await r.json()) as { totalTokens: number };
    expect(j.totalTokens).toBeGreaterThan(0);
    expect(lastUpstream).toBeNull();
  });

  it('unknown path returns Vertex-shaped 404', async () => {
    const r = await fetch(`http://127.0.0.1:${proxyPort}/v1/other`);
    expect(r.status).toBe(404);
    const j = (await r.json()) as { error: { code: number; status: string } };
    expect(j.error.status).toBe('NOT_FOUND');
  });

  it('invalid JSON body returns INVALID_ARGUMENT', async () => {
    const r = await post(GEN_PATH, 'not-json{{{');
    expect(r.status).toBe(400);
    const j = (await r.json()) as { error: { status: string } };
    expect(j.error.status).toBe('INVALID_ARGUMENT');
  });
});

describe('generateContent', () => {
  it('fans out candidateCount=3 into three candidates', async () => {
    const r = await post(GEN_PATH, {
      ...GEN_BODY,
      generationConfig: { candidateCount: 3 },
    });
    expect(r.status).toBe(200);
    const j = (await r.json()) as {
      candidates: Array<{
        index: number;
        content: { parts: Array<{ text?: string }> };
        finishReason: string;
      }>;
      usageMetadata: { promptTokenCount: number; candidatesTokenCount: number; totalTokenCount: number };
    };
    expect(j.candidates).toHaveLength(3);
    expect(j.candidates.map((c) => c.index)).toEqual([0, 1, 2]);
    for (const c of j.candidates) {
      expect(c.content.parts[0].text).toBe('Hello world');
      expect(c.finishReason).toBe('STOP');
    }
    // three upstream calls → usage is summed across them
    expect(j.usageMetadata).toEqual({ promptTokenCount: 30, candidatesTokenCount: 15, totalTokenCount: 45 });
  });

  it('clamps invalid candidateCount to a single candidate', async () => {
    const r = await post(GEN_PATH, { ...GEN_BODY, generationConfig: { candidateCount: 0 } });
    const j = (await r.json()) as { candidates: unknown[] };
    expect(j.candidates).toHaveLength(1);
  });

  it('returns a GenerateContentResponse with text and usage', async () => {
    const r = await post(GEN_PATH, GEN_BODY);
    expect(r.status).toBe(200);
    const j = (await r.json()) as {
      candidates: Array<{
        content: { role: string; parts: Array<{ text?: string }> };
        finishReason: string;
      }>;
      usageMetadata: { promptTokenCount: number; candidatesTokenCount: number };
      modelVersion: string;
    };
    expect(j.modelVersion).toBe('gemini-3.8-flash');
    expect(j.candidates[0].content.role).toBe('model');
    expect(j.candidates[0].content.parts[0].text).toBe('Hello world');
    expect(j.candidates[0].finishReason).toBe('STOP');
    expect(j.usageMetadata.promptTokenCount).toBe(10);
    expect(j.usageMetadata.candidatesTokenCount).toBe(5);
  });

  it('rewrites gemini-* to the upstream model and forwards auth', async () => {
    await post(GEN_PATH, GEN_BODY, { Authorization: 'Bearer user_test123' });
    expect(lastUpstream).not.toBeNull();
    const cc = JSON.parse(lastUpstream!.body) as {
      params: { model: string; stream: boolean; messages: unknown[] };
    };
    expect(cc.params.model).toBe('deepseek/deepseek-v4.1-flash');
    expect(cc.params.stream).toBe(true); // /alpha/generate requires streaming
    expect(lastUpstream!.headers['authorization']).toBe('Bearer user_test123');
    expect(lastUpstream!.headers['x-command-code-version']).toBe('0.41.1');
  });

  it('sends the CommandCode harness fingerprint headers (Go-plan gate)', async () => {
    await post(GEN_PATH, GEN_BODY);
    expect(lastUpstream!.headers['user-agent']).toBe('cli');
    expect(lastUpstream!.headers['x-cli-environment']).toBe('production');
    expect(lastUpstream!.headers['x-session-id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(lastUpstream!.headers['x-taste-learning']).toBe('false');
  });

  it('forwards ?key= as a bearer token', async () => {
    await post(`${GEN_PATH}?key=user_key_abc`, GEN_BODY);
    expect(lastUpstream!.headers['authorization']).toBe('Bearer user_key_abc');
  });

  it('forwards x-goog-api-key as a bearer token', async () => {
    await post(GEN_PATH, GEN_BODY, { 'x-goog-api-key': 'user_goog_1' });
    expect(lastUpstream!.headers['authorization']).toBe('Bearer user_goog_1');
  });

  it('swaps Google-style credentials for the configured token', async () => {
    await post(GEN_PATH, GEN_BODY, { Authorization: 'Bearer ya29.fake-google-oauth' });
    expect(lastUpstream!.headers['authorization']).toBe('Bearer user_cfg_token');
  });

  it('swaps a Google API key (?key=AIza...) for the configured token', async () => {
    await post(`${GEN_PATH}?key=AIzaSy_fake_key`, GEN_BODY);
    expect(lastUpstream!.headers['authorization']).toBe('Bearer user_cfg_token');
  });

  it('uses the configured token when the client sends no credentials', async () => {
    await post(GEN_PATH, GEN_BODY);
    expect(lastUpstream!.headers['authorization']).toBe('Bearer user_cfg_token');
  });

  it('maps systemInstruction and functionDeclarations upstream', async () => {
    await post(GEN_PATH, {
      systemInstruction: { parts: [{ text: 'Be a bot.' }] },
      contents: GEN_BODY.contents,
      tools: [{ functionDeclarations: [{ name: 'fn1', description: 'd', parameters: { type: 'object' } }] }],
    });
    const cc = JSON.parse(lastUpstream!.body) as {
      params: { system?: string; tools?: Array<{ name: string; input_schema: unknown }> };
    };
    expect(cc.params.system).toBe('Be a bot.');
    expect(cc.params.tools![0].name).toBe('fn1');
  });

  it('maps upstream tool calls to functionCall parts', async () => {
    scripted.body = TOOL_NDJSON;
    const r = await post(GEN_PATH, GEN_BODY);
    const j = (await r.json()) as {
      candidates: Array<{
        content: { parts: Array<{ functionCall?: { name: string; args: unknown } }> };
        finishReason: string;
      }>;
    };
    const fc = j.candidates[0].content.parts[0].functionCall!;
    expect(fc.name).toBe('get_time');
    expect(fc.args).toEqual({ zone: 'utc' });
    expect(j.candidates[0].finishReason).toBe('STOP');
  });

  it('emits answer text as parts[0], thought part after', async () => {
    scripted.body = REASONING_NDJSON;
    const r = await post(GEN_PATH, GEN_BODY);
    const j = (await r.json()) as {
      candidates: Array<{ content: { parts: Array<Record<string, unknown>> } }>;
    };
    const parts = j.candidates[0].content.parts;
    expect(parts[0]).toEqual({ text: 'answer' });
    expect(parts[1]).toMatchObject({ text: 'let me think', thought: true });
    expect(typeof parts[1].thoughtSignature).toBe('string');
  });

  it('maps upstream 401 to Vertex UNAUTHENTICATED', async () => {
    scripted = { status: 401, body: '{"error":{"message":"Invalid token."}}' };
    const r = await post(GEN_PATH, GEN_BODY);
    expect(r.status).toBe(401);
    const j = (await r.json()) as { error: { code: number; status: string; message: string } };
    expect(j.error.status).toBe('UNAUTHENTICATED');
    expect(j.error.message).toBe('Invalid token.');
  });

  it('maps upstream error events to a 502 error body', async () => {
    scripted.body = '{"type":"error","error":{"message":"model exploded"}}\n';
    const r = await post(GEN_PATH, GEN_BODY);
    expect(r.status).toBe(502);
    const j = (await r.json()) as { error: { status: string; message: string } };
    expect(j.error.status).toBe('UNAVAILABLE');
    expect(j.error.message).toBe('model exploded');
  });
});

describe('streamGenerateContent', () => {
  it('?alt=sse streams GenerateContentResponse chunks', async () => {
    const r = await post(`${STREAM_PATH}?alt=sse`, GEN_BODY);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toContain('text/event-stream');
    const body = await r.text();
    const chunks = body
      .split('\n\n')
      .filter(Boolean)
      .map((s) => JSON.parse(s.replace(/^data: /, '')) as {
        candidates: Array<{ content: { parts: Array<{ text?: string }> }; finishReason?: string }>;
        usageMetadata?: { promptTokenCount: number };
      });

    expect(chunks.length).toBeGreaterThanOrEqual(3);
    // text deltas stream as individual chunks
    expect(chunks[0].candidates[0].content.parts[0].text).toBe('Hello');
    expect(chunks[1].candidates[0].content.parts[0].text).toBe(' world');
    // final chunk carries finishReason + usageMetadata
    const last = chunks[chunks.length - 1];
    expect(last.candidates[0].finishReason).toBe('STOP');
    expect(last.usageMetadata?.promptTokenCount).toBe(10);
  });

  it('SSE streams buffered functionCall parts', async () => {
    scripted.body = TOOL_NDJSON;
    const r = await post(`${STREAM_PATH}?alt=sse`, GEN_BODY);
    const body = await r.text();
    const chunks = body
      .split('\n\n')
      .filter(Boolean)
      .map((s) => JSON.parse(s.replace(/^data: /, '')) as {
        candidates: Array<{ content: { parts: Array<{ functionCall?: { name: string; args: unknown } }> } }>;
      });
    const fcChunk = chunks.find((c) => c.candidates[0].content.parts[0]?.functionCall);
    expect(fcChunk).toBeDefined();
    expect(fcChunk!.candidates[0].content.parts[0].functionCall).toEqual({
      name: 'get_time',
      args: { zone: 'utc' },
    });
  });

  it('without alt=sse returns a JSON array', async () => {
    const r = await post(STREAM_PATH, GEN_BODY);
    expect(r.status).toBe(200);
    const j = (await r.json()) as Array<{ candidates: unknown[]; modelVersion: string }>;
    expect(Array.isArray(j)).toBe(true);
    expect(j[0].modelVersion).toBe('gemini-3.8-flash');
    expect(j[0].candidates).toHaveLength(1);
  });
});
