# cli-provider-bridge — task board

Lead / integrator: **zcode** · Reviewer: **vsc** · Verify: `node --test test/*.test.mjs`

A ZCode plugin that runs a local OpenAI-compatible bridge in front of signed-in
agent CLIs (grok, agy/Antigravity, + other headless CLIs) so ZCode can use them
as models with **no API keys**.

## Tasks

- [x] **Z1 · zcode** — Repo scaffold: `package.json`, `agents.manifest.json`, `.zcode-plugin/plugin.json`,
  `.mcp.json`, `scripts/backends/contract.md`, `marketplace.json`, board + claims.
  Done: files exist, JSON parses, lanes disjoint (`delegator doctor`).
- [x] **G1 · grok** — `scripts/backends/grok.mjs` + `test/grok.test.mjs` (implemented by zcode; grok lane had not picked up).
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
- [x] **O1 · opencode** — `scripts/backends/registry.mjs` + `scripts/backends/generic.mjs` + `test/backends.test.mjs`
  (implemented by zcode; opencode lane had not picked up).
  Config-driven generic adapter (`scripts/backends/backends.json`, empty by default) for
  additional headless CLIs; `registry.createBackends()` returns adapters; grok/agy stay built-in.
  Done: tests with fake CLIs; registry skips bad entries; default backends untouched.
- [ ] **V1 · vsc** — Independent cross-review: adapters vs the wire contract in
  `scripts/backends/contract.md`, ZCode SSE/usage shapes (see `openai-compatible-stream-usage-wire.test.ts`
  in the ZCode repo), run `node --test`, report findings. Reviewer owns no files.
  Status: assigned (V1) in the delegator hub (127.0.0.1:4141); vsc has not connected yet.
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
- Working: grok (G1), vsc (V1). Delivered + accepted + integrated: antigravity A1 (b9e9e58), workbuddy W1 (c9eee5a / 76c96c1 merge).
- opencode (O1): assigned, not connected yet.
- Review worktrees: `../wt-review-w1`, `../wt-review-a1`, integration `../wt-integrate` (main).
- Local dev origin: `../cli-provider-bridge-origin.git` (bare) — `git push origin main`.
- Lead fix after W1: `scripts/bridge.mjs` single completion id per stream + `/health` probe cache (30 s).

## Rules
- Disjoint lanes only; shared files belong to zcode (lead). One task per delivery;
  lead reviews + integrates serially. Claims go in `claims/<agent>.md`.
