#!/usr/bin/env node
/**
 * Sensitive-data preflight scan.
 *
 * Modes:
 *   tree    scan every tracked file's current content  (npm run precheck)
 *   staged  scan staged additions                       (pre-commit style)
 *   push    scan commits not yet pushed upstream        (pre-push hook)
 *
 * Exit 0 = clean, 1 = findings.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

// ── Patterns ─────────────────────────────────────────────────────────────────
// Real-world secret shapes + this project's known identity strings. Length
// gates keep deliberately-fake test fixtures (user_cfg_token, AIzaSy_fake_key,
// ya29.fake-google-oauth) from flagging.

const CONTENT_RULES = [
  [/user_[A-Za-z0-9]{16,}/, 'CommandCode token (user_…)'],
  [/AIza[0-9A-Za-z_-]{20,}/, 'Google API key (AIza…)'],
  [/ya29\.[0-9A-Za-z_-]{20,}/, 'Google OAuth token (ya29.…)'],
  [/AQ\.[A-Za-z0-9_-]{4,}/, 'Google key fragment (AQ.…)'],
  [/sk-[A-Za-z0-9]{20,}/, 'OpenAI-style key (sk-…)'],
  [/ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}/, 'GitHub token'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'PEM private key'],
  [/osiutino/i, 'identity: osiutino'],
  [/hkjc/i, 'identity: hkjc'],
  [/minecraft-robot/i, 'identity: minecraft-robot'],
  [/\/home\/martin/, 'identity: /home/martin path'],
];

const FILENAME_RULES = [
  [/^\.env$/, 'dotenv file'],
  [/\.(pem|key|p12|pfx|jks)$/i, 'key/cert file'],
  [/id_rsa|id_ed25519|id_dsa/i, 'SSH private key'],
  [/\.(swp|swo|swn)$/i, 'editor swap file'],
  [/auth\.json|credentials\.json|secrets?\./i, 'credential file'],
];

// ── Helpers ──────────────────────────────────────────────────────────────────

const git = (args) =>
  execFileSync('git', args, { encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024 });

const findings = [];
const flag = (where, rule, snippet) => findings.push({ where, rule, snippet });

function scanText(text, where) {
  for (const [re, rule] of CONTENT_RULES) {
    const m = text.match(re);
    if (m) flag(where, rule, m[0].slice(0, 12) + '…');
  }
}

// This file *is* the needle list — content-scanning it would always flag.
const SELF = 'scripts/sensitive-scan.mjs';

function scanFileName(name) {
  for (const [re, rule] of FILENAME_RULES) {
    if (re.test(name)) flag(name, rule, name);
  }
}

const mode = process.argv[2] ?? 'tree';

if (mode === 'tree') {
  for (const f of git(['ls-files']).split('\n').filter(Boolean)) {
    scanFileName(f);
    if (f === SELF) continue;
    try {
      scanText(readFileSync(f, 'utf-8'), f);
    } catch {
      // unreadable/binary — skip
    }
  }
} else if (mode === 'staged') {
  const names = git(['diff', '--cached', '--name-only', '--diff-filter=ACM'])
    .split('\n')
    .filter(Boolean);
  for (const f of names) scanFileName(f);
  for (const line of git(['diff', '--cached', '--', ':!'+SELF]).split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) scanText(line, 'staged');
  }
} else if (mode === 'push') {
  const range = process.argv[3] ?? '@{u}..HEAD';
  const names = git(['diff', '--name-only', range])
    .split('\n')
    .filter(Boolean);
  for (const f of names) scanFileName(f);
  // commit messages + added lines in the range
  scanText(git(['log', '--format=%an %ae %s%n%b', range]), 'commit messages');
  for (const line of git(['log', '-p', range, '--', ':!'+SELF]).split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) scanText(line, 'unpushed diff');
  }
} else {
  console.error(`usage: node scripts/sensitive-scan.mjs [tree|staged|push <upstream>]`);
  process.exit(2);
}

if (findings.length === 0) {
  console.log(`sensitive-scan[${mode}]: clean`);
  process.exit(0);
}

console.error(`sensitive-scan[${mode}]: ${findings.length} finding(s)`);
for (const f of findings) console.error(`  ✗ ${f.where}: ${f.rule} (${f.snippet})`);
process.exit(1);
