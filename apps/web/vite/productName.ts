// oxlint-disable effecttsgo/node-builtin-import -- Vite plugin hooks run outside the Effect runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { PRODUCT_NAME } from "@t3tools/shared/productName";
import type { Plugin } from "vite-plus";

// The fork renames the app at build time instead of in every message, so upstream's copy and its
// translation catalogs merge unchanged. Names of T3's own services (T3 Connect, T3 Chat, the T3
// team) stay, since they name what they are.
const UPSTREAM_PRODUCT_NAME = /\bT3 Code\b/g;
const UPSTREAM_PRODUCT_PREFIX =
  /\bT3 (?=(?:threads?|[Ss]erver|home|tool|system|process|operations|desktop|requests)\b)/g;
// The fork's own sample content says T3 Code where it means T3 Code.
const OWN_CONTENT = /\/client-runtime\/src\/moorageSample\w+\.ts(?:\?|$)/;
const SOURCE_MODULE = /\.(?:[cm]?[jt]sx?|json)(?:\?|$)/;

function renameProduct(text: string): string {
  return text
    .replace(UPSTREAM_PRODUCT_NAME, PRODUCT_NAME)
    .replace(UPSTREAM_PRODUCT_PREFIX, `${PRODUCT_NAME} `);
}

export function productNamePlugin(): Plugin {
  return {
    name: "moorage-next:product-name",
    // Tests keep upstream's copy, which their assertions name.
    apply: (_config, { mode }) => mode !== "test",
    // After the GT compiler hashed each message, so translations keep matching their keys.
    enforce: "post",
    transform(code, id) {
      if (id.includes("/node_modules/") || !SOURCE_MODULE.test(id) || OWN_CONTENT.test(id)) return;
      const renamed = renameProduct(code);
      return renamed === code ? undefined : { code: renamed, map: null };
    },
    transformIndexHtml: { order: "post", handler: renameProduct },
    writeBundle(options) {
      if (!options.dir) return;
      const manifestPath = NodePath.join(options.dir, "manifest.webmanifest");
      if (!NodeFS.existsSync(manifestPath)) return;
      NodeFS.writeFileSync(manifestPath, renameProduct(NodeFS.readFileSync(manifestPath, "utf8")));
    },
  };
}
