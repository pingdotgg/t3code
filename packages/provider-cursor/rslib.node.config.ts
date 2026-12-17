import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import { defineConfig } from "@rslib/core";

import { grokProducerShares } from "./federation.shared.config.ts";
import { providerNodeShareKeys } from "@t3tools/plugin-api/sharing";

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
      // Rslib's MF format otherwise looks up Node built-ins as globals.
      tools: { rspack: { externalsType: "commonjs" } },
    },
  ],
  plugins: [
    pluginModuleFederation(
      {
        name: "t3_grok_node",
        filename: "remoteEntry.js",
        exposes: { "./plugin": "./src/federation/server.ts" },
        dts: false,
        shared: grokProducerShares(
          providerNodeShareKeys.filter(
            (key) =>
              key !== "@t3tools/provider-acp/server/AcpSessionRuntime" &&
              key !== "effect-acp/client" &&
              key !== "effect-acp/protocol",
          ),
        ),
      },
      { target: "node" },
    ),
  ],
});
