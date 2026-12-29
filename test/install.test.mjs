import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { installCliProviderBridge } from "../scripts/install.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("marketplace manifests are valid and point to GitHub archive source", () => {
  const pluginJson = JSON.parse(fs.readFileSync(path.join(repoRoot, ".zcode-plugin", "plugin.json"), "utf8"));
  for (const rel of [".claude-plugin/marketplace.json", "marketplace.json"]) {
    const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, rel), "utf8"));
    assert.equal(manifest.name, "cli-provider-bridge");
    assert.equal(Array.isArray(manifest.plugins), true);
    assert.equal(manifest.plugins.length, 1);
    const entry = manifest.plugins[0];
    assert.equal(entry.name, pluginJson.name);
    assert.equal(entry.version, pluginJson.version);
    assert.deepEqual(entry.source, {
      source: "github",
      repo: "uset82/cli-provider-bridge",
    });
  }
});

test("installCliProviderBridge installs cache, marketplace, enabled flag, and providers idempotently", async (t) => {
  const zcodeHome = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-install-test-"));
  t.after(() => fs.rmSync(zcodeHome, { recursive: true, force: true }));

  // Seed existing cli/config.json to ensure we preserve user MCP servers & other enabled plugins.
  const cliConfigPath = path.join(zcodeHome, "cli", "config.json");
  fs.mkdirSync(path.dirname(cliConfigPath), { recursive: true });
  fs.writeFileSync(
    cliConfigPath,
    JSON.stringify({
      mcp: { servers: { existing: { command: "node", args: ["x.js"] } } },
      plugins: { enabledPlugins: { "blender@zcode-plugins-official": true } },
    }),
    "utf8",
  );

  const fakeBackends = [
    {
      id: "grok",
      label: "Grok",
      async probe() {
        return { signedIn: true, detail: "user@example.com" };
      },
      async models() {
        return [{ id: "grok-4.7" }];
      },
    },
    {
      id: "agy",
      label: "Antigravity (Gemini)",
      async probe() {
        return { signedIn: false, detail: "not signed in" };
      },
      async models() {
        return [];
      },
    },
  ];

  const res1 = await installCliProviderBridge({
    zcodeHome,
    pluginSourceDir: repoRoot,
    backends: fakeBackends,
    port: 21434,
    skipZcodeCli: true,
  });

  assert.equal(res1.ok, true);
  assert.equal(res1.pluginId, "cli-provider-bridge@cli-provider-bridge");
  assert.equal(fs.existsSync(path.join(res1.installPath, ".zcode-plugin", "plugin.json")), true);
  assert.equal(fs.existsSync(path.join(res1.installPath, "scripts", "bridge.mjs")), true);

  const cliConfig = JSON.parse(fs.readFileSync(cliConfigPath, "utf8"));
  assert.equal(cliConfig.mcp.servers.existing.command, "node");
  assert.equal(cliConfig.plugins.enabledPlugins["blender@zcode-plugins-official"], true);
  assert.equal(cliConfig.plugins.enabledPlugins["cli-provider-bridge@cli-provider-bridge"], true);

  const known = JSON.parse(
    fs.readFileSync(path.join(zcodeHome, "cli", "plugins", "known_marketplaces.json"), "utf8"),
  );
  assert.equal(known.marketplaces.length, 1);
  assert.equal(known.marketplaces[0].id, "cli-provider-bridge");
  assert.deepEqual(known.marketplaces[0].source, { source: "github", repo: "uset82/cli-provider-bridge" });

  const installed = JSON.parse(
    fs.readFileSync(path.join(zcodeHome, "cli", "plugins", "installed_plugins.json"), "utf8"),
  );
  assert.equal(installed.plugins.length, 1);
  assert.equal(installed.plugins[0].id, "cli-provider-bridge@cli-provider-bridge");
  assert.equal(installed.plugins[0].installPath, res1.installPath);

  const providerConfig = JSON.parse(
    fs.readFileSync(path.join(zcodeHome, "v2", "provider_config.json"), "utf8"),
  );
  assert.ok(providerConfig.config.providerOrder.includes("cli-bridge-grok"));

  // Second run must be idempotent (no duplicate marketplace or installed records).
  const res2 = await installCliProviderBridge({
    zcodeHome,
    pluginSourceDir: repoRoot,
    backends: fakeBackends,
    port: 21434,
    skipZcodeCli: true,
  });
  assert.equal(res2.providers.updated, false);
  const installedAfter = JSON.parse(
    fs.readFileSync(path.join(zcodeHome, "cli", "plugins", "installed_plugins.json"), "utf8"),
  );
  assert.equal(installedAfter.plugins.length, 1);
});
