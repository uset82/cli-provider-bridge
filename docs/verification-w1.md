# W1 — Independent verification report (live bridge smoke + provider config)

- **Verified by:** WorkBuddy (lane `docs/**`, task W1)
- **Date:** 2026-12-29
- **Repo:** `C:\Users\carlos\.zcode\plugins\cli-provider-bridge`
- **Commit under test:** `2eeef3f` (branch `feat/workbuddy`, based on `origin/main`)
- **Node:** Windows, Git Bash; commands below run from the repo root unless stated.

## 1. Unit tests

```bash
node --test test/*.test.mjs
```

Observed: `# tests 24`, `# pass 24`, `# fail 0` (agy 5, backends/generic 4,
bridge 6, grok 5, register 4).

## 2. Live bridge

Launched the bridge standalone:

```bash
node scripts/bridge.mjs --no-mcp --port=21434
```

Note: this launcher exited immediately with `port 21434 already served by
another bridge — reusing it` — an existing bridge process was already listening
on 21434 and served all requests below. That process stopped some time after
the smoke run; port 21434 is not listening by default, so start the bridge
before using the `cli-bridge-*` models.

### GET /health

```bash
curl -s http://127.0.0.1:21434/health
```

Observed: HTTP 200 in ~8.1 s.

```json
{"ok":true,"bridge":"cli-provider-bridge","version":"0.1.0",
 "backends":[
   {"id":"grok","label":"Grok","signedIn":true,"detail":"<account email redacted>"},
   {"id":"agy","label":"Antigravity (Gemini)","signedIn":true,"detail":"23 models"}
 ]}
```

### GET models

```bash
curl -s http://127.0.0.1:21434/grok/v1/models
curl -s http://127.0.0.1:21434/agy/v1/models
```

Observed: `object: "list"`; grok **59** models (first `grok-4.7`, contains
`grok-4.7`); agy **23** models (first `gemini-4-neon-high`, contains
`gemini-4-neon-high`). Both match the registered provider model counts.

### POST non-stream — grok-4.7

```bash
curl -s -H "Content-Type: application/json" \
  -d '{"model":"grok-4.7","messages":[{"role":"user","content":"Reply with exactly: BRIDGE_SMOKE_OK"}],"stream":false}' \
  http://127.0.0.1:21434/grok/v1/chat/completions
```

Observed: HTTP 200 in 65.3 s.

```json
{"id":"chatcmpl-ff0b72a1-…","object":"chat.completion","created":1798559291,
 "model":"grok-4.7",
 "choices":[{"index":0,"message":{"role":"assistant","content":"BRIDGE_SMOKE_OK"},"finish_reason":"stop"}],
 "usage":{"prompt_tokens":27116,"completion_tokens":39,"total_tokens":27155}}
```

### POST stream — grok-4.7

```bash
curl -s -N -H "Content-Type: application/json" \
  -d '{"model":"grok-4.7","messages":[{"role":"user","content":"Reply with exactly: STREAM_OK"}],"stream":true,"stream_options":{"include_usage":true}}' \
  http://127.0.0.1:21434/grok/v1/chat/completions
```

Observed: HTTP 200 in 31.2 s. SSE frames: `delta.content` = `"STREAM"`, `"_"`,
`"OK"`; a finish chunk with `delta:{}` and `finish_reason:"stop"`; a usage chunk
with `choices:[]` and `usage:{prompt_tokens:24009, completion_tokens:31,
total_tokens:26088}`; then `data: [DONE]`.

### POST non-stream — agy gemini-4-neon-high

```bash
curl -s -H "Content-Type: application/json" \
  -d '{"model":"gemini-4-neon-high","messages":[{"role":"user","content":"Reply with exactly: AGY_SMOKE_OK"}],"stream":false}' \
  http://127.0.0.1:21434/agy/v1/chat/completions
```

Observed: HTTP 200 in 46.5 s.

```json
{"id":"chatcmpl-1aa8558b-…","object":"chat.completion","created":1798559377,
 "model":"gemini-4-neon-high",
 "choices":[{"index":0,"message":{"role":"assistant","content":"AGY_SMOKE_OK\n"},"finish_reason":"stop"}],
 "usage":{"prompt_tokens":28581,"completion_tokens":47,"total_tokens":28628}}
```

