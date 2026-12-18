import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import { defineConfig } from "@rslib/core";
import { featureNodeShareKeys } from "@t3tools/plugin-api/feature-sharing";

import { threadContextProducerShares } from "./federation.shared.config.ts";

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
        name: "t3_thread_context_node",
        filename: "remoteEntry.js",
        exposes: {
          "./feature": "./src/server.ts",
          "./feature-v2": "./src/server-v2.ts",
          "./feature-state-v1": "./src/server-state-v1.ts",
        },
        dts: false,
        shared: threadContextProducerShares(featureNodeShareKeys),
      },
      { target: "node" },
    ),
  ],
});
