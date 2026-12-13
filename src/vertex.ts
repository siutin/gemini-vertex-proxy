/**
 * Vertex AI / Gemini API adapter.
 *
 * Translates Google-style REST requests
 *   POST /v1/{projects/p/locations/l/}publishers/google/models/{model}:generateContent
 *   POST ...:streamGenerateContent   (?alt=sse → SSE stream, otherwise JSON array)
 *   POST ...:countTokens
 * directly into CommandCode's /alpha/generate request shape, and renders the
 * accumulated NDJSON result back as Gemini GenerateContentResponse objects.
 *
 * Mapping notes:
 *   Gemini role "model"            ↔ CC "assistant"
 *   functionCall part              ↔ tool-call part
 *   functionResponse part (user)   ↔ role:"tool" tool-result message
 *   Gemini has no tool-call ids    ↔ synthesized as call_1, call_2, …
 *                                    (functionResponse matched back by name)
 */

import {
  buildCCRequest,
  type CCMessage,
  type CCPart,
  type CCRequest,
  type ParsedEvents,
} from './cc.js';

// ── Gemini request types ─────────────────────────────────────────────────────

export interface VertexPart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  inlineData?: { mimeType?: string; data?: string };
  fileData?: { mimeType?: string; fileUri?: string };
  /** snake_case spellings — the Rails client (and real API) accept both */
  inline_data?: { mime_type?: string; data?: string };
  file_data?: { mime_type?: string; file_uri?: string };
  functionCall?: { name: string; args?: Record<string, unknown> };
  functionResponse?: { name: string; response?: unknown };
}

export interface VertexContent {
  role?: string;
  parts?: VertexPart[];
}

export interface VertexFunctionDeclaration {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
}

export interface VertexRequest {
  contents?: VertexContent[] | VertexContent | string;
  systemInstruction?: string | { role?: string; parts?: VertexPart[] };
  generationConfig?: {
    maxOutputTokens?: number;
    temperature?: number;
    topP?: number;
    topK?: number;
    candidateCount?: number;
    responseMimeType?: string;
    responseSchema?: Record<string, unknown>;
  };
  tools?: Array<{ functionDeclarations?: VertexFunctionDeclaration[] }>;
  toolConfig?: Record<string, unknown>;
  safetySettings?: unknown[];
  /** Batch-style envelope some clients wrap the request in. */
  generateContentRequest?: VertexRequest;
}

// ── Routing ──────────────────────────────────────────────────────────────────

export type VertexRoute =
  | { kind: 'generate'; model: string }
  | { kind: 'stream'; model: string; sse: boolean }
  | { kind: 'countTokens'; model: string }
  | { kind: 'getModel'; model: string }
  | { kind: 'listModels' };

// POST {prefix}/models/{model}:{verb} — the /v1* version prefix is optional
// (the Rails client mounts BASE with no /v1 segment), and any path prefix
// (projects/…/publishers/…) is accepted, covering AI-Studio bare paths too.
const VERTEX_POST_RE =
  /^\/(?:v1[0-9a-z]*\/)?(?:.*\/)?models\/([^/:?]+):(generateContent|streamGenerateContent|countTokens)$/i;
// GET model metadata only under a publishers/ or projects/ prefix.
const VERTEX_GET_MODEL_RE =
  /^\/(?:v1[0-9a-z]*\/)?(?:projects|publishers)\/(?:.*\/)?models\/([^/:?]+)$/i;
const VERTEX_GET_LIST_RE =
  /^\/(?:v1[0-9a-z]*\/)?(?:projects|publishers)\/(?:.*\/)?models\/?$/i;

export function matchVertexRequest(method: string, rawUrl: string): VertexRoute | null {
  let u: URL;
  try {
    u = new URL(rawUrl, 'http://localhost');
  } catch {
    return null;
  }
  const path = u.pathname;

  if (method === 'POST') {
    const m = path.match(VERTEX_POST_RE);
    if (!m) return null;
    const model = decodeURIComponent(m[1]);
    const verb = m[2].toLowerCase();
    if (verb === 'generatecontent') return { kind: 'generate', model };
    if (verb === 'streamgeneratecontent') {
      return { kind: 'stream', model, sse: u.searchParams.get('alt') === 'sse' };
    }
    return { kind: 'countTokens', model };
  }

  if (method === 'GET') {
    const m = path.match(VERTEX_GET_MODEL_RE);
    if (m) return { kind: 'getModel', model: decodeURIComponent(m[1]) };
    if (VERTEX_GET_LIST_RE.test(path)) return { kind: 'listModels' };
  }

  return null;
}

