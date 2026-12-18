import { defineConfig, loadEnv, rspack } from "@rsbuild/core";
import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import { pluginReact } from "@rsbuild/plugin-react";
import { pluginTailwindcss } from "@rsbuild/plugin-tailwindcss";
import { tanstackRouter } from "@tanstack/router-plugin/rspack";
import { featureClientShareKeys, featureShareConfig } from "@t3tools/plugin-api/feature-sharing";
import { providerClientShareKeys, providerShareConfig } from "@t3tools/plugin-api/sharing";
import { uiClientShareKeys, uiShareConfig } from "@t3tools/plugin-api/ui-sharing";
import reactDom from "react-dom/package.json" with { type: "json" };

import {
  pluginPdfjsGlobRealPath,
  pluginQueryImports,
  pluginWholeCjkFontsOnly,
} from "./rsbuild/assets";
import { devServerConfig } from "./rsbuild/devServer";
import { pluginHtml } from "./rsbuild/html";
import { pluginProvideHostShares } from "./rsbuild/hostShares";
import { pluginThirdPartyLicenses } from "./rsbuild/licenses";
import { builtDev, publicEnvDefine } from "./rsbuild/publicEnv";
import { pluginReactCompiler } from "./rsbuild/reactCompiler";

const root = import.meta.dirname;

const flag = (name: string) => process.env[name]?.trim().toLowerCase();
const disabled = (value: string | undefined) => value === "0" || value === "false";

const sourcemapEnv = flag("T3CODE_WEB_SOURCEMAP");
const buildSourceMap = disabled(sourcemapEnv)
  ? false
  : ({ js: sourcemapEnv === "hidden" ? "hidden-source-map" : "source-map" } as const);

const hostShared = {
  "react-dom": {
    singleton: true,
    strictVersion: true,
    requiredVersion: reactDom.version,
    version: reactDom.version,
  },
  ...Object.fromEntries(
    featureClientShareKeys.map((key) => {
      const config = featureShareConfig(key);
      return [key, { ...config, version: config.requiredVersion || "0.0.0" }];
    }),
  ),
  ...Object.fromEntries(
    uiClientShareKeys.map((key) => {
      const config = uiShareConfig(key);
      return [key, { ...config, version: config.requiredVersion || "0.0.0" }];
    }),
  ),
  ...Object.fromEntries(
    providerClientShareKeys.map((key) => {
      const config = providerShareConfig(key);
      return [key, { ...config, version: config.requiredVersion || "0.0.0" }];
    }),
  ),
};

