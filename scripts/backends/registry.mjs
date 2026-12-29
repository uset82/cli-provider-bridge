/**
 * Extra backends registry — any additional headless CLI the user wants to wire
 * (claude, codex, cursor-agent, qwen, kiro-cli, kilo, ...) is declared in
 * `scripts/backends/backends.json` as an array of generic specs (see generic.mjs):
 *
 * [
 *   { "id": "claude", "label": "Claude Code", "command": "claude",
 *     "args": ["-p", "{prompt}", "--output-format", "json"],
 *     "probeArgs": ["auth", "status"], "probeMatch": "\"loggedIn\"\\s*:\\s*true",
 *     "models": [{ "id": "sonnet" }], "textPath": "result", "usagePath": "usage" }
 * ]
 *
 * Each spec is wrapped by generic.mjs's `createGenericAdapter`, and only registered
 * by register-provider.mjs when its probe passes. grok / agy stay built-in and are
 * never replaced by specs from this file.
 */
import { existsSync, readFileSync } from "node:fs";
import { createGenericAdapter } from "./generic.mjs";

const BUILT_IN_IDS = new Set(["grok", "agy"]);

export function createBackendsFromSpecs(specs, { log = console.error } = {}) {
  if (!Array.isArray(specs)) {
    log("[cli-provider-bridge] backends.json must be an array of specs");
    return [];
  }
  const warn = typeof log === "function" ? log : () => {};
  const backends = [];
  const seen = new Set();
  for (const spec of specs) {
    const id = typeof spec?.id === "string" ? spec.id.trim() : "";
    if (BUILT_IN_IDS.has(id)) {
      warn(`[cli-provider-bridge] skipped backends.json entry "${id}": built-in backend id is reserved`);
      continue;
    }
    if (id && seen.has(id)) {
      warn(`[cli-provider-bridge] skipped duplicate backends.json entry "${id}"`);
      continue;
    }
    try {
      const adapter = createGenericAdapter(spec);
      backends.push(adapter);
      seen.add(adapter.id);
    } catch (error) {
      warn(`[cli-provider-bridge] skipped bad backends.json entry: ${error?.message ?? error}`);
    }
  }
  return backends;
}

export async function createBackends() {
  const file = new URL("./backends.json", import.meta.url);
  if (!existsSync(file)) return [];
  let specs;
  try {
    specs = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    console.error(`[cli-provider-bridge] bad backends.json: ${error?.message ?? error}`);
    return [];
  }
  return createBackendsFromSpecs(specs);
}
