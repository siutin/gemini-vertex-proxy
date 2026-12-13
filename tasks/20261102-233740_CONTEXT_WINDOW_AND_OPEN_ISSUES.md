# Open Issues & Suggestions — gemini-vertex-proxy

**Date:** 2026-11-02
Status legend: 🔴 open · 🟡 partial/mitigated · 🟢 resolved

## I1. Context-window mismatch (fake gemini vs upstream) 🔴

**Issue.** The mock advertises `inputTokenLimit: 1048576` /
`outputTokenLimit: 65536` — a cosmetic copy of real Gemini numbers.
The effective ceiling is whatever `deepseek/deepseek-v4-flash` actually
accepts upstream, which is **unverified**. CommandCode's pricing page says
"Context window: Up to 1M" across plans, but that's a per-model maximum and
doesn't list this model's real window.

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

- [ ] Probe once: send a request with `maxOutputTokens: 65536` (settles
      output cap) and one with a ~100k-token prompt (settles input ballpark).
      One or two calls, near-zero cost.
- [ ] After probing, report the *real* number in `vertexModelObject`
      (`inputTokenLimit`) instead of the Gemini copy — clients that gate on
      metadata will then chunk correctly.
- [ ] If upstream rejects oversized input with a recognizable error, map it
      to `INVALID_ARGUMENT` + "context length exceeded" so client retries
      don't hammer it (the Rails client only retries on
      `429`/`RESOURCE_EXHAUSTED`, which is correct — keep it that way).
- [ ] Optional: log a warning when `countTokens` estimate exceeds the known
      upstream window — cheap early signal in proxy logs.

## I2. Auth token lifecycle 🟡

**Issue.** Stored CommandCode tokens expire — `~/.commandcode/auth.json`
went stale with plain 401s and no hint they were the problem.

**Status.** Mitigated: proxy auto-loads `~/.commandcode/auth.json`,
honors `CMD_PROXY_TOKEN` (`.env` auto-loaded), swaps any non-`user_` client
cred, and logs `auth:{client|config|none}` per request.

**Suggestions.**

- [ ] On upstream 401, log a hint that the configured token may be stale
      (it currently looks identical to a client-auth failure in logs).
- [ ] Optional: `GET /health` reports `tokenConfigured: bool` (not the
      value) for ops dashboards.

## I3. `thought` part ordering 🟢 resolved

`buildVertexResponse` emitted reasoning as `parts[0]`; the Rails client reads
strictly `parts[0].text` and captured reasoning as the answer. Fixed —
answer text is now always `parts[0]`, thought part follows. (commit `04de330`)

## I4. Rails client wire gaps 🟢 resolved

Bare `/publishers/...` paths (no `/v1`) and snake_case `inline_data`/
`mime_type` parts are accepted. (commit `e4231b4`)

## I5. Carried over from earlier follow-ups 🔴

See `tasks/20261102-132731_FOLLOWUPS.md` — still open:

- `thoughtSignature` round-trip (only if a thinking-model client needs it;
  the Rails client doesn't)
- `functionCall` streaming granularity vs. specific SDKs
- `safetyRatings`/`promptFeedback` fields if a client errors on absence
- Real `countTokens`, multi-candidate support, `embedContent`/`predict`
- Dockerfile, per-Gemini-alias usage stats, `x-command-code-version`
  drift warning (upstream enforces a min version — 403 `upgrade_required`)
