#!/usr/bin/env node
/**
 * cli-provider-bridge — local OpenAI-compatible bridge for signed-in agent CLIs.
 *
 * Runs two things in one process:
 *   1. HTTP on 127.0.0.1:<port> (default 21434, env CLI_BRIDGE_PORT / --port):
 *        GET  /health
 *        GET  /<backend>/v1/models
 *        POST /<backend>/v1/chat/completions   (stream + non-stream)
 *      <backend> is an adapter id (grok, agy, ...) from scripts/backends/.
 *   2. MCP JSON-RPC over stdio (default; --no-mcp for HTTP-only testing):
 *        tools: bridge_status, bridge_models
 *
 * ZCode points a custom `openai-chat-completions` provider at
 * http://127.0.0.1:<port>/<backend>/v1 — no API keys, uses the CLI's sign-in.
 */
import http from "node:http";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const VERSION = "0.1.0";
const DEFAULT_PORT = 21434;
const USAGE_KEYS = ["prompt_tokens", "completion_tokens", "total_tokens"];
const UI_RESOURCE_URI = "ui://cli-provider-bridge/connect.html";

/* ─────────────────────────── backends ─────────────────────────── */

export async function loadBackends() {
  const dir = new URL("./backends/", import.meta.url);
  const backends = new Map();
  const add = (adapter) => {
    if (!adapter || typeof adapter.id !== "string" || typeof adapter.run !== "function") return;
    backends.set(adapter.id, adapter);
  };
  for (const file of ["grok.mjs", "agy.mjs"]) {
    if (!existsSync(new URL(file, dir))) continue;
    try {
      add((await import(new URL(file, dir))).default);
    } catch (error) {
      console.error(`[cli-provider-bridge] failed to load backend ${file}: ${error?.message ?? error}`);
    }
  }
  if (existsSync(new URL("registry.mjs", dir))) {
    try {
      const registry = await import(new URL("registry.mjs", dir));
      const extra = typeof registry.createBackends === "function" ? await registry.createBackends() : [];
      for (const adapter of extra ?? []) add(adapter);
    } catch (error) {
      console.error(`[cli-provider-bridge] failed to load backend registry: ${error?.message ?? error}`);
    }
  }
  return [...backends.values()];
}

const backendOf = (backends, id) => backends.find((b) => b.id === id);

async function probeAll(backends) {
  return Promise.all(
    backends.map(async (backend) => {
      try {
        const result = (await backend.probe?.()) ?? { signedIn: false };
        return { id: backend.id, label: backend.label ?? backend.id, signedIn: result?.signedIn === true, ...(result?.detail ? { detail: result.detail } : {}) };
      } catch (error) {
        return { id: backend.id, label: backend.label ?? backend.id, signedIn: false, detail: String(error?.message ?? error) };
      }
    }),
  );
}

/* ─────────────────────────── prompt shaping ─────────────────────────── */

function contentToText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string" ? part : typeof part?.text === "string" ? part.text : ""))
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

/** Flatten OpenAI chat messages into the single prompt a headless CLI takes. */
export function messagesToPrompt(messages) {
  const items = (Array.isArray(messages) ? messages : [])
    .map((message) => ({ role: String(message?.role ?? "user"), text: contentToText(message?.content) }))
    .filter((message) => message.text.trim().length > 0);
  if (items.length === 0) return "";
  if (items.length === 1 && items[0].role === "user") return items[0].text;
  return items
    .map((message) => (message.role === "system" ? `System: ${message.text}` : `${message.role}: ${message.text}`))
    .join("\n\n");
}

function toOpenAIUsage(usage) {
  if (!usage || typeof usage !== "object") return undefined;
  const prompt = Number(usage.prompt_tokens ?? usage.input_tokens ?? usage.promptTokens ?? usage.inputTokens) || 0;
  const completion = Number(usage.completion_tokens ?? usage.output_tokens ?? usage.completionTokens ?? usage.outputTokens) || 0;
  const total = Number(usage.total_tokens ?? usage.totalTokens) || prompt + completion;
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: total };
}

function sseChunk(id, model, delta, finishReason = null) {
  return `data: ${JSON.stringify({
    id,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`;
}

function sseUsage(id, model, usage) {
  return `data: ${JSON.stringify({
    id,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [],
    usage,
  })}\n\n`;
}

function errorJson(res, status, message, type = "bridge_error") {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { message, type } }));
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

/* ─────────────────────────── HTTP server ─────────────────────────── */