### POST stream — agy gemini-4-neon-high

```bash
curl -s -N -H "Content-Type: application/json" \
  -d '{"model":"gemini-4-neon-high","messages":[{"role":"user","content":"Reply with exactly: AGY_STREAM_OK"}],"stream":true,"stream_options":{"include_usage":true}}' \
  http://127.0.0.1:21434/agy/v1/chat/completions
```

Observed: HTTP 200 in 19.6 s. SSE frames: `delta.content` =
`"AGY_STREAM_O"`, `"K"`, `"\n"`; finish chunk `finish_reason:"stop"`; usage
chunk `choices:[]` with `usage:{prompt_tokens:28581, completion_tokens:39,
total_tokens:28620}`; then `data: [DONE]`.

## 3. MCP stdio smoke

Piped `initialize` + `notifications/initialized` + `tools/list` into
`node scripts/bridge.mjs --port=21435`:

Observed: `serverInfo {name:"cli-provider-bridge", version:"0.1.0"}` and two
tools: `bridge_status`, `bridge_models` (both with empty object input schema).

## 4. Provider config — `~/.zcode/v2/provider_config.json`

Read with Node (file is `{schemaVersion:1, config:{providerOrder,
providerConfigRules, modelConfigRules}}`). Observed:

| Provider id | api.type | baseUrl | apiKey | models (personalModelIds) | modelOrder |
| --- | --- | --- | --- | --- | --- |
| `cli-bridge-grok` | `openai-chat-completions` | `http://127.0.0.1:21434/grok/v1` | `cli-bridge` | 59 | 59 |
| `cli-bridge-gemini` | `openai-chat-completions` | `http://127.0.0.1:21434/agy/v1` | `cli-bridge` | 23 | 23 |

`providerOrder` ends with `cli-bridge-grok`, `cli-bridge-gemini`; first model
`grok-4.7` / `gemini-4-neon-high`. Other providers untouched. `modelConfigRules`
is empty.

## 5. Findings / observations

1. **PASS — wire shapes.** Non-stream returns `chat.completion` with
   `choices[0].message.content` and `usage`; stream emits `chat.completion.chunk`
   with `delta.content`, a finish chunk, a `choices:[]` usage chunk, and
   `[DONE]` — the shapes ZCode's openai-completions client expects.
2. **Minor — per-chunk ids differ.** Every streamed chunk carries a fresh
   `chatcmpl-<uuid>` id (e.g. `STREAM`, `_`, `OK` each have different ids).
   OpenAI keeps one id per completion. ZCode appears tolerant (it consumes the
   text), but a strict client that groups by `id` could split a message.
   Worth noting to the bridge owner (zcode) — not blocking.
3. **Performance — `/health` ≈ 8 s.** `probeAll()` spawns `grok whoami` and
   `agy models` on every health request, so the endpoint is slow on cold CLI
   startup. Fine for the MCP tool and manual checks; a UI health poll with a
   short timeout could time out. Not blocking.
4. **Operational — bridge must be running.** `provider_config.json` points at
   `127.0.0.1:21434`; nothing listens there by default. During this verification
   a bridge instance was already listening on 21434 (my launcher reused it and
   exited). It later stopped; check the port before running live checks. If
   ZCode shows a connection error for `cli-bridge-*` models, start
   `node scripts/bridge.mjs --no-mcp --port=21434` or the plugin MCP first.
5. **Team/process note.** The main working tree (`plugins/cli-provider-bridge`)
   had been switched to `feat/grok` by another lane while I verified. I did not
   touch it: W1 was committed from a separate worktree on `feat/workbuddy`.
   Sharing one working tree across lanes causes branch flipping; separate
   worktrees avoid it.
6. **Not verified here (user action).** Adding the marketplace dir in the ZCode
   UI, installing the plugin, and picking a `cli-bridge-*` model in a live ZCode
   chat were not exercised from this session. Live HTTP + MCP + config are
   proven; the ZCode-UI end-to-end trial remains for the user / lead.
