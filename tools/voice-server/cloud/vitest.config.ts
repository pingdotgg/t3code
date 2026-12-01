import * as NodeURL from "node:url";
import { defineConfig } from "vitest/config";

// The plan in packages/client-runtime imports the SDK; resolve it to this package's copy, as
// wrangler.jsonc and tsconfig.json do, so a checkout with only this folder installed tests it.
export default defineConfig({
  resolve: {
    alias: {
      "@gils/analytics/plan": NodeURL.fileURLToPath(
        new URL("./node_modules/@gils/analytics/dist/plan.js", import.meta.url),
      ),
    },
  },
});
