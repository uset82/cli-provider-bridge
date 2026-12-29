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
if (has("whoami")) { console.log("√ Logged in as test@example.com"); process.exit(0); }
if (has("models")) {
  console.log("You are logged in with cursor.com.\\n\\nDefault model: grok-4.7\\n\\nAvailable models:");
  console.log("  - default\\n  * grok-4.7 (default)\\n  - grok-4.6\\n  - composer-2.5");
  process.exit(0);
}
const prompt = after("-p");
if (prompt.includes("FAIL")) { console.error("grok: not signed in"); process.exit(1); }
const format = after("--output-format");
if (format === "streaming-json") {
  console.log(JSON.stringify({ type: "text", data: "ec" }));
  console.log(JSON.stringify({ type: "thought", data: "thinking" }));
  console.log(JSON.stringify({ type: "text", data: "ho" }));
  console.log(JSON.stringify({ type: "end", stopReason: "EndTurn" }));
} else {
  console.log(JSON.stringify({ text: "echo:" + prompt, usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } }));
}
`;

function withFake(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "grok-fake-"));
  const fake = path.join(dir, "fake-grok.mjs");
  fs.writeFileSync(fake, FAKE);
  process.env.CLI_BRIDGE_GROK_FAKE = fake;
  process.env.CLI_BRIDGE_GROK_BIN = process.execPath;
  t.after(() => {
    delete process.env.CLI_BRIDGE_GROK_FAKE;
    delete process.env.CLI_BRIDGE_GROK_BIN;
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

test("grok probe reports signed-in account", async (t) => {
  withFake(t);
  const result = await grok.probe();
  assert.equal(result.signedIn, true);
  assert.equal(result.detail, "test@example.com");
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
});

test("grok run surfaces CLI stderr on failure", async (t) => {
  withFake(t);
  await assert.rejects(() => grok.run({ prompt: "FAIL", model: "grok-4.7" }), /not signed in/);
});
