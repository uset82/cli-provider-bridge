#!/usr/bin/env node
/**
 * Add cli-bridge provider entries to ZCode's personal provider config
 * (~/.zcode/v2/provider_config.json — honours ZCODE_PERSONAL_PROVIDER_CONFIG_FILE).
 *
 * For every signed-in backend (probe().signedIn) it upserts:
 *   providerId: cli-bridge-grok | cli-bridge-gemini | cli-bridge-<id>
 *   api: { type: "openai-chat-completions", baseUrl: http://127.0.0.1:<port>/<id>/v1 }
 *   access: { type: "api-key", apiKey: "cli-bridge" }   (placeholder; bridge ignores it)
 * plus providerModelRules { providerId, modelId, config: { enabled: true } } and providerOrder.
 *
 * ZCode polls the file (~1 s) and hot-reloads; the write is atomic (temp + rename)
 * and a timestamped .bak is kept. Use --dry-run to preview.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadBackends } from "./bridge.mjs";

const DEFAULT_PORT = 21434;

function parseArgs(argv) {
  const args = {
    dryRun: false,
    port: Number(process.env.CLI_BRIDGE_PORT) || DEFAULT_PORT,
    config: process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE?.trim() || "",
    only: [],
  };
  for (const arg of argv) {
    if (arg === "--dry-run") args.dryRun = true;
    else if (arg.startsWith("--port=")) args.port = Number(arg.slice(7)) || args.port;
    else if (arg.startsWith("--config=")) args.config = arg.slice(9);
    else if (arg.startsWith("--backend=")) args.only.push(...arg.slice(10).split(",").filter(Boolean));
    else if (arg === "-h" || arg === "--help") {
      console.log("Usage: node scripts/register-provider.mjs [--dry-run] [--port=21434] [--config=path] [--backend=grok,agy]");
      process.exit(0);
    }
  }
  if (!args.config) args.config = path.join(os.homedir(), ".zcode", "v2", "provider_config.json");
  return args;
}

const PROVIDER_NAMES = {
  grok: { providerId: "cli-bridge-grok", providerName: "Grok (sign-in bridge)" },
  agy: { providerId: "cli-bridge-gemini", providerName: "Gemini (Antigravity sign-in)" },
};

function providerIdentity(backend) {
  return (
    PROVIDER_NAMES[backend.id] ?? {
      providerId: `cli-bridge-${backend.id}`,
      providerName: `${backend.label ?? backend.id} (sign-in bridge)`,
    }
  );
}

function loadConfigFile(configPath) {
  if (!fs.existsSync(configPath)) {
    return {
      schemaVersion: 1,
      config: {
        providerOrder: [],
        providerConfigRules: { providerRules: [] },
        modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
      },
    };
  }
  const data = JSON.parse(fs.readFileSync(configPath, "utf8"));
  if (!data || typeof data !== "object") throw new Error(`Invalid JSON object in ${configPath}`);
  return data;
}

/** true when the backend should be registered. */
function isAvailable(probeResult) {
  return probeResult?.signedIn === true;
}

function unique(list) {
  return [...new Set(list.filter((v) => typeof v === "string" && v.trim().length > 0))];
}

export function mergeProviderEntries(data, entries, port) {
  data.config ??= {};
  const config = data.config;
  config.providerConfigRules ??= {};
  config.providerConfigRules.providerRules ??= [];
  config.modelConfigRules ??= {};
  config.modelConfigRules.providerModelRules ??= [];
  config.modelConfigRules.manualProviderModelRules ??= [];
  config.providerOrder ??= [];

  for (const { backend, models } of entries) {
    const { providerId, providerName } = providerIdentity(backend);
    const modelIds = unique(models.map((m) => (typeof m === "string" ? m : m?.id)));
    if (modelIds.length === 0) continue;

    const existing = config.providerConfigRules.providerRules.find((rule) => rule.providerId === providerId);
    if (existing) {
      existing.config = existing.config ?? {};
      existing.providerName = existing.providerName || providerName;
      existing.config.group = "standard-personal";
      existing.config.access = { type: "api-key", apiKey: "cli-bridge" };
      existing.config.api = { type: "openai-chat-completions", baseUrl: `http://127.0.0.1:${port}/${backend.id}/v1` };
      const mergedModels = unique([...(existing.config.personalModelIds ?? []), ...modelIds]);
      existing.config.personalModelIds = mergedModels;
      existing.config.modelOrder = mergedModels;
    } else {
      config.providerConfigRules.providerRules.push({
        providerId,
        providerName,
        config: {
          group: "standard-personal",
          access: { type: "api-key", apiKey: "cli-bridge" },
          api: { type: "openai-chat-completions", baseUrl: `http://127.0.0.1:${port}/${backend.id}/v1` },
          personalModelIds: modelIds,
          modelOrder: modelIds,
        },
      });
    }
    if (!config.providerOrder.includes(providerId)) config.providerOrder.push(providerId);

    for (const modelId of modelIds) {
      const rule = config.modelConfigRules.providerModelRules.find(
        (candidate) => candidate.providerId === providerId && candidate.modelId === modelId,
      );
      if (rule) rule.config = { ...(rule.config ?? {}), enabled: true };
      else config.modelConfigRules.providerModelRules.push({ providerId, modelId, config: { enabled: true } });
    }
  }
  return data;
}

