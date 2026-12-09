// @effect-diagnostics nodeBuiltinImport:off -- Build configs run before any Effect runtime.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { defineConfig, type Plugin } from "vite-plus";

import serverPackage from "../server/package.json" with { type: "json" };

const ICONS = {
  "16": "t3-black-web-favicon-16x16.png",
  "32": "t3-black-web-favicon-32x32.png",
  "128": "t3-black-web-icon-192x192.png",
} as const;

// Chrome wants a dotted numeric version; the extension ships with the app, so it carries its version.
const extensionVersion = serverPackage.version.split(/[-+]/)[0] ?? serverPackage.version;

const extensionFiles = (): Plugin => ({
  name: "t3code:chrome-extension-files",
  enforce: "post",
  generateBundle: {
    order: "post",
    handler(_options, bundle) {
      for (const [size, file] of Object.entries(ICONS)) {
        this.emitFile({
          type: "asset",
          fileName: `icons/${size}.png`,
          source: NodeFS.readFileSync(
            NodePath.join(import.meta.dirname, "../../assets/prod", file),
          ),
        });
      }
      const template = NodeFS.readFileSync(
        NodePath.join(import.meta.dirname, "manifest.json"),
        "utf8",
      );
      // The build id changes with any shipped byte, so a running copy knows T3 Code updated it.
      const hash = NodeCrypto.createHash("sha256").update(template).update(extensionVersion);
      for (const name of Object.keys(bundle).toSorted()) {
        const output = bundle[name];
        if (output === undefined) continue;
        hash
          .update(name)
          .update("\0")
          .update(output.type === "chunk" ? output.code : output.source)
          .update("\0");
      }
      const manifest = JSON.parse(template) as Record<string, unknown>;
      this.emitFile({
        type: "asset",
        fileName: "manifest.json",
        source: `${JSON.stringify(
          {
            ...manifest,
            version: extensionVersion,
            version_name: `${extensionVersion}+${hash.digest("hex").slice(0, 12)}`,
          },
          null,
          2,
        )}\n`,
      });
    },
  },
});

export default defineConfig({
  base: "./",
  publicDir: false,
  plugins: [extensionFiles()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "chrome120",
    modulePreload: false,
    rollupOptions: {
      input: {
        background: NodePath.join(import.meta.dirname, "src/background.ts"),
        popup: NodePath.join(import.meta.dirname, "popup.html"),
      },
      output: {
        entryFileNames: "[name].js",
        chunkFileNames: "chunks/[name].js",
        assetFileNames: "assets/[name][extname]",
      },
    },
  },
});
