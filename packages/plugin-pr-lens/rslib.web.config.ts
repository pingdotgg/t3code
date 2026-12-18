import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import { defineConfig } from "@rslib/core";

import { prLensProducerShares } from "./federation.shared.config.ts";
import { pluginThirdPartyLicenses } from "./scripts/third-party-licenses.ts";

export default defineConfig({
  source: { entry: {} },
  tools: { swc: { jsc: { transform: { react: { runtime: "automatic" } } } } },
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
      banner: {
        js: "/*! @t3tools/plugin-pr-lens — third-party notices: THIRD-PARTY-LICENSES.txt (same directory). */",
      },
    },
  ],
  plugins: [
    pluginModuleFederation({
      name: "community_pr_lens_web",
      filename: "remoteEntry.js",
      exposes: { "./ui": "./src/client.tsx" },
      dts: false,
      shared: prLensProducerShares,
    }),
    pluginThirdPartyLicenses(),
  ],
});
