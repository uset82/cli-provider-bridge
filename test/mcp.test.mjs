import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const bridgePath = path.resolve(here, "../scripts/bridge.mjs");

function startMcp() {
  const child = spawn(process.execPath, [bridgePath, "--mcp-only"], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, CLI_BRIDGE_NO_AUTO_REGISTER: "1" },
    windowsHide: true,
  });
  let buffer = "";
  let nextId = 1;
  const pending = new Map();
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message.id !== undefined && pending.has(message.id)) {
        pending.get(message.id)(message);
        pending.delete(message.id);
      }
    }
  });
  const request = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP timeout: ${method}`));
      }, 15_000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }) + "\n");
    });
  return { request, close: () => child.kill() };
}

test("MCP exposes the connect UI resource and login/logout tools", async () => {
  const mcp = startMcp();
  try {
    const init = await mcp.request("initialize", { protocolVersion: "2024-11-05" });
    assert.ok(init.result.capabilities.tools);
    assert.ok(init.result.capabilities.resources);

    const tools = await mcp.request("tools/list", {});
    const names = tools.result.tools.map((t) => t.name);
    for (const name of ["bridge_status", "bridge_models", "bridge_register", "bridge_login", "bridge_logout"]) {
      assert.ok(names.includes(name), `missing tool ${name}`);
    }
    const login = tools.result.tools.find((t) => t.name === "bridge_login");
    assert.deepEqual(login.inputSchema.required, ["backend"]);
    assert.ok(login._meta.ui.visibility.includes("app"));

    const resources = await mcp.request("resources/list", {});
    assert.ok(resources.result.resources.some((r) => r.uri === "ui://cli-provider-bridge/connect.html"));

    const read = await mcp.request("resources/read", { uri: "ui://cli-provider-bridge/connect.html" });
    const content = read.result.contents[0];
    assert.equal(content.mimeType, "text/html;profile=mcp-app");
    assert.match(content.text, /Sign in with Google/);
    assert.match(content.text, /Sign in with Grok/);
    assert.match(content.text, /window\.zcode/);

    const unknown = await mcp.request("tools/call", { name: "bridge_login", arguments: { backend: "nope" } });
    const payload = JSON.parse(unknown.result.content[0].text);
    assert.equal(payload.ok, false);
    assert.match(payload.error, /Unknown backend/);
  } finally {
    mcp.close();
  }
});
