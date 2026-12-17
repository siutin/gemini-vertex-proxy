/**
 * E2E contract-validation tests.
 *
 * Spins up the real proxy plus a scripted fake upstream, then validates
 * responses field-by-field against the Vertex GenerateContentResponse
 * contract and upstream bodies against the /alpha/generate envelope —
 * rather than spot-checking individual values.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createServer, type ProxyConfig } from './server.js';

// ── Contract validators (return violation strings, [] = valid) ──────────────

const VALID_FINISH_REASONS = new Set([
  'STOP',
  'MAX_TOKENS',
  'SAFETY',
  'RECITATION',
  'OTHER',
  'FINISH_REASON_UNSPECIFIED',
]);

/** Validate a GenerateContentResponse object. */
function validateVertexResponse(j: unknown): string[] {
  const v: string[] = [];
  if (typeof j !== 'object' || j === null) return ['not an object'];
  const r = j as Record<string, unknown>;

  if (!Array.isArray(r.candidates) || r.candidates.length === 0) {
    v.push('candidates missing or empty');
  } else {
    for (const [i, c] of (r.candidates as Record<string, unknown>[]).entries()) {
      if (typeof c.index !== 'number') v.push(`candidates[${i}].index not a number`);
      const content = c.content as Record<string, unknown> | undefined;
      if (!content || typeof content !== 'object') {
        v.push(`candidates[${i}].content missing`);
      } else {
        if (content.role !== 'model') v.push(`candidates[${i}].content.role != "model"`);
        if (!Array.isArray(content.parts)) v.push(`candidates[${i}].content.parts not array`);
        else {
          for (const [k, p] of (content.parts as Record<string, unknown>[]).entries()) {
            const known = p.text !== undefined || p.functionCall !== undefined || p.inlineData !== undefined;
            if (!known) v.push(`candidates[${i}].parts[${k}] has no known key`);
            if (p.functionCall !== undefined) {
              const fc = p.functionCall as Record<string, unknown>;
              if (typeof fc.name !== 'string' || !fc.name) v.push(`parts[${k}].functionCall.name missing`);
              if (typeof fc.args !== 'object' || fc.args === null) v.push(`parts[${k}].functionCall.args not object`);
            }
          }
        }
      }
      if (c.finishReason !== undefined && !VALID_FINISH_REASONS.has(c.finishReason as string)) {
        v.push(`candidates[${i}].finishReason "${c.finishReason}" not a valid enum`);
      }
    }
  }

  const um = r.usageMetadata as Record<string, unknown> | undefined;
  if (!um || typeof um !== 'object') v.push('usageMetadata missing');
  else {
    for (const f of ['promptTokenCount', 'candidatesTokenCount', 'totalTokenCount']) {
      if (typeof um[f] !== 'number') v.push(`usageMetadata.${f} not a number`);
    }
  }

  if (typeof r.modelVersion !== 'string' || !r.modelVersion) v.push('modelVersion missing');
  return v;
}

/** Validate a Vertex-shaped error body {error:{code,message,status}}. */
function validateVertexError(j: unknown): string[] {
  const v: string[] = [];
  if (typeof j !== 'object' || j === null) return ['not an object'];
  const e = (j as Record<string, unknown>).error as Record<string, unknown> | undefined;
  if (!e || typeof e !== 'object') return ['error field missing'];
  if (typeof e.code !== 'number') v.push('error.code not a number');
  if (typeof e.status !== 'string' || !e.status) v.push('error.status missing');
  if (typeof e.message !== 'string' || !e.message) v.push('error.message missing');
  return v;
}

const VALID_PART_TYPES = new Set(['text', 'image', 'tool-call', 'tool-result']);
const VALID_ROLES = new Set(['user', 'assistant', 'tool', 'system']);

