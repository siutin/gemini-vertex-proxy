/**
 * CLI-fallback integration tests: real HTTP proxy + scripted upstream that
 * always 403s (the harness gate) + a stub `cmd` CLI script that emits a
 * canned result line — exercising the full spawn → parse → Vertex response
 * path without touching CommandCode.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AddressInfo } from 'node:net';
import { createServer, type ProxyConfig } from './server.js';

let upstream: http.Server;
let proxy: http.Server;
let proxyPort: number;

const STUB_CLI = `// stub cmd CLI — prints one result line and exits
process.stdout.write(JSON.stringify({
  type: 'result', subtype: 'success',
  result: { finalText: 'cli says hi', usage: { inputTokens: 12, outputTokens: 3 } },
}) + '\\n');
`;

const FORBIDDEN = JSON.stringify({
  error: { message: 'can only be used in the Command Code harness' },
});

beforeAll(async () => {
  upstream = http.createServer((_req, res) => {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(FORBIDDEN);
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  const upstreamPort = (upstream.address() as AddressInfo).port;

  const dir = mkdtempSync(join(tmpdir(), 'gvp-cli-test-'));
  const stubEntry = join(dir, 'stub-cli.mjs');
  writeFileSync(stubEntry, STUB_CLI);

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
    cliEnabled: true,
    cliRuntime: 'node',
    cliEntry: stubEntry,
    cliHome: join(dir, 'home'),
    cliCwd: join(dir, 'cwd'),
  };
  proxy = createServer(config);
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
  proxyPort = (proxy.address() as AddressInfo).port;
});

afterAll(async () => {
  proxy.close();
  upstream.close();
});

const GEN_PATH = '/v1/publishers/google/models/gemini-2.5-flash:generateContent?key=x';
const SSE_PATH = '/v1/publishers/google/models/gemini-2.5-flash:streamGenerateContent?alt=sse&key=x';
const GEN_BODY = { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] };

function post(path: string, body: unknown) {
  return fetch(`http://127.0.0.1:${proxyPort}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('403 → cmd CLI fallback', () => {
  it('serves a generateContent response from the CLI result', async () => {
    const res = await post(GEN_PATH, GEN_BODY);
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      candidates: Array<{ content: { parts: Array<{ text: string }> }; finishReason: string }>;
      usageMetadata: { promptTokenCount: number; candidatesTokenCount: number };
    };
    expect(json.candidates[0].content.parts[0].text).toBe('cli says hi');
    expect(json.candidates[0].finishReason).toBe('STOP');
    expect(json.usageMetadata.promptTokenCount).toBe(12);
    expect(json.usageMetadata.candidatesTokenCount).toBe(3);
  });

  it('serves SSE streaming as a single text chunk + STOP usage chunk', async () => {
    const res = await post(SSE_PATH, GEN_BODY);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('cli says hi');
    expect(body).toContain('"finishReason":"STOP"');
    expect(body).toContain('"promptTokenCount":12');
  });

  it('serves non-SSE streamGenerateContent as a one-element array', async () => {
    const res = await post(
      '/v1/publishers/google/models/gemini-2.5-flash:streamGenerateContent?key=x',
      GEN_BODY
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as Array<{ candidates: unknown[] }>;
    expect(Array.isArray(json)).toBe(true);
    expect(json).toHaveLength(1);
  });

  it('collapses candidateCount fan-out to a single CLI candidate', async () => {
    const res = await post(GEN_PATH, {
      ...GEN_BODY,
      generationConfig: { candidateCount: 3 },
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { candidates: unknown[] };
    expect(json.candidates).toHaveLength(1);
  });
});
