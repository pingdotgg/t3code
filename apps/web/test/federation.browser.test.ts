import { expect, it } from "vite-plus/test";
import { createInstance } from "@module-federation/runtime";
import {
  initializeProviderClients,
  providerClients,
} from "@t3tools/client-runtime/provider-clients";
import { getProviderPluginClients } from "@t3tools/client-runtime/provider-plugins";
import { ProviderDriverKind } from "@t3tools/contracts";
import type { cursorClient } from "@t3tools/provider-cursor/client";
import { grokPluginRelease } from "@t3tools/provider-cursor/federation/release";
import * as Schema from "effect/Schema";

import { initializeFederatedProviderClients } from "../src/federation/providerClients";
import { providerClientShares } from "../src/federation/shares";

it("loads the built browser remote and uses its settings with the host Schema runtime", async () => {
  // Vitest has no Rsbuild compilation to install the host share scope.
  createInstance({
    name: "t3_web_host",
    remotes: [],
    shared: providerClientShares,
    shareStrategy: "loaded-first",
  });
  const original = providerClients;
  const plugins = getProviderPluginClients();
  const grok = ProviderDriverKind.make("cursor");
  initializeProviderClients(
    original.definitions.map((definition) =>
      definition.driverKind === grok
        ? { ...definition, label: "Bundled Grok fixture" }
        : definition,
    ),
  );
  try {
    const release = grokPluginRelease(
      "http://127.0.0.1:3101/mf-manifest.json",
      "/federation/grok/mf-manifest.json",
    );
    await initializeFederatedProviderClients({
      format: 1,
      plugins: [{ enabled: true, release }],
    });
    expect(getProviderPluginClients()).toMatchObject([
      { pluginId: release.pluginId, releaseId: release.releaseId, available: true },
    ]);

    const remote = providerClients.get(grok);
    expect(remote?.label).toBe("Grok Build");
    expect(providerClients.definitions.map(({ driverKind }) => driverKind)).toEqual(
      original.definitions.map(({ driverKind }) => driverKind),
    );
    for (const definition of original.definitions) {
      if (definition.driverKind !== grok) {
        expect(providerClients.get(definition.driverKind)?.label).toBe(definition.label);
      }
    }

    const settings = remote!.settingsSchema as typeof cursorClient.settingsSchema;
    expect(Schema.decodeSync(settings)({})).toEqual({
      enabled: false,
      customModels: [],
    });
    expect(Schema.resolveAnnotations(settings)?.providerSettingsFormSchema?.order).toEqual([]);
  } finally {
    initializeProviderClients(original.definitions, plugins);
  }
});
