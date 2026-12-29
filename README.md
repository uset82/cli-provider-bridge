# cli-provider-bridge (ZCode plugin)

Use **Grok** and **Gemini** in ZCode by signing in with the existing agent CLIs —
no API keys. The plugin runs a local OpenAI-compatible bridge in front of
signed-in CLIs (`grok`, `agy`/Antigravity, and optionally `claude`, `codex`,
`cursor-agent`, `kiro-cli`, `qwen`, `kilo`).

> Status: scaffold. Implementation tracked in `taskplan.md`.

## Files
- `.zcode-plugin/plugin.json` — ZCode plugin manifest (`mcpServers: "./.mcp.json"`).
- `.mcp.json` — MCP stdio server (`scripts/bridge.mjs`), `CLI_BRIDGE_PORT` from `userConfig.port`.
- `scripts/bridge.mjs` — HTTP bridge + MCP stdio (built by zcode).
- `scripts/backends/*.mjs` — one adapter per CLI (contract in `scripts/backends/contract.md`).
- `scripts/register-provider.mjs` — adds custom provider entries to
  `~/.zcode/v2/provider_config.json` (backup + `--dry-run`).
- `marketplace.json` (in the parent `plugins/` dir) — local dev marketplace.

## Install (after implementation)
1. ZCode → Plugin Marketplace → **Add → Add Plugin Marketplace** → `C:\Users\carlos\.zcode\plugins`.
2. Personal → **CLI Provider Bridge** → Install.
3. Start a task (plugin MCP/bridge starts with the session), then run
   `node scripts/register-provider.mjs` (or add the custom provider in Settings →
   Model settings: Base URL `http://127.0.0.1:21434/<backend>/v1`, API format
   OpenAI Chat Completions, API key `cli-bridge`).
4. Pick `cli-bridge-grok` / `cli-bridge-gemini` models in the model selector.

## Limits
- Headless CLI is an agent: it runs its own tools in `cwd`; the bridge ignores
  ZCode's `tools` array and returns text (same "CLI owns tools" model as AFK Pilot).
- No API keys: reuses `grok login` / `agy login` sign-in state.
