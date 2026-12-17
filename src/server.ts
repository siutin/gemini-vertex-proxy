/**
 * gemini-vertex-proxy — a Vertex AI / Gemini REST facade over CommandCode's
 * /alpha/generate endpoint (which works on the $1/mo Go plan).
 *
 * A Gemini client pointed at this server thinks it's talking to
 * aiplatform.googleapis.com — model names like `gemini-3.8-flash` are
 * rewritten to a real upstream model (default deepseek/deepseek-v4.1-flash)
 * while the Gemini name is echoed back in `modelVersion`.
 */

import http from 'node:http';
import https from 'node:https';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve, join } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';

// One session id per proxy process — mirrors the real CLI minting one per run.
const sessionId = randomUUID();
import {
  parseEvent,
  accumulateEvents,
  type CCEvent,
  type CCRequest,
  type ParsedEvents,
} from './cc.js';
import { runCliCompletion, defaultCliConfig, type CliConfig } from './cli.js';
import {
  matchVertexRequest,
  transformVertexRequest,
  resolveUpstreamModel,
  buildVertexResponse,
  buildVertexMultiResponse,
  buildVertexSseChunk,
  mapFinishReason,
  parseToolArgs,
  countTokensResponse,
  vertexErrorBody,
  vertexModelObject,
  vertexModelsList,
  upstreamErrorMessage,
  normalizeUpstreamError,
  ADVERTISED_INPUT_TOKEN_LIMIT,
  THOUGHT_SIGNATURE,
  type VertexRequest,
  type VertexRoute,
} from './vertex.js';

// Load .env before config is resolved (Node >= 20.12; silently skips if absent)
try {
  process.loadEnvFile();
} catch {
  // no .env file — env vars may come from the shell instead
}

// ── Config ───────────────────────────────────────────────────────────────────

export interface ProxyConfig extends CliConfig {
  port: number;
  host: string;
  upstreamHost: string;
  upstreamPort: number;
  upstreamSecure: boolean;
  upstreamPath: string;
  ccVersion: string;
  debug: boolean;
  token: string | null;
}

/** CommandCode token from the CLI's own credential store (~/.commandcode/auth.json). */
function loadCLIToken(): string | null {
  try {
    const p = join(homedir(), '.commandcode', 'auth.json');
    const j = JSON.parse(readFileSync(p, 'utf-8')) as { apiKey?: string };
    return typeof j.apiKey === 'string' && j.apiKey.startsWith('user_') ? j.apiKey : null;
  } catch {
    return null;
  }
}

export const DEFAULT_CONFIG: ProxyConfig = {
  port: parseInt(process.env.CMD_PROXY_PORT ?? '3456', 10),
  host: '0.0.0.0',
  upstreamHost: process.env.CMD_PROXY_UPSTREAM_HOST ?? 'api.commandcode.ai',
  upstreamPort: parseInt(process.env.CMD_PROXY_UPSTREAM_PORT ?? '443', 10),
  upstreamSecure: process.env.CMD_PROXY_UPSTREAM_SECURE !== '0',
  upstreamPath: '/alpha/generate',
  // Go plan gates /alpha/generate to the official harness: the server checks
  // User-Agent: cli + this header >= their minVersion (a 403 upgrade_required
  // reports the minimum). Keep current — stale versions get rejected outright.
  ccVersion: process.env.CMD_PROXY_VERSION ?? '1.96.0',
  debug: process.env.CMD_PROXY_DEBUG === '1',
  token: process.env.CMD_PROXY_TOKEN ?? loadCLIToken(),
  ...defaultCliConfig(),
};

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-goog-api-key',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
};

function log(msg: string): void {
  const ts = new Date().toISOString();
  console.warn(`[gemini-vertex-proxy ${ts}] ${msg}`);
}

// ── Usage accumulator (GET /usage) ───────────────────────────────────────────
//
// The proxy sees every upstream NDJSON usage block (tokens + gateway cost),
// so it can report accurate per-model consumption without client-side
// accounting. Persisted to a JSON file so counters survive restarts.

type ModelUsage = Record<
  string,
  { calls: number; promptTokens: number; completionTokens: number; cost: number }
>;

interface UsageStats {
  calls: number;
  errors: number;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  costTotal: number;
  since: string;
  perModel: ModelUsage;
  perAlias: ModelUsage;
}