// ── Model name resolution ────────────────────────────────────────────────────
//
// Any gemini-* name is rewritten to the upstream CommandCode model. Override
// with CMD_PROXY_VERTEX_MODEL, or CMD_PROXY_MODEL_MAP for a JSON map
// ({"gemini-3.8-flash":"deepseek/deepseek-v4-pro"}). Non-gemini names pass
// through untouched so the endpoint can be probed directly.

export const DEFAULT_VERTEX_UPSTREAM_MODEL = 'deepseek/deepseek-v4.1-flash';

export function resolveUpstreamModel(requested: string): string {
  const mapEnv = process.env.CMD_PROXY_MODEL_MAP;
  if (mapEnv) {
    try {
      const map = JSON.parse(mapEnv) as Record<string, string>;
      if (map[requested]) return map[requested];
    } catch {
      // ignore malformed map
    }
  }
  if (requested.toLowerCase().startsWith('gemini')) {
    return process.env.CMD_PROXY_VERTEX_MODEL ?? DEFAULT_VERTEX_UPSTREAM_MODEL;
  }
  return requested;
}

// ── Request transform: Gemini → CommandCode ──────────────────────────────────

function extractSystemText(si: VertexRequest['systemInstruction']): string {
  if (!si) return '';
  if (typeof si === 'string') return si;
  return (si.parts ?? [])
    .map((p) => p.text ?? '')
    .filter(Boolean)
    .join('\n\n');
}

function normalizeContents(c: VertexRequest['contents']): VertexContent[] {
  if (!c) return [];
  if (typeof c === 'string') return [{ role: 'user', parts: [{ text: c }] }];
  if (Array.isArray(c)) {
    return c.map((x) => (typeof x === 'string' ? { role: 'user', parts: [{ text: x }] } : x));
  }
  return [c];
}

/** text/inlineData/fileData parts → CC content parts (camelCase + snake_case). */
function partToCC(p: VertexPart): CCPart | null {
  if (p.text !== undefined) return { type: 'text', text: p.text };
  const inline = p.inlineData ?? p.inline_data;
  if (inline?.data) {
    const mime =
      ('mimeType' in inline ? inline.mimeType : (inline as { mime_type?: string }).mime_type) ??
      'application/octet-stream';
    return { type: 'image', url: `data:${mime};base64,${inline.data}` };
  }
  const file = p.fileData ?? p.file_data;
  const fileUri =
    file && ('fileUri' in file ? file.fileUri : (file as { file_uri?: string }).file_uri);
  if (fileUri) return { type: 'image', url: fileUri };
  return null;
}

export function transformVertexRequest(
  v: VertexRequest,
  upstreamModel: string,
): CCRequest {
  const gc = v.generationConfig ?? {};

  let sysText = extractSystemText(v.systemInstruction);
  if (gc.responseMimeType === 'application/json') {
    const hint = gc.responseSchema
      ? `Respond only with valid JSON matching this schema: ${JSON.stringify(gc.responseSchema)}`
      : 'Respond only with valid JSON.';
    sysText = sysText ? `${sysText}\n\n${hint}` : hint;
  }

  const messages: CCMessage[] = [];
  // toolCallId ↔ function name map (Gemini has no call ids)
  const nameToId = new Map<string, string>();
  let callN = 0;

  for (const content of normalizeContents(v.contents)) {
    const parts = content.parts ?? [];

    if (content.role === 'model') {
      const ccParts: CCPart[] = [];
      for (const p of parts) {
        const media = partToCC(p);
        if (media) {
          ccParts.push(media);
        } else if (p.functionCall?.name) {
          const id = `call_${++callN}`;
          nameToId.set(p.functionCall.name, id);
          ccParts.push({
            type: 'tool-call',
            toolCallId: id,
            toolName: p.functionCall.name,
            input: JSON.stringify(p.functionCall.args ?? {}),
          });
        }
      }
      messages.push({ role: 'assistant', content: ccParts });
      continue;
    }

    // user / function / other roles
    for (const p of parts) {
      const fr = p.functionResponse;
      if (!fr?.name) continue;
      messages.push({
        role: 'tool',
        content: [{
          type: 'tool-result',
          toolCallId: nameToId.get(fr.name) ?? `call_${fr.name}`,
          toolName: fr.name,
          output: {
            type: 'text',
            value:
              typeof fr.response === 'string' ? fr.response : JSON.stringify(fr.response ?? null),
          },
        }],
      });
    }
    const media = parts.map(partToCC).filter((p): p is CCPart => p !== null);
    if (media.length > 0) {
      messages.push({ role: 'user', content: media });
    }
  }

  const tools: CCRequest['params']['tools'] = [];
  for (const t of v.tools ?? []) {
    for (const fd of t.functionDeclarations ?? []) {
      tools.push({
        name: fd.name,
        description: fd.description ?? '',
        input_schema: fd.parameters ?? { type: 'object', properties: {} },
      });
    }
  }

  return buildCCRequest({
    model: upstreamModel,
    system: sysText || undefined,
    messages,
    tools: tools.length > 0 ? tools : undefined,
    max_tokens: gc.maxOutputTokens ?? 32000,
    // /alpha/generate rejects stream:false — always stream, buffer client-side
    stream: true,
  });
}