/**
 * @param {{ backends: Array<{id:string,label?:string,probe?:Function,models?:Function,run:Function}>, port?: number, host?: string, cwd?: string, log?: (...a:any[])=>void }} options
 */
export function createBridgeServer(options) {
  const { backends = [], port = DEFAULT_PORT, host = "127.0.0.1", cwd = process.cwd(), log = () => {} } = options ?? {};
  // probing spawns the CLIs (`grok whoami`, `agy models`), so /health caches results briefly.
  let probeCache;
  const probes = async () => {
    if (probeCache && Date.now() - probeCache.at < 30_000) return probeCache.value;
    const value = await probeAll(backends);
    probeCache = { at: Date.now(), value };
    return value;
  };

  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://${host}:${port}`);
      const pathname = url.pathname.replace(/\/+$/, "") || "/";

      if (req.method === "GET" && pathname === "/health") {
        const services = await probes();
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, bridge: "cli-provider-bridge", version: VERSION, backends: services }));
        return;
      }

      const match = /^\/([a-zA-Z0-9._-]+)\/v1\/(models|chat\/completions)$/.exec(pathname);
      if (!match) {
        errorJson(res, 404, `Unknown path: ${pathname}`);
        return;
      }
      const backend = backendOf(backends, match[1]);
      if (!backend) {
        errorJson(res, 404, `Unknown backend: ${match[1]} (available: ${backends.map((b) => b.id).join(", ") || "none"})`);
        return;
      }

      if (req.method === "GET" && match[2] === "models") {
        let models = [];
        try {
          models = (await backend.models?.()) ?? [];
        } catch {
          models = [];
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: models.map((m) => ({ id: m.id, object: "model", created: 0, owned_by: backend.id, ...(m.label ? { name: m.label } : {}) })),
          }),
        );
        return;
      }

      if (req.method !== "POST" || match[2] !== "chat/completions") {
        errorJson(res, 405, `Method not allowed: ${req.method} ${pathname}`);
        return;
      }

      let body;
      try {
        body = JSON.parse((await readBody(req)) || "{}");
      } catch {
        errorJson(res, 400, "Invalid JSON body");
        return;
      }
      const model = typeof body.model === "string" ? body.model.trim() : "";
      if (!model) {
        errorJson(res, 400, "Missing model");
        return;
      }
      const prompt = messagesToPrompt(body.messages).replace(/\0/g, " ");
      if (!prompt) {
        errorJson(res, 400, "Missing messages");
        return;
      }
      const wantsStream = body.stream === true;
      log(`chat ${backend.id}/${model} stream=${wantsStream}`);

      const controller = new AbortController();
      // Node 22 fires `req` close as soon as the request body is complete (before run starts).
      // Only a prematurely closed RESPONSE means the client gave up mid-run.
      res.on("close", () => {
        if (!res.writableEnded) controller.abort();
      });

      if (!wantsStream) {
        try {
          const result = await backend.run({ prompt, model, cwd, signal: controller.signal });
          const usage = toOpenAIUsage(result?.usage);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id: `chatcmpl-${randomUUID()}`,
              object: "chat.completion",
              created: Math.floor(Date.now() / 1000),
              model,
              choices: [{ index: 0, message: { role: "assistant", content: String(result?.text ?? "") }, finish_reason: "stop" }],
              ...(usage ? { usage } : {}),
            }),
          );
        } catch (error) {
          log(`chat error ${backend.id}/${model}: ${String(error?.message ?? error).slice(0, 300)}`);
          errorJson(res, 502, String(error?.message ?? error), "backend_error");
        }
        return;
      }

      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      // One completion id for the whole stream (OpenAI keeps a single id across chunks).
      const completionId = `chatcmpl-${randomUUID()}`;
      let wrote = false;
      try {
        const result = await backend.run({
          prompt,
          model,
          cwd,
          signal: controller.signal,
          onDelta: (chunk) => {
            if (typeof chunk === "string" && chunk.length > 0 && !res.writableEnded) {
              wrote = true;
              res.write(sseChunk(completionId, model, { content: chunk }));
            }
          },
        });
        // Backends that cannot stream return the whole text; send it as one delta.
        if (!wrote && result?.text) res.write(sseChunk(completionId, model, { content: String(result.text) }));
        res.write(sseChunk(completionId, model, {}, "stop"));
        const usage = toOpenAIUsage(result?.usage);
        if (usage) res.write(sseUsage(completionId, model, usage));
        res.write("data: [DONE]\n\n");
        res.end();
      } catch (error) {
        log(`chat error ${backend.id}/${model}: ${String(error?.message ?? error).slice(0, 300)}`);
        if (!res.writableEnded) {
          res.write(`data: ${JSON.stringify({ error: { message: String(error?.message ?? error), type: "backend_error" } })}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
        }
      }
    } catch (error) {
      if (!res.writableEnded) errorJson(res, 500, String(error?.message ?? error));
    }
  });
}

/* ─────────────────────────── MCP stdio ─────────────────────────── */

function cliBinary(backendId) {
  if (backendId === "agy") return process.env.CLI_BRIDGE_AGY_BIN || "agy";
  if (backendId === "grok") return process.env.CLI_BRIDGE_GROK_BIN || "grok";
  return "";
}

function runCliOnce(bin, args, timeoutMs = 30_000) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch (error) {
      resolve({ code: -1, output: String(error?.message ?? error) });
      return;
    }
    let output = "";
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: -1, output: String(error?.message ?? error) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, output: output.trim().slice(0, 400) });
    });
  });
}

/** Start `<cli> login` (opens the browser) without waiting for it to finish. */
function startLogin(backends, backendId) {
  if (!backendOf(backends, backendId)) return { ok: false, error: `Unknown backend: ${backendId}` };
  const bin = cliBinary(backendId);
  if (!bin) return { ok: false, error: `Sign-in for "${backendId}" is not supported from here — run its CLI login directly.` };
  try {
    const child = spawn(bin, ["login"], { detached: true, stdio: "ignore", windowsHide: false });
    child.on("error", () => {});
    child.unref();
    return { ok: true, started: true, backend: backendId, message: `Started ${bin} login — complete the sign-in in the browser.` };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }
}

/** Run `<cli> logout` and report the resulting sign-in state. */
async function runLogout(backends, backendId) {
  const backend = backendOf(backends, backendId);
  if (!backend) return { ok: false, error: `Unknown backend: ${backendId}` };
  const bin = cliBinary(backendId);
  if (!bin) return { ok: false, error: `Sign-out for "${backendId}" is not supported from here — run its CLI logout directly.` };
  const result = await runCliOnce(bin, ["logout"]);
  let signedIn;
  try {
    signedIn = (await backend.probe?.())?.signedIn === true;
  } catch {
    signedIn = undefined;
  }
  return { ok: result.code === 0, backend: backendId, exitCode: result.code, signedIn, output: result.output };
}

export function startMcpStdio(backends, options = {}) {
  const port = Number(options.port) || Number(process.env.CLI_BRIDGE_PORT) || DEFAULT_PORT;
  const tools = [
    {
      name: "bridge_status",
      description: "Report the cli-provider-bridge status: backends available and whether each CLI is signed in.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    {
      name: "bridge_models",
      description: "List models exposed by the cli-provider-bridge, per backend.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    {
      name: "bridge_register",
      description: "Sync signed-in CLI models (Grok, Antigravity/Gemini, ...) into ZCode's provider_config.json so they appear in the ZCode model selector immediately.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      _meta: { ui: { visibility: ["model", "app"] } },
    },
    {
      name: "bridge_login",
      description: "Open the browser sign-in for a backend CLI (agy = Google/Antigravity, grok = Grok). Returns immediately; poll bridge_status for completion.",
      inputSchema: { type: "object", properties: { backend: { type: "string", enum: ["grok", "agy"] } }, required: ["backend"], additionalProperties: false },
      _meta: { ui: { visibility: ["model", "app"] } },
    },
    {
      name: "bridge_logout",
      description: "Sign out of a backend CLI and clear its saved credentials (agy = Google/Antigravity, grok = Grok).",
      inputSchema: { type: "object", properties: { backend: { type: "string", enum: ["grok", "agy"] } }, required: ["backend"], additionalProperties: false },
      _meta: { ui: { visibility: ["model", "app"] } },
    },
  ];

  const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
  const fail = (id, code, message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\n");
  const textResult = (value) => ({ content: [{ type: "text", text: JSON.stringify(value, null, 2) }] });

  const rl = createInterface({ input: process.stdin });
  rl.on("line", async (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    const { id, method, params } = message;
    if (id === undefined || id === null) return; // notification
    try {
      if (method === "initialize") {
        reply(id, {
          protocolVersion: params?.protocolVersion ?? "2024-11-05",
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: "cli-provider-bridge", version: VERSION },
        });
      } else if (method === "ping") {
        reply(id, {});
      } else if (method === "resources/list") {
        reply(id, {
          resources: [
            {
              uri: UI_RESOURCE_URI,
              name: "Connect AI accounts",
              description: "Sign in to Google (Antigravity) or Grok for cli-provider-bridge",
              mimeType: "text/html;profile=mcp-app",
            },
          ],
        });
      } else if (method === "resources/read") {
        if (params?.uri !== UI_RESOURCE_URI) {
          fail(id, -32602, `Unknown resource: ${String(params?.uri)}`);
        } else {
          const html = readFileSync(new URL("./ui/connect.html", import.meta.url), "utf8");
          reply(id, { contents: [{ uri: UI_RESOURCE_URI, mimeType: "text/html;profile=mcp-app", text: html }] });
        }
      } else if (method === "tools/list") {
        reply(id, { tools });
      } else if (method === "tools/call") {
        const name = params?.name;
        if (name === "bridge_status") {
          reply(id, textResult({ ok: true, version: VERSION, backends: await probeAll(backends) }));
        } else if (name === "bridge_models") {
          const out = {};
          for (const backend of backends) {
            try {
              out[backend.id] = (await backend.models?.()) ?? [];
            } catch (error) {
              out[backend.id] = { error: String(error?.message ?? error) };
            }
          }
          reply(id, textResult(out));
        } else if (name === "bridge_register") {
          const { syncProviders } = await import(new URL("./register-provider.mjs", import.meta.url));
          reply(id, textResult({ ok: true, ...(await syncProviders({ backends, port })) }));
        } else if (name === "bridge_login") {
          reply(id, textResult(startLogin(backends, String(params?.arguments?.backend ?? ""))));
        } else if (name === "bridge_logout") {
          reply(id, textResult(await runLogout(backends, String(params?.arguments?.backend ?? ""))));
        } else {
          fail(id, -32602, `Unknown tool: ${String(name)}`);
        }
      } else {
        fail(id, -32601, `Method not found: ${String(method)}`);
      }
    } catch (error) {
      fail(id, -32603, String(error?.message ?? error));
    }
  });
}

/* ─────────────────────────── entry ─────────────────────────── */

function parseArgs(argv) {
  const args = { port: Number(process.env.CLI_BRIDGE_PORT) || DEFAULT_PORT, cwd: process.env.CLI_BRIDGE_CWD || process.cwd(), mcp: true };
  for (const arg of argv) {
    if (arg === "--no-mcp") args.mcp = false;
    else if (arg === "--mcp-only") args.http = false;
    else if (arg.startsWith("--port=")) args.port = Number(arg.slice(7)) || args.port;
    else if (arg.startsWith("--cwd=")) args.cwd = arg.slice(6) || args.cwd;
  }
  return args;
}

export async function startBridge(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const backends = await loadBackends();
  if (args.http !== false) {
    const server = createBridgeServer({ backends, port: args.port, cwd: args.cwd, log: (m) => console.error(`[cli-provider-bridge] ${m}`) });
    await new Promise((resolve, reject) => {
      server.once("error", (error) => {
        if (error?.code === "EADDRINUSE") {
          // A previous session's bridge may still hold the port: reuse it if it is ours.
          fetch(`http://127.0.0.1:${args.port}/health`)
            .then((r) => r.json())
            .then((json) => {
              if (json?.bridge === "cli-provider-bridge") {
                console.error(`[cli-provider-bridge] port ${args.port} already served by another bridge — reusing it`);
                resolve();
              } else reject(error);
            })
            .catch(() => reject(error));
          return;
        }
        reject(error);
      });
      server.listen(args.port, "127.0.0.1", resolve);
    });
    console.error(`[cli-provider-bridge] HTTP on http://127.0.0.1:${args.port} (backends: ${backends.map((b) => b.id).join(", ") || "none"})`);
  }
  if (args.mcp) startMcpStdio(backends, { port: args.port });
  if (process.env.CLI_BRIDGE_NO_AUTO_REGISTER !== "1") {
    import(new URL("./register-provider.mjs", import.meta.url))
      .then(({ syncProviders }) => syncProviders({ backends, port: args.port }))
      .then((res) => {
        if (res.updated) {
          console.error(
            `[cli-provider-bridge] auto-registered ${res.registered.map((r) => r.providerId).join(", ")} in ${res.configPath}`,
          );
        }
      })
      .catch((error) => {
        console.error(`[cli-provider-bridge] auto-register skipped: ${error?.message ?? error}`);
      });
  }
  return backends;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  startBridge().catch((error) => {
    console.error(`[cli-provider-bridge] failed to start: ${error?.message ?? error}`);
    process.exitCode = 1;
  });
}