const USAGE_FILE = process.env.CMD_PROXY_USAGE_FILE || './usage-stats.json';

const usageStats: UsageStats = {
  calls: 0,
  errors: 0,
  promptTokens: 0,
  completionTokens: 0,
  cachedTokens: 0,
  costTotal: 0,
  since: '',
  perModel: {},
  perAlias: {},
};

function loadUsage(): void {
  try {
    if (!existsSync(USAGE_FILE)) return;
    const data = JSON.parse(readFileSync(USAGE_FILE, 'utf-8'));
    Object.assign(usageStats, data);
  } catch {}
}

function recordUsage(
  model: string,
  alias: string,
  usage: { promptTokens?: number; completionTokens?: number; cachedTokens?: number } | null,
  cost: number | null,
  ok: boolean
): void {
  usageStats.calls++;
  if (!ok) usageStats.errors++;
  const p = usage?.promptTokens ?? 0;
  const c = usage?.completionTokens ?? 0;
  const ca = usage?.cachedTokens ?? 0;
  usageStats.promptTokens += p;
  usageStats.completionTokens += c;
  usageStats.cachedTokens += ca;
  usageStats.costTotal += cost ?? 0;
  if (!usageStats.since) usageStats.since = new Date().toISOString();
  for (const [table, key] of [
    [usageStats.perModel, model],
    [usageStats.perAlias, alias],
  ] as const) {
    const m = (table[key] ??= { calls: 0, promptTokens: 0, completionTokens: 0, cost: 0 });
    m.calls++;
    m.promptTokens += p;
    m.completionTokens += c;
    m.cost += cost ?? 0;
  }
  try {
    writeFileSync(USAGE_FILE, JSON.stringify(usageStats, null, 2));
  } catch {}
}

loadUsage();

// ── Shared request plumbing ──────────────────────────────────────────────────

/** Request body cap in MB — bump via CMD_PROXY_MAX_BODY_MB for large inline media. */
const MAX_BODY_BYTES = parseInt(process.env.CMD_PROXY_MAX_BODY_MB ?? '10', 10) * 1024 * 1024;

/** Accumulate a request body (capped) then invoke onEnd. */
function readBody(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  onEnd: (body: string) => void
): void {
  let body = '';
  req.on('data', (chunk) => {
    body += chunk;
    if (body.length > MAX_BODY_BYTES) {
      req.destroy();
      res.writeHead(413, CORS_HEADERS);
      res.end('{}');
    }
  });
  req.on('end', () => onEnd(body));
}

/** POST to CommandCode /alpha/generate; onFailure covers timeout + transport errors. */
function postUpstream(
  upstreamBody: string,
  auth: string,
  config: ProxyConfig,
  agent: http.Agent,
  onResponse: (upstreamRes: http.IncomingMessage) => void,
  onFailure: (status: number, message: string) => void
): void {
  const transport = config.upstreamSecure ? https : http;
  const upstreamReq = transport.request(
    {
      hostname: config.upstreamHost,
      port: config.upstreamPort,
      path: config.upstreamPath,
      method: 'POST',
      agent,
      timeout: 300000,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(upstreamBody),
        Authorization: auth,
        // Harness fingerprint — all three are required on the Go plan:
        // without UA + environment the API 403s "harness only", without a
        // supported version it 403s "upgrade_required".
        'User-Agent': 'cli',
        'x-command-code-version': config.ccVersion,
        'x-cli-environment': 'production',
        'x-session-id': sessionId,
        'x-taste-learning': 'false',
      },
    },
    onResponse
  );

  upstreamReq.setTimeout(300000, () => {
    log('ERROR upstream timeout');
    upstreamReq.destroy();
    onFailure(504, 'upstream timeout');
  });

  upstreamReq.on('error', (e) => {
    log(`ERROR upstream: ${e.message}`);
    onFailure(502, e.message);
  });

  upstreamReq.write(upstreamBody);
  upstreamReq.end();
}

// ── Vertex request handling ──────────────────────────────────────────────────

