/**
 * Grok backend — spawns the signed-in `grok` CLI in headless mode.
 *   grok -p <prompt> -m <model> --cwd <cwd> --always-approve --output-format json|streaming-json
 * Non-stream `json` → { text, usage, ... }
 * Stream `streaming-json` → NDJSON events: {type:"text",data} / {type:"thought",data} / {type:"end",...}
 */
import { spawn } from "node:child_process";

const ID = "grok";

function command(extraArgs) {
  const fake = process.env.CLI_BRIDGE_GROK_FAKE;
  const bin = process.env.CLI_BRIDGE_GROK_BIN || "grok";
  return { cmd: bin, args: fake ? [fake, ...extraArgs] : extraArgs };
}

function runCli(args, { cwd, signal, timeoutMs = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const { cmd, args: fullArgs } = command(args);
    let child;
    try {
      child = spawn(cmd, fullArgs, {
        cwd: cwd || undefined,
        env: process.env,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      reject(error);
      return;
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
    return { signedIn: false, detail: out.split("\n").filter(Boolean).slice(-1)[0] || `grok whoami exited ${result.code}` };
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
  const streaming = typeof onDelta === "function";
  const args = [
    "-p",
    prompt,
    "-m",
    model,
    "--cwd",
    cwd || process.cwd(),
    "--always-approve",
    "--output-format",
    streaming ? "streaming-json" : "json",
  ];

  if (!streaming) {
    const result = await runCli(args, { cwd, signal, timeoutMs: 15 * 60_000 });
    if (result.timedOut) throw new Error("grok CLI timed out");
    if (result.code !== 0) {
      throw new Error(firstLine(result.stderr || result.stdout) || `grok CLI exited with code ${result.code}`);
    }
    let data;
    try {
      data = JSON.parse(result.stdout);
    } catch {
      throw new Error(`grok CLI returned invalid JSON: ${result.stdout.slice(0, 200)}`);
    }
    return { text: String(data.text ?? ""), usage: data.usage };
  }

  return await new Promise((resolve, reject) => {
    const { cmd, args: fullArgs } = command(args);
    let child;
    try {
      child = spawn(cmd, fullArgs, {
        cwd: cwd || undefined,
        env: process.env,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      reject(error);
      return;
    }
    let buffer = "";
    let text = "";
    let usage;
    let stderr = "";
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
      if (code !== 0 && !text) {
        finish(reject, new Error(firstLine(stderr) || `grok CLI exited with code ${code}`));
        return;
      }
      finish(resolve, { text, usage });
    });
  });
}

function firstLine(value) {
  return String(value ?? "").trim().split("\n").find((line) => line.trim().length > 0)?.trim().slice(0, 500) ?? "";
}

export default { id: ID, label: "Grok", probe, models, run };
