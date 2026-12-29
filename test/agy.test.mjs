import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import agy from "../scripts/backends/agy.mjs";

const FAKE = `
const args = process.argv.slice(2);
const has = (flag) => args.includes(flag);
const after = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : ""; };
if (has("models")) {
  console.log("Fetching available models...");
  console.log("gemini-4-neon-high\\tGemini Neon (High)");
  console.log("gemini-4-neon-low\\tGemini Neon (Low)");
  process.exit(0);
}
const prompt = after("-p");
if (prompt.includes("FAIL")) { console.error("agy: not logged in"); process.exit(1); }
const format = after("--output-format");
if (format === "stream-json") {
  console.log(JSON.stringify({ event: "init", conversation_id: "c1" }));
  console.log(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", state: "ACTIVE", text_delta: "AGY " } }));
  console.log(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", state: "DONE", text_delta: "OK\\n" } }));
  console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "AGY OK\\n", usage: { input_tokens: 11, output_tokens: 4, total_tokens: 15 } } }));
} else {
  console.log(JSON.stringify({ status: "SUCCESS", response: "echo:" + prompt, usage: { input_tokens: 9, output_tokens: 3, total_tokens: 12 } }));
}
`;

function withFake(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-fake-"));
  const fake = path.join(dir, "fake-agy.mjs");
  fs.writeFileSync(fake, FAKE);
  process.env.CLI_BRIDGE_AGY_FAKE = fake;
  process.env.CLI_BRIDGE_AGY_BIN = process.execPath;
  t.after(() => {
    delete process.env.CLI_BRIDGE_AGY_FAKE;
    delete process.env.CLI_BRIDGE_AGY_BIN;
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

test("agy probe reports signed in via models list", async (t) => {
  withFake(t);
  const result = await agy.probe();
  assert.equal(result.signedIn, true);
});

test("agy models parses tab-separated ids and labels", async (t) => {
  withFake(t);
  const list = await agy.models();
  assert.deepEqual(list, [
    { id: "gemini-4-neon-high", label: "Gemini Neon (High)" },
    { id: "gemini-4-neon-low", label: "Gemini Neon (Low)" },
  ]);
});

test("agy run non-stream returns response and usage", async (t) => {
  withFake(t);
  const result = await agy.run({ prompt: "hi", model: "gemini-4-neon-high", cwd: os.tmpdir() });
  assert.equal(result.text, "echo:hi");
  assert.deepEqual(result.usage, { input_tokens: 9, output_tokens: 3, total_tokens: 12 });
});

test("agy run stream forwards text_delta and returns result response", async (t) => {
  withFake(t);
  const chunks = [];
  const result = await agy.run({ prompt: "hi", model: "gemini-4-neon-high", cwd: os.tmpdir(), onDelta: (c) => chunks.push(c) });
  assert.deepEqual(chunks, ["AGY ", "OK\n"]);
  assert.equal(result.text, "AGY OK\n");
  assert.equal(result.usage.total_tokens, 15);
});

test("agy run surfaces failure", async (t) => {
  withFake(t);
  await assert.rejects(() => agy.run({ prompt: "FAIL", model: "gemini-4-neon-high" }), /not logged in/);
});
