# Open Issues & Suggestions — gemini-vertex-proxy

**Date:** 2026-11-02
Status legend: 🔴 open · 🟡 partial/mitigated · 🟢 resolved

## I1. Context-window mismatch (fake gemini vs upstream) 🟡

**Issue.** The mock advertises `inputTokenLimit: 1048576` /
`outputTokenLimit: 65536` — a cosmetic copy of real Gemini numbers.
The effective ceiling is whatever `deepseek/deepseek-v4.1-flash` actually
accepts upstream.

**Probed (2026-12-13, live upstream):**

- ~407.6k input tokens → **accepted**, clean 200 response. The
  `transcribe_audio` risk path (~400k for 5 min mp3) fits.
- ~107.6k input tokens → accepted.
- `maxOutputTokens: 65536` → accepted without error (the model only produced
  3 tokens, so this proves the *param* is allowed, not that 65k tokens of
  output can actually be generated — still unverified).
- Real ceiling not found — CommandCode advertises "up to 1M"; observed safe
  floor is ≥407k input.

**Compounding factors:**

- `/alpha/generate` injects ~7.5k tokens of system context into every request
  (observed `promptTokenCount: 7586` for a 4-token prompt), shrinking the
  usable window.
- `countTokens` is a chars/4 stub — client-side context budgeting (e.g.
  deciding whether to chunk an audio file) is approximate at best.
- `transcribe_audio` is the risk path: ~5 min mp3 ≈ 1.7M base64 chars ≈
  400k+ tokens — fits a 1M window, blows a 128k one.
- On overflow the client sees upstream's error verbatim (400/`INVALID_ARGUMENT`
  or 502), not a helpful "context exceeded" message.

**Suggestions.**

- [x] Probe once: `maxOutputTokens: 65536` accepted; ~407k-token input prompt
      accepted. See results above.
- [x] Decide whether to report the probed floor (~400k) or keep the cosmetic
      1M in `vertexModelObject` → **keep 1M.** It matches CommandCode's own
      advertised ceiling; under-reporting would make clients chunk
      unnecessarily. Overflow now maps cleanly (next item) if the real cap is
      lower than advertised.
- [x] If upstream rejects oversized input with a recognizable error, map it
      to `INVALID_ARGUMENT` + "context length exceeded" — done via
      `normalizeUpstreamError` (heuristic match on 400/413/422 bodies).
- [x] Optional: log a warning when `countTokens` estimate exceeds the known
      upstream window — done; `countTokens` above the advertised 1M logs a
      WARN line.

## I2. Auth token lifecycle 🟢 resolved

**Issue.** Stored CommandCode tokens expire — `~/.commandcode/auth.json`
went stale with plain 401s and no hint they were the problem.

**Status.** Resolved: proxy auto-loads `~/.commandcode/auth.json`, honors
`CMD_PROXY_TOKEN` (`.env` auto-loaded), swaps any non-`user_` client cred,
logs `auth:{client|config|none}` per request, logs a stale-token hint on
upstream 401 (when the configured token was used), and `/health` reports
`tokenConfigured` (not the value).

## I3. `thought` part ordering 🟢 resolved

`buildVertexResponse` emitted reasoning as `parts[0]`; the Rails client reads
strictly `parts[0].text` and captured reasoning as the answer. Fixed —
answer text is now always `parts[0]`, thought part follows.

## I4. Rails client wire gaps 🟢 resolved

Bare `/publishers/...` paths (no `/v1`) and snake_case `inline_data`/
`mime_type` parts are accepted.

## I5. Carried over from earlier follow-ups 🔴

See `tasks/20261102-132731_FOLLOWUPS.md` — still open:

- `thoughtSignature` round-trip (only if a thinking-model client needs it;
  the Rails client doesn't)
- `functionCall` streaming granularity vs. specific SDKs
- `safetyRatings`/`promptFeedback` fields if a client errors on absence
- Real `countTokens`, multi-candidate support, `embedContent`/`predict`
- Dockerfile, per-Gemini-alias usage stats, `x-command-code-version`
  drift warning (upstream enforces a min version — 403 `upgrade_required`)
