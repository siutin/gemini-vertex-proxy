# Implementation Summary — gemini-vertex-proxy

**Date:** 2026-11-02
**Status:** Complete (verified: 38 tests passing, typecheck clean, smoke-tested)

## Goal

Expose a fake **Vertex AI / Gemini REST API** that forwards to CommandCode's
internal `/alpha/generate` endpoint, so Gemini/Vertex SDK clients can run on the
$1/mo Go plan — pretending to be e.g. `gemini-3.8-flash` while actually calling
`deepseek/deepseek-v4.1-flash` upstream.

## Architecture

Standalone project. Gemini requests translate **directly** to the CommandCode
envelope — no OpenAI intermediate format.

```
Gemini client
  → POST /v1/.../models/gemini-3.8-flash:generateContent | :streamGenerateContent | :countTokens
  → src/vertex.ts  transformVertexRequest → CCRequest
  → POST https://api.commandcode.ai/alpha/generate  (always streams upstream)
  → src/cc.ts      parseEvent / accumulateEvents (NDJSON)
  → src/vertex.ts  buildVertexResponse / buildVertexSseChunk
← GenerateContentResponse (single JSON, JSON array, or SSE)
```

### Files

| File | Role |
|---|---|
| `src/cc.ts` | CommandCode wire format: `CCRequest` envelope, `parseEvent`, `accumulateEvents` → `ParsedEvents` |
| `src/vertex.ts` | Gemini adapter: route matching, `VertexRequest`→`CCRequest`, response builders, model resolution |
| `src/server.ts` | HTTP plumbing: routes, upstream POST, collect/SSE handlers, `/health`, `/usage` |
| `src/vertex.test.ts` | 38 unit tests |

## Endpoint coverage

| Endpoint | Status | Notes |
|---|---|---|
| `POST {model}:generateContent` | Done | Single `GenerateContentResponse` |
| `POST {model}:streamGenerateContent?alt=sse` | Done | SSE `data:` chunks |
| `POST {model}:streamGenerateContent` (no sse) | Done | JSON array wrapper |
| `POST {model}:countTokens` | Stub | chars/4 estimate |
| `GET .../models/{m}`, `GET .../models` | Stub | Fake metadata/list |
| `GET /health`, `GET /usage` | Done | Proxy ops; usage persisted to `usage-stats.json` |

Path regexes accept both Vertex (`projects/p/locations/l/publishers/google/…`)
and AI-Studio bare (`/v1beta/models/m:verb`) forms.

## Field mapping

| Vertex | CommandCode | Notes |
|---|---|---|
| `systemInstruction` | `params.system` | concatenated text parts |
| `contents[]` role `model` | `assistant` | |
| part `{text}` | `{type:"text"}` | |
| part `{inlineData}` / `{fileData}` | `{type:"image"}` | data URL / file URI |
| part `{functionCall}` | `{type:"tool-call"}` | synthesized `call_N` ids |
| part `{functionResponse}` | role `tool` + `tool-result` | matched back by name |
| `tools[].functionDeclarations` | `tools[]{name,description,input_schema}` | |
| `generationConfig.maxOutputTokens` | `params.max_tokens` | default 32000 |
| `responseMimeType: application/json` | appended to system as JSON hint | `responseSchema` included when given |
| `temperature`/`topP`/`topK`/`safetySettings`/`toolConfig` | **dropped** | no upstream support |

## Response mapping

- `text-delta` → `{text}` part (streamed per delta, or buffered)
- `reasoning-delta` → `{text, thought: true}` part
- tool args stream as deltas → buffered until `tool-input-end`, emitted as one
  `functionCall{name, args:parsed}` part (`{}` if unparseable)
- finishReason: `length`/`max_tokens`→`MAX_TOKENS`, `content-filter`→`SAFETY`, else `STOP`
- usage → `usageMetadata{promptTokenCount, candidatesTokenCount, totalTokenCount}`
- `modelVersion` echoes the requested Gemini name; upstream name recorded in `/usage`
- Errors → Vertex shape `{error:{code, message, status}}` (401→`UNAUTHENTICATED` etc.)

## Model resolution

`gemini-*` → `CMD_PROXY_VERTEX_MODEL` (default `deepseek/deepseek-v4.1-flash`);
per-name override via `CMD_PROXY_MODEL_MAP` JSON. Non-gemini names pass through.

## Verification

- `npm test` — 38/38 pass (`src/vertex.test.ts`)
- `npm run typecheck` — clean
- Smoke test (port 3458): `/health`, model GET, `:countTokens` →
  `{"totalTokens":4}`, `:generateContent` → upstream 401 correctly surfaced as
  Vertex `UNAUTHENTICATED`, unknown path → Vertex-shaped 404

## Auth

Client sends its credential however the SDK wants — `Authorization`,
`x-goog-api-key`, or `?key=` — and it's forwarded upstream as the bearer token.

## Known limitations

- `thoughtSignature` is not round-tripped (ignored on input; risk for multi-turn
  thinking-model clients)
- `countTokens` is a rough estimate
- Tool args that fail JSON parse degrade to `{}` (info loss vs. SDK validation)
- `/alpha/generate` is undocumented and could change; `x-command-code-version`
  header must track the CLI version (currently `0.41.1`)
