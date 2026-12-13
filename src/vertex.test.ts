import { describe, it, expect, afterEach } from 'vitest';
import {
  matchVertexRequest,
  resolveUpstreamModel,
  transformVertexRequest,
  mapFinishReason,
  parseToolArgs,
  buildVertexResponse,
  buildVertexMultiResponse,
  buildVertexSseChunk,
  countTokensResponse,
  vertexErrorBody,
  upstreamErrorMessage,
  normalizeUpstreamError,
  vertexModelsList,
  type VertexRequest,
} from './vertex.js';

const ENV_KEYS = ['CMD_PROXY_VERTEX_MODEL', 'CMD_PROXY_MODEL_MAP'];
afterEach(() => {
  for (const k of ENV_KEYS) delete process.env[k];
});

describe('matchVertexRequest', () => {
  it('matches a full Vertex generateContent path', () => {
    const r = matchVertexRequest(
      'POST',
      '/v1/projects/my-proj/locations/us-central1/publishers/google/models/gemini-3.8-flash:generateContent',
    );
    expect(r).toEqual({ kind: 'generate', model: 'gemini-3.8-flash' });
  });

  it('matches streamGenerateContent with alt=sse', () => {
    const r = matchVertexRequest(
      'POST',
      '/v1/projects/p/locations/l/publishers/google/models/gemini-3.8-flash:streamGenerateContent?alt=sse',
    );
    expect(r).toEqual({ kind: 'stream', model: 'gemini-3.8-flash', sse: true });
  });

  it('streamGenerateContent without alt=sse is not sse', () => {
    const r = matchVertexRequest(
      'POST',
      '/v1/publishers/google/models/gemini-3.8-flash:streamGenerateContent',
    );
    expect(r).toEqual({ kind: 'stream', model: 'gemini-3.8-flash', sse: false });
  });

  it('matches express/API-key style path', () => {
    const r = matchVertexRequest(
      'POST',
      '/v1/publishers/google/models/gemini-3.8-flash:generateContent?key=user_abc',
    );
    expect(r).toEqual({ kind: 'generate', model: 'gemini-3.8-flash' });
  });

  it('matches bare models path (AI-Studio style)', () => {
    const r = matchVertexRequest('POST', '/v1beta/models/gemini-3.8-flash:generateContent');
    expect(r).toEqual({ kind: 'generate', model: 'gemini-3.8-flash' });
  });

  it('matches Rails client path — no /v1 prefix, ?key= auth', () => {
    const r = matchVertexRequest(
      'POST',
      '/publishers/google/models/gemini-2.5-flash:generateContent?key=abc',
    );
    expect(r).toEqual({ kind: 'generate', model: 'gemini-2.5-flash' });
  });

  it('matches Rails stream path without /v1', () => {
    const r = matchVertexRequest(
      'POST',
      '/publishers/google/models/gemini-2.5-flash:streamGenerateContent?key=abc',
    );
    expect(r).toEqual({ kind: 'stream', model: 'gemini-2.5-flash', sse: false });
  });

  it('matches countTokens', () => {
    const r = matchVertexRequest(
      'POST',
      '/v1/projects/p/locations/l/publishers/google/models/gemini-3.8-flash:countTokens',
    );
    expect(r).toEqual({ kind: 'countTokens', model: 'gemini-3.8-flash' });
  });

  it('does not match unrelated paths', () => {
    expect(matchVertexRequest('POST', '/v1/chat/completions')).toBeNull();
    expect(matchVertexRequest('POST', '/v1/models')).toBeNull();
    expect(matchVertexRequest('GET', '/v1/models')).toBeNull();
  });

  it('matches model get under publishers path', () => {
    const r = matchVertexRequest('GET', '/v1/publishers/google/models/gemini-3.8-flash');
    expect(r).toEqual({ kind: 'getModel', model: 'gemini-3.8-flash' });
  });

  it('matches models list under projects path', () => {
    const r = matchVertexRequest('GET', '/v1/projects/p/locations/l/publishers/google/models');
    expect(r).toEqual({ kind: 'listModels' });
  });
});

