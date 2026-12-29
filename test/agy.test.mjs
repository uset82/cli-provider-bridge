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
const mode = process.env.FAKE_AGY_MODE || "ok";

if (has("models")) {
  if (mode === "not-signed-in") {
    console.log("Fetching available models...");
    console.error("agy: not logged in");
    process.exit(1);
  }
  if (mode === "prose-only") {
    console.log("Fetching available models...");
    console.log("Not logged in. Please authenticate.");
    process.exit(0);
  }
  console.log("Fetching available models...");
  console.log("gemini-4-neon-high\\tGemini Neon (High)");
  console.log("gemini-4-neon-low\\tGemini Neon (Low)");
  console.log("Warning: some prose line without tab");
  process.exit(0);
}

const prompt = (await import("node:fs")).readFileSync(0, "utf8");
const model = after("--model");
const format = after("--output-format");

if (prompt.includes("FAIL")) {
  console.error("agy: not logged in");
  process.exit(1);
} else if (prompt.includes("JSON_ERR")) {
  console.log(JSON.stringify({ status: "ERROR", response: "", error: "invalid model selection: " + model }));
  process.exit(1);
} else if (prompt.includes("HANG")) {
  if (format === "stream-json") {
    console.log(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", state: "ACTIVE", text_delta: "partial " } }));
  }
  setTimeout(() => {}, 60_000);
} else if (prompt.includes("FALLBACK_JSON")) {
  console.log(JSON.stringify({ status: "SUCCESS", response: "fallback:" + model, usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 } }));
  process.exit(0);
} else if (format === "stream-json") {
  console.log(JSON.stringify({ event: "init", conversation_id: "c1", init: { model } }));
  console.log(JSON.stringify({ event: "step_update", step_update: { step_type: "thought", state: "ACTIVE", text_delta: "secret thinking" } }));
  console.log(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", state: "ACTIVE", text_delta: "AGY(" + model + ") " } }));
  console.log(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", state: "DONE", text_delta: "OK\\n" } }));
  console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "AGY(" + model + ") OK\\n", usage: { input_tokens: 11, output_tokens: 4, total_tokens: 15 } } }));
} else {
  console.log(JSON.stringify({ status: "SUCCESS", response: "echo:" + model + ":" + prompt, usage: { input_tokens: 9, output_tokens: 3, total_tokens: 12 } }));
}
`;

function withFake(t, env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-fake-"));
  const fake = path.join(dir, "fake-agy.mjs");
  fs.writeFileSync(fake, FAKE);
  process.env.CLI_BRIDGE_AGY_FAKE = fake;
  process.env.CLI_BRIDGE_AGY_BIN = process.execPath;
  for (const [k, v] of Object.entries(env)) process.env[k] = v;
  t.after(() => {
    delete process.env.CLI_BRIDGE_AGY_FAKE;
    delete process.env.CLI_BRIDGE_AGY_BIN;
    for (const k of Object.keys(env)) delete process.env[k];
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

test("agy probe reports signed in via models list", async (t) => {
  withFake(t);
  const result = await agy.probe();
  assert.equal(result.signedIn, true);
  assert.equal(result.detail, "2 models");
});

test("agy probe reports clear not-signed-in error with login hint", async (t) => {
  withFake(t, { FAKE_AGY_MODE: "not-signed-in" });
  const result = await agy.probe();
  assert.equal(result.signedIn, false);
  assert.match(result.detail, /not logged in/i);
  assert.match(result.detail, /agy login/i);
});

test("agy probe ignores prose lines and does not false-positive when not logged in", async (t) => {
  withFake(t, { FAKE_AGY_MODE: "prose-only" });
  const result = await agy.probe();
  assert.equal(result.signedIn, false);
  assert.match(result.detail, /not logged in/i);
  assert.match(result.detail, /agy login/i);
});

test("agy probe never throws when binary is missing", async (t) => {
  delete process.env.CLI_BRIDGE_AGY_FAKE;
  process.env.CLI_BRIDGE_AGY_BIN = "nonexistent-agy-binary-xyz-999";
  t.after(() => {
    delete process.env.CLI_BRIDGE_AGY_BIN;
  });
  const result = await agy.probe();
  assert.equal(result.signedIn, false);
  assert.match(result.detail, /agy CLI not found on PATH/i);
});

test("agy models parses tab-separated ids and labels and skips prose lines", async (t) => {
  withFake(t);
  const list = await agy.models();
  assert.deepEqual(list, [
    { id: "gemini-4-neon-high", label: "Gemini Neon (High)" },
    { id: "gemini-4-neon-low", label: "Gemini Neon (Low)" },
  ]);
});

test("agy models returns empty array when CLI fails", async (t) => {
  withFake(t, { FAKE_AGY_MODE: "not-signed-in" });
  const list = await agy.models();
  assert.deepEqual(list, []);
});

test("agy run non-stream passes --model and returns response and usage", async (t) => {
  withFake(t);
  const result = await agy.run({ prompt: "hi", model: "gemini-4-neon-high", cwd: os.tmpdir() });
  assert.equal(result.text, "echo:gemini-4-neon-high:hi");
  assert.deepEqual(result.usage, { input_tokens: 9, output_tokens: 3, total_tokens: 12 });
});

test("agy run stream passes --model, forwards agent_response text_delta, ignores thought, and returns usage", async (t) => {
  withFake(t);
  const chunks = [];
  const result = await agy.run({
    prompt: "hi",
    model: "gemini-4-neon-low",
    cwd: os.tmpdir(),
    onDelta: (c) => chunks.push(c),
  });
  assert.deepEqual(chunks, ["AGY(gemini-4-neon-low) ", "OK\n"]);
  assert.equal(result.text, "AGY(gemini-4-neon-low) OK\n");
  assert.equal(result.usage.total_tokens, 15);
});

test("agy run stream falls back to plain JSON payload when stream events are absent", async (t) => {
  withFake(t);
  const chunks = [];
  const result = await agy.run({
    prompt: "FALLBACK_JSON",
    model: "gemini-4-neon-high",
    cwd: os.tmpdir(),
    onDelta: (c) => chunks.push(c),
  });
  assert.deepEqual(chunks, []);
  assert.equal(result.text, "fallback:gemini-4-neon-high");
  assert.equal(result.usage.total_tokens, 6);
});

test("agy run surfaces failure with login hint and structured JSON errors", async (t) => {
  withFake(t);
  await assert.rejects(() => agy.run({ prompt: "FAIL", model: "gemini-4-neon-high" }), /not logged in.*agy login/i);
  await assert.rejects(
    () => agy.run({ prompt: "JSON_ERR", model: "bad-model" }),
    /invalid model selection: bad-model/,
  );
});

test("agy run honors AbortSignal before launch and mid-stream", async (t) => {
  withFake(t);
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    () => agy.run({ prompt: "hi", model: "gemini-4-neon-high", signal: preAborted.signal }),
    /aborted/i,
  );

  const midStream = new AbortController();
  const chunks = [];
  await assert.rejects(
    () =>
      agy.run({
        prompt: "HANG",
        model: "gemini-4-neon-high",
        signal: midStream.signal,
        onDelta: (chunk) => {
          chunks.push(chunk);
          midStream.abort();
        },
      }),
    /aborted/i,
  );
  assert.deepEqual(chunks, ["partial "]);
});

test("agy run kills child on AbortSignal during non-stream", async (t) => {
  withFake(t);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 150);
  await assert.rejects(
    () => agy.run({ prompt: "HANG", model: "gemini-4-neon-high", signal: controller.signal }),
    /aborted/i,
  );
});
