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
- [x] **A1 · antigravity** — `scripts/backends/agy.mjs` + `test/agy.test.mjs` (implemented by zcode; antigravity lane had not picked up).
  `agy -p <prompt> --output-format json|stream-json`; map `response` + `usage`;
  stream-json probed: `step_update.text_delta` + `result.result.{response,usage}`.
  Done: unit tests pass; live `gemini-4-neon-high` non-stream + stream return text.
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
- Assignments issued: G1→grok, A1→antigravity, O1→opencode, V1→vsc (`delegator receipts`).
- grok / antigravity / opencode / vsc had not connected to the hub yet; zcode implemented
  G1/A1/O1 in parallel and marked them done. Reviewer V1 still open.
- Local dev origin: `../cli-provider-bridge-origin.git` (bare) — `git push origin main`.

## Rules
- Disjoint lanes only; shared files belong to zcode (lead). One task per delivery;
  lead reviews + integrates serially. Claims go in `claims/<agent>.md`.
