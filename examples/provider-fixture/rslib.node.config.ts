import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import { defineConfig } from "@rslib/core";

import { fixtureProducerShares } from "./federation.shared.config.ts";

export default defineConfig({
  source: { entry: {} },
  lib: [
    {
      format: "mf",
      dts: false,
      output: {
        target: "node",
        assetPrefix: "auto",
        distPath: { root: "./dist/federation/node" },
        autoExternal: false,
      },
      tools: { rspack: { externalsType: "commonjs" } },
    },
  ],
  plugins: [
    pluginModuleFederation(
      {
        name: "t3_fixture_node",
        filename: "remoteEntry.js",
        exposes: {
          "./provider": "./src/server.ts",
          "./provider-v2": "./src/server-v2.ts",
        },
        dts: false,
        shared: fixtureProducerShares([
          "@t3tools/contracts",
          "@t3tools/provider-core/server/ProviderHost",
          "@t3tools/provider-core/server/ProviderAdapter",
          "effect/DateTime",
          "effect/Effect",
          "effect/Schema",
          "effect/Stream",
        ]),
      },
      { target: "node" },
    ),
  ],
});
