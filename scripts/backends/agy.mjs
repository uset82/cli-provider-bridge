/**
 * Antigravity (agy) backend — Gemini models via the signed-in Antigravity CLI.
 *   agy -p <prompt> --output-format json|stream-json [--model <model>]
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

function createAbortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const message =
    typeof signal?.reason === "string" && signal.reason.trim().length > 0
      ? signal.reason.trim()
      : "agy CLI request aborted";
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

function formatAuthHint(message) {
  const text = String(message ?? "").trim();
  if (!text) return text;
  if (
    /(?:not\s+(?:logged|signed)\s+in|unauthenticated|unauthorized|login\s+required|authentication\s+required|no\s+credentials)/i.test(
      text,
    ) &&
    !/agy\s+login/i.test(text)
  ) {
    return `${text} (run "agy login")`;
  }
  return text;
}

function tryParseJson(stdout) {
  const trimmed = String(stdout ?? "").trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const lines = trimmed
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].startsWith("{")) continue;
      try {
        return JSON.parse(lines[i]);
      } catch {
        // continue scanning earlier lines
      }
    }
    return null;
  }
}

function runCli(args, { cwd, signal, timeoutMs = 60_000, input } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError(signal));
      return;
    }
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
    let aborted = false;
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      fn(value);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    const onAbort = () => {
      aborted = true;
      child.kill();
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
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
      finish(resolve, { code, stdout, stderr, timedOut, aborted });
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
    if (!id || /\s/.test(id) || seen.has(id)) continue;
    seen.add(id);
    list.push({ id, ...(tab[1]?.trim() ? { label: tab[1].trim() } : {}) });
  }
  return list;
}

async function probe() {
  try {
    const result = await runCli(["models"], { timeoutMs: 40_000 });
    if (result.timedOut) return { signedIn: false, detail: "agy models timed out" };
    const parsed = parseModels(result.stdout);
    if (result.code === 0 && parsed.length > 0) return { signedIn: true, detail: `${parsed.length} models` };
    const detail =
      firstLine(result.stderr) ||
      firstNonFetchingLine(result.stdout) ||
      (result.code === 0
        ? 'Not signed in to Antigravity CLI (run "agy login")'
        : `agy models exited ${result.code}`);
    return { signedIn: false, detail: formatAuthHint(detail) };
  } catch (error) {
    return { signedIn: false, detail: String(error?.message ?? error) };
  }
}

async function models() {
  try {
    const result = await runCli(["models"], { timeoutMs: 40_000 });
    if (result.timedOut || result.code !== 0) return [];
    return parseModels(result.stdout);
  } catch {
    return [];
  }
}

async function run({ prompt, model, cwd, signal, onDelta }) {
  if (signal?.aborted) throw createAbortError(signal);
  const streaming = typeof onDelta === "function";
  // Read the prompt from stdin (`--input-format text`): ZCode sends full conversation
  // history, far beyond the Windows ~32K argv limit, and it may contain null bytes
  // that spawn() rejects in argv.
  const args = ["--input-format", "text", "--output-format", streaming ? "stream-json" : "json"];
  if (typeof model === "string" && model.trim().length > 0) {
    args.push("--model", model.trim());
  }
  const stdinPrompt = String(prompt ?? "").replace(/\0/g, " ");

  if (!streaming) {
    const result = await runCli(args, { cwd, signal, timeoutMs: 15 * 60_000, input: stdinPrompt });
    if (result.aborted || signal?.aborted) throw createAbortError(signal);
    if (result.timedOut) throw new Error("agy CLI timed out");
    const data = tryParseJson(result.stdout);
    if (result.code !== 0) {
      const msg =
        firstLine(data?.error) ||
        firstLine(result.stderr) ||
        firstLine(data?.response) ||
        firstLine(result.stdout) ||
        `agy CLI exited with code ${result.code}`;
      throw new Error(formatAuthHint(msg));
    }
    if (!data || typeof data !== "object") {
      throw new Error(`agy CLI returned invalid JSON: ${result.stdout.slice(0, 200)}`);
    }
    if (data.status && data.status !== "SUCCESS") {
      const msg = firstLine(data.error ?? data.response ?? result.stderr) || "unknown";
      throw new Error(formatAuthHint(`agy CLI status ${data.status}: ${msg}`));
    }
    return { text: String(data.response ?? ""), usage: data.usage };
  }

  return await new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError(signal));
      return;
    }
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
    let streamed = "";
    let lastUsage;
    let resultEvent;
    let rawStdout = "";
    let stderr = "";
    let timedOut = false;
    let aborted = false;
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      fn(value);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
      finish(reject, new Error("agy CLI timed out"));
    }, 15 * 60_000);
    const onAbort = () => {
      aborted = true;
      child.kill();
    };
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
        rawStdout += `${line}\n`;
        return;
      }
      if (event.event === "step_update") {
        const update = event.step_update;
        if (update?.usage) lastUsage = update.usage;
        const stepType = update?.step_type;
        if (!stepType || stepType === "agent_response") {
          const delta = update?.text_delta;
          if (typeof delta === "string" && delta.length > 0) {
            streamed += delta;
            onDelta(delta);
          }
        }
      } else if (event.event === "result") {
        resultEvent = event.result ?? {};
      } else if (event.status && !event.event) {
        // Fallback if CLI emits a single JSON result object instead of stream-json events.
        resultEvent = event;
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
      if (aborted || signal?.aborted) {
        finish(reject, createAbortError(signal));
        return;
      }
      if (timedOut) {
        finish(reject, new Error("agy CLI timed out"));
        return;
      }
      if (resultEvent && resultEvent.status && resultEvent.status !== "SUCCESS") {
        const msg = firstLine(resultEvent.error ?? resultEvent.response ?? stderr) || "unknown";
        finish(reject, new Error(formatAuthHint(`agy CLI status ${resultEvent.status}: ${msg}`)));
        return;
      }
      if (code !== 0 && !resultEvent) {
        const msg = firstLine(stderr || rawStdout) || `agy CLI exited with code ${code}`;
        finish(reject, new Error(formatAuthHint(msg)));
        return;
      }
      const text =
        typeof resultEvent?.response === "string" && (resultEvent.response.length > 0 || !streamed)
          ? resultEvent.response
          : streamed;
      finish(resolve, { text, usage: resultEvent?.usage ?? lastUsage });
    });
  });
}

function firstLine(value) {
  return String(value ?? "").trim().split("\n").find((line) => line.trim().length > 0)?.trim().slice(0, 500) ?? "";
}

function firstNonFetchingLine(value) {
  return (
    String(value ?? "")
      .trim()
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.length > 0 && !/^fetching/i.test(line))
      ?.slice(0, 500) ?? ""
  );
}

export default { id: ID, label: "Antigravity (Gemini)", probe, models, run };
