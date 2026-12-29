# cli-provider-bridge (ZCode plugin)

Use **Grok** and **Gemini** in ZCode by signing in with the existing agent CLIs —
no API keys. The plugin runs a local OpenAI-compatible bridge in front of
signed-in CLIs (`grok`, `agy`/Antigravity, and optionally extra headless CLIs).

## How it works

```
ZCode custom provider  →  http://127.0.0.1:21434/<backend>/v1  →  bridge.mjs  →  signed-in CLI
                                                                     ├─ grok  -p …  (Grok CLI / cursor.com login)
                                                                     └─ agy   -p …  (Antigravity CLI / Google login)
```

- `.zcode-plugin/plugin.json` — plugin manifest (`mcpServers: "./.mcp.json"`, `userConfig.port`).
- `.mcp.json` — MCP stdio server: `node ${CLAUDE_PLUGIN_ROOT}/scripts/bridge.mjs` with
  `CLI_BRIDGE_PORT=${user_config.port}`. The same process also serves the HTTP bridge.
- `scripts/bridge.mjs` — HTTP (`/health`, `/<backend>/v1/models`,
  `/<backend>/v1/chat/completions` stream + non-stream) and MCP tools
  `bridge_status`, `bridge_models`.
- `scripts/backends/` — `grok.mjs`, `agy.mjs`; `generic.mjs` + `registry.mjs` read
  `scripts/backends/backends.json` (`[]` by default) for extra CLI specs.
- `scripts/register-provider.mjs` — writes the ZCode provider entries (atomic write,
  `.bak-*` backup, `--dry-run`), only for backends whose `probe()` says signed in.
- `test/` — `node --test` unit tests (fake CLIs, fake HTTP backends).

## Setup

1. Sign in once (already the case here):
   - `grok whoami` → `Logged in as …`
   - `agy models` → lists Gemini models
2. Add the local marketplace: ZCode → **Plugin Marketplace → Add → Add Plugin Marketplace** →
   `C:\Users\carlos\.zcode\plugins` → **Personal → CLI Provider Bridge → Install**.
   (Alternative without marketplace: add `plugins.dirs: ["C:/Users/carlos/.zcode/plugins/cli-provider-bridge"]`
   to `~/.zcode/cli/config.json`.)
3. Start a task (plugin MCP starts the bridge) — or run it manually for testing:
   `node scripts/bridge.mjs --no-mcp --port=21434`.
4. Register the providers:
   `node scripts/register-provider.mjs` (then `--dry-run` to preview).
   It adds providers `cli-bridge-grok` (59 models) and `cli-bridge-gemini`
   (23 models) to `~/.zcode/v2/provider_config.json`; ZCode polls that file
   every ~1 s and hot-reloads. Manual alternative in Settings → Model settings:
   Base URL `http://127.0.0.1:21434/grok/v1` (or `/agy/v1`), API format
   **OpenAI Chat Completions**, API key `cli-bridge`, then add model ids.
5. In the model selector pick `cli-bridge-grok/grok-4.7` or
   `cli-bridge-gemini/gemini-4-neon-high`.

## Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/health` | `{ok, bridge:"cli-provider-bridge", backends:[{id,label,signedIn}]}` |
| GET | `/<backend>/v1/models` | OpenAI model list |
| POST | `/<backend>/v1/chat/completions` | OpenAI Chat Completions (SSE stream + usage chunk + `[DONE]`, or non-stream JSON) |

`<backend>` is `grok`, `agy` or an id from `scripts/backends/backends.json`.
The bridge ignores `tools`, `max_completion_tokens` and reasoning fields ZCode sends;
it returns text only.

## Limits

- The headless CLI is an agent itself: it runs its own tools in `--cwd`; ZCode's
  `tools` array is ignored and no tool-call events are streamed (same "CLI owns
  tools" model as AFK Pilot / `grok-build-vscode`).
- No API keys: sign-in state lives in the CLIs' own stores (`grok login`, `agy login`).
- Long tasks: each request spawns one CLI process with a 15 min timeout; aborting
  the ZCode request kills it.
- `backends.json` extra CLI specs are unverified — probe first.

## Dev

`node --test` runs the unit tests (no network). `node scripts/bridge.mjs --no-mcp --port=21434`
runs the bridge standalone for curl smoke tests.

## Connect AI accounts (UI surface)

The plugin ships a UI surface `connect` (`ui://cli-provider-bridge/connect.html`):
**Side-pane → + (open tab) → Plugins → Connect AI accounts**. It lists the Grok and
Google (Antigravity) accounts and shows the signed-in state; buttons:

- **Sign in with Google** → runs `agy login` (opens the browser) and polls `bridge_status` until signed in.
- **Sign in with Grok** → runs `grok login`.
- **Sign out** → runs `agy logout` / `grok logout`.

MCP tools backing it (also callable by the model): `bridge_login {backend: "agy"|"grok"}`,
`bridge_logout {backend: "agy"|"grok"}`, `bridge_status`, `bridge_models`.
The page uses the host `window.zcode` page API (`ready()`, `callTool`).

Note: signing in/out only changes what the CLI can call — the `cli-bridge-*` provider
entries stay in ZCode's model settings; re-run `node scripts/register-provider.mjs`
to add a provider for a newly signed-in backend.