export default defineConfig(async ({ command }) => {
  const isBuild = command === "build";
  const gtCompiler = isBuild ? (await import("@generaltranslation/compiler")).rspack() : undefined;
  return {
    root,
    plugins: [
      pluginProvideHostShares(root, Object.keys(hostShared)),
      pluginHtml(),
      pluginQueryImports(),
      pluginWholeCjkFontsOnly(),
      pluginPdfjsGlobRealPath(root),
      pluginReact(),
      pluginReactCompiler(),
      pluginTailwindcss(),
      pluginModuleFederation({
        name: "t3_web_host",
        dts: false,
        manifest: false,
        shareStrategy: "loaded-first",
        experiments: { asyncStartup: true },
        shared: hostShared,
      }),
      ...(builtDev ? [] : [pluginThirdPartyLicenses()]),
    ],
    source: {
      entry: {
        index: "./src/bootstrap.ts",
        "epub-preview": "./src/epubPreviewMain.tsx",
      },
      define: {
        // Vite exposed every VITE_ variable; the app reads a few the map below does not name.
        ...Object.fromEntries(
          Object.entries(loadEnv({ cwd: root, prefixes: ["VITE_"] }).rawPublicVars).map(
            ([key, value]) => [`import.meta.env.${key}`, JSON.stringify(value)],
          ),
        ),
        ...publicEnvDefine(isBuild),
      },
    },
    resolve: {
      dedupe: ["react", "react-dom"],
    },
    html: {
      template: ({ entryName }) => `./${entryName}.html`,
    },
    output: {
      // apps/server marks `assets/<name>-<hash>.<ext>` files immutable, so every emitted file
      // keeps that layout.
      distPath: {
        js: "assets",
        jsAsync: "assets",
        css: "assets",
        cssAsync: "assets",
        svg: "assets",
        font: "assets",
        image: "assets",
        media: "assets",
        wasm: "assets",
        assets: "assets",
      },
      ...(isBuild
        ? {
            filename: {
              js: "[name]-[contenthash:8].js",
              css: "[name]-[contenthash:8].css",
              svg: "[name]-[contenthash:8].svg",
              font: "[name]-[contenthash:8][ext]",
              image: "[name]-[contenthash:8][ext]",
              media: "[name]-[contenthash:8][ext]",
              wasm: "[name]-[contenthash:8].module.wasm",
              assets: "[name]-[contenthash:8][ext]",
            },
            sourceMap: buildSourceMap,
          }
        : {}),
      // The client metrics script profiles an unminified build to keep component names.
      minify: !disabled(flag("T3CODE_WEB_MINIFY")),
      legalComments: "none",
      overrideBrowserslist: [
        "chrome >= 111",
        "edge >= 111",
        "firefox >= 114",
        "safari >= 16.4",
        "ios_saf >= 16.4",
      ],
      // apps/server and the CLI archive smoke test read Vite's manifest path and entry shape.
      manifest: {
        filename: ".vite/manifest.json",
        generate: ({ files, manifestData }) => {
          const assets = Object.fromEntries(
            files
              .map(({ path }) => path.replace(/^\//, ""))
              .filter((path) => path.startsWith("assets/") && !path.endsWith(".map"))
              .map((file) => [file, { file }]),
          );
          const main = files.find(
            ({ chunk, path }) => chunk?.name === "app-main" && path.endsWith(".js"),
          );
          const application = [...(main?.chunk?.groupsIterable ?? [])].find(
            (group) => group.name === "app-main",
          );
          if (main && application) {
            // bootstrap imports main before React mounts, so include the initial HTML scripts
            // and main's required siblings in the startup graph CI checks.
            const file = main.path.replace(/^\//, "");
            const imports = [
              ...new Set(
                [...(manifestData.entries.index?.initial?.js ?? []), ...application.getFiles()].map(
                  (path) => path.replace(/^\//, ""),
                ),
              ),
            ].filter((path) => path !== file && path.endsWith(".js"));
            return { ...assets, "src/main.tsx": { file, imports } };
          }
          return assets;
        },
      },
    },
    // The Effect entry points share many internals. Splitting each subset separately
    // adds a dozen requests before the app can mount.
    splitChunks: {
      cacheGroups: {
        contracts: {
          test: /[\\/]packages[\\/]contracts[\\/]src[\\/]/,
          name: "contracts",
          priority: 20,
        },
        effect: { test: /[\\/]node_modules[\\/]effect[\\/]/, name: "effect", priority: 20 },
      },
    },
    performance: {
      printFileSize: { detail: false },
    },
    tools: {
      rspack: {
        // Node-only branches these packages guard at runtime, and an optional font pack.
        ignoreWarnings: [
          ({ module }) =>
            module instanceof rspack.NormalModule &&
            /[\\/]@(?:zip\.js[\\/]zip\.js|betteroffice[\\/]fonts)[\\/]/.test(module.resource),
        ],
        module: {
          parser: {
            javascript: {
              worker: ["*audioWorklet.addModule()", "..."],
            },
          },
        },
        plugins: [
          tanstackRouter({ target: "react", autoCodeSplitting: true }),
          // Precompute hashes in builds without loading GT's compiler in dev (generaltranslation/gt#3093).
          ...(gtCompiler ? [gtCompiler] : []),
        ],
      },
    },
    ...devServerConfig(root),
  };
});
