/**
 * Generic headless-CLI adapter driven by a JSON spec (see registry.mjs / backends.json).
 * Built for CLIs that accept a prompt argument and print one JSON object with the answer:
 *   { id, label, command, args: ["-p", "{prompt}", "--output-format", "json"], models: [{id}],
 *     textPath: "result",  // dot path into the JSON output that holds the answer text
 *     usage: "usage" }     // dot path to usage (optional), mapped to input/output tokens
 */
import { spawn } from "node:child_process";

function deepGet(value, dotPath) {
  if (!dotPath) return undefined;
  let current = value;
  for (const key of String(dotPath).split(".")) {
    if (current == null) return undefined;
    current = current[key];
  }
  return current;
}

function runCommand(cmd, args, { cwd, signal, timeoutMs = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(cmd, args, { cwd: cwd || undefined, env: process.env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      reject(error);
      return;
    }
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill(), timeoutMs);
    const onAbort = () => child.kill();
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new Error(error?.code === "ENOENT" ? `${cmd} CLI not found on PATH` : String(error?.message ?? error)));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve({ code, stdout, stderr });
    });
  });
}

export function createGenericAdapter(spec) {
  const {
    id,
    label,
    command,
    args = [],
    models = [],
    probeArgs = ["--version"],
    textPath = "result",
    usagePath = "usage",
  } = spec ?? {};
  if (!id || !command) throw new Error("createGenericAdapter needs id and command");

  const expand = (prompt, model) =>
    args.map((part) =>
      String(part).replaceAll("{prompt}", prompt ?? "").replaceAll("{model}", model ?? ""),
    );

  return {
    id,
    label: label ?? id,
    async probe() {
      try {
        const result = await runCommand(command, probeArgs, { timeoutMs: 20_000 });
        const out = `${result.stdout}\n${result.stderr}`.trim();
        return result.code === 0
          ? { signedIn: true, detail: out.split("\n").filter(Boolean).slice(-1)[0] }
          : { signedIn: false, detail: out.split("\n").filter(Boolean).slice(-1)[0] || `${command} exited ${result.code}` };
      } catch (error) {
        return { signedIn: false, detail: String(error?.message ?? error) };
      }
    },
    async models() {
      return (Array.isArray(models) ? models : []).map((m) => (typeof m === "string" ? { id: m } : m)).filter((m) => m?.id);
    },
    async run({ prompt, model, cwd, signal, onDelta }) {
      const result = await runCommand(command, expand(prompt, model), { cwd, signal, timeoutMs: 15 * 60_000 });
      if (result.code !== 0) {
        throw new Error(`${command} exited with code ${result.code}: ${String(result.stderr || result.stdout).trim().slice(0, 300)}`);
      }
      let data;
      try {
        data = JSON.parse(result.stdout);
      } catch {
        throw new Error(`${command} returned invalid JSON: ${String(result.stdout).slice(0, 200)}`);
      }
      const text = String(deepGet(data, textPath) ?? "");
      const usage = deepGet(data, usagePath);
      if (typeof onDelta === "function" && text) onDelta(text);
      return { text, usage };
    },
  };
}
