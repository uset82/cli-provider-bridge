/**
 * Antigravity (agy) backend — Gemini models via the signed-in Antigravity CLI.
 *   agy -p <prompt> --output-format json|stream-json
 * Non-stream `json` → { status:"SUCCESS", response, usage:{input_tokens,output_tokens,total_tokens} }
 * Stream `stream-json` → NDJSON events: {event:"init"|"step_update"|"result"}
 *   step_update.text_delta carries text; result.result carries response + usage.
 */
import { spawn } from "node:child_process";

const ID = "agy";

function command(extraArgs) {
  const fake = process.env.CLI_BRIDGE_AGY_FAKE;
  const bin = process.env.CLI_BRIDGE_AGY_BIN || "agy";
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
          error?.code === "ENOENT"
            ? "agy CLI not found on PATH (install Antigravity CLI)"
            : String(error?.message ?? error),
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

function parseModels(stdout) {
  const list = [];
  const seen = new Set();
  for (const line of String(stdout ?? "").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || /^fetching/i.test(trimmed)) continue;
    const tab = trimmed.split("\t");
    const id = tab[0].trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    list.push({ id, ...(tab[1]?.trim() ? { label: tab[1].trim() } : {}) });
  }
  return list;
}

async function probe() {
  try {
    const result = await runCli(["models"], { timeoutMs: 40_000 });
    const out = `${result.stdout}\n${result.stderr}`;
    const parsed = parseModels(result.stdout);
    if (result.code === 0 && parsed.length > 0) return { signedIn: true, detail: `${parsed.length} models` };
    return { signedIn: false, detail: out.split("\n").filter(Boolean).slice(-1)[0] || `agy models exited ${result.code}` };
  } catch (error) {
    return { signedIn: false, detail: String(error?.message ?? error) };
  }
}

async function models() {
  try {
    const result = await runCli(["models"], { timeoutMs: 40_000 });
    if (result.code !== 0) return [];
    return parseModels(result.stdout);
  } catch {
    return [];
  }
}

async function run({ prompt, model, cwd, signal, onDelta }) {
  const streaming = typeof onDelta === "function";
  const args = ["-p", prompt, "--output-format", streaming ? "stream-json" : "json"];

  if (!streaming) {
    const result = await runCli(args, { cwd, signal, timeoutMs: 15 * 60_000 });
    if (result.timedOut) throw new Error("agy CLI timed out");
    if (result.code !== 0) {
      throw new Error(firstLine(result.stderr || result.stdout) || `agy CLI exited with code ${result.code}`);
    }
    let data;
    try {
      data = JSON.parse(result.stdout);
    } catch {
      throw new Error(`agy CLI returned invalid JSON: ${result.stdout.slice(0, 200)}`);
    }
    if (data.status && data.status !== "SUCCESS") {
      throw new Error(`agy CLI status ${data.status}: ${firstLine(data.error ?? data.response ?? result.stderr) || "unknown"}`);
    }
    return { text: String(data.response ?? ""), usage: data.usage };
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
    let streamed = "";
    let resultEvent;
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
      finish(reject, new Error("agy CLI timed out"));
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
      if (event.event === "step_update") {
        const delta = event.step_update?.text_delta;
        if (typeof delta === "string" && delta.length > 0) {
          streamed += delta;
          onDelta(delta);
        }
      } else if (event.event === "result") {
        resultEvent = event.result ?? {};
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
          error?.code === "ENOENT"
            ? "agy CLI not found on PATH (install Antigravity CLI)"
            : String(error?.message ?? error),
        ),
      );
    });
    child.on("close", (code) => {
      if (buffer.trim()) handleLine(buffer);
      if (resultEvent && resultEvent.status && resultEvent.status !== "SUCCESS") {
        finish(reject, new Error(`agy CLI status ${resultEvent.status}: ${firstLine(resultEvent.error ?? resultEvent.response) || "unknown"}`));
        return;
      }
      if (code !== 0 && !streamed && !resultEvent) {
        finish(reject, new Error(firstLine(stderr) || `agy CLI exited with code ${code}`));
        return;
      }
      text = typeof resultEvent?.response === "string" ? resultEvent.response : streamed;
      finish(resolve, { text, usage: resultEvent?.usage });
    });
  });
}

function firstLine(value) {
  return String(value ?? "").trim().split("\n").find((line) => line.trim().length > 0)?.trim().slice(0, 500) ?? "";
}

export default { id: ID, label: "Antigravity (Gemini)", probe, models, run };