/** Validate a CommandCode /alpha/generate request envelope. */
function validateCCRequest(raw: string): string[] {
  const v: string[] = [];
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return ['not valid JSON'];
  }

  // envelope fields
  if (typeof j.config !== 'object' || j.config === null) v.push('config missing');
  else {
    const date = (j.config as Record<string, unknown>).date;
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      v.push('config.date not YYYY-MM-DD');
    }
  }
  if (typeof j.memory !== 'string') v.push('memory not a string');
  if (j.taste !== null) v.push('taste not null');
  if (j.skills !== null) v.push('skills not null');
  if (typeof j.permissionMode !== 'string') v.push('permissionMode not a string');

  const params = j.params as Record<string, unknown> | undefined;
  if (!params || typeof params !== 'object') return [...v, 'params missing'];
  if (typeof params.model !== 'string' || !params.model) v.push('params.model missing');
  if (params.stream !== true) v.push('params.stream must be true (alpha/generate rejects false)');
  if (typeof params.max_tokens !== 'number' || params.max_tokens <= 0) {
    v.push('params.max_tokens not positive');
  }
  if (params.system !== undefined && typeof params.system !== 'string') {
    v.push('params.system not a string');
  }

  if (!Array.isArray(params.messages)) v.push('params.messages not array');
  else {
    for (const [i, m] of (params.messages as Record<string, unknown>[]).entries()) {
      if (!VALID_ROLES.has(m.role as string)) v.push(`messages[${i}].role "${m.role}" invalid`);
      if (!Array.isArray(m.content)) v.push(`messages[${i}].content not array`);
      else {
        for (const [k, p] of (m.content as Record<string, unknown>[]).entries()) {
          if (!VALID_PART_TYPES.has(p.type as string)) {
            v.push(`messages[${i}].content[${k}].type "${p.type}" unknown`);
          }
          if (p.type === 'tool-call' && (typeof p.toolCallId !== 'string' || typeof p.toolName !== 'string')) {
            v.push(`messages[${i}].content[${k}] tool-call missing ids`);
          }
          if (p.type === 'tool-result' && (typeof p.toolCallId !== 'string' || typeof p.toolName !== 'string')) {
            v.push(`messages[${i}].content[${k}] tool-result missing ids`);
          }
        }
      }
    }
  }

  if (params.tools !== undefined) {
    if (!Array.isArray(params.tools)) v.push('params.tools not array');
    else {
      for (const [i, t] of (params.tools as Record<string, unknown>[]).entries()) {
        if (typeof t.name !== 'string') v.push(`tools[${i}].name missing`);
        if (typeof t.input_schema !== 'object' || t.input_schema === null) {
          v.push(`tools[${i}].input_schema missing`);
        }
      }
    }
  }
  return v;
}

// ── Test harness: fake upstream + real proxy ─────────────────────────────────

let upstream: http.Server;
let proxy: http.Server;
let proxyPort: number;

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
const STREAM_PATH = '/v1/projects/p/locations/us-central1/publishers/google/models/gemini-3.8-flash:streamGenerateContent';
const GEN_BODY = { contents: [{ role: 'user', parts: [{ text: 'Hi' }] }] };

// ── Contract validation ─────────────────────────────────────────────────────

