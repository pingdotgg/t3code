import * as NodeURL from "node:url";

import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import { defineConfig } from "@rslib/core";
import {
  featureClientShareKeys,
  featureNodeShareKeys,
  featureShareConfig,
} from "@t3tools/plugin-api/feature-sharing";

export default defineConfig(({ envMode }) => {
  const node = envMode === "node";
  const target = node ? "node" : "web";
  const keys = node ? featureNodeShareKeys : featureClientShareKeys;
  const shared = Object.fromEntries(
    keys.flatMap((key) => {
      const config = { ...featureShareConfig(key), shareKey: key, import: false as const };
      return [
        [key, config],
        [NodeURL.fileURLToPath(import.meta.resolve(key)), config],
      ];
    }),
  );
  return {
    source: { entry: {} },
    tools: { swc: { jsc: { transform: { react: { runtime: "automatic" } } } } },
    lib: [
      {
        format: "mf",
        dts: false,
        output: {
          target,
          assetPrefix: "auto",
          distPath: { root: `./dist/federation/${target}` },
          autoExternal: false,
        },
        ...(node ? { tools: { rspack: { externalsType: "commonjs" } } } : {}),
      },
    ],
    plugins: [
      pluginModuleFederation(
        {
          name: `t3_tracedecay_search_${target}`,
          filename: "remoteEntry.js",
          exposes: node ? { "./feature": "./src/server.ts" } : { "./ui": "./src/client.tsx" },
          dts: false,
          shared,
        },
        node ? { target: "node" } : {},
      ),
    ],
  };
});