/**
 * Resolve the upstream Authorization header.
 * Precedence: a client-sent CommandCode token (contains `user_`) → configured
 * token (CMD_PROXY_TOKEN / ~/.commandcode/auth.json) → forward whatever the
 * client sent as-is. A fake-Gemini client typically presents a Google-style
 * credential (OAuth ya29.* / AIza* key) — those get swapped for the real token.
 */
export function vertexAuth(
  req: http.IncomingMessage,
  config: ProxyConfig
): { auth: string; source: string } {
  let clientCred = req.headers['authorization'];
  if (typeof clientCred !== 'string' || !clientCred) {
    let key = req.headers['x-goog-api-key'];
    if (typeof key !== 'string') {
      try {
        key = new URL(req.url ?? '', 'http://localhost').searchParams.get('key') ?? undefined;
      } catch {
        key = undefined;
      }
    }
    clientCred = typeof key === 'string' && key ? `Bearer ${key}` : undefined;
  }

  if (clientCred?.includes('user_')) return { auth: clientCred, source: 'client' };
  if (config.token) return { auth: `Bearer ${config.token}`, source: 'config' };
  return { auth: clientCred ?? '', source: clientCred ? 'client' : 'none' };
}

function writeVertexError(res: http.ServerResponse, code: number, message: string): void {
  if (!res.headersSent) {
    res.writeHead(code, { ...CORS_HEADERS, 'Content-Type': 'application/json' });
  }
  if (!res.writableEnded) {
    res.end(JSON.stringify(vertexErrorBody(code, message)));
  }
}

function handleVertexRequest(
  route: VertexRoute,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  config: ProxyConfig,
  agent: http.Agent
): void {
  if (route.kind === 'getModel') {
    res.writeHead(200, { ...CORS_HEADERS, 'Content-Type': 'application/json' });
    res.end(JSON.stringify(vertexModelObject(route.model)));
    return;
  }
  if (route.kind === 'listModels') {
    res.writeHead(200, { ...CORS_HEADERS, 'Content-Type': 'application/json' });
    res.end(JSON.stringify(vertexModelsList()));
    return;
  }

  readBody(req, res, (body) => {
    let raw: VertexRequest;
    try {
      raw = JSON.parse(body) as VertexRequest;
    } catch {
      writeVertexError(res, 400, 'Invalid JSON');
      return;
    }
    // some clients wrap the request in a generateContentRequest envelope
    const v = raw.generateContentRequest ?? raw;

    if (route.kind === 'countTokens') {
      const ct = countTokensResponse(v);
      if ((ct.totalTokens as number) > ADVERTISED_INPUT_TOKEN_LIMIT) {
        log(`WARN ${route.model} | countTokens estimate ${ct.totalTokens} exceeds advertised window (${ADVERTISED_INPUT_TOKEN_LIMIT})`);
      }
      res.writeHead(200, { ...CORS_HEADERS, 'Content-Type': 'application/json' });
      res.end(JSON.stringify(ct));
      return;
    }

    const upstreamModel = resolveUpstreamModel(route.model);
    const sse = route.kind === 'stream' && route.sse;
    const { auth, source } = vertexAuth(req, config);
    const t0 = Date.now();
    log(
      `REQ ${route.model} -> ${upstreamModel} | vertex:${route.kind}${sse ? '/sse' : ''} | auth:${source} | ${Buffer.byteLength(body)} bytes`
    );

    let ccReq: CCRequest;
    let upstreamBody: string;
    try {
      ccReq = transformVertexRequest(v, upstreamModel);
      upstreamBody = JSON.stringify(ccReq);
    } catch {
      writeVertexError(res, 500, 'Transform error');
      return;
    }

    const mode = route.kind === 'generate' ? 'generate' : sse ? 'sse' : 'array';

    // candidateCount>1 fans out as N parallel upstream calls (generate only —
    // interleaving N candidates mid-SSE is out of scope, so stream gets one).
    const n = Math.min(Math.max(Math.trunc(v.generationConfig?.candidateCount ?? 1) || 1, 1), 8);
    if (n > 1) {
      if (route.kind === 'generate') {
        handleVertexFanOut(ccReq, auth, config, agent, route.model, upstreamModel, n, t0, res);
        return;
      }
      log(`note: candidateCount=${n} on ${route.kind} — returning a single candidate`);
    }

    postUpstream(
      upstreamBody,
      auth,
      config,
      agent,
      (upstreamRes) => {
        const status = upstreamRes.statusCode ?? 500;
        const ok = status >= 200 && status < 300;
        log(`UPSTREAM ${status} ${ok ? 'OK' : 'ERR'} | ${route.model} | ${Date.now() - t0}ms`);

        if (status >= 400) {
          // 403 = the harness gate rejected us (harness-only / upgrade_required).
          // Re-run through the real `cmd` CLI instead — that's the usage the
          // Go plan is scoped to.
          if (status === 403 && config.cliEnabled) {
            upstreamRes.resume();
            void respondViaCli(ccReq, auth, route.model, upstreamModel, mode, res, t0, config);
            return;
          }
          let eb = '';
          upstreamRes.on('data', (c: Buffer) => {
            eb += c.toString();
          });
          upstreamRes.on('end', () => {
            if (status === 401 && source === 'config') {
              log('hint: upstream 401 — configured token may be stale (CMD_PROXY_TOKEN / ~/.commandcode/auth.json)');
            }
            if (status === 403 && eb.includes('upgrade_required')) {
              log(`hint: upstream rejected x-command-code-version ${config.ccVersion} — bump CMD_PROXY_VERSION`);
            }
            recordUsage(upstreamModel, route.model, null, null, false);
            writeVertexError(res, status, normalizeUpstreamError(status, upstreamErrorMessage(eb, status)));
          });
          return;
        }

        if (sse) {
          handleVertexSSE(upstreamRes, res, route.model, upstreamModel, t0);
        } else {
          // generateContent → single object; streamGenerateContent w/o alt=sse → JSON array
          handleVertexCollect(
            upstreamRes,
            res,
            route.model,
            upstreamModel,
            t0,
            route.kind === 'stream'
          );
        }
      },
      (status, message) => writeVertexError(res, status, message)
    );
  });
}

