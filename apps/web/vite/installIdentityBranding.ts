// oxlint-disable effecttsgo/node-builtin-import -- Vite plugin hooks run outside the Effect runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { brandText } from "@t3tools/shared/installIdentity";
import type { Plugin } from "vite-plus";

import { installIdentityBrandingTransform } from "../../../scripts/lib/install-identity-branding.ts";

/**
 * Brands source copy, catalogs and index.html after GT's compiler hashes each message, so catalog
 * keys still match. In dev the runtime hashes the renamed text instead, so non-English copy that
 * names the product shows in English there.
 */
export function installIdentityBrandingPlugin(): Plugin {
  let outDir: string | undefined;
  const { transform } = installIdentityBrandingTransform();
  return {
    name: "t3code:install-identity-branding",
    enforce: "post",
    // Tests check upstream's source as written, including the links and names it handles as data.
    apply: (_config, env) => env.mode !== "test",
    configResolved(config) {
      outDir = NodePath.resolve(config.root, config.build.outDir);
    },
    transform,
    transformIndexHtml: {
      order: "post",
      handler: (html) => brandText(html),
    },
    // Public files are copied as they are; the install name lives in the web manifest.
    closeBundle() {
      const manifest = outDir && NodePath.join(outDir, "manifest.webmanifest");
      if (!manifest || !NodeFS.existsSync(manifest)) return;
      NodeFS.writeFileSync(manifest, brandText(NodeFS.readFileSync(manifest, "utf8")));
    },
  };
}
