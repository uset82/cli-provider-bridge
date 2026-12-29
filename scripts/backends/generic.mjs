/**
 * Generic headless-CLI adapter driven by a JSON spec (see registry.mjs / backends.json).
 *
 * Spec fields:
 *   id, label, command              — backend id, human label, CLI executable on PATH
 *   args                            — array of argv tokens; {prompt}, {model}, {cwd} are expanded
 *   probeArgs                       — argv for the sign-in probe (default ["--version"])
 *   probeMatch, probeReject         — optional case-insensitive regex on probe output
 *   models                          — static models: ["id"] or [{ id, label? }]
 *   output                          — "json" (default) | "text" | "ndjson"
 *   textPath, usagePath             — dot paths for JSON output (defaults "result", "usage").
 *                                     A JSON array picks the last item that has textPath.
 *   textEvents, usageEvent,         — for ndjson: { where: { "dot.path": value }, path }
 *   errorEvents, join                 event matchers, joined with `join`
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const PROBE_TIMEOUT_MS = 20_000;
const RUN_TIMEOUT_MS = 15 * 60_000;
const OUTPUT_MODES = new Set(["json", "text", "ndjson"]);

function deepGet(value, dotPath) {
  if (!dotPath) return undefined;
  let current = value;
  for (const key of String(dotPath).split(".")) {
    if (current == null) return undefined;
    current = current[key];
  }
  return current;
}

function matchesWhere(event, where) {
  if (!where || typeof where !== "object") return true;
  return Object.entries(where).every(([key, expected]) => deepGet(event, key) === expected);
}

function createAbortError(signal, fallback) {
  if (signal?.reason instanceof Error) return signal.reason;
  const message = typeof signal?.reason === "string" && signal.reason.trim() ? signal.reason.trim() : fallback;
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

function isFile(file) {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function pathDirs(env = process.env) {
  const raw = env.PATH ?? env.Path ?? env.path ?? "";
  return String(raw).split(path.delimiter).filter(Boolean);
}

/** npm .cmd shims launch a node script in their own folder; run that script directly. */
function npmShimTarget(file) {
  try {
    const text = readFileSync(file, "utf8");
    const match = /"?%(?:~)?dp0%[\\/]([^"\r\n]+?\.(?:js|mjs|cjs))"?/i.exec(text);
    if (!match) return null;
    const target = path.resolve(path.dirname(file), match[1]);
    return isFile(target) ? target : null;
  } catch {
    return null;
  }
}

/** On Windows, .cmd/.ps1 shims on PATH need resolving before spawn() can run them. */
function resolveExecutable(command) {
  if (process.platform !== "win32") return { file: command, prefixArgs: [], viaCmd: false };
  const exts = path.extname(command)
    ? [""]
    : String(process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  const hasDir = /[\\/]/.test(command);
  const dirs = hasDir ? [path.dirname(command)] : pathDirs();
  const base = hasDir ? path.basename(command) : command;
  let found = null;
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, base + ext);
      if (isFile(candidate)) {
        found = candidate;
        break;
      }
    }
    if (found) break;
  }
  if (!found) return { file: command, prefixArgs: [], viaCmd: false };
  const ext = path.extname(found).toLowerCase();
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
    return { file: process.execPath, prefixArgs: [found], viaCmd: false };
  }
  if (ext === ".cmd" || ext === ".bat") {
    const target = npmShimTarget(found);
    if (target) return { file: process.execPath, prefixArgs: [target], viaCmd: false };
    return { file: found, prefixArgs: [], viaCmd: true };
  }
  return { file: found, prefixArgs: [], viaCmd: false };
}

function quoteCmdArg(value) {
  return `"${String(value).replaceAll('"', '\\"')}"`;
}

function spawnSpec(resolved, args) {
  if (!resolved.viaCmd) return { cmd: resolved.file, args: [...resolved.prefixArgs, ...args], options: {} };
  const line = `""${resolved.file}"${args.length ? ` ${args.map(quoteCmdArg).join(" ")}` : ""}"`;
  return {
    cmd: process.env.ComSpec || "cmd.exe",
    args: ["/d", "/s", "/c", line],
    options: { windowsVerbatimArguments: true },
  };
}