function writeAtomic(configPath, data) {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  if (fs.existsSync(configPath)) {
    fs.copyFileSync(configPath, `${configPath}.bak-${Date.now()}`);
  }
  const tmp = `${configPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  try {
    fs.renameSync(tmp, configPath);
  } catch {
    fs.copyFileSync(tmp, configPath);
    fs.rmSync(tmp, { force: true });
  }
}

export async function syncProviders(options = {}) {
  const port = Number(options.port) || Number(process.env.CLI_BRIDGE_PORT) || DEFAULT_PORT;
  const dryRun = options.dryRun === true;
  const only = Array.isArray(options.only) ? options.only : [];
  const configPath = path.resolve(
    options.configPath ||
      process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE?.trim() ||
      path.join(os.homedir(), ".zcode", "v2", "provider_config.json"),
  );
  const allBackends = options.backends ?? (await loadBackends());
  const wanted = only.length ? allBackends.filter((b) => only.includes(b.id)) : allBackends;

  const probed = await Promise.all(
    wanted.map(async (backend) => {
      let probeResult = { signedIn: false };
      try {
        probeResult = (await backend.probe?.()) ?? probeResult;
      } catch {
        probeResult = { signedIn: false };
      }
      if (!isAvailable(probeResult)) {
        return { skipped: { id: backend.id, reason: probeResult?.detail ?? "not signed in" } };
      }
      let models = [];
      try {
        models = (await backend.models?.()) ?? [];
      } catch {
        models = [];
      }
      if (!models || models.length === 0) {
        return { skipped: { id: backend.id, reason: "no models" } };
      }
      return { entry: { backend, models } };
    }),
  );

  const entries = [];
  const skipped = [];
  for (const item of probed) {
    if (item.entry) entries.push(item.entry);
    else if (item.skipped) skipped.push(item.skipped);
  }

  const existed = fs.existsSync(configPath);
  const beforeData = loadConfigFile(configPath);
  const beforeSerialized = existed ? JSON.stringify(beforeData, null, 2) + "\n" : "";
  const data = loadConfigFile(configPath);
  mergeProviderEntries(data, entries, port);
  const afterSerialized = JSON.stringify(data, null, 2) + "\n";
  const changed = entries.length > 0 && afterSerialized !== beforeSerialized;

  if (!dryRun && changed) {
    writeAtomic(configPath, data);
  }

  return {
    configPath,
    port,
    registered: entries.map(({ backend, models }) => ({
      providerId: providerIdentity(backend).providerId,
      backend: backend.id,
      baseUrl: `http://127.0.0.1:${port}/${backend.id}/v1`,
      models: models.map((m) => (typeof m === "string" ? m : m?.id)),
    })),
    skipped,
    dryRun,
    updated: !dryRun && changed,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const summary = await syncProviders({
    port: args.port,
    configPath: args.config,
    only: args.only,
    dryRun: args.dryRun,
  });
  console.log(JSON.stringify(summary, null, 2));
  if (args.dryRun) return;
  if (summary.registered.length === 0) {
    console.error("No signed-in backends with models — nothing to write.");
    process.exitCode = 1;
    return;
  }
  if (summary.updated) {
    console.log(`Updated ${summary.configPath} (ZCode polls it every ~1s; provider appears in model settings).`);
  } else {
    console.log(`No changes needed in ${summary.configPath} (providers already up to date).`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    console.error(error?.message ?? error);
    process.exitCode = 1;
  });
}