describe('resolveUpstreamModel', () => {
  it('maps gemini-* to the default flash model', () => {
    expect(resolveUpstreamModel('gemini-3.8-flash')).toBe('deepseek/deepseek-v4.1-flash');
  });

  it('honors CMD_PROXY_VERTEX_MODEL override', () => {
    process.env.CMD_PROXY_VERTEX_MODEL = 'deepseek/deepseek-v4-pro';
    expect(resolveUpstreamModel('gemini-3.8-flash')).toBe('deepseek/deepseek-v4-pro');
  });

  it('honors CMD_PROXY_MODEL_MAP per-name mapping', () => {
    process.env.CMD_PROXY_MODEL_MAP = JSON.stringify({ 'gemini-3.8-flash': 'zai-org/GLM-5.2' });
    expect(resolveUpstreamModel('gemini-3.8-flash')).toBe('zai-org/GLM-5.2');
    expect(resolveUpstreamModel('gemini-2.5-pro')).toBe('deepseek/deepseek-v4.1-flash');
  });

  it('passes through non-gemini names', () => {
    expect(resolveUpstreamModel('deepseek/deepseek-v4-pro')).toBe('deepseek/deepseek-v4-pro');
  });
});

describe('transformVertexRequest', () => {
  it('transforms a simple user content', () => {
    const v: VertexRequest = {
      contents: [{ role: 'user', parts: [{ text: 'Hi' }] }],
    };
    const cc = transformVertexRequest(v, 'deepseek/deepseek-v4.1-flash');
    expect(cc.params.model).toBe('deepseek/deepseek-v4.1-flash');
    expect(cc.params.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'Hi' }] },
    ]);
  });

  it('maps systemInstruction to params.system', () => {
    const v: VertexRequest = {
      systemInstruction: { parts: [{ text: 'You are a bot.' }] },
      contents: [{ role: 'user', parts: [{ text: 'Hi' }] }],
    };
    const cc = transformVertexRequest(v, 'm');
    expect(cc.params.system).toBe('You are a bot.');
    expect(cc.params.messages).toHaveLength(1);
  });

  it('maps role model to assistant', () => {
    const v: VertexRequest = {
      contents: [
        { role: 'user', parts: [{ text: 'Hi' }] },
        { role: 'model', parts: [{ text: 'Hello!' }] },
      ],
    };
    const cc = transformVertexRequest(v, 'm');
    expect(cc.params.messages[1].role).toBe('assistant');
    expect(cc.params.messages[1].content).toContainEqual({ type: 'text', text: 'Hello!' });
  });

  it('maps functionCall to tool-call part and functionResponse to tool-result', () => {
    const v: VertexRequest = {
      contents: [
        { role: 'user', parts: [{ text: 'What time?' }] },
        {
          role: 'model',
          parts: [{ functionCall: { name: 'get_time', args: { zone: 'utc' } } }],
        },
        {
          role: 'user',
          parts: [{ functionResponse: { name: 'get_time', response: { time: '12:00' } } }],
        },
      ],
    };
    const cc = transformVertexRequest(v, 'm');

    const assistant = cc.params.messages[1];
    expect(assistant.role).toBe('assistant');
    const callPart = assistant.content.find((p) => p.type === 'tool-call');
    expect(callPart?.toolName).toBe('get_time');
    expect(callPart?.input).toBe('{"zone":"utc"}');

    const toolMsg = cc.params.messages[2];
    expect(toolMsg.role).toBe('tool');
    // toolCallId links back to the synthesized id on the tool-call part
    expect(toolMsg.content[0].toolCallId).toBe(callPart?.toolCallId);
    expect(toolMsg.content[0].output).toEqual({ type: 'text', value: '{"time":"12:00"}' });
  });

  it('maps inlineData to image parts', () => {
    const v: VertexRequest = {
      contents: [{
        role: 'user',
        parts: [
          { text: 'What is this?' },
          { inlineData: { mimeType: 'image/png', data: 'aGk=' } },
        ],
      }],
    };
    const cc = transformVertexRequest(v, 'm');
    expect(cc.params.messages[0].content).toContainEqual({ type: 'text', text: 'What is this?' });
    expect(cc.params.messages[0].content).toContainEqual({
      type: 'image',
      url: 'data:image/png;base64,aGk=',
    });
  });

  it('maps snake_case inline_data/mime_type to image parts (Rails audio)', () => {
    const v: VertexRequest = {
      contents: [{
        role: 'user',
        parts: [
          { text: 'transcribe' },
          { inline_data: { mime_type: 'audio/mpeg', data: 'QUJD' } },
        ],
      }],
    };
    const cc = transformVertexRequest(v, 'm');
    expect(cc.params.messages[0].content).toContainEqual({
      type: 'image',
      url: 'data:audio/mpeg;base64,QUJD',
    });
  });

  it('maps snake_case file_data/file_uri to image parts', () => {
    const v: VertexRequest = {
      contents: [{
        role: 'user',
        parts: [{ file_data: { mime_type: 'video/mp4', file_uri: 'gs://b/v.mp4' } }],
      }],
    };
    const cc = transformVertexRequest(v, 'm');
    expect(cc.params.messages[0].content).toContainEqual({ type: 'image', url: 'gs://b/v.mp4' });
  });

  it('maps functionDeclarations to CC tools', () => {
    const v: VertexRequest = {
      contents: [{ role: 'user', parts: [{ text: 'Hi' }] }],
      tools: [{
        functionDeclarations: [{
          name: 'search',
          description: 'Search the web',
          parameters: { type: 'object', properties: { q: { type: 'string' } } },
        }],
      }],
    };
    const cc = transformVertexRequest(v, 'm');
    expect(cc.params.tools).toEqual([{
      name: 'search',
      description: 'Search the web',
      input_schema: { type: 'object', properties: { q: { type: 'string' } } },
    }]);
  });

  it('passes maxOutputTokens through to max_tokens', () => {
    const v: VertexRequest = {
      contents: [{ role: 'user', parts: [{ text: 'Hi' }] }],
      generationConfig: { maxOutputTokens: 1024 },
    };
    const cc = transformVertexRequest(v, 'm');
    expect(cc.params.max_tokens).toBe(1024);
  });

  it('adds a JSON-mode hint for responseMimeType application/json', () => {
    const v: VertexRequest = {
      systemInstruction: { parts: [{ text: 'Be brief.' }] },
      contents: [{ role: 'user', parts: [{ text: 'Hi' }] }],
      generationConfig: { responseMimeType: 'application/json' },
    };
    const cc = transformVertexRequest(v, 'm');
    expect(cc.params.system).toContain('Be brief.');
    expect(cc.params.system).toContain('valid JSON');
  });

  it('tolerates string contents shorthand', () => {
    const cc = transformVertexRequest({ contents: 'hello' }, 'm');
    expect(cc.params.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    ]);
  });

  it('always sets stream true (alpha/generate rejects stream:false)', () => {
    const cc = transformVertexRequest({ contents: 'hi' }, 'm');
    expect(cc.params.stream).toBe(true);
  });

  it('sets required envelope fields', () => {
    const cc = transformVertexRequest({ contents: 'hi' }, 'm');
    expect(cc.memory).toBe('');
    expect(cc.taste).toBeNull();
    expect(cc.skills).toBeNull();
    expect(cc.permissionMode).toBe('standard');
    expect(cc.config).toBeDefined();
  });
});