function runCommand(command, args, { cwd, signal, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError(signal, `${command} CLI aborted`));
      return;
    }
    const spec = spawnSpec(resolveExecutable(command), args);
    let child;
    try {
      child = spawn(spec.cmd, spec.args, {
        cwd: cwd || undefined,
        env: process.env,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        ...spec.options,
      });
    } catch (error) {
      reject(
        new Error(
          error?.code === "ENOENT" ? `${command} CLI not found on PATH` : String(error?.message ?? error),
        ),
      );
      return;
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
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (error) => {
      finish(
        reject,
        new Error(
          error?.code === "ENOENT" ? `${command} CLI not found on PATH` : String(error?.message ?? error),
        ),
      );
    });
    child.on("close", (code) => finish(resolve, { code, stdout, stderr, timedOut, aborted }));
  });
}

function firstUsefulLine(value) {
  return (
    String(value ?? "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0)
      ?.slice(0, 500) ?? ""
  );
}

function lastUsefulLine(value) {
  return (
    String(value ?? "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .at(-1)
      ?.slice(0, 500) ?? ""
  );
}

function jsonError(data, textPath) {
  if (!data || typeof data !== "object") return "";
  if (data.is_error !== true && data.type !== "error") return "";
  const err = data.error;
  const message =
    (typeof err === "string" && err) ||
    (err && typeof err === "object" && (err.message ?? deepGet(err, "message"))) ||
    deepGet(data, "result") ||
    deepGet(data, textPath) ||
    data.message ||
    "CLI returned an error";
  return String(message).slice(0, 500);
}

function compileRegex(pattern, field) {
  if (pattern === undefined || pattern === null || pattern === "") return null;
  try {
    return new RegExp(String(pattern), "i");
  } catch (error) {
    throw new Error(`invalid ${field} regex: ${error?.message ?? error}`);
  }
}

export function createGenericAdapter(spec) {
  const {
    id: rawId,
    label,
    command: rawCommand,
    args = [],
    models = [],
    probeArgs = ["--version"],
    textPath = "result",
    usagePath = "usage",
    output = "json",
    textEvents,
    usageEvent,
    errorEvents,
    join = "",
  } = spec ?? {};
  const id = typeof rawId === "string" ? rawId.trim() : rawId;
  const command = typeof rawCommand === "string" ? rawCommand.trim() : rawCommand;
  if (!id || !command) throw new Error("createGenericAdapter needs id and command");
  if (!Array.isArray(args)) throw new Error(`${id}: args must be an array`);
  if (!Array.isArray(probeArgs)) throw new Error(`${id}: probeArgs must be an array`);
  if (!OUTPUT_MODES.has(output)) throw new Error(`${id}: unknown output mode "${output}"`);
  if (textEvents !== undefined && !Array.isArray(textEvents)) throw new Error(`${id}: textEvents must be an array`);
  if (errorEvents !== undefined && !Array.isArray(errorEvents)) throw new Error(`${id}: errorEvents must be an array`);
  if (usageEvent !== undefined && (usageEvent === null || typeof usageEvent !== "object")) {
    throw new Error(`${id}: usageEvent must be an object`);
  }
  const probeMatchRe = compileRegex(spec?.probeMatch, "probeMatch");
  const probeRejectRe = compileRegex(spec?.probeReject, "probeReject");

  const expand = (prompt, model, cwd) => {
    const expanded = [];
    for (const token of args) {
      const raw = String(token);
      if ((raw === "{model}" && !model) || (raw === "{cwd}" && !cwd)) {
        const previous = expanded.at(-1);
        if (previous && previous.startsWith("-") && !previous.includes("=")) expanded.pop();
        continue;
      }
      expanded.push(
        raw
          .replaceAll("{prompt}", prompt ?? "")
          .replaceAll("{model}", model ?? "")
          .replaceAll("{cwd}", cwd ?? ""),
      );
    }
    return expanded;
  };

  function parseJsonOutput(stdout) {
    const trimmed = String(stdout ?? "").trim();
    if (!trimmed) throw new Error(`${command} returned no output`);
    let data;
    try {
      data = JSON.parse(trimmed);
    } catch {
      throw new Error(`${command} returned invalid JSON: ${trimmed.slice(0, 200)}`);
    }
    let selected = data;
    if (Array.isArray(data)) {
      selected = [...data].reverse().find((item) => item && typeof item === "object" && deepGet(item, textPath) !== undefined);
      if (!selected) throw new Error(`${command} JSON output had no "${textPath}" field: ${trimmed.slice(0, 200)}`);
    }
    const error = jsonError(selected, textPath);
    const text = String(deepGet(selected, textPath) ?? "");
    const usage = deepGet(selected, usagePath);
    return { text, usage, error };
  }

  function parseNdjsonOutput(stdout) {
    const events = [];
    for (const line of String(stdout ?? "").split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        events.push(JSON.parse(trimmed));
      } catch {
        // ignore non-JSON log lines on stdout
      }
    }
    if (events.length === 0) throw new Error(`${command} returned no JSON events: ${String(stdout ?? "").slice(0, 200)}`);
    let error = "";
    for (const matcher of errorEvents ?? []) {
      const hit = events.find((event) => matchesWhere(event, matcher?.where));
      if (!hit) continue;
      const value = deepGet(hit, matcher?.path ?? "text") ?? deepGet(hit, "error") ?? deepGet(hit, "text");
      const message = typeof value === "string" ? value : value?.message;
      if (message) {
        error = String(message).slice(0, 500);
        break;
      }
    }
    let text = "";
    if (Array.isArray(textEvents)) {
      for (const matcher of textEvents) {
        const parts = [];
        for (const event of events) {
          if (!matchesWhere(event, matcher?.where)) continue;
          const value = deepGet(event, matcher?.path ?? "text");
          if (typeof value === "string" && value.length > 0) parts.push(value);
        }
        if (parts.length > 0) {
          text = parts.join(join);
          break;
        }
      }
    } else {
      const parts = [];
      for (const event of events) {
        const value = deepGet(event, textPath);
        if (typeof value === "string" && value.length > 0) parts.push(value);
      }
      text = parts.join(join);
    }
    let usage;
    if (usageEvent) {
      for (const event of events) {
        if (!matchesWhere(event, usageEvent.where)) continue;
        const value = deepGet(event, usageEvent.path ?? "usage");
        if (value && typeof value === "object") usage = value;
      }
    }
    return { text, usage, error };
  }

  function parseOutput(stdout) {
    if (output === "text") return { text: String(stdout ?? "").replace(/\s+$/, ""), usage: undefined, error: "" };
    if (output === "ndjson") return parseNdjsonOutput(stdout);
    return parseJsonOutput(stdout);
  }

  return {
    id,
    label: label ?? id,
    async probe() {
      try {
        const result = await runCommand(command, probeArgs, { timeoutMs: PROBE_TIMEOUT_MS });
        const out = `${result.stdout}\n${result.stderr}`.trim();
        const lines = out
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean);
        const matchedLine = probeMatchRe ? lines.find((line) => probeMatchRe.test(line)) : "";
        const detail = (matchedLine || lastUsefulLine(out)).replace(/,$/, "").slice(0, 500);
        if (result.timedOut) return { signedIn: false, detail: `${command} probe timed out` };
        if (result.code !== 0) return { signedIn: false, detail: detail || `${command} exited ${result.code}` };
        if (probeRejectRe?.test(out)) return { signedIn: false, detail: detail || `${command} is not signed in` };
        if (probeMatchRe && !probeMatchRe.test(out)) {
          return { signedIn: false, detail: detail || `${command} is not signed in` };
        }
        return { signedIn: true, detail };
      } catch (error) {
        return { signedIn: false, detail: String(error?.message ?? error) };
      }
    },
    async models() {
      return (Array.isArray(models) ? models : []).map((m) => (typeof m === "string" ? { id: m } : m)).filter((m) => m?.id);
    },
    async run({ prompt, model, cwd, signal, onDelta }) {
      if (signal?.aborted) throw createAbortError(signal, `${command} CLI aborted`);
      const result = await runCommand(command, expand(prompt, model, cwd), { cwd, signal, timeoutMs: RUN_TIMEOUT_MS });
      if (result.aborted || signal?.aborted) throw createAbortError(signal, `${command} CLI aborted`);
      if (result.timedOut) throw new Error(`${command} CLI timed out`);
      let parsed;
      try {
        parsed = parseOutput(result.stdout);
      } catch (error) {
        if (result.code !== 0) {
          throw new Error(firstUsefulLine(result.stderr) || firstUsefulLine(result.stdout) || `${command} exited with code ${result.code}`);
        }
        throw error;
      }
      if (parsed.error) throw new Error(parsed.error);
      if (result.code !== 0) {
        throw new Error(
          firstUsefulLine(result.stderr) || firstUsefulLine(result.stdout) || `${command} exited with code ${result.code}`,
        );
      }
      const text = parsed.text;
      if (typeof onDelta === "function" && text) onDelta(text);
      return { text, usage: parsed.usage };
    },
  };
}