describe('e2e: Vertex response contract', () => {
  it('generateContent returns a fully conformant GenerateContentResponse', async () => {
    const r = await post(GEN_PATH, GEN_BODY);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toContain('application/json');
    expect(validateVertexResponse(await r.json())).toEqual([]);
  });

  it('tool-call response conforms to contract', async () => {
    scripted.body = TOOL_NDJSON;
    const r = await post(GEN_PATH, GEN_BODY);
    expect(validateVertexResponse(await r.json())).toEqual([]);
  });

  it('every SSE chunk parses as a GenerateContentResponse', async () => {
    const r = await post(`${STREAM_PATH}?alt=sse`, GEN_BODY);
    expect(r.headers.get('content-type')).toContain('text/event-stream');
    const body = await r.text();
    const chunks = body.split('\n\n').filter(Boolean);
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    for (const raw of chunks) {
      expect(raw.startsWith('data: ')).toBe(true);
      const j = JSON.parse(raw.slice(6)) as unknown;
      // streaming chunks may omit usageMetadata except on the last one —
      // validate structure of candidates instead
      const c = (j as Record<string, unknown>).candidates as Array<Record<string, unknown>>;
      expect(Array.isArray(c)).toBe(true);
      expect(c[0].index).toBe(0);
      const content = c[0].content as Record<string, unknown>;
      expect(content.role).toBe('model');
      expect(Array.isArray(content.parts)).toBe(true);
      if (c[0].finishReason !== undefined) {
        expect(VALID_FINISH_REASONS.has(c[0].finishReason as string)).toBe(true);
      }
    }
    // final chunk must carry usageMetadata
    const lastChunk = JSON.parse(chunks[chunks.length - 1].slice(6)) as Record<string, unknown>;
    const um = lastChunk.usageMetadata as Record<string, unknown>;
    expect(typeof um.promptTokenCount).toBe('number');
    expect(typeof um.totalTokenCount).toBe('number');
  });

  it('non-SSE streamGenerateContent returns an array of responses', async () => {
    const r = await post(STREAM_PATH, GEN_BODY);
    const j = (await r.json()) as unknown[];
    expect(Array.isArray(j)).toBe(true);
    expect(j.length).toBeGreaterThanOrEqual(1);
    for (const item of j) {
      expect(validateVertexResponse(item)).toEqual([]);
    }
  });
});

describe('e2e: upstream request contract', () => {
  it('sends a fully conformant /alpha/generate envelope', async () => {
    await post(GEN_PATH, {
      systemInstruction: { parts: [{ text: 'Be terse.' }] },
      contents: [
        { role: 'user', parts: [{ text: 'Hi' }] },
        { role: 'model', parts: [{ text: 'Hello!' }] },
        { role: 'user', parts: [{ text: 'Again?' }] },
      ],
      tools: [{ functionDeclarations: [{ name: 'fn1', description: 'd', parameters: { type: 'object' } }] }],
      generationConfig: { maxOutputTokens: 256 },
    });
    const violations = validateCCRequest(lastUpstream!.body);
    expect(violations).toEqual([]);
    const cc = JSON.parse(lastUpstream!.body) as { params: { system?: string; max_tokens: number } };
    expect(cc.params.system).toBe('Be terse.');
    expect(cc.params.max_tokens).toBe(256);
  });

  it('function-call round trip links toolCallId to tool-result', async () => {
    await post(GEN_PATH, {
      contents: [
        { role: 'user', parts: [{ text: 'What time?' }] },
        { role: 'model', parts: [{ functionCall: { name: 'get_time', args: { zone: 'utc' } } }] },
        { role: 'user', parts: [{ functionResponse: { name: 'get_time', response: { time: '12:00' } } }] },
      ],
    });
    const violations = validateCCRequest(lastUpstream!.body);
    expect(violations).toEqual([]);

    const cc = JSON.parse(lastUpstream!.body) as {
      params: { messages: Array<{ role: string; content: Array<Record<string, unknown>> }> };
    };
    const callPart = cc.params.messages[1].content.find((p) => p.type === 'tool-call')!;
    const resultPart = cc.params.messages[2].content[0];
    expect(resultPart.type).toBe('tool-result');
    expect(resultPart.toolCallId).toBe(callPart.toolCallId);
    expect(resultPart.toolName).toBe('get_time');
  });

  it('JSON-mode hint propagates into params.system', async () => {
    await post(GEN_PATH, {
      contents: GEN_BODY.contents,
      generationConfig: { responseMimeType: 'application/json' },
    });
    const cc = JSON.parse(lastUpstream!.body) as { params: { system?: string } };
    expect(cc.params.system).toContain('valid JSON');
  });

  it('unwraps a generateContentRequest envelope', async () => {
    await post(GEN_PATH, { generateContentRequest: GEN_BODY });
    const cc = JSON.parse(lastUpstream!.body) as {
      params: { messages: Array<{ content: Array<{ text?: string }> }> };
    };
    expect(cc.params.messages[0].content[0].text).toBe('Hi');
  });

  it('passes non-gemini model names through unchanged', async () => {
    await post(
      '/v1/publishers/google/models/zai-org%2FGLM-5.2:generateContent',
      GEN_BODY,
    );
    const cc = JSON.parse(lastUpstream!.body) as { params: { model: string } };
    expect(cc.params.model).toBe('zai-org/GLM-5.2');
  });
});