describe('mapFinishReason', () => {
  it('maps length to MAX_TOKENS', () => {
    expect(mapFinishReason('length')).toBe('MAX_TOKENS');
  });
  it('maps stop and null to STOP', () => {
    expect(mapFinishReason('stop')).toBe('STOP');
    expect(mapFinishReason(null)).toBe('STOP');
  });
});

describe('parseToolArgs', () => {
  it('parses a JSON object string', () => {
    expect(parseToolArgs('{"a":1}')).toEqual({ a: 1 });
  });
  it('returns {} for invalid JSON', () => {
    expect(parseToolArgs('{broken')).toEqual({});
    expect(parseToolArgs('[1,2]')).toEqual({});
  });
});

describe('buildVertexResponse', () => {
  it('builds a Gemini text response', () => {
    const parsed = {
      text: 'Hello!',
      reasoning: '',
      toolCalls: [],
      error: null,
      finishReason: 'stop',
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15, cachedTokens: 0 },
      cost: null,
    };
    const resp = buildVertexResponse(parsed, 'gemini-3.8-flash') as {
      candidates: Array<{ content: { role: string; parts: Array<{ text?: string }> }; finishReason: string }>;
      usageMetadata: { promptTokenCount: number; candidatesTokenCount: number; totalTokenCount: number };
      modelVersion: string;
    };

    expect(resp.modelVersion).toBe('gemini-3.8-flash');
    const c = resp.candidates[0];
    expect(c.content.role).toBe('model');
    expect(c.content.parts[0].text).toBe('Hello!');
    expect(c.finishReason).toBe('STOP');
    expect(resp.usageMetadata).toEqual({ promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 });
  });

  it('builds functionCall parts from tool calls', () => {
    const parsed = {
      text: '',
      reasoning: '',
      toolCalls: [{
        id: 'call_1',
        type: 'function' as const,
        function: { name: 'direct_bot', arguments: '{"goal":"eat"}' },
      }],
      error: null,
      finishReason: 'tool-calls',
      usage: null,
      cost: null,
    };
    const resp = buildVertexResponse(parsed, 'gemini-3.8-flash') as {
      candidates: Array<{ content: { parts: Array<{ functionCall?: { name: string; args: unknown } }> }; finishReason: string }>;
    };
    const part = resp.candidates[0].content.parts[0];
    expect(part.functionCall!.name).toBe('direct_bot');
    expect(part.functionCall!.args).toEqual({ goal: 'eat' });
    expect(resp.candidates[0].finishReason).toBe('STOP');
  });

  it('emits answer text as parts[0], thought part after (client reads parts[0])', () => {
    const parsed = {
      text: 'answer',
      reasoning: 'thinking',
      toolCalls: [],
      error: null,
      finishReason: 'stop',
      usage: null,
      cost: null,
    };
    const resp = buildVertexResponse(parsed, 'm') as {
      candidates: Array<{ content: { parts: Array<Record<string, unknown>> } }>;
    };
    const parts = resp.candidates[0].content.parts;
    expect(parts[0]).toEqual({ text: 'answer' });
    expect(parts[1]).toMatchObject({ text: 'thinking', thought: true });
    expect(typeof parts[1].thoughtSignature).toBe('string');
  });

  it('includes static NEGLIGIBLE safetyRatings and promptFeedback', () => {
    const parsed = {
      text: 'Hi',
      reasoning: '',
      toolCalls: [],
      error: null,
      finishReason: 'stop',
      usage: null,
      cost: null,
    };
    const resp = buildVertexResponse(parsed, 'm') as {
      candidates: Array<{ safetyRatings: Array<{ category: string; probability: string }> }>;
      promptFeedback: { safetyRatings: Array<{ category: string }> };
    };
    const ratings = resp.candidates[0].safetyRatings;
    expect(ratings.length).toBeGreaterThanOrEqual(4);
    expect(ratings.every((r) => r.probability === 'NEGLIGIBLE')).toBe(true);
    expect(ratings.map((r) => r.category)).toContain('HARM_CATEGORY_HATE_SPEECH');
    expect(resp.promptFeedback.safetyRatings.length).toBe(ratings.length);
  });

  it('throws on error', () => {
    expect(() =>
      buildVertexResponse(
        { text: '', reasoning: '', toolCalls: [], error: 'boom', finishReason: null, usage: null, cost: null },
        'm',
      ),
    ).toThrow('boom');
  });
});

