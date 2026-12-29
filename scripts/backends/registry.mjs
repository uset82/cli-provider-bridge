/**
 * Extra backends registry — any additional headless CLI the user wants to wire
 * (claude, codex, cursor-agent, qwen, kiro-cli, kilo, ...) is declared in
 * `scripts/backends/backends.json` as an array of generic specs:
 *
 * [
 *   { "id": "claude", "label": "Claude Code", "command": "claude",
 *     "args": ["-p", "{prompt}", "--output-format", "json"],
 *     "models": [{ "id": "sonnet" }], "textPath": "result", "usagePath": "usage" }
 * ]
 *
 * Each spec is wrapped by register.mjs's `createGenericAdapter`, and only registered
 * when its probe passes. grok / agy stay built-in and are not affected.
 */
import { existsSync, readFileSync } from "node:fs";
import { createGenericAdapter } from "./generic.mjs";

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
  if (!Array.isArray(specs)) return [];
  const backends = [];
  for (const spec of specs) {
    try {
      backends.push(createGenericAdapter(spec));
    } catch (error) {
      console.error(`[cli-provider-bridge] skipped bad backends.json entry: ${error?.message ?? error}`);
    }
  }
  return backends;
}
