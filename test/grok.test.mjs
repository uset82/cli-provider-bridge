import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import grok from "../scripts/backends/grok.mjs";

const FAKE = `
const args = process.argv.slice(2);
const has = (flag) => args.includes(flag);
const after = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : ""; };
if (process.env.GROK_FAKE_SIGNED_OUT === "1" && has("whoami")) {
  console.error("Not signed in");
  process.exit(1);
}
if (has("whoami")) { console.log("√ Logged in as test@example.com"); process.exit(0); }
if (has("models")) {
  console.log("You are logged in with cursor.com.\\n\\nDefault model: grok-4.7\\n\\nAvailable models:");
  console.log("  - default\\n  * grok-4.7 (default)\\n  - grok-4.6\\n  - composer-2.5");
  process.exit(0);
}
const prompt = (await import("node:fs")).readFileSync(0, "utf8");
if (prompt.includes("SLEEP")) {
  setTimeout(() => {}, 30_000);
} else if (prompt.includes("FAIL")) {
  console.error("grok: still waiting for Grok's background service to start (5s)");
  console.log(JSON.stringify({ type: "error", message: "grok: not signed in" }));
  console.error("Error: grok: not signed in");
  process.exit(1);
} else {
  const format = after("--output-format");
  if (format === "streaming-json") {
    console.log(JSON.stringify({ type: "text", data: "ec" }));
    console.log(JSON.stringify({ type: "thought", data: "thinking" }));
    console.log(JSON.stringify({ type: "text", data: "ho" }));
    console.log(JSON.stringify({ type: "usage", usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } }));
    console.log(JSON.stringify({ type: "end", stopReason: "end_turn", usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } }));
  } else {
    console.log(JSON.stringify({ text: "echo:" + prompt, usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } }));
  }
}
`;

function withFake(t, extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "grok-fake-"));
  const fake = path.join(dir, "fake-grok.mjs");
  fs.writeFileSync(fake, FAKE);
  process.env.CLI_BRIDGE_GROK_FAKE = fake;
  process.env.CLI_BRIDGE_GROK_BIN = process.execPath;
  for (const [key, value] of Object.entries(extraEnv)) process.env[key] = value;
  t.after(() => {
    delete process.env.CLI_BRIDGE_GROK_FAKE;
    delete process.env.CLI_BRIDGE_GROK_BIN;
    delete process.env.GROK_FAKE_SIGNED_OUT;
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

test("grok probe reports signed-in account", async (t) => {
  withFake(t);
  const result = await grok.probe();
  assert.equal(result.signedIn, true);
  assert.equal(result.detail, "test@example.com");
});

test("grok probe reports signed out", async (t) => {
  withFake(t, { GROK_FAKE_SIGNED_OUT: "1" });
  const result = await grok.probe();
  assert.equal(result.signedIn, false);
  assert.match(String(result.detail), /not signed in/i);
});

test("grok models parses list and drops default", async (t) => {
  withFake(t);
  const list = await grok.models();
  assert.deepEqual(list.map((m) => m.id), ["grok-4.7", "grok-4.6", "composer-2.5"]);
});

test("grok run non-stream returns text and usage", async (t) => {
  withFake(t);
  const result = await grok.run({ prompt: "hi", model: "grok-4.7", cwd: os.tmpdir() });
  assert.equal(result.text, "echo:hi");
  assert.deepEqual(result.usage, { input_tokens: 5, output_tokens: 2, total_tokens: 7 });
});

test("grok run stream calls onDelta per text event and ignores thought", async (t) => {
  withFake(t);
  const chunks = [];
  const result = await grok.run({ prompt: "hi", model: "grok-4.7", cwd: os.tmpdir(), onDelta: (c) => chunks.push(c) });
  assert.deepEqual(chunks, ["ec", "ho"]);
  assert.equal(result.text, "echo");
  assert.deepEqual(result.usage, { input_tokens: 5, output_tokens: 2, total_tokens: 7 });
});

test("grok run surfaces CLI error instead of background-service wait line", async (t) => {
  withFake(t);
  await assert.rejects(() => grok.run({ prompt: "FAIL", model: "grok-4.7" }), /not signed in/);
});

test("grok run throws a clear error when the CLI is signed out", async (t) => {
  withFake(t, { GROK_FAKE_SIGNED_OUT: "1" });
  await assert.rejects(() => grok.run({ prompt: "hi", model: "grok-4.7" }), /not signed in/i);
});

test("grok run abort kills the child", async (t) => {
  withFake(t);
  const controller = new AbortController();
  const pending = grok.run({ prompt: "SLEEP", model: "grok-4.7", signal: controller.signal });
  setTimeout(() => controller.abort(), 400);
  await assert.rejects(() => pending, /aborted/);
});