describe('buildVertexMultiResponse', () => {
  it('emits N candidates with sequential indices and summed usage', () => {
    const mk = (text: string) => ({
      text,
      reasoning: '',
      toolCalls: [],
      error: null,
      finishReason: 'stop',
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15, cachedTokens: 0 },
      cost: null,
    });
    const resp = buildVertexMultiResponse([mk('a'), mk('b'), mk('c')], 'gemini-3.8-flash') as {
      candidates: Array<{ index: number; content: { parts: Array<{ text?: string }> }; finishReason: string }>;
      usageMetadata: { promptTokenCount: number; totalTokenCount: number };
      modelVersion: string;
    };
    expect(resp.candidates).toHaveLength(3);
    expect(resp.candidates.map((c) => c.index)).toEqual([0, 1, 2]);
    expect(resp.candidates.map((c) => c.content.parts[0].text)).toEqual(['a', 'b', 'c']);
    expect(resp.usageMetadata).toMatchObject({ promptTokenCount: 30, totalTokenCount: 45 });
    expect(resp.modelVersion).toBe('gemini-3.8-flash');
  });
});

describe('buildVertexSseChunk', () => {
  it('builds a text delta chunk', () => {
    const chunk = buildVertexSseChunk('gemini-3.8-flash', [{ text: 'Hi' }]);
    expect(chunk.startsWith('data: ')).toBe(true);
    expect(chunk.endsWith('\n\n')).toBe(true);
    const obj = JSON.parse(chunk.slice(6)) as {
      candidates: Array<{ index: number; content: { role: string; parts: unknown[] } }>;
      modelVersion: string;
    };
    expect(obj.modelVersion).toBe('gemini-3.8-flash');
    expect(obj.candidates[0].content.role).toBe('model');
    expect(obj.candidates[0].content.parts).toEqual([{ text: 'Hi' }]);
  });

  it('includes finishReason and usageMetadata on the final chunk', () => {
    const chunk = buildVertexSseChunk('m', [], 'STOP', { promptTokens: 10, completionTokens: 5 });
    const obj = JSON.parse(chunk.slice(6)) as {
      candidates: Array<{ finishReason: string; safetyRatings?: unknown[] }>;
      usageMetadata: { promptTokenCount: number; candidatesTokenCount: number; totalTokenCount: number };
    };
    expect(obj.candidates[0].finishReason).toBe('STOP');
    expect(obj.candidates[0].safetyRatings).toHaveLength(4);
    expect(obj.usageMetadata.totalTokenCount).toBe(15);
  });
});

