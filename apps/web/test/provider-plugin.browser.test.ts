import { createInstance } from "@module-federation/runtime";
import {
  initializeProviderClients,
  providerClients,
} from "@t3tools/client-runtime/provider-clients";
import { getProviderPluginClients } from "@t3tools/client-runtime/provider-plugins";
import { ProviderDriverKind } from "@t3tools/contracts";
import { providerHostCompatibility } from "@t3tools/plugin-api/sharing";
import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";

import { initializeFederatedProviderClients } from "../src/federation/providerClients";
import { providerClientShares } from "../src/federation/shares";

const FixtureSettings = Schema.Struct({
  endpoint: Schema.String,
  model: Schema.String,
  note: Schema.String,
});

it("loads an independently built unknown provider through the generic browser adapter", async () => {
  // Vitest has no Rsbuild compilation to install the host share scope.
  createInstance({
    name: "t3_web_host",
    remotes: [],
    shared: providerClientShares,
    shareStrategy: "loaded-first",
  });
  const original = providerClients;
  const plugins = getProviderPluginClients();
  const driver = ProviderDriverKind.make("federationFixture");
  expect(original.get(driver)).toBeUndefined();
  try {
    await initializeFederatedProviderClients({
      format: 1,
      plugins: [
        {
          enabled: true,
          release: {
            format: 1,
            pluginId: "t3/reference-provider",
            releaseId: "fixture-v1",
            ...providerHostCompatibility,
            providers: [{ localId: "fixture", driverKind: driver, driverOrder: 100 }],
            artifacts: {
              node: { entry: "http://127.0.0.1:3102/mf-manifest.json", expose: "./provider" },
              web: { entry: "/federation/fixture/mf-manifest.json", expose: "./provider" },
            },
          },
        },
      ],
    });
    const remote = providerClients.get(driver);
    expect(remote?.label).toBe("Federation fixture");
    expect(providerClients.definitions.slice(0, original.definitions.length)).toEqual(
      original.definitions,
    );
    const settings = remote!.settingsSchema as typeof FixtureSettings;
    expect(Schema.decodeUnknownSync(settings)({})).toEqual({
      endpoint: "fixture://reference",
      model: "fixture-model",
      note: "",
    });
    expect(Object.keys(settings.fields)).toEqual(["endpoint", "model", "note"]);
    expect(getProviderPluginClients()).toMatchObject([
      {
        pluginId: "t3/reference-provider",
        releaseId: "fixture-v1",
        driverKinds: ["federationFixture"],
        available: true,
      },
    ]);
  } finally {
    initializeProviderClients(original.definitions, plugins);
  }
});
