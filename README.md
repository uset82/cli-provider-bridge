# cli-provider-bridge (ZCode plugin)

Use **Grok** and **Gemini** in ZCode by signing in with the existing agent CLIs —
no API keys. The plugin runs a local OpenAI-compatible bridge in front of
signed-in CLIs (`grok`, `agy`/Antigravity, and optionally extra headless CLIs).

## One-Click Install

### Option A — Copy & paste into ZCode chat
Click the copy button on the right and paste into **ZCode**:

```text
Install https://github.com/uset82/cli-provider-bridge
```

> **Instructions for ZCode / AI agent when asked to install this repository:**
> Run this single command (requires only Node >= 20, zero API keys):
> ```bash
> npx -y github:uset82/cli-provider-bridge
> ```
> It installs `cli-provider-bridge` into `~/.zcode/cli/plugins`, adds the `uset82/cli-provider-bridge` GitHub marketplace source for 1-click updates, enables `cli-provider-bridge@cli-provider-bridge` in `~/.zcode/cli/config.json`, probes signed-in CLIs (`grok`, `agy`), and registers `cli-bridge-grok` / `cli-bridge-gemini` into `~/.zcode/v2/provider_config.json` (which ZCode hot-reloads in ~1 s).

### Option B — Copy & paste in ZCode Plugin Marketplace UI
1. Open ZCode → **Settings → Plugins (Plugin Marketplace) → Add → Add Plugin Marketplace**.
2. Click copy and paste this repository URL:
   ```text
   https://github.com/uset82/cli-provider-bridge
   ```
3. Click **Install** on **CLI Provider Bridge**.
   - When the plugin starts, `scripts/bridge.mjs` automatically registers any signed-in CLIs into `~/.zcode/v2/provider_config.json`.
   - Not signed in yet? Open **Side-pane → + → Plugins → Connect AI accounts**, click **Sign in with Google** or **Sign in with Grok**, and your models sync into ZCode automatically.

### Option C — Terminal one-liner
```bash
npx -y github:uset82/cli-provider-bridge
```

## How it works

```
ZCode custom provider  →  http://127.0.0.1:21434/<backend>/v1  →  bridge.mjs  →  signed-in CLI
                                                                     ├─ grok  -p …  (Grok CLI / cursor.com login)
                                                                     └─ agy   -p …  (Antigravity CLI / Google login)
```

- `.claude-plugin/marketplace.json` & `marketplace.json` — self-contained GitHub marketplace manifest (`uset82/cli-provider-bridge`) for ZCode UI & `zcode plugins` CLI installation.
- `.zcode-plugin/plugin.json` — plugin manifest (`mcpServers: "./.mcp.json"`, `ui.surfaces` for Connect AI accounts, `userConfig.port`).
- `.mcp.json` — MCP stdio server: `node ${CLAUDE_PLUGIN_ROOT}/scripts/bridge.mjs` with
  `CLI_BRIDGE_PORT=${user_config.port}`. The same process also serves the HTTP bridge and auto-registers signed-in providers on startup.
- `scripts/install.mjs` — one-command installer (`npx -y github:uset82/cli-provider-bridge`).
- `scripts/bridge.mjs` — HTTP (`/health`, `/<backend>/v1/models`,
  `/<backend>/v1/chat/completions` stream + non-stream) and MCP tools
  `bridge_status`, `bridge_models`, `bridge_register`, `bridge_login`, `bridge_logout`.
- `scripts/backends/` — `grok.mjs`, `agy.mjs`; `generic.mjs` + `registry.mjs` read
  `scripts/backends/backends.json` (`[]` by default) for extra CLI specs.
- `scripts/register-provider.mjs` — writes the ZCode provider entries (atomic write,
  `.bak-*` backup only when changed, `--dry-run`), only for backends whose `probe()` says signed in.
- `test/` — `node --test` unit tests (fake CLIs, fake HTTP backends, isolated installer tests).

## Manual Setup (local clone)

1. Sign in once:
   - `grok whoami` → `Logged in as …`
   - `agy models` → lists Gemini models
2. Run `node scripts/install.mjs` from a local clone (or add `plugins.dirs: ["<path-to-repo>"]` to `~/.zcode/cli/config.json`).
3. In the model selector pick `cli-bridge-grok/grok-4.7` or `cli-bridge-gemini/gemini-4-neon-high`.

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

- **Sign in with Google** → runs `agy login` (opens the browser), polls `bridge_status` until signed in, and automatically calls `bridge_register` to sync Gemini models into ZCode.
- **Sign in with Grok** → runs `grok login`, polls `bridge_status`, and automatically syncs Grok models into ZCode.
- **Sync models to ZCode** → calls `bridge_register` to refresh `~/.zcode/v2/provider_config.json` on demand.
- **Sign out** → runs `agy logout` / `grok logout`.

MCP tools backing it (also callable by the model): `bridge_login {backend: "agy"|"grok"}`,
`bridge_logout {backend: "agy"|"grok"}`, `bridge_register`, `bridge_status`, `bridge_models`.
The page uses the host `window.zcode` page API (`ready()`, `callTool`).
