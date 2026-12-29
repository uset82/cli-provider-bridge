# cli-provider-bridge — task board

Lead / integrator: **zcode** · Reviewer: **vsc** · Verify: `node --test test/*.test.mjs`

A ZCode plugin that runs a local OpenAI-compatible bridge in front of signed-in
agent CLIs (grok, agy/Antigravity, + other headless CLIs) so ZCode can use them
as models with **no API keys**.

## Tasks

- [x] **Z1 · zcode** — Repo scaffold: `package.json`, `agents.manifest.json`, `.zcode-plugin/plugin.json`,
  `.mcp.json`, `scripts/backends/contract.md`, `marketplace.json`, board + claims.
  Done: files exist, JSON parses, lanes disjoint (`delegator doctor`).
- [x] **G1 · grok** — `scripts/backends/grok.mjs` + `test/grok.test.mjs` (zcode; then grok reviewed/fixed: real error surfacing, signed-out + abort handling, stream error events, 27 tests; delivery d8722b5 **accepted + integrated**).
  `grok -p <prompt> -m <model> --cwd <cwd> --always-approve --output-format json|streaming-json`;
  non-stream `{text, usage}`; stream `{type:"text",data}`→`onDelta`, `{type:"end"}`→stop;
  `models()` from `grok models`; `probe()` from `grok whoami`; clear not-signed-in error.
  Done: unit tests pass with a fake CLI; live `run({model:"grok-4.7"})` returns text.
- [x] **A1 · antigravity** — `scripts/backends/agy.mjs` + `test/agy.test.mjs` (implemented by zcode; then reviewed/fixed by antigravity: `--model` pass-through, AbortSignal, strict parseModels, tolerant parsing; delivery b9e9e58 **accepted + integrated**; 31 tests pass; live `gemini-4-neon-high` with `--model` OK).
  `agy -p <prompt> --output-format json|stream-json`; map `response` + `usage`;
  stream-json probed: `step_update.text_delta` + `result.result.{response,usage}`.
  Done: unit tests pass; live `gemini-4-neon-high` non-stream + stream return text.
- [x] **W1 · workbuddy** — `docs/verification-w1.md` (delivery c9eee5a **accepted + integrated**):
  24/24 tests, live bridge smoke (grok + agy non-stream/stream), MCP stdio, provider_config 59+23 models.
  Lead applied its findings in bridge.mjs: one `chatcmpl` id per stream + 30 s `/health` probe cache.
- [x] **O1 · opencode** — `scripts/backends/registry.mjs` + `scripts/backends/generic.mjs` + `scripts/backends/backends.json` + `test/backends.test.mjs` (delivery 754ba52 **accepted + integrated**, 46 tests/18 backends tests):
  generic adapter supports .cmd shims, JSON/NDJSON/plain output, probeMatch/probeReject, abort/timeout, `{prompt}/{model}/{cwd}`;
  `backends.json` specs for claude, codex, cursor-agent, kiro-cli, qwen, kilo; built-in ids reserved.
  Live probes on machine: claude/codex/qwen/kilo signedIn=true; kiro-cli/cursor-agent false.
- [x] **V1 · vsc** — Independent cross-review of main 2eeef3f (delivery **accepted**): both blocking findings resolved —
  agy `--model` pass-through fixed in A1 b9e9e58; bridge abort re-wired to `res.on("close")` + abort unit test (lead, 0ae286f).
  Non-blocking also done: single `chatcmpl` id per stream, `/health` probe cache (30 s). Reviewer owns no files.
- [x] **Z2 · zcode** — `scripts/bridge.mjs`: HTTP bridge `127.0.0.1:<port>` (`/health`,
  `/<backend>/v1/models`, `/<backend>/v1/chat/completions`; path prefix picks backend; SSE
  deltas + usage chunk + `[DONE]`; abort kills child; OpenAI-style errors; port-in-use probe)
  **and** MCP stdio JSON-RPC tools `bridge_status`, `bridge_models`.
- [x] **Z3 · zcode** — `scripts/register-provider.mjs`: atomic write (temp+rename, `.bak-*`,
  `--dry-run`, idempotent) of `~/.zcode/v2/provider_config.json` provider entries
  `cli-bridge-grok` / `cli-bridge-gemini` (+ probed CLIs), `providerModelRules`, `providerOrder`;
  README manual fallback. Done: registered 59 + 23 models; ZCode `model-selection.getView`
  refreshed right after the write (poll picked it up).
- [ ] **Final** — live bridge smoke: DONE (curl non-stream + stream for grok-4.7 and
  gemini-4-neon-high, MCP stdio tools OK). Remaining: user adds the marketplace dir in ZCode
  UI, installs the plugin, starts a task, picks a `cli-bridge-*` model and sends a prompt.

## Delegator state (2026-12-29)
- Hub: http://127.0.0.1:4141 (project cli-provider-bridge, repo `C:\Users\carlos\.zcode\plugins\cli-provider-bridge`, lead zcode).
- Team: zcode (lead), grok, antigravity, opencode, vsc (reviewer), workbuddy.
- Delivered + accepted + integrated: A1 antigravity (b9e9e58), W1 workbuddy (c9eee5a), G1 grok (d8722b5), O1 opencode (754ba52). V1 vsc review accepted.
- Main: 05a382b (Merge feat/opencode) — 50 tests pass.
- Review worktrees: `../wt-review-w1`, `../wt-review-a1`, `../wt-review-g1`, `../wt-review-o1`, integration `../wt-integrate` (main).
- Local dev origin: `../cli-provider-bridge-origin.git` (bare) — `git push origin main`.
- Lead fixes after reviews: bridge single completion id per stream, `/health` probe cache (30 s), abort on `res.close` + unit test.
- Workbuddy W1 report correction (modelConfigRules not empty — 82 providerModelRules) requested by vsc; pending.

## Rules
- Disjoint lanes only; shared files belong to zcode (lead). One task per delivery;
  lead reviews + integrates serially. Claims go in `claims/<agent>.md`.

## Incident 2026-12-29 ~20:21 — first live ZCode call failed
- `cli-bridge-gemini/gemini-4-neon-high` request failed: ZCode sends the full session as one
  prompt (1.25M chars, 1649 messages, contains NUL bytes) → Node spawn rejected argv
  (`must be a string without null bytes`) and Windows argv limit (~32K).
- Fix (eccd20e): bridge strips NUL from prompt + logs backend errors; grok (`grok -p` →
  prompt from stdin) and agy (`--input-format text` → prompt from stdin) send prompt on stdin.
- Verified by replaying the exact failed ZCode body: agy 200 (79,590/2,187/81,777, 17s),
  grok 200 (72,256/3,121/271,729, 14s); 51 tests pass.
