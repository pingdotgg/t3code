import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import { defineConfig } from "@rslib/core";
import { providerClientShareKeys } from "@t3tools/plugin-api/sharing";

import { fixtureProducerShares } from "./federation.shared.config.ts";

export default defineConfig({
  source: { entry: {} },
  lib: [
    {
      format: "mf",
      dts: false,
      output: {
        target: "web",
        assetPrefix: "auto",
        distPath: { root: "./dist/federation/web" },
        autoExternal: false,
      },
    },
  ],
  plugins: [
    pluginModuleFederation({
      name: "t3_fixture_web",
      filename: "remoteEntry.js",
      exposes: { "./provider": "./src/client.ts", "./provider-v2": "./src/client-v2.ts" },
      dts: false,
      shared: fixtureProducerShares(providerClientShareKeys),
    }),
  ],
});
