import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createGenericAdapter } from "../scripts/backends/generic.mjs";

const FAKE = `
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("fake-cli 1.2.3"); process.exit(0); }
const prompt = args[args.indexOf("-p") + 1] ?? "";
console.log(JSON.stringify({ result: "echo:" + prompt, usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 } }));
`;

function withFakeScript(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "generic-fake-"));
  const fake = path.join(dir, "fake.mjs");
  fs.writeFileSync(fake, FAKE);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return fake;
}

test("generic adapter probes via --version and lists configured models", async (t) => {
  const fake = withFakeScript(t);
  const adapter = createGenericAdapter({
    id: "claude",
    label: "Claude Code",
    command: process.execPath,
    args: [fake, "-p", "{prompt}", "--output-format", "json"],
    probeArgs: [fake, "--version"],
    models: [{ id: "sonnet" }],
  });
  assert.equal(adapter.id, "claude");
  assert.equal((await adapter.probe()).signedIn, true);
  assert.deepEqual(await adapter.models(), [{ id: "sonnet" }]);
});

test("generic adapter expands prompt and reads textPath/usagePath", async (t) => {
  const fake = withFakeScript(t);
  const adapter = createGenericAdapter({
    id: "claude",
    command: process.execPath,
    args: [fake, "-p", "{prompt}"],
    probeArgs: [fake, "--version"],
    models: [{ id: "sonnet" }],
  });
  const result = await adapter.run({ prompt: "hello world", model: "sonnet" });
  assert.equal(result.text, "echo:hello world");
  assert.deepEqual(result.usage, { input_tokens: 3, output_tokens: 1, total_tokens: 4 });
});

test("generic adapter reports probe failure when CLI is missing", async () => {
  const adapter = createGenericAdapter({ id: "nope", command: "definitely-not-a-real-cli-xyz" });
  const result = await adapter.probe();
  assert.equal(result.signedIn, false);
  assert.match(result.detail, /not found/);
});