describe('countTokensResponse', () => {
  it('estimates tokens from text length', () => {
    const v: VertexRequest = {
      contents: [{ role: 'user', parts: [{ text: 'a'.repeat(400) }] }],
    };
    // ~4 chars/token; the walk also counts structural strings like "user"
    const r = countTokensResponse(v) as { totalTokens: number };
    expect(r.totalTokens).toBeGreaterThanOrEqual(100);
    expect(r.totalTokens).toBeLessThan(120);
  });
});

describe('vertexErrorBody / upstreamErrorMessage', () => {
  it('builds a Vertex-shaped error', () => {
    const e = vertexErrorBody(429, 'slow down') as { error: { code: number; status: string; message: string } };
    expect(e.error.code).toBe(429);
    expect(e.error.status).toBe('RESOURCE_EXHAUSTED');
    expect(e.error.message).toBe('slow down');
  });

  it('extracts message from OpenAI-shaped error body', () => {
    expect(upstreamErrorMessage('{"error":{"message":"nope"}}', 400)).toBe('nope');
    expect(upstreamErrorMessage('plain text', 500)).toBe('plain text');
    expect(upstreamErrorMessage('', 503)).toBe('upstream HTTP 503');
  });
});

describe('normalizeUpstreamError', () => {
  it('prefixes context-overflow phrasing on 4xx', () => {
    expect(normalizeUpstreamError(400, 'context length exceeded by provider'))
      .toBe('context length exceeded: context length exceeded by provider');
    expect(normalizeUpstreamError(413, 'input is too long'))
      .toContain('context length exceeded:');
    expect(normalizeUpstreamError(400, 'maximum tokens reached'))
      .toContain('context length exceeded:');
  });

  it('leaves non-overflow and non-4xx messages alone', () => {
    expect(normalizeUpstreamError(400, 'bad request')).toBe('bad request');
    expect(normalizeUpstreamError(429, 'context length exceeded')).toBe('context length exceeded');
    expect(normalizeUpstreamError(500, 'context window blown')).toBe('context window blown');
  });
});

describe('vertexModelsList', () => {
  it('returns a models array including the default alias', () => {
    const list = vertexModelsList() as { models: Array<{ version: string }> };
    expect(list.models.some((m) => m.version === 'gemini-3.8-flash')).toBe(true);
  });
});
