# gemini-vertex-proxy

A standalone **Vertex AI / Gemini REST facade** over CommandCode's internal
`/alpha/generate` endpoint. A Gemini client pointed at this server thinks it's
talking to `aiplatform.googleapis.com` — model names like `gemini-3.8-flash`
are rewritten to a real upstream model (default `deepseek/deepseek-v4.1-flash`)
while the Gemini name is echoed back in `modelVersion`.

This works on the **$1/mo Go plan**, since `/alpha/generate` (the CLI's
internal endpoint) is available on any plan, unlike the `/provider/v1/*` paths.

Translates Gemini → CommandCode directly, with no OpenAI intermediate format.

## How it works

```
Gemini client → POST /v1/.../models/gemini-3.8-flash:generateContent
  → transform to /alpha/generate format (model → deepseek/deepseek-v4.1-flash)
    → POST api.commandcode.ai/alpha/generate  (always streams)
  ← buffer/stream NDJSON back as GenerateContentResponse (JSON or SSE)
← Client receives a real Gemini-shaped response
```

## Quick start

```bash
npm install
npm start                    # → listening on http://localhost:3456
npm start -- --port 8080     # custom port (or: tsx src/server.ts -p 8080)
```

Port precedence: `--port`/`-p` flag > `CMD_PROXY_PORT` env > `3456`.

### Auth

Upstream credential resolution:

1. A client-sent CommandCode token (any credential containing `user_`) is
   forwarded as-is — keeps per-user accounting if someone brings their own.
2. Otherwise the configured token is used: `CMD_PROXY_TOKEN` env, falling back
   to the CLI's own credential store `~/.commandcode/auth.json` (`apiKey`).
3. If neither exists, whatever the client sent is forwarded raw — expect 401s.

So a fake-Gemini client can send any placeholder credential (or none at all)
and it just works, as long as a valid token is configured. Get a fresh
`user_...` token at https://commandcode.ai/settings/billing or by re-running
`cmd auth login` (which refreshes `auth.json`).

### Env vars

| Variable | Default | Purpose |
|---|---|---|
| `CMD_PROXY_PORT` | `3456` | Port to listen on |
| `CMD_PROXY_VERSION` | `1.96.0` | CommandCode CLI version header (Go-plan minimum is server-enforced) |
| `CMD_PROXY_DEBUG` | off | Set `1` to dump raw NDJSON events |
| `CMD_PROXY_VERTEX_MODEL` | `deepseek/deepseek-v4.1-flash` | Upstream model for all `gemini-*` requests |
| `CMD_PROXY_MODEL_MAP` | off | JSON per-name map, e.g. `{"gemini-3.8-flash":"zai-org/GLM-5.2"}` |
| `CMD_PROXY_USAGE_FILE` | `./usage-stats.json` | Where cumulative usage stats persist |
| `CMD_PROXY_MAX_BODY_MB` | `10` | Request body cap in MB — bump for large inline media |
| `CMD_PROXY_UPSTREAM_HOST` | `api.commandcode.ai` | Override upstream host |
| `CMD_PROXY_UPSTREAM_PORT` | `443` | Override upstream port |
| `CMD_PROXY_UPSTREAM_SECURE` | `1` | Set `0` for plain-http upstream (testing) |
| `CMD_PROXY_CLI` | on | Set `0` to disable the `cmd`-CLI fallback on upstream 403 |
| `CMD_PROXY_CLI_RUNTIME` | `bun` | Runtime used to execute the CLI bundle |
| `CMD_PROXY_CLI_ENTRY` | auto-detected | Path to `command-code/dist/cli.mjs` (npm-global, else `/opt/cmdcc/...`) |
| `CMD_PROXY_CLI_HOME` | `$TMPDIR/gvp-cli-home` | Isolated HOME for the CLI child process |
| `CMD_PROXY_CLI_CWD` | `$TMPDIR/gvp-cli-cwd` | Isolated cwd for the CLI child process |

## Supported endpoints

```
POST /v1/{projects/p/locations/l/}publishers/google/models/{model}:generateContent
POST .../{model}:streamGenerateContent     # SSE with ?alt=sse, JSON array without
POST .../{model}:countTokens               # chars/4 estimate
GET  .../models/{model}                    # fake model metadata
GET  .../models                            # fake model list
GET  /health                               # {status, version, tokenConfigured}
GET  /usage                                # cumulative token + cost stats (perModel + perAlias)

# AI-Studio-style bare paths work too:
POST /v1beta/models/{model}:generateContent
```

## Usage

### curl

```bash
curl -X POST "http://localhost:3456/v1/publishers/google/models/gemini-3.8-flash:generateContent" \
  -H "Authorization: Bearer user_..." \
  -H "Content-Type: application/json" \
  -d '{"contents":[{"role":"user","parts":[{"text":"Hi"}]}]}'
```

```bash
curl -N -X POST "http://localhost:3456/v1/publishers/google/models/gemini-3.8-flash:streamGenerateContent?alt=sse" \
  -H "Authorization: Bearer user_..." \
  -H "Content-Type: application/json" \
  -d '{"contents":[{"role":"user","parts":[{"text":"Hi"}]}]}'
```

### @google/genai SDK

```ts
import { GoogleGenAI } from '@google/genai';

const ai = new GoogleGenAI({
  apiKey: 'user_...',                      // your CommandCode token
  httpOptions: { baseUrl: 'http://localhost:3456' },
});
const res = await ai.models.generateContent({
  model: 'gemini-3.8-flash',
  contents: 'Hi',
});
```

## Mapping notes

- `contents` roles `user`/`model` map to `user`/`assistant`;
  `functionCall`/`functionResponse` parts map to tool calls/results
  (Gemini has no call ids — synthesized as `call_N`, matched back by name).
- Reasoning deltas are emitted as `{text, thought: true, thoughtSignature}`
  parts with a stable placeholder signature (inbound signatures ignored).
- `generationConfig.responseMimeType: "application/json"` adds a JSON-mode
  system hint (with `responseSchema` appended when provided).
- `generationConfig.candidateCount` > 1 fans out as N parallel upstream calls
  on `generateContent` (clamped 1–8); streaming returns a single candidate.
- `temperature`/`topP`/`topK`/`toolConfig`/`safetySettings` are accepted
  but not forwarded — `/alpha/generate` doesn't expose them.

## Caveats

- `/alpha/generate` is an undocumented CLI-internal endpoint — it could change
- The Go plan gates `/alpha/generate` to the official harness — upstream now sends `User-Agent: cli`, `x-cli-environment: production`, `x-session-id`, `x-taste-learning: false`, and `x-command-code-version` must meet the server-enforced minimum (currently `1.96.0`; a 403 `upgrade_required` reports it)
- **CLI fallback**: if upstream still 403s, the request is re-run through the
  real `cmd` CLI (`bun` executing the `command-code` bundle) in a sandboxed
  child — whitelisted env, empty HOME/cwd, `--permission-mode plan`,
  `--no-skills --no-session --max-turns 2`. Requires `bun` + `command-code`
  installed (`npm i -g command-code`). Costs ~12k harness tokens per call and
  returns a single text candidate — no tool calls, streaming deltas collapse
  into one SSE chunk. `CMD_PROXY_CLI=0` disables it.
- `/alpha/generate` rejects `stream: false` — we always stream upstream and
  buffer for non-streaming clients
- This is a community workaround, not officially supported by CommandCode

## License

MIT
