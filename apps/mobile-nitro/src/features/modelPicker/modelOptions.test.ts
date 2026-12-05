import { ProviderInstanceId, type ServerConfig } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { buildModelOptions } from "./modelOptions.ts";

it("reuses options for the same config and rebuilds them for a pushed one", () => {
  const provider = {
    instanceId: "codex",
    driver: "codex",
    enabled: true,
    installed: true,
    auth: { status: "authenticated" },
    models: [
      { slug: "gpt-6", name: "GPT-6", isCustom: false, capabilities: null },
      { slug: "gpt-5", name: "GPT-5", isCustom: false, capabilities: null },
    ],
  };
  const settings = {
    providerInstances: {},
    projectSettingsOverrides: {},
    providerModelPreferences: { codex: { hiddenModels: ["gpt-5"] } },
  };
  const config = { providers: [provider], settings } as unknown as ServerConfig;
  const instanceId = ProviderInstanceId.make("codex");
  const selection = { instanceId, model: "gpt-6" };

  const options = buildModelOptions(config, selection, null);
  // The selection's option values do not change the list.
  const withEffort = { ...selection, options: [{ id: "effort", value: "high" }] };
  expect(buildModelOptions(config, withEffort, null)).toBe(options);
  // A hidden model is listed while it is the selection.
  expect(
    buildModelOptions(config, { instanceId, model: "gpt-5" }, null).map((option) => option.label),
  ).toEqual(["GPT-6", "GPT-5"]);

  const pushed = {
    providers: [{ ...provider, models: [{ ...provider.models[0], name: "GPT-6.1" }] }],
    settings,
  } as unknown as ServerConfig;
  expect(buildModelOptions(pushed, selection, null).map((option) => option.label)).toEqual([
    "GPT-6.1",
  ]);
});
