import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createGenericAdapter } from "../scripts/backends/generic.mjs";
import { createBackends, createBackendsFromSpecs } from "../scripts/backends/registry.mjs";

const SPECS_PATH = fileURLToPath(new URL("../scripts/backends/backends.json", import.meta.url));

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

function makeFake(t, source, name = "fake.mjs") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "generic-fake-"));
  const fake = path.join(dir, name);
  fs.writeFileSync(fake, source);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return fake;
}

function fakeAdapter(t, source, spec = {}) {
  const fake = makeFake(t, source);
  return createGenericAdapter({
    id: "fake",
    command: process.execPath,
    args: [fake, ...(spec.args ?? ["{prompt}"])],
    probeArgs: [fake, ...(spec.probeArgs ?? ["--version"])],
    ...spec,
    ...(spec.args ? { args: [fake, ...spec.args] } : {}),
  });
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

test("generic adapter reads a JSON array result (qwen -o json shape)", async (t) => {
  const adapter = fakeAdapter(
    t,
    `
const args = process.argv.slice(2);
const prompt = args[args.indexOf("-p") + 1] ?? "";
const model = args[args.indexOf("-m") + 1] ?? "";
console.log(JSON.stringify([
  { type: "assistant", message: { content: [{ type: "text", text: "working" }] } },
  { type: "result", subtype: "success", is_error: false, result: "qwen[" + model + "]:" + prompt, usage: { input_tokens: 4, output_tokens: 2 } },
]));
`,
    {
      args: ["-p", "{prompt}", "-o", "json", "-m", "{model}"],
      models: ["coder-model"],
      textPath: "result",
      usagePath: "usage",
    },
  );
  const result = await adapter.run({ prompt: "hi", model: "coder-model" });
  assert.equal(result.text, "qwen[coder-model]:hi");
  assert.deepEqual(result.usage, { input_tokens: 4, output_tokens: 2 });
});

test("generic adapter surfaces JSON error results with exit 0 or 1", async (t) => {
  const adapter = fakeAdapter(
    t,
    `
const args = process.argv.slice(2);
console.log(JSON.stringify({ type: "result", is_error: true, result: "login required" }));
process.exit(args.includes("fail-exit") ? 1 : 0);
`,
    { args: ["fail-exit"] },
  );
  await assert.rejects(() => adapter.run({ prompt: "hi", model: "m" }), /login required/);
  const adapter2 = fakeAdapter(
    t,
    `
console.log(JSON.stringify({ type: "result", is_error: true, error: { message: "bad credentials" } }));
`,
    {},
  );
  await assert.rejects(() => adapter2.run({ prompt: "hi", model: "m" }), /bad credentials/);
});

test("generic adapter parses codex exec --json NDJSON events", async (t) => {
  const adapter = fakeAdapter(
    t,
    `
const args = process.argv.slice(2);
const prompt = args.at(-1) ?? "";
const model = args[args.indexOf("-m") + 1] ?? "";
console.log(JSON.stringify({ type: "thread.started", thread_id: "t1" }));
console.log(JSON.stringify({ type: "item.completed", item: { id: "i1", type: "agent_reasoning", text: "thinking" } }));
console.log(JSON.stringify({ type: "item.completed", item: { id: "i2", type: "agent_message", text: "codex[" + model + "]:" + prompt } }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 5, cached_input_tokens: 1, output_tokens: 2 } }));
`,
    {
      args: ["exec", "--json", "--skip-git-repo-check", "-m", "{model}", "{prompt}"],
      output: "ndjson",
      textEvents: [{ where: { type: "item.completed", "item.type": "agent_message" }, path: "item.text" }],
      usageEvent: { where: { type: "turn.completed" }, path: "usage" },
      errorEvents: [{ where: { type: "turn.failed" }, path: "error.message" }],
      join: "\n",
    },
  );
  const deltas = [];
  const result = await adapter.run({ prompt: "hello codex", model: "gpt-5.6", onDelta: (chunk) => deltas.push(chunk) });
  assert.equal(result.text, "codex[gpt-5.6]:hello codex");
  assert.deepEqual(result.usage, { input_tokens: 5, cached_input_tokens: 1, output_tokens: 2 });
  assert.deepEqual(deltas, ["codex[gpt-5.6]:hello codex"]);
});

test("generic adapter throws on NDJSON error events", async (t) => {
  const adapter = fakeAdapter(
    t,
    `
console.log(JSON.stringify({ type: "thread.started", thread_id: "t1" }));
console.log(JSON.stringify({ type: "turn.failed", error: { message: "rate limited" } }));
`,
    {
      args: ["exec", "{prompt}"],
      output: "ndjson",
      textEvents: [{ where: { type: "item.completed", "item.type": "agent_message" }, path: "item.text" }],
      errorEvents: [{ where: { type: "turn.failed" }, path: "error.message" }],
    },
  );
  await assert.rejects(() => adapter.run({ prompt: "hi", model: "m" }), /rate limited/);
});

test("generic adapter prefers kilo completion_result and falls back to say text", async (t) => {
  const source = (withCompletion) => `
const args = process.argv.slice(2);
console.log(JSON.stringify({ timestamp: 1, source: "cli", type: "say", say: "text", text: "working..." }));
${withCompletion ? 'console.log(JSON.stringify({ timestamp: 2, source: "cli", type: "ask", ask: "completion_result", text: "final answer" }));' : ""}
`;
  const common = {
    args: ["--auto", "--json", "-w", "{cwd}", "{prompt}"],
    output: "ndjson",
    textEvents: [
      { where: { type: "ask", ask: "completion_result" }, path: "text" },
      { where: { type: "say", say: "text" }, path: "text" },
    ],
    errorEvents: [{ where: { type: "say", say: "error" }, path: "text" }],
    join: "\n",
  };
  const withFinal = fakeAdapter(t, source(true), common);
  assert.equal((await withFinal.run({ prompt: "hi", model: "default", cwd: os.tmpdir() })).text, "final answer");
  const fallback = fakeAdapter(t, source(false), common);
  assert.equal((await fallback.run({ prompt: "hi", model: "default", cwd: os.tmpdir() })).text, "working...");
});

test("generic adapter returns plain text output for non-JSON CLIs", async (t) => {
  const adapter = fakeAdapter(
    t,
    `
const args = process.argv.slice(2);
console.log("plain reply to " + (args.at(-1) ?? "") + "\\n");
`,
    { args: ["chat", "--no-interactive", "{prompt}"], output: "text" },
  );
  const result = await adapter.run({ prompt: "kiro", model: "default" });
  assert.equal(result.text, "plain reply to kiro");
  assert.equal(result.usage, undefined);
});

test("generic adapter probe honors probeMatch and probeReject", async (t) => {
  const notLoggedIn = makeFake(t, `console.log("Not logged in"); process.exit(0);`);
  const adapterA = createGenericAdapter({
    id: "kiro-cli",
    command: process.execPath,
    probeArgs: [notLoggedIn],
    probeReject: "not logged in",
  });
  const probeA = await adapterA.probe();
  assert.equal(probeA.signedIn, false);
  assert.match(probeA.detail, /Not logged in/);

  const loggedIn = makeFake(t, `console.log(JSON.stringify({ loggedIn: true }));`);
  const adapterB = createGenericAdapter({
    id: "claude",
    command: process.execPath,
    probeArgs: [loggedIn],
    probeMatch: '"loggedIn"\\s*:\\s*true',
  });
  assert.equal((await adapterB.probe()).signedIn, true);

  const loggedOut = makeFake(t, `console.log(JSON.stringify({ loggedIn: false }));`);
  const adapterC = createGenericAdapter({
    id: "claude",
    command: process.execPath,
    probeArgs: [loggedOut],
    probeMatch: '"loggedIn"\\s*:\\s*true',
  });
  assert.equal((await adapterC.probe()).signedIn, false);
});

test("generic adapter expands {model}/{cwd} and drops dangling flags when missing", async (t) => {
  const fake = makeFake(
    t,
    `
console.log(JSON.stringify({ result: JSON.stringify(process.argv.slice(2)) }));
`,
  );
  const adapter = createGenericAdapter({
    id: "args",
    command: process.execPath,
    args: [fake, "-p", "{prompt}", "--model", "{model}", "--cwd", "{cwd}"],
    probeArgs: [fake, "--version"],
  });
  const cwd = os.tmpdir();
  const full = JSON.parse((await adapter.run({ prompt: "hi", model: "m1", cwd })).text);
  assert.deepEqual(full, ["-p", "hi", "--model", "m1", "--cwd", cwd]);
  const bare = JSON.parse((await adapter.run({ prompt: "hi" })).text);
  assert.deepEqual(bare, ["-p", "hi"]);
});

test("generic adapter aborts the child process and rejects clearly", async (t) => {
  const adapter = fakeAdapter(t, `setTimeout(() => {}, 30000);`, { args: [] });
  const controller = new AbortController();
  const started = Date.now();
  setTimeout(() => controller.abort(), 150);
  await assert.rejects(
    () => adapter.run({ prompt: "hi", model: "m", signal: controller.signal }),
    /abort/i,
  );
  assert.ok(Date.now() - started < 5000);

  const already = new AbortController();
  already.abort();
  await assert.rejects(
    () => adapter.run({ prompt: "hi", model: "m", signal: already.signal }),
    /abort/i,
  );
});

test("generic adapter reports readable errors for exit codes, invalid JSON and missing CLI", async (t) => {
  const failing = fakeAdapter(
    t,
    `console.error("boom failed"); process.exit(2);`,
    { args: [], output: "text" },
  );
  await assert.rejects(() => failing.run({ prompt: "hi", model: "m" }), /boom failed/);
  assert.equal((await failing.probe()).signedIn, false);

  const badJson = fakeAdapter(t, `console.log("not json");`, { args: [] });
  await assert.rejects(() => badJson.run({ prompt: "hi", model: "m" }), /invalid JSON/);

  const missing = createGenericAdapter({ id: "missing", command: "definitely-not-a-real-cli-xyz" });
  await assert.rejects(() => missing.run({ prompt: "hi", model: "m" }), /not found/);
});

test("generic adapter resolves Windows .cmd npm shims and plain .cmd wrappers", { skip: process.platform !== "win32" }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "generic-shim-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "node_modules", "fake-cli"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "node_modules", "fake-cli", "cli.js"),
    `const args = process.argv.slice(2); console.log(JSON.stringify({ result: JSON.stringify(args) }));`,
  );
  fs.writeFileSync(
    path.join(dir, "fake-cli.cmd"),
    [
      "@ECHO off",
      "GOTO start",
      ":find_dp0",
      "SET dp0=%~dp0",
      "EXIT /b",
      ":start",
      "SETLOCAL",
      "CALL :find_dp0",
      'IF EXIST "%dp0%\\node.exe" (',
      '  SET "_prog=%dp0%\\node.exe"',
      ") ELSE (",
      '  SET "_prog=node"',
      "  SET PATHEXT=%PATHEXT:;.JS;=;%",
      ")",
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\fake-cli\\cli.js" %*',
      "",
    ].join("\r\n"),
  );
  fs.writeFileSync(path.join(dir, "argdump.js"), `console.log(JSON.stringify(process.argv.slice(2)));`);
  fs.writeFileSync(path.join(dir, "plain.cmd"), `@echo off\r\nnode "%~dp0argdump.js" %*\r\n`);

  const originalPath = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${originalPath}`;
  t.after(() => {
    process.env.PATH = originalPath;
  });

  const shim = createGenericAdapter({
    id: "fake-cli",
    command: "fake-cli",
    args: ["-p", "{prompt}", "--model", "{model}"],
    probeArgs: ["--version"],
    models: ["m1"],
  });
  const prompt = 'line1\nline2 "quoted" & 100%';
  const result = await shim.run({ prompt, model: "m1" });
  assert.equal(result.text, JSON.stringify(["-p", prompt, "--model", "m1"]));
  assert.equal((await shim.probe()).signedIn, true);

  const plain = createGenericAdapter({
    id: "plain",
    command: path.join(dir, "plain.cmd"),
    args: ["-p", "{prompt}"],
    probeArgs: ["--version"],
    output: "text",
  });
  const plainResult = await plain.run({ prompt: 'hello "quoted" & 100%' });
  assert.equal(plainResult.text, JSON.stringify(["-p", 'hello "quoted" & 100%']));
});

test("registry loads tested specs for the extra CLIs and never shadows grok/agy", async () => {
  const specs = JSON.parse(fs.readFileSync(SPECS_PATH, "utf8"));
  assert.deepEqual(
    specs.map((spec) => spec.id),
    ["claude", "codex", "cursor-agent", "kiro-cli", "qwen", "kilo"],
  );
  const backends = await createBackends();
  assert.deepEqual(
    backends.map((backend) => backend.id),
    ["claude", "codex", "cursor-agent", "kiro-cli", "qwen", "kilo"],
  );
  assert.equal(backends.some((backend) => backend.id === "grok" || backend.id === "agy"), false);
  for (const backend of backends) {
    assert.equal(typeof backend.probe, "function");
    assert.equal(typeof backend.models, "function");
    assert.equal(typeof backend.run, "function");
    assert.ok(backend.label && backend.label !== backend.id);
    assert.ok((await backend.models()).length > 0);
  }
});

test("registry skips malformed, duplicate and built-in specs", () => {
  const logs = [];
  const adapters = createBackendsFromSpecs(
    [
      null,
      { id: "grok", command: "x" },
      { id: "agy", command: "y" },
      { id: "good", command: "good-cli", models: ["m1"] },
      { id: "good", command: "dup-cli" },
      { id: "no-command" },
      { id: "bad-mode", command: "z", output: "yaml" },
      { id: "bad-regex", command: "z", probeMatch: "(" },
      { id: "bad-args", command: "z", args: "not-an-array" },
      { id: "bad-probe", command: "z", probeArgs: "nope" },
    ],
    { log: (message) => logs.push(message) },
  );
  assert.deepEqual(adapters.map((adapter) => adapter.id), ["good"]);
  assert.equal(adapters[0].label, "good");
  assert.ok(logs.some((line) => /reserved/.test(line)));
  assert.ok(logs.some((line) => /duplicate/.test(line)));
  assert.ok(logs.some((line) => /skipped bad/.test(line)));
  assert.equal(createBackendsFromSpecs({ not: "an array" }, { log: () => {} }).length, 0);
});

test("createGenericAdapter validates required fields and regexes", () => {
  assert.throws(() => createGenericAdapter({ id: "x" }), /needs id and command/);
  assert.throws(() => createGenericAdapter({ id: "x", command: "y", output: "xml" }), /unknown output mode/);
  assert.throws(() => createGenericAdapter({ id: "x", command: "y", probeMatch: "[" }), /invalid probeMatch/);
  assert.throws(() => createGenericAdapter({ id: "x", command: "y", probeReject: "(" }), /invalid probeReject/);
  assert.throws(() => createGenericAdapter({ id: "x", command: "y", textEvents: "nope" }), /textEvents must be an array/);
});

test("every backends.json spec works end to end with a fake CLI of its own shape", async (t) => {
  const specs = JSON.parse(fs.readFileSync(SPECS_PATH, "utf8"));
  const scripts = {
    claude: `
const args = process.argv.slice(2);
if (args.includes("auth")) { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }
const prompt = args[args.indexOf("-p") + 1] ?? "";
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "reply:" + prompt, usage: { input_tokens: 2, output_tokens: 3 } }));
`,
    codex: `
