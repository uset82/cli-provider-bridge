# cli-provider-bridge — task board

Lead / integrator: **zcode** · Reviewer: **vsc** · Verify: `node --test test/*.test.mjs`

A ZCode plugin that runs a local OpenAI-compatible bridge in front of signed-in
agent CLIs (grok, agy/Antigravity, + other headless CLIs) so ZCode can use them
as models with **no API keys**.

## Tasks

- [ ] **Z1 · zcode** — Repo scaffold: `package.json`, `agents.manifest.json`, `.zcode-plugin/plugin.json`,
  `.mcp.json`, `scripts/backends/contract.md`, `marketplace.json`, board + claims.
  Done: files exist, JSON parses, lanes disjoint (`delegator doctor`).
- [ ] **G1 · grok** — `scripts/backends/grok.mjs` + `test/grok.test.mjs`.
  `grok -p <prompt> -m <model> --cwd <cwd> --always-approve --output-format json|streaming-json`;
  non-stream `{text, usage}`; stream `{type:"text",data}`→`onDelta`, `{type:"end"}`→stop;
  `models()` from `grok models`; `probe()` from `grok whoami`; clear not-signed-in error.
  Done: unit tests pass with a fake CLI; live `run({model:"grok-4.7"})` returns text.
- [ ] **A1 · antigravity** — `scripts/backends/agy.mjs` + `test/agy.test.mjs`.
  `agy -p <prompt> --output-format json|stream-json`; map `response` + `usage`;
  probe the real `stream-json` event shape; `models()` from `agy models`; login probe.
  Done: unit tests pass with a fake CLI; live `run({model:"gemini-4-neon-high"})` returns text.
- [ ] **O1 · opencode** — `scripts/backends/registry.mjs` + `scripts/backends/generic.mjs` + `test/backends.test.mjs`.
  Config-driven generic adapter for additional headless CLIs (`claude -p --output-format json`,
  `codex exec --json`, `cursor-agent -p`, `kiro-cli`, `qwen -p -o json`, `kilo`), each behind
  `probe()` so only working + signed-in ones register; `registry.createBackends()` returns adapters.
  Done: tests with fake CLIs; registry skips unavailable CLIs; default backends stay undecorated.
- [ ] **V1 · vsc** — Independent cross-review: adapters vs the wire contract in
  `scripts/backends/contract.md`, ZCode SSE/usage shapes (see `openai-compatible-stream-usage-wire.test.ts`
  in the ZCode repo), run `node --test test/*.test.mjs`, report findings. Reviewer owns no files.
- [ ] **Z2 · zcode** — `scripts/bridge.mjs`: HTTP bridge `127.0.0.1:<port>` (`/health`,
  `/<backend>/v1/models`, `/<backend>/v1/chat/completions`; path prefix picks backend; SSE
  deltas + usage chunk + `[DONE]`; abort kills child; OpenAI-style errors; port-in-use probe)
  **and** MCP stdio JSON-RPC tools `bridge_status`, `bridge_models`.
- [ ] **Z3 · zcode** — `scripts/register-provider.mjs`: atomic write (temp+rename, `.bak-*`,
  `--dry-run`, idempotent) of `~/.zcode/v2/provider_config.json` provider entries
  `cli-bridge-grok` / `cli-bridge-gemini` (+ probed CLIs), `providerModelRules`, `providerOrder`;
  README manual fallback. Done: schema-valid, ZCode picks it up via its ~1 s poll.
- [ ] **Final** — live bridge smoke (curl stream + non-stream), ZCode model settings shows the
  providers, prompt in ZCode gets a reply. UI trial pending until user does it.

## Rules
- Disjoint lanes only; shared files belong to zcode (lead). One task per delivery;
  lead reviews + integrates serially. Claims go in `claims/<agent>.md`.
