import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mergeProviderEntries, syncProviders } from "../scripts/register-provider.mjs";

function emptyData() {
  return {
    schemaVersion: 1,
    config: {
      providerOrder: [],
      providerConfigRules: { providerRules: [] },
      modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
    },
  };
}

test("mergeProviderEntries adds a grok provider with the expected shape", () => {
  const data = emptyData();
  mergeProviderEntries(data, [{ backend: { id: "grok", label: "Grok" }, models: [{ id: "grok-4.7" }, { id: "grok-4.6" }] }], 21434);
  const rule = data.config.providerConfigRules.providerRules[0];
  assert.equal(rule.providerId, "cli-bridge-grok");
  assert.equal(rule.config.group, "standard-personal");
  assert.deepEqual(rule.config.access, { type: "api-key", apiKey: "cli-bridge" });
  assert.deepEqual(rule.config.api, { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:21434/grok/v1" });
  assert.deepEqual(rule.config.personalModelIds, ["grok-4.7", "grok-4.6"]);
  assert.deepEqual(rule.config.modelOrder, ["grok-4.7", "grok-4.6"]);
  assert.deepEqual(data.config.providerOrder, ["cli-bridge-grok"]);
  assert.deepEqual(data.config.modelConfigRules.providerModelRules, [
    { providerId: "cli-bridge-grok", modelId: "grok-4.7", config: { enabled: true } },
    { providerId: "cli-bridge-grok", modelId: "grok-4.6", config: { enabled: true } },
  ]);
  assert.deepEqual(data.config.modelConfigRules.manualProviderModelRules, []);
});

test("mergeProviderEntries maps agy to cli-bridge-gemini and is idempotent", () => {
  const data = emptyData();
  mergeProviderEntries(data, [{ backend: { id: "agy" }, models: [{ id: "gemini-4-neon-high" }] }], 21434);
  const rule = data.config.providerConfigRules.providerRules[0];
  assert.equal(rule.providerId, "cli-bridge-gemini");
  assert.equal(rule.config.api.baseUrl, "http://127.0.0.1:21434/agy/v1");

  mergeProviderEntries(data, [{ backend: { id: "agy" }, models: [{ id: "gemini-4-neon-high" }] }], 21434);
  assert.equal(data.config.providerConfigRules.providerRules.length, 1);
  assert.equal(data.config.modelConfigRules.providerModelRules.length, 1);
  assert.deepEqual(data.config.providerOrder, ["cli-bridge-gemini"]);
});

test("mergeProviderEntries keeps other providers untouched and merges new models", () => {
  const data = emptyData();
  data.config.providerOrder.push("existing");
  data.config.providerConfigRules.providerRules.push({
    providerId: "existing",
    providerName: "Existing",
    config: { group: "standard-personal", access: { type: "api-key", apiKey: "x" }, api: { type: "openai-chat-completions", baseUrl: "https://example.com/v1" }, personalModelIds: ["m1"], modelOrder: ["m1"] },
  });
  mergeProviderEntries(data, [{ backend: { id: "grok" }, models: [{ id: "grok-4.7" }] }], 21434);
  assert.equal(data.config.providerConfigRules.providerRules.length, 2);
  assert.deepEqual(data.config.providerOrder, ["existing", "cli-bridge-grok"]);

  mergeProviderEntries(data, [{ backend: { id: "grok" }, models: [{ id: "grok-4.7" }, { id: "grok-4.6" }] }], 21434);
  const grok = data.config.providerConfigRules.providerRules.find((r) => r.providerId === "cli-bridge-grok");
  assert.deepEqual(grok.config.personalModelIds, ["grok-4.7", "grok-4.6"]);
});

test("mergeProviderEntries gives other CLIs their own provider id", () => {
  const data = emptyData();
  mergeProviderEntries(data, [{ backend: { id: "claude", label: "Claude Code" }, models: [{ id: "sonnet" }] }], 21434);
  const rule = data.config.providerConfigRules.providerRules[0];
  assert.equal(rule.providerId, "cli-bridge-claude");
  assert.match(rule.providerName, /Claude Code/);
});

test("syncProviders writes config once and skips redundant backup when unchanged", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-bridge-reg-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configPath = path.join(dir, "provider_config.json");
  const fakeBackends = [
    {
      id: "agy",
      label: "Antigravity",
      async probe() {
        return { signedIn: true, detail: "1 models" };
      },
      async models() {
        return [{ id: "gemini-4-neon-high" }];
      },
    },
  ];

  const first = await syncProviders({ backends: fakeBackends, port: 21434, configPath });
  assert.equal(first.updated, true);
  assert.equal(first.registered.length, 1);
  assert.equal(fs.existsSync(configPath), true);

  const second = await syncProviders({ backends: fakeBackends, port: 21434, configPath });
  assert.equal(second.updated, false);
  const backups = fs.readdirSync(dir).filter((name) => name.includes(".bak-"));
  assert.equal(backups.length, 0);
});
