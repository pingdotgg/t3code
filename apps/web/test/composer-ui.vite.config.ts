import * as NodeURL from "node:url";
import { defineConfig } from "vite-plus";
import { playwright } from "vite-plus/test/browser-playwright";
import "vite-plus/test/config";

import webConfig from "../vite.config.ts";

// Opt-in: these checks consume independently built and staged UI artifacts.
export default defineConfig(() => {
  const host = webConfig;
  return {
    ...host,
    plugins: [
      ...(host.plugins ?? []),
      {
        name: "t3code:composer-test-environment",
        enforce: "pre",
        resolveId(source, importer) {
          if (
            source === "./driver.ts" &&
            importer?.endsWith("/client-runtime/src/connection/layer.ts")
          ) {
            return NodeURL.fileURLToPath(new URL("./composer-ui.driver.ts", import.meta.url));
          }
        },
      },
    ],
    root: NodeURL.fileURLToPath(new URL("..", import.meta.url)),
    optimizeDeps: {
      ...host.optimizeDeps,
      include: [
        ...(host.optimizeDeps?.include ?? []),
        "vite-plus/test/browser",
        "@module-federation/runtime",
      ],
    },
    test: {
      name: "composer-federation",
      include: ["test/composer-ui.browser.test.tsx"],
      setupFiles: ["./test/browserSetup.ts"],
      hookTimeout: 15_000,
      testTimeout: 15_000,
      browser: {
        enabled: true,
        headless: true,
        provider: playwright(),
        instances: [{ browser: "chromium" }],
        screenshotFailures: false,
        commands: {
          resetPointer: async ({ page }) => {
            await page.mouse.move(-1, -1);
          },
        },
      },
    },
  };
});