describe('e2e: error contract', () => {
  it('upstream 4xx surfaces as a Vertex-shaped error', async () => {
    scripted = { status: 429, body: '{"error":{"message":"rate limited"}}' };
    const r = await post(GEN_PATH, GEN_BODY);
    expect(r.status).toBe(429);
    const j = await r.json();
    expect(validateVertexError(j)).toEqual([]);
    expect((j as { error: { status: string } }).error.status).toBe('RESOURCE_EXHAUSTED');
  });

  it('mid-stream NDJSON error is delivered as an SSE error event', async () => {
    scripted.body = '{"type":"error","error":{"message":"blew up"}}\n';
    const r = await post(`${STREAM_PATH}?alt=sse`, GEN_BODY);
    const body = await r.text();
    const evt = JSON.parse(body.split('\n\n').filter(Boolean)[0].slice(6));
    expect(validateVertexError(evt)).toEqual([]);
    expect(evt.error.message).toBe('blew up');
  });
});

describe('e2e: Rails client wire shape', () => {
  // Service::Gemini::VertexClient — BASE has no /v1 prefix, auth via ?key= only
  const RAILS_GEN = '/publishers/google/models/gemini-2.5-flash:generateContent';
  const RAILS_STREAM = '/publishers/google/models/gemini-2.5-flash:streamGenerateContent';

  it('generateContent on the bare /publishers path returns a conformant response', async () => {
    const r = await post(`${RAILS_GEN}?key=anything`, GEN_BODY);
    expect(r.status).toBe(200);
    expect(validateVertexResponse(await r.json())).toEqual([]);
  });

  it('streamGenerateContent without ?alt=sse returns a JSON array', async () => {
    const r = await post(`${RAILS_STREAM}?key=anything`, GEN_BODY);
    const j = (await r.json()) as unknown[];
    expect(Array.isArray(j)).toBe(true);
    for (const item of j) expect(validateVertexResponse(item)).toEqual([]);
  });

  it('snake_case inline_data audio part reaches upstream as an image part', async () => {
    await post(`${RAILS_GEN}?key=anything`, {
      contents: [{
        role: 'user',
        parts: [
          { text: 'transcribe' },
          { inline_data: { mime_type: 'audio/mpeg', data: 'QUJD' } },
        ],
      }],
    });
    const cc = JSON.parse(lastUpstream!.body) as {
      params: { messages: Array<{ content: Array<Record<string, unknown>> }> };
    };
    expect(cc.params.messages[0].content).toContainEqual({
      type: 'image',
      url: 'data:audio/mpeg;base64,QUJD',
    });
  });
});

describe('e2e: transport basics', () => {
  it('OPTIONS preflight returns CORS headers incl. x-goog-api-key', async () => {
    const r = await fetch(`http://127.0.0.1:${proxyPort}${GEN_PATH}`, { method: 'OPTIONS' });
    expect(r.status).toBe(204);
    expect(r.headers.get('access-control-allow-origin')).toBe('*');
    expect(r.headers.get('access-control-allow-headers')).toContain('x-goog-api-key');
  });

  it('countTokens responds without contacting upstream', async () => {
    const r = await post(
      '/v1/publishers/google/models/gemini-3.8-flash:countTokens',
      GEN_BODY,
    );
    expect(r.status).toBe(200);
    const j = (await r.json()) as { totalTokens: number };
    expect(typeof j.totalTokens).toBe('number');
    expect(j.totalTokens).toBeGreaterThan(0);
    expect(lastUpstream).toBeNull();
  });
});