// ── Response transforms: accumulated events → Gemini ─────────────────────────

export function mapFinishReason(reason: string | null): string {
  if (reason === 'length' || reason === 'max_tokens' || reason === 'max-output-tokens') {
    return 'MAX_TOKENS';
  }
  if (reason === 'content-filter' || reason === 'safety') return 'SAFETY';
  return 'STOP';
}

/** Parse a tool-call arguments string into the object Vertex expects. */
export function parseToolArgs(s: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(s);
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      return v as Record<string, unknown>;
    }
  } catch {
    // fall through
  }
  return {};
}

function usageMetadata(
  usage: { promptTokens?: number; completionTokens?: number; totalTokens?: number } | null,
): Record<string, unknown> {
  const prompt = usage?.promptTokens ?? 0;
  const completion = usage?.completionTokens ?? 0;
  return {
    promptTokenCount: prompt,
    candidatesTokenCount: completion,
    totalTokenCount: usage?.totalTokens || prompt + completion,
  };
}

/**
 * Stable placeholder thoughtSignature — thinking-model clients echo the blob
 * back on subsequent turns; we accept and ignore inbound signatures, so any
 * well-formed constant keeps them satisfied.
 */
export const THOUGHT_SIGNATURE = Buffer.from('gemini-vertex-proxy').toString('base64');

/** Some SDKs read candidates[].safetyRatings defensively — emit static NEGLIGIBLE. */
const SAFETY_RATINGS = [
  'HARM_CATEGORY_HATE_SPEECH',
  'HARM_CATEGORY_DANGEROUS_CONTENT',
  'HARM_CATEGORY_HARASSMENT',
  'HARM_CATEGORY_SEXUALLY_EXPLICIT',
].map((category) => ({ category, probability: 'NEGLIGIBLE' }));

/** Build one candidate object from accumulated events. */
export function buildVertexCandidate(parsed: ParsedEvents, index = 0): Record<string, unknown> {
  // Answer text must be parts[0] — clients (e.g. Rails VertexClient) extract
  // strictly candidates[0].content.parts[0].text as the response body.
  const parts: Record<string, unknown>[] = [];
  if (parsed.text) parts.push({ text: parsed.text });
  if (parsed.reasoning) {
    parts.push({ text: parsed.reasoning, thought: true, thoughtSignature: THOUGHT_SIGNATURE });
  }
  for (const tc of parsed.toolCalls) {
    parts.push({
      functionCall: { name: tc.function.name, args: parseToolArgs(tc.function.arguments) },
    });
  }
  if (parts.length === 0) parts.push({ text: '' });

  return {
    index,
    content: { role: 'model', parts },
    finishReason: mapFinishReason(parsed.finishReason),
    safetyRatings: SAFETY_RATINGS,
  };
}

/** Build a non-streaming GenerateContentResponse from accumulated events. */
export function buildVertexResponse(parsed: ParsedEvents, model: string): Record<string, unknown> {
  if (parsed.error) {
    throw new Error(parsed.error);
  }

  return {
    candidates: [buildVertexCandidate(parsed, 0)],
    usageMetadata: usageMetadata(parsed.usage),
    modelVersion: model,
    responseId: `chatcmpl-${Date.now()}`,
    promptFeedback: { safetyRatings: SAFETY_RATINGS },
  };
}

