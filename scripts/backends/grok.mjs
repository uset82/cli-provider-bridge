/**
 * Grok backend — spawns the signed-in `grok` CLI in headless mode.
 *   grok -p <prompt> -m <model> --cwd <cwd> --always-approve --output-format json|streaming-json
 * Non-stream `json` → { text, usage, ... }
 * Stream `streaming-json` → NDJSON events: {type:"text",data} / {type:"thought",data} / {type:"end",...}
 */
import { spawn } from "node:child_process";

const ID = "grok";
const WAITING_LINE = /^grok:\s+still waiting for Grok's background service/i;

function command(extraArgs) {
  const fake = process.env.CLI_BRIDGE_GROK_FAKE;
  const bin = process.env.CLI_BRIDGE_GROK_BIN || "grok";
  return { cmd: bin, args: fake ? [fake, ...extraArgs] : extraArgs };
}

function runCli(args, { cwd, signal, timeoutMs = 60_000, input } = {}) {
  return new Promise((resolve, reject) => {
    const { cmd, args: fullArgs } = command(args);
    let child;
    try {
      child = spawn(cmd, fullArgs, {
        cwd: cwd || undefined,
        env: process.env,
        windowsHide: true,
        stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      });
    } catch (error) {
      reject(error);
      return;
    }
    if (input !== undefined) {
      child.stdin.on("error", () => {});
      child.stdin.end(String(input));
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    const onAbort = () => child.kill();
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(
        new Error(
          error?.code === "ENOENT" ? "grok CLI not found on PATH (install/repair Grok Build)" : String(error?.message ?? error),
        ),
      );
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

async function probe() {
  try {
    const result = await runCli(["whoami"], { timeoutMs: 25_000 });
    const out = `${result.stdout}\n${result.stderr}`.trim();
    const match = /logged in as\s+(\S+)/i.exec(out);
    if (result.code === 0 && match) return { signedIn: true, detail: match[1] };
    return { signedIn: false, detail: usefulError(result.stdout, result.stderr, result.code) };
  } catch (error) {
    return { signedIn: false, detail: String(error?.message ?? error) };
  }
}

async function models() {
  try {
    const result = await runCli(["models"], { timeoutMs: 30_000 });
    if (result.code !== 0) return [];
    const out = result.stdout.split("\n");
    const list = [];
    const seen = new Set();
    for (const line of out) {
      const match = /^\s*[*-]\s+(.+?)\s*$/.exec(line);
      if (!match) continue;
      const id = match[1].replace(/\s*\(default\)\s*$/i, "").trim();
      if (!id || id === "default" || seen.has(id)) continue;
      seen.add(id);
      list.push({ id });
    }
    return list;
  } catch {
    return [];
  }
}

async function run({ prompt, model, cwd, signal, onDelta }) {
  if (signal?.aborted) throw new Error("grok CLI aborted");
  const auth = await probe();
  if (signal?.aborted) throw new Error("grok CLI aborted");
  if (!auth.signedIn) {
    throw new Error(`grok CLI is not signed in${auth.detail ? `: ${auth.detail}` : ". Run grok login."}`);
  }

  const streaming = typeof onDelta === "function";
  // The prompt goes through stdin (`grok -p` with no prompt arg reads stdin): ZCode
  // sends its whole conversation (can exceed the Windows ~32K argv limit) and the
  // text may contain null bytes, which spawn() rejects in argv.
  const stdinPrompt = String(prompt ?? "").replace(/\0/g, " ");
  const args = [
    "-p",
    "-m",
    model,
    "--cwd",
    cwd || process.cwd(),
    "--always-approve",
    "--output-format",
    streaming ? "streaming-json" : "json",
  ];

  if (!streaming) {
    const result = await runCli(args, { cwd, signal, timeoutMs: 15 * 60_000, input: stdinPrompt });
    if (signal?.aborted) throw new Error("grok CLI aborted");
    if (result.timedOut) throw new Error("grok CLI timed out");
    const data = parseJson(result.stdout);
    if (result.code !== 0 || data?.type === "error" || data?.is_error) {
      throw new Error(cliFailure(result.stdout, result.stderr, result.code, data));
    }
    if (!data) {
      throw new Error(`grok CLI returned invalid JSON: ${String(result.stdout ?? "").slice(0, 200)}`);
    }
    return { text: String(data.text ?? data.result ?? ""), usage: data.usage };
  }

  return await new Promise((resolve, reject) => {
    const { cmd, args: fullArgs } = command(args);
    let child;
    try {
      child = spawn(cmd, fullArgs, {
        cwd: cwd || undefined,
        env: process.env,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      reject(error);
      return;
    }
    child.stdin.on("error", () => {});
    child.stdin.end(stdinPrompt);
    let buffer = "";
    let text = "";
    let usage;
    let stderr = "";
    let streamError = "";
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      fn(value);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(reject, new Error("grok CLI timed out"));
    }, 15 * 60_000);
    const onAbort = () => child.kill();
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    const handleLine = (line) => {
      if (!line.trim()) return;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      if (event.type === "text" && typeof event.data === "string") {
        text += event.data;
        onDelta(event.data);
      } else if (event.type === "error") {
        streamError = String(event.message ?? event.error ?? "grok CLI error");
      } else if (event.type === "end") {
        if (event.usage) usage = event.usage;
      } else if (event.usage) {
        usage = event.usage;
      }
    };
    child.stdout.on("data", (data) => {
      buffer += data;
      let index;
      while ((index = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        handleLine(line);
      }
    });
    child.stderr.on("data", (data) => (stderr += data));
    child.on("error", (error) => {
      finish(
        reject,
        new Error(
          error?.code === "ENOENT" ? "grok CLI not found on PATH (install/repair Grok Build)" : String(error?.message ?? error),
        ),
      );
    });
    child.on("close", (code) => {
      if (buffer.trim()) handleLine(buffer);
      if (signal?.aborted) {
        finish(reject, new Error("grok CLI aborted"));
        return;
      }
      if (streamError) {
        finish(reject, new Error(streamError));
        return;
      }
      if (code !== 0 && !text) {
        finish(reject, new Error(cliFailure("", stderr, code)));
        return;
      }
      finish(resolve, { text, usage });
    });
  });
}

function parseJson(stdout) {
  const text = String(stdout ?? "").trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    const start = text.indexOf("{");
    if (start < 0) return null;
    try {
      return JSON.parse(text.slice(start));
    } catch {
      return null;
    }
  }
}

function cliFailure(stdout, stderr, code, parsed = parseJson(stdout)) {
  if (parsed && (parsed.type === "error" || parsed.is_error) && parsed.message) {
    return String(parsed.message).slice(0, 500);
  }
  return usefulError(stdout, stderr, code);
}

function usefulError(stdout, stderr, code) {
  const lines = `${stderr ?? ""}\n${stdout ?? ""}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !WAITING_LINE.test(line));
  const preferred =
    lines.find((line) => /^error:/i.test(line) || /not signed in|not logged in|login/i.test(line)) ||
    lines.find((line) => !line.startsWith("{")) ||
    lines[0];
  return (preferred || `grok CLI exited with code ${code}`).slice(0, 500);
}

export default { id: ID, label: "Grok", probe, models, run };
