import { PRODUCT_NAME } from "@t3tools/shared/productName";
import type { Plugin } from "vite-plus";

const ICON_LINK = /(["'])\/(favicon\.ico|apple-touch-icon\.png|icon-192x192\.png)\1/g;

// The dev version's page opens with its own icon (public/dev-version, drawn by
// scripts/moorage-next/icons.ts) and its own name, before the app sets the title from
// src/moorage/devVersion.ts.
export function devVersionPlugin(): Plugin {
  let devVersion = false;
  return {
    name: "moorage-next:dev-version",
    apply: (_config, { mode }) => mode !== "test",
    configResolved(config) {
      devVersion = !config.isProduction || process.env.T3CODE_BUILT_DEV === "1";
    },
    transformIndexHtml: {
      order: "post",
      handler: (html) =>
        devVersion
          ? html
              .replace(ICON_LINK, "$1/dev-version/$2$1")
              .replace(/<title>[^<]*<\/title>/, `<title>${PRODUCT_NAME} Dev</title>`)
          : html,
    },
  };
}