/** Build a multi-candidate response (candidateCount fan-out; usage summed). */
export function buildVertexMultiResponse(
  parsedList: ParsedEvents[],
  model: string
): Record<string, unknown> {
  const usage = parsedList.reduce(
    (acc, p) => ({
      promptTokens: acc.promptTokens + (p.usage?.promptTokens ?? 0),
      completionTokens: acc.completionTokens + (p.usage?.completionTokens ?? 0),
      totalTokens: acc.totalTokens + (p.usage?.totalTokens ?? 0),
    }),
    { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
  );

  return {
    candidates: parsedList.map((p, i) => buildVertexCandidate(p, i)),
    usageMetadata: usageMetadata(usage),
    modelVersion: model,
    responseId: `chatcmpl-${Date.now()}`,
    promptFeedback: { safetyRatings: SAFETY_RATINGS },
  };
}

/** Build one SSE `data:` line containing a GenerateContentResponse chunk. */
export function buildVertexSseChunk(
  model: string,
  parts: unknown[],
  finishReason: string | null = null,
  usage: { promptTokens: number; completionTokens: number } | null = null,
): string {
  const candidate: Record<string, unknown> = {
    index: 0,
    content: { role: 'model', parts },
  };
  if (finishReason) {
    candidate.finishReason = finishReason;
    candidate.safetyRatings = SAFETY_RATINGS;
  }
  const obj: Record<string, unknown> = { candidates: [candidate], modelVersion: model };
  if (usage) obj.usageMetadata = usageMetadata(usage);
  return `data: ${JSON.stringify(obj)}\n\n`;
}

// ── Misc endpoints ───────────────────────────────────────────────────────────

export function countTokensResponse(v: VertexRequest): Record<string, unknown> {
  let chars = 0;
  const walk = (x: unknown): void => {
    if (typeof x === 'string') chars += x.length;
    else if (Array.isArray(x)) x.forEach(walk);
    else if (x !== null && typeof x === 'object') Object.values(x).forEach(walk);
  };
  walk(v.contents);
  walk(v.systemInstruction);
  return { totalTokens: Math.max(1, Math.ceil(chars / 4)) };
}

/** Advertised input window — CommandCode's "up to 1M"; probed floor ≥407k. */
export const ADVERTISED_INPUT_TOKEN_LIMIT = 1048576;

export function vertexModelObject(name: string): Record<string, unknown> {
  return {
    name: `publishers/google/models/${name}`,
    version: name,
    displayName: name,
    description: `Proxied model (${name})`,
    inputTokenLimit: ADVERTISED_INPUT_TOKEN_LIMIT,
    outputTokenLimit: 65536,
    supportedGenerationMethods: ['generateContent', 'streamGenerateContent', 'countTokens'],
  };
}

const MODEL_ALIASES = [
  'gemini-3.8-flash',
  'gemini-2.5-flash',
  'gemini-2.5-pro',
  'gemini-2.0-flash',
];

export function vertexModelsList(): Record<string, unknown> {
  const names = new Set(MODEL_ALIASES);
  const mapEnv = process.env.CMD_PROXY_MODEL_MAP;
  if (mapEnv) {
    try {
      for (const k of Object.keys(JSON.parse(mapEnv) as Record<string, string>)) names.add(k);
    } catch {
      // ignore malformed map
    }
  }
  return { models: [...names].map(vertexModelObject) };
}

// ── Errors ───────────────────────────────────────────────────────────────────

const STATUS_BY_CODE: Record<number, string> = {
  400: 'INVALID_ARGUMENT',
  401: 'UNAUTHENTICATED',
  403: 'PERMISSION_DENIED',
  404: 'NOT_FOUND',
  429: 'RESOURCE_EXHAUSTED',
  500: 'INTERNAL',
  502: 'UNAVAILABLE',
  503: 'UNAVAILABLE',
  504: 'DEADLINE_EXCEEDED',
};

export function vertexErrorBody(code: number, message: string): Record<string, unknown> {
  return { error: { code, message, status: STATUS_BY_CODE[code] ?? 'INTERNAL' } };
}

/** Context-overflow phrasing varies by upstream provider — normalize it. */
const OVERFLOW_RE =
  /context.{0,20}(length|window|exceed|overflow)|too (many|long).{0,20}token|maximum.{0,20}(context|token)|input.{0,20}too long|token.{0,10}limit/i;

export function normalizeUpstreamError(status: number, message: string): string {
  if ([400, 413, 422].includes(status) && OVERFLOW_RE.test(message)) {
    return `context length exceeded: ${message}`;
  }
  return message;
}

/** Extract a readable message from an upstream error body (JSON or raw). */
export function upstreamErrorMessage(raw: string, status: number): string {
  try {
    const j = JSON.parse(raw) as {
      error?: { message?: string } | string;
      message?: string;
    };
    if (j && typeof j === 'object') {
      if (typeof j.error === 'string') return j.error;
      if (j.error && typeof j.error === 'object' && typeof j.error.message === 'string') {
        return j.error.message;
      }
      if (typeof j.message === 'string') return j.message;
    }
  } catch {
    // not JSON
  }
  return raw.trim() || `upstream HTTP ${status}`;
}
