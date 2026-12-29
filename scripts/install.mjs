#!/usr/bin/env node
/**
 * One-command installer for cli-provider-bridge:
 *   npx -y github:uset82/cli-provider-bridge
 *
 * What it does:
 *   1. Installs the plugin into ZCode's user plugin storage (~/.zcode/cli/plugins/...)
 *      and records the GitHub marketplace source (uset82/cli-provider-bridge) so future
 *      1-click updates work directly inside ZCode's Plugin Marketplace UI.
 *      (If the `zcode` CLI is on PATH, it also attempts `zcode plugins marketplace add` /
 *      `install` / `enable` first and ensures local cache/config parity.)
 *   2. Enables `cli-provider-bridge@cli-provider-bridge` in ~/.zcode/cli/config.json.
 *   3. Probes signed-in CLIs (`grok`, `agy`, ...) and registers their models in
 *      ~/.zcode/v2/provider_config.json (hot-reloaded by ZCode within ~1 s).
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadBackends } from "./bridge.mjs";
import { syncProviders } from "./register-provider.mjs";

const REPO_SLUG = "uset82/cli-provider-bridge";
const REPO_URL = `https://github.com/${REPO_SLUG}`;
const MARKETPLACE_ID = "cli-provider-bridge";
const PLUGIN_NAME = "cli-provider-bridge";
const PLUGIN_ID = `${PLUGIN_NAME}@${MARKETPLACE_ID}`;
const DEFAULT_PORT = 21434;

const COPY_ENTRIES = [
  ".claude-plugin",
  ".zcode-plugin",
  ".mcp.json",
  "marketplace.json",
  "package.json",
  "README.md",
  "scripts",
];

function parseArgs(argv) {
  const args = {
    dryRun: false,
    json: false,
    port: Number(process.env.CLI_BRIDGE_PORT) || DEFAULT_PORT,
    zcodeHome: process.env.ZCODE_HOME?.trim() || path.join(os.homedir(), ".zcode"),
    skipZcodeCli: false,
  };
  for (const arg of argv) {
    if (arg === "--dry-run") args.dryRun = true;
    else if (arg === "--json") args.json = true;
    else if (arg === "--no-zcode-cli") args.skipZcodeCli = true;
    else if (arg.startsWith("--port=")) args.port = Number(arg.slice(7)) || args.port;
    else if (arg.startsWith("--zcode-home=")) args.zcodeHome = arg.slice(13) || args.zcodeHome;
    else if (arg === "-h" || arg === "--help") {
      console.log(
        "Usage: npx -y github:uset82/cli-provider-bridge [--dry-run] [--json] [--port=21434] [--zcode-home=~/.zcode]",
      );
      process.exit(0);
    }
  }
  return args;
}

function readJsonOr(filePath, fallback) {
  if (!fs.existsSync(filePath)) return structuredClone(fallback);
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : structuredClone(fallback);
  } catch {
    return structuredClone(fallback);
  }
}

function writeJsonAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", "utf8");
  try {
    fs.renameSync(tmp, filePath);
  } catch {
    fs.copyFileSync(tmp, filePath);
    fs.rmSync(tmp, { force: true });
  }
}

function tryZcodeCliInstall() {
  const bin = process.platform === "win32" ? "zcode.cmd" : "zcode";
  const steps = [
    ["plugins", "marketplace", "add", REPO_URL],
    ["plugins", "install", PLUGIN_ID],
    ["plugins", "enable", PLUGIN_ID],
  ];
  for (const cmdArgs of steps) {
    const res = spawnSync(bin, cmdArgs, {
      encoding: "utf8",
      windowsHide: true,
      timeout: 60_000,
      shell: process.platform === "win32",
    });
    if (res.error || res.status !== 0) {
      return { usedCli: false };
    }
  }
  return { usedCli: true };
}

function copyPluginTree(sourceRoot, targetDir) {
  const parent = path.dirname(targetDir);
  fs.mkdirSync(parent, { recursive: true });
  const stageDir = path.join(parent, `.stage-${process.pid}-${Date.now()}`);
  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(stageDir, { recursive: true });

  for (const rel of COPY_ENTRIES) {
    const src = path.join(sourceRoot, rel);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(stageDir, rel);
    fs.cpSync(src, dst, { recursive: true, force: true });
  }

  fs.rmSync(targetDir, { recursive: true, force: true });
  try {
    fs.renameSync(stageDir, targetDir);
  } catch {
    fs.cpSync(stageDir, targetDir, { recursive: true, force: true });
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

export async function installCliProviderBridge(options = {}) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const pluginSourceDir = path.resolve(options.pluginSourceDir || path.resolve(here, ".."));
  const zcodeHome = path.resolve(
    options.zcodeHome || process.env.ZCODE_HOME?.trim() || path.join(os.homedir(), ".zcode"),
  );
  const port = Number(options.port) || Number(process.env.CLI_BRIDGE_PORT) || DEFAULT_PORT;
  const dryRun = options.dryRun === true;
  const defaultHome = path.resolve(path.join(os.homedir(), ".zcode"));
  const allowCli = !dryRun && options.skipZcodeCli !== true && zcodeHome === defaultHome;

  const pluginJsonPath = path.join(pluginSourceDir, ".zcode-plugin", "plugin.json");
  const pluginManifest = JSON.parse(fs.readFileSync(pluginJsonPath, "utf8"));
  const version = String(pluginManifest.version || "0.1.0");
  const marketplaceManifestPath = fs.existsSync(path.join(pluginSourceDir, ".claude-plugin", "marketplace.json"))
    ? path.join(pluginSourceDir, ".claude-plugin", "marketplace.json")
    : path.join(pluginSourceDir, "marketplace.json");
  const marketplaceManifest = JSON.parse(fs.readFileSync(marketplaceManifestPath, "utf8"));

  const pluginsRoot = path.join(zcodeHome, "cli", "plugins");
  const installPath = path.join(pluginsRoot, "cache", MARKETPLACE_ID, PLUGIN_NAME, version);
  const cachedMarketplacePath = path.join(pluginsRoot, "marketplaces", MARKETPLACE_ID, "marketplace.json");
  const knownMarketplacesPath = path.join(pluginsRoot, "known_marketplaces.json");
  const installedPluginsPath = path.join(pluginsRoot, "installed_plugins.json");
  const cliConfigPath = path.join(zcodeHome, "cli", "config.json");
  const providerConfigPath = path.join(zcodeHome, "v2", "provider_config.json");

  let usedZcodeCli = false;
  if (allowCli) {
    usedZcodeCli = tryZcodeCliInstall().usedCli;
  }

  if (!dryRun) {
    if (!fs.existsSync(path.join(installPath, ".zcode-plugin", "plugin.json")) || !usedZcodeCli) {
      copyPluginTree(pluginSourceDir, installPath);
    }
    writeJsonAtomic(cachedMarketplacePath, marketplaceManifest);

    const now = new Date().toISOString();
    const known = readJsonOr(knownMarketplacesPath, { version: 1, marketplaces: [] });
    known.version = 1;
    known.marketplaces = Array.isArray(known.marketplaces) ? known.marketplaces : [];
    const mpRecord = {
      id: MARKETPLACE_ID,
      source: { source: "github", repo: REPO_SLUG },
      name: MARKETPLACE_ID,
      description: marketplaceManifest.description || pluginManifest.description,
      addedAt: now,
      lastUpdated: now,
      pluginCount: Array.isArray(marketplaceManifest.plugins) ? marketplaceManifest.plugins.length : 1,
    };
    const mpIdx = known.marketplaces.findIndex((m) => m && m.id === MARKETPLACE_ID);
    if (mpIdx >= 0) {
      known.marketplaces[mpIdx] = {
        ...known.marketplaces[mpIdx],
        ...mpRecord,
        addedAt: known.marketplaces[mpIdx].addedAt || now,
      };
    } else {
      known.marketplaces.push(mpRecord);
    }
    writeJsonAtomic(knownMarketplacesPath, known);

    const installed = readJsonOr(installedPluginsPath, { version: 1, plugins: [] });
    installed.version = 1;
    installed.plugins = Array.isArray(installed.plugins) ? installed.plugins : [];
    const pluginRecord = {
      id: PLUGIN_ID,
      name: PLUGIN_NAME,
      marketplace: MARKETPLACE_ID,
      version,
      installPath,
      installedAt: now,
      updatedAt: now,
      scope: "user",
      source: { source: "github", repo: REPO_SLUG },
      cacheTransactionId: randomUUID(),
    };
    const plIdx = installed.plugins.findIndex((p) => p && p.id === PLUGIN_ID);
    if (plIdx >= 0) {
      installed.plugins[plIdx] = {
        ...installed.plugins[plIdx],
        ...pluginRecord,
        installedAt: installed.plugins[plIdx].installedAt || now,
      };
    } else {
      installed.plugins.push(pluginRecord);
    }
    writeJsonAtomic(installedPluginsPath, installed);

    const cliConfig = readJsonOr(cliConfigPath, {});
    cliConfig.plugins = cliConfig.plugins && typeof cliConfig.plugins === "object" ? cliConfig.plugins : {};
    cliConfig.plugins.enabledPlugins =
      cliConfig.plugins.enabledPlugins && typeof cliConfig.plugins.enabledPlugins === "object"
        ? cliConfig.plugins.enabledPlugins
        : {};
    cliConfig.plugins.enabledPlugins[PLUGIN_ID] = true;
    writeJsonAtomic(cliConfigPath, cliConfig);
  }

  const backends = options.backends ?? (await loadBackends());
  const providerSync = await syncProviders({
    backends,
    port,
    configPath: providerConfigPath,
    dryRun,
  });

  return {
    ok: true,
    pluginId: PLUGIN_ID,
    version,
    installPath,
    cliConfigPath,
    usedZcodeCli,
    dryRun,
    providers: providerSync,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const result = await installCliProviderBridge({
    zcodeHome: args.zcodeHome,
    port: args.port,
    dryRun: args.dryRun,
    skipZcodeCli: args.skipZcodeCli,
  });

  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  console.log(`Installed and enabled ${result.pluginId} (v${result.version})${result.dryRun ? " [dry-run]" : ""}`);
  console.log(`  Plugin cache: ${result.installPath}`);
  console.log(`  ZCode config: ${result.cliConfigPath}`);
  if (result.providers.registered.length > 0) {
    for (const r of result.providers.registered) {
      console.log(`  Registered ${r.providerId}: ${r.models.length} models (${r.baseUrl})`);
    }
    console.log("  Models are live in ZCode's model selector (hot-reloaded within ~1s).");
  } else {
    console.log(
      "  No signed-in CLIs detected yet — open ZCode -> Side-pane (+) -> Plugins -> Connect AI accounts to sign in.",
    );
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    console.error(`[cli-provider-bridge] install failed: ${error?.message ?? error}`);
    process.exitCode = 1;
  });
}
