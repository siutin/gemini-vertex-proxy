/**
 * CLI fallback — when the Go-plan harness gate rejects the direct API path
 * (403 "can only be used in the Command Code harness"), re-run the request
 * through the real `cmd` CLI: the Go plan explicitly allows the official
 * harness. The child runs sandboxed:
 *   * whitelisted env (only HOME/PATH/COMMAND_CODE_API_KEY — nothing else
 *     from this process's environment leaks into the child)
 *   * dedicated empty HOME + cwd — read tools have nothing to find
 *   * --permission-mode plan: read-only, exec/edit tools disabled
 *   * --no-skills / --no-session / --max-turns 2: smallest possible run
 * The child emits NDJSON like the API does; only the final result is used.
 * Every fallback call costs ~12k tokens of harness overhead.
 */

import { spawn, execSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { CCRequest } from './cc.js';

export interface CliConfig {
  cliEnabled: boolean;
  cliRuntime: string;
  cliEntry: string;
  cliHome: string;
  cliCwd: string;
}

/** Locate the command-code bundle: npm-global install, else the Docker path. */
export function detectCliEntry(): string {
  try {
    const root = execSync('npm root -g', { encoding: 'utf8', timeout: 5000 }).trim();
    const p = join(root, 'command-code', 'dist', 'cli.mjs');
    if (existsSync(p)) return p;
  } catch {
    // npm absent or slow — fall through to the Docker convention
  }
  return '/opt/cmdcc/node_modules/command-code/dist/cli.mjs';
}

export function defaultCliConfig(): CliConfig {
  return {
    cliEnabled: process.env.CMD_PROXY_CLI !== '0' && process.env.CMD_PROXY_CLI !== 'false',
    cliRuntime: process.env.CMD_PROXY_CLI_RUNTIME ?? 'bun',
    cliEntry: process.env.CMD_PROXY_CLI_ENTRY ?? detectCliEntry(),
    cliHome: process.env.CMD_PROXY_CLI_HOME ?? join(tmpdir(), 'gvp-cli-home'),
    cliCwd: process.env.CMD_PROXY_CLI_CWD ?? join(tmpdir(), 'gvp-cli-cwd'),
  };
}

/**
 * Flatten an /alpha/generate request into a single prompt for `cmd -p`.
 * Works on the already-translated CCRequest so the fallback sees exactly
 * what the API path would have sent — system text, roles, tool calls and
 * tool results are rendered as labelled text; binary parts (audio/images)
 * degrade to a placeholder since the CLI cannot accept attachments.
 */
export function flattenCCRequest(cc: CCRequest): string {
  const blocks: string[] = [];
  if (cc.params.system?.trim()) {
    blocks.push(`SYSTEM INSTRUCTIONS:\n${cc.params.system}`);
  }
  for (const m of cc.params.messages) {
    const lines: string[] = [];
    for (const p of m.content) {
      if (p.type === 'text' && p.text) {
        lines.push(p.text);
      } else if (p.type === 'tool-call') {
        lines.push(`FUNCTION CALL ${p.toolName ?? ''}: ${p.input ?? '{}'}`);
      } else if (p.type === 'tool-result') {
        const out = typeof p.output === 'object' && p.output !== null
          ? JSON.stringify((p.output as { value?: unknown }).value ?? p.output)
          : String(p.output ?? '');
        lines.push(`FUNCTION RESULT ${p.toolName ?? p.toolCallId ?? ''}: ${out}`);
      } else {
        lines.push(`[${p.type} content not available to the CLI harness]`);
      }
    }
    const text = lines.join('\n');
    if (!text.trim()) continue;
    const role = m.role === 'assistant' ? 'MODEL' : m.role === 'tool' ? 'TOOL' : m.role.toUpperCase();
    blocks.push(`${role}:\n${text}`);
  }
  return blocks.join('\n\n');
}

export interface CliResult {
  text: string;
  usage: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number } | null;
}

/** Extract final text + usage from `cmd -p --output-format json` stdout. */
export function parseCliOutput(stdout: string): CliResult {
  let text = '';
  let usage: CliResult['usage'] = null;
  let errMsg = '';

  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }

    // Terminal line: {"type":"result","subtype":...,"result":{...}} — or the
    // result fields flattened onto the object itself, depending on version.
    if (obj.type === 'result') {
      const r = (obj.result ?? obj) as Record<string, unknown>;
      if (typeof r.finalText === 'string') {
        text = r.finalText;
        usage = (r.usage ?? usage) as CliResult['usage'];
      }
      const err = r.error ?? obj.error;
      if (err) errMsg = typeof err === 'string' ? err : JSON.stringify(err);
    }

    // Event wrapper: {"type":"event","event":{"type":"run_end","result":{...}}}
    if (obj.type === 'event') {
      const evt = obj.event as Record<string, unknown> | undefined;
      if (evt?.type === 'run_end' && evt.result) {
        const r = evt.result as Record<string, unknown>;
        if (typeof r.finalText === 'string') {
          text = r.finalText;
          usage = (r.usage ?? usage) as CliResult['usage'];
        }
        if (r.error) errMsg = typeof r.error === 'string' ? r.error : JSON.stringify(r.error);
      }
    }
  }

  if (!text && errMsg) throw new Error(errMsg.slice(0, 300));
  return { text, usage };
}

/** Run one prompt through the real `cmd` CLI. Rejects on spawn/timeout/no-result. */
export function runCliCompletion(cc: CCRequest, apiKey: string, config: CliConfig): Promise<CliResult> {
  return new Promise((resolveP, reject) => {
    const prompt = flattenCCRequest(cc);
    if (!prompt.trim()) {
      reject(new Error('empty prompt after flattening request'));
      return;
    }

    mkdirSync(config.cliHome, { recursive: true });
    mkdirSync(config.cliCwd, { recursive: true });

    const child = spawn(config.cliRuntime, [
      config.cliEntry,
      '-p', prompt,
      '--output-format', 'json',
      '--no-session',
      '--skip-onboarding',
      '--no-skills',
      '--permission-mode', 'plan',
      '--max-turns', '2',
      '-m', cc.params.model,
    ], {
      cwd: config.cliCwd,
      env: {
        HOME: config.cliHome,
        PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
        COMMAND_CODE_API_KEY: apiKey,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('cli fallback timed out'));
    }, 300000);

    child.stdout.on('data', (c: Buffer) => { out += c.toString(); });
    child.stderr.on('data', (c: Buffer) => { err += c.toString(); });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      try {
        const r = parseCliOutput(out);
        if (r.text) resolveP(r);
        else reject(new Error(err.trim().slice(0, 300) || `cli exited ${code} with no result`));
      } catch (e) {
        reject(e);
      }
    });
  });
}