const args = process.argv.slice(2);
if (args.includes("login")) { console.log("Logged in using ChatGPT"); process.exit(0); }
const prompt = args.at(-1) ?? "";
console.log(JSON.stringify({ type: "thread.started", thread_id: "t1" }));
console.log(JSON.stringify({ type: "item.completed", item: { id: "i1", type: "agent_message", text: "reply:" + prompt } }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 2, output_tokens: 3 } }));
`,
    "cursor-agent": `
const args = process.argv.slice(2);
if (args.includes("status")) { console.log("Logged in as tester"); process.exit(0); }
const prompt = args[args.indexOf("-p") + 1] ?? "";
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "reply:" + prompt, usage: { input_tokens: 2, output_tokens: 3 } }));
`,
    "kiro-cli": `
const args = process.argv.slice(2);
if (args.includes("whoami")) { console.log("Logged in as tester"); process.exit(0); }
console.log("reply:" + (args.at(-1) ?? ""));
`,
    qwen: `
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("0.6.0"); process.exit(0); }
const prompt = args[args.indexOf("-p") + 1] ?? "";
console.log(JSON.stringify([
  { type: "assistant", message: { content: [{ type: "text", text: "working" }] } },
  { type: "result", subtype: "success", is_error: false, result: "reply:" + prompt, usage: { input_tokens: 2, output_tokens: 3 } },
]));
`,
    kilo: `
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("0.16.0"); process.exit(0); }
const prompt = args.at(-1) ?? "";
console.log(JSON.stringify({ timestamp: 1, source: "cli", type: "say", say: "text", text: "working..." }));
console.log(JSON.stringify({ timestamp: 2, source: "cli", type: "ask", ask: "completion_result", text: "reply:" + prompt }));
`,
  };
  const withUsage = new Set(["claude", "codex", "cursor-agent", "qwen"]);
  for (const spec of specs) {
    const fake = makeFake(t, scripts[spec.id], `${spec.id}.mjs`);
    assert.ok(spec.args.includes("{prompt}"), `${spec.id} passes {prompt}`);
    const adapter = createGenericAdapter({
      ...spec,
      command: process.execPath,
      args: [fake, ...spec.args],
      probeArgs: [fake, ...(spec.probeArgs ?? [])],
    });
    const probe = await adapter.probe();
    assert.equal(probe.signedIn, true, `${spec.id} probe: ${probe.detail}`);
    const result = await adapter.run({
      prompt: "spec-check",
      model: spec.models?.[0]?.id ?? "m",
      cwd: os.tmpdir(),
    });
    assert.equal(result.text, "reply:spec-check", `${spec.id} text`);
    if (withUsage.has(spec.id)) assert.ok(result.usage && typeof result.usage === "object", `${spec.id} usage`);
    else assert.equal(result.usage, undefined, `${spec.id} has no usage`);
  }
});