// ── Vertex responses ─────────────────────────────────────────────────────────

/**
 * candidateCount>1 → N parallel upstream calls, merged into candidates[0..N-1].
 * First failure wins the response; settled calls still drain.
 */
/**
 * Serve a request entirely from a `cmd` CLI fallback run — invoked when the
 * harness gate rejects the API path with 403. Fidelity limits: a single
 * text candidate (no tool calls, no candidateCount fan-out, no streaming
 * deltas — SSE clients get the whole answer as one chunk).
 */
async function respondViaCli(
  cc: CCRequest,
  auth: string,
  geminiModel: string,
  upstreamModel: string,
  mode: 'generate' | 'sse' | 'array',
  res: http.ServerResponse,
  t0: number,
  config: ProxyConfig
): Promise<void> {
  const apiKey = auth.replace(/^Bearer\s+/i, '');
  log(`FALLBACK cli | ${geminiModel} | harness gate rejected API path`);
  try {
    const r = await runCliCompletion(cc, apiKey, config);
    const promptTokens = r.usage?.inputTokens ?? 0;
    const completionTokens = r.usage?.outputTokens ?? 0;
    const cachedTokens = r.usage?.cacheReadTokens ?? 0;
    log(`CLI OK | ${geminiModel} | ${Date.now() - t0}ms`);
    recordUsage(
      upstreamModel,
      geminiModel,
      { promptTokens, completionTokens, cachedTokens },
      null,
      true
    );

    if (mode === 'sse') {
      res.writeHead(200, {
        ...CORS_HEADERS,
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      if (r.text) res.write(buildVertexSseChunk(geminiModel, [{ text: r.text }]));
      res.write(
        buildVertexSseChunk(geminiModel, [], 'STOP', { promptTokens, completionTokens })
      );
      res.end();
      return;
    }

    const parsed: ParsedEvents = {
      text: r.text,
      reasoning: '',
      toolCalls: [],
      error: null,
      finishReason: 'stop',
      usage: {
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
        cachedTokens,
      },
      cost: null,
    };
    const response = buildVertexResponse(parsed, geminiModel);
    res.writeHead(200, { ...CORS_HEADERS, 'Content-Type': 'application/json' });
    res.end(JSON.stringify(mode === 'array' ? [response] : response));
  } catch (e) {
    recordUsage(upstreamModel, geminiModel, null, null, false);
    const msg = e instanceof Error ? e.message : String(e);
    log(`CLI FAIL | ${geminiModel} | ${msg}`);
    writeVertexError(res, 502, `cli fallback failed: ${msg}`);
  }
}

function handleVertexFanOut(
  cc: CCRequest,
  auth: string,
  config: ProxyConfig,
  agent: http.Agent,
  geminiModel: string,
  upstreamModel: string,
  n: number,
  t0: number,
  res: http.ServerResponse
): void {
  const upstreamBody = JSON.stringify(cc);
  const parsed: ParsedEvents[] = new Array(n);
  let settled = 0;
  let failed = false;

  const finish = (): void => {
    if (++settled !== n || failed) return;
    try {
      const response = buildVertexMultiResponse(parsed, geminiModel);
      res.writeHead(200, { ...CORS_HEADERS, 'Content-Type': 'application/json' });
      res.end(JSON.stringify(response));
      const tokIn = parsed.reduce((s, p) => s + (p.usage?.promptTokens ?? 0), 0);
      const tokOut = parsed.reduce((s, p) => s + (p.usage?.completionTokens ?? 0), 0);
      const cost = parsed.reduce((s, p) => s + (p.cost ?? 0), 0);
      log(`DONE ${geminiModel} x${n} | ${tokIn}+${tokOut} tok | $${cost.toFixed(6)} | ${Date.now() - t0}ms`);
      recordUsage(upstreamModel, geminiModel, { promptTokens: tokIn, completionTokens: tokOut }, cost, true);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log(`ERROR ${geminiModel} | ${msg}`);
      writeVertexError(res, 502, msg);
    }
  };

  const fail = (status: number, message: string): void => {
    if (failed) return finish();
    failed = true;
    recordUsage(upstreamModel, geminiModel, null, null, false);
    writeVertexError(res, status, message);
    finish();
  };

  for (let i = 0; i < n; i++) {
    postUpstream(
      upstreamBody,
      auth,
      config,
      agent,
      (upstreamRes) => {
        const status = upstreamRes.statusCode ?? 500;
        let buf = '';
        upstreamRes.on('data', (c: Buffer) => (buf += c.toString()));
        upstreamRes.on('end', () => {
          if (failed) return finish();
          if (status === 403 && config.cliEnabled) {
            // Harness gate — single CLI run serves the whole request
            // (fan-out collapses to one candidate).
            failed = true;
            return void respondViaCli(cc, auth, geminiModel, upstreamModel, 'generate', res, t0, config);
          }
          if (status >= 400) {
            return fail(status, normalizeUpstreamError(status, upstreamErrorMessage(buf, status)));
          }
          const events = buf.split('\n').map(parseEvent).filter((e): e is CCEvent => e !== null);
          const p = accumulateEvents(events);
          if (p.error) return fail(502, p.error);
          parsed[i] = p;
          finish();
        });
      },
      fail
    );
  }
}

/** Buffer NDJSON → GenerateContentResponse (single object or array wrapper). */
function handleVertexCollect(
  upstream: http.IncomingMessage,
  res: http.ServerResponse,
  geminiModel: string,
  upstreamModel: string,
  t0: number,
  asArray: boolean
): void {
  let buf = '';
  const events: CCEvent[] = [];
  const rawLines: string[] = [];

  upstream.on('data', (chunk: Buffer) => {
    buf += chunk.toString();
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const line of lines) {
      if (line.trim()) rawLines.push(line);
      const evt = parseEvent(line);
      if (evt) events.push(evt);
    }
  });

  upstream.on('end', () => {
    if (buf.trim()) {
      rawLines.push(buf);
      const evt = parseEvent(buf);
      if (evt) events.push(evt);
    }

    if (process.env.CMD_PROXY_DEBUG === '1') {
      log(`RAW EVENTS (${rawLines.length} lines):`);
      for (const line of rawLines) {
        console.error(`  ${line}`);
      }
    }

    try {
      const parsed = accumulateEvents(events);
      if (parsed.error) {
        log(`ERROR ${geminiModel} | ${parsed.error}`);
        writeVertexError(res, 502, parsed.error);
        return;
      }

      const response = buildVertexResponse(parsed, geminiModel);
      res.writeHead(200, { ...CORS_HEADERS, 'Content-Type': 'application/json' });
      res.end(JSON.stringify(asArray ? [response] : response));
      const tokIn = parsed.usage?.promptTokens ?? 0;
      const tokOut = parsed.usage?.completionTokens ?? 0;
      const cost = parsed.cost !== null ? `$${parsed.cost.toFixed(6)}` : '?';
      log(
        `DONE ${geminiModel} | ${parsed.text.length} text / ${parsed.toolCalls.length} tools | ${tokIn}+${tokOut} tok | ${cost} | ${Date.now() - t0}ms`
      );
      recordUsage(upstreamModel, geminiModel, parsed.usage, parsed.cost, true);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log(`ERROR ${geminiModel} | ${msg}`);
      writeVertexError(res, 502, msg);
    }
  });
}

/** NDJSON → SSE stream of GenerateContentResponse chunks. */
function handleVertexSSE(
  upstream: http.IncomingMessage,
  res: http.ServerResponse,
  geminiModel: string,
  upstreamModel: string,
  t0: number
): void {
  let buf = '';
  let textChars = 0;
  let reasoningChars = 0;
  let toolCount = 0;
  let errorMsg = '';
  let tokIn = 0;
  let tokOut = 0;
  let cached = 0;
  let cost: number | null = null;
  let finishReason: string | null = null;
  // tool args stream as deltas — buffer until tool-input-end, then emit one
  // complete functionCall part (Gemini function calls arrive whole)
  let currentTool: { id: string; name: string; args: string } | null = null;

  const writeChunk = (
    parts: unknown[],
    reason: string | null = null,
    usage: { promptTokens: number; completionTokens: number } | null = null
  ): void => {
    if (!res.headersSent) {
      res.writeHead(200, {
        ...CORS_HEADERS,
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
    }
    res.write(buildVertexSseChunk(geminiModel, parts, reason, usage));
  };

  const flushTool = (): void => {
    if (!currentTool) return;
    toolCount++;
    writeChunk([
      { functionCall: { name: currentTool.name, args: parseToolArgs(currentTool.args) } },
    ]);
    currentTool = null;
  };

  upstream.on('data', (chunk: Buffer) => {
    buf += chunk.toString();
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';

    for (const line of lines) {
      const evt = parseEvent(line);
      if (!evt) continue;

      switch (evt.type) {
        case 'error':
          errorMsg = evt.error?.message ?? JSON.stringify(evt.error);
          log(`ERROR ${geminiModel} | ${errorMsg}`);
          if (!res.headersSent) {
            res.writeHead(200, { ...CORS_HEADERS, 'Content-Type': 'text/event-stream' });
          }
          res.write(`data: ${JSON.stringify(vertexErrorBody(500, errorMsg))}\n\n`);
          res.end();
          return;

        case 'text-delta':
          if (evt.text) {
            textChars += evt.text.length;
            writeChunk([{ text: evt.text }]);
          }
          break;

        case 'reasoning-delta':
          if (evt.text) {
            reasoningChars += evt.text.length;
            writeChunk([{ text: evt.text, thought: true, thoughtSignature: THOUGHT_SIGNATURE }]);
          }
          break;

        case 'tool-input-start':
          currentTool = { id: evt.id, name: evt.toolName, args: '' };
          break;

        case 'tool-input-delta':
          if (currentTool && evt.delta) currentTool.args += evt.delta;
          break;

        case 'tool-input-end':
        case 'tool-call':
          flushTool();
          break;

        case 'finish-step':
          if (evt.usage) {
            tokIn = evt.usage.inputTokens ?? tokIn;
            tokOut = evt.usage.outputTokens ?? tokOut;
            cached = evt.usage.cachedInputTokens ?? cached;
          }
          if (evt.finishReason) finishReason = evt.finishReason;
          if (evt.providerMetadata?.gateway?.cost) {
            cost = parseFloat(evt.providerMetadata.gateway.cost);
          }
          break;

        case 'finish':
          if (evt.totalUsage) {
            tokIn = evt.totalUsage.inputTokens ?? tokIn;
            tokOut = evt.totalUsage.outputTokens ?? tokOut;
            cached = evt.totalUsage.cachedInputTokens ?? cached;
          }
          if (evt.finishReason) finishReason = evt.finishReason;
          break;

        case 'provider-metadata':
          if (evt.providerMetadata?.gateway?.cost) {
            cost = parseFloat(evt.providerMetadata.gateway.cost);
          }
          break;
      }
    }
  });

  upstream.on('end', () => {
    if (errorMsg) return;
    flushTool();
    writeChunk([], mapFinishReason(finishReason), {
      promptTokens: tokIn,
      completionTokens: tokOut,
    });
    res.end();
    const costStr = cost !== null ? `$${cost.toFixed(6)}` : '?';
    log(
      `DONE ${geminiModel} | ${textChars} text / ${reasoningChars} reasoning / ${toolCount} tools | ${tokIn}+${tokOut} tok (${cached} cached) | ${costStr} | ${Date.now() - t0}ms`
    );
    recordUsage(
      upstreamModel,
      geminiModel,
      { promptTokens: tokIn, completionTokens: tokOut, cachedTokens: cached },
      cost,
      true
    );
  });

  upstream.on('error', () => {
    if (!res.writableEnded) res.end();
  });
}

// ── HTTP server ──────────────────────────────────────────────────────────────

export function createServer(config: ProxyConfig = DEFAULT_CONFIG): http.Server {
  const AgentClass = config.upstreamSecure ? https.Agent : http.Agent;
  const agent = new AgentClass({
    keepAlive: true,
    keepAliveMsecs: 30000,
    maxSockets: 10,
    timeout: 300000,
  });

  const server = http.createServer((req, res) => {
    // CORS preflight
    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS_HEADERS);
      res.end();
      return;
    }

    // Health check
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { ...CORS_HEADERS, 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status: 'ok',
          version: config.ccVersion,
          tokenConfigured: !!config.token,
        })
      );
      return;
    }

    // Usage stats — accumulated from upstream NDJSON usage blocks
    if (req.method === 'GET' && req.url === '/usage') {
      res.writeHead(200, { ...CORS_HEADERS, 'Content-Type': 'application/json' });
      res.end(JSON.stringify(usageStats));
      return;
    }

    const route = matchVertexRequest(req.method ?? '', req.url ?? '');
    if (route) {
      handleVertexRequest(route, req, res, config, agent);
      return;
    }

    res.writeHead(404, { ...CORS_HEADERS, 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify(
        vertexErrorBody(
          404,
          'expected POST {model}:generateContent | :streamGenerateContent | :countTokens, or GET models'
        )
      )
    );
  });

  server.timeout = 300000;
  server.keepAliveTimeout = 120000;
  return server;
}

// ── Main ─────────────────────────────────────────────────────────────────────

export function startServer(config: ProxyConfig = DEFAULT_CONFIG): http.Server {
  const server = createServer(config);
  server.listen(config.port, config.host, () => {
    log(`listening on http://${config.host}:${config.port}`);
    log(`upstream: ${config.upstreamSecure ? 'https' : 'http'}://${config.upstreamHost}:${config.upstreamPort}${config.upstreamPath}`);
    log(`cc version: ${config.ccVersion}`);
    const tokenSrc = process.env.CMD_PROXY_TOKEN
      ? 'CMD_PROXY_TOKEN'
      : config.token
        ? '~/.commandcode/auth.json'
        : null;
    if (tokenSrc) {
      log(`upstream auth: token loaded from ${tokenSrc}`);
    } else {
      log('upstream auth: no token configured — forwarding client credentials (401s expected)');
    }
  });
  return server;
}

// Start if run directly (not when imported by tests).
const isMain = (() => {
  try {
    const script = process.argv[1];
    return !!script && fileURLToPath(import.meta.url) === resolve(script);
  } catch {
    return false;
  }
})();

/** `--port 8080` / `-p 8080` / `--port=8080` — CLI beats CMD_PROXY_PORT. */
function cliPort(argv: string[]): number | null {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if ((a === '--port' || a === '-p') && argv[i + 1]) {
      const n = parseInt(argv[i + 1], 10);
      return Number.isNaN(n) ? null : n;
    }
    const eq = a.match(/^--port=(\d+)$/);
    if (eq) return parseInt(eq[1], 10);
  }
  return null;
}

if (isMain) {
  const port = cliPort(process.argv.slice(2));
  startServer(port !== null ? { ...DEFAULT_CONFIG, port } : DEFAULT_CONFIG);
}
