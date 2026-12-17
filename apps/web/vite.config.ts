import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import { playwright } from "vite-plus/test/browser-playwright";
import { defineProject, type TestProjectInlineConfiguration } from "vite-plus/test/config";
import "vite-plus/test/config";
import { defineConfig, type Plugin } from "vite-plus";
import * as Hash from "effect/Hash";

import { cliTestFiles } from "../../scripts/lib/cli-test-files";
import { publicEnvDefine } from "./rsbuild/publicEnv";

// Rsbuild builds and serves the app (rsbuild.config.ts). This Vitest config
// carries just the plugins that change app source under test.

const unitTestProject = {
  extends: true,
  resolve: { alias: [{ find: /^gt-react$/, replacement: "gt-react/testing" }] },
  test: {
    name: "unit",
    include: ["src/**/*.test.{ts,tsx}"],
    exclude: ["src/**/*.browser.test.{ts,tsx}"],
    hookTimeout: 15_000,
    testTimeout: 15_000,
    setupFiles: [
      "./test/i18n.ts",
      "../../packages/shared/src/testing/longTempDir.ts",
      "../../packages/shared/src/testing/providerEnv.ts",
      "../../packages/shared/src/testing/gitEnv.ts",
    ],
  },
} satisfies TestProjectInlineConfiguration;

// Starting the browser project costs several seconds; skip whichever project
// a run of named test files does not need.
const namedTestFiles = await cliTestFiles();
const namesBrowserTest = namedTestFiles?.some((file) => /\.browser\.test\.tsx?$/.test(file));
const namesUnitTest = namedTestFiles?.some((file) => !/\.browser\.test\.tsx?$/.test(file));

// Hash checkout paths to ports 20000-23999; Vitest's fixed port collides under inherited strictPort.
// Stay below ephemeral ranges: Windows reserves Hyper-V/WSL blocks there and EACCES is not skipped.
const browserTestApiPort = 20_000 + ((Hash.string(import.meta.dirname) >>> 0) % 4_000);

const browserTestProject = {
  extends: true,
  // Pre-bundle lazy browser and worker dependencies to avoid mid-run reloads.
  optimizeDeps: {
    include: [
      "vite-plus/test/browser",
      "@base-ui/react/autocomplete",
      "@effect/vitest",
      "@pierre/diffs/ssr",
      "effect/testing",
      "saxes",
      "@noble/ciphers/aes.js",
      "@noble/hashes/hmac.js",
      "@noble/hashes/legacy.js",
      "@noble/hashes/pbkdf2.js",
      "@noble/hashes/sha2.js",
      "@noble/hashes/utils.js",
      "@betteroffice/docx/editor",
      "@betteroffice/docx/layout",
      "@betteroffice/docx/layout/render",
      "@betteroffice/docx/yrs",
      "@betteroffice/fonts",
      "@betteroffice/pptx",
      "@betteroffice/xlsx",
      "@betteroffice/xlsx/headless",
      "fast-xml-parser",
      "parse5",
      "entities",
      "dompurify",
      "diff",
      "jszip",
      "jszip/dist/jszip.min.js",
      "pdfjs-dist",
      "sql.js",
      "tiff",
    ],
  },
  test: {
    name: "browser",
    include: ["src/**/*.browser.test.{ts,tsx}"],
    hookTimeout: 15_000,
    testTimeout: 15_000,
    setupFiles: ["./test/browserSetup.ts"],
    api: { port: browserTestApiPort, strictPort: false },
    browser: {
      enabled: true,
      headless: true,
      provider: playwright(),
      instances: [{ browser: "chromium" }],
      screenshotFailures: false,
      commands: {
        // Playwright's mouse outlives each test, so whatever mounts under its last
        // position starts hovered. test/browserSetup.ts parks it off the page before each test.
        resetPointer: async ({ page }) => {
          await page.mouse.move(-1, -1);
        },
        // A press held across a render: userEvent only offers whole clicks.
        pointerDown: async ({ page }) => {
          await page.mouse.down();
        },
        pointerUp: async ({ page }) => {
          await page.mouse.up();
        },
      },
    },
  },
} satisfies TestProjectInlineConfiguration;

// `vp build` and `vp dev` would run Vite over templates that no longer name an entry and emit a
// blank app.
function appBuildsWithRsbuildPlugin(): Plugin {
  return {
    name: "t3code:app-builds-with-rsbuild",
    apply: (_config, { mode }) => mode !== "test",
    config() {
      throw new Error("apps/web builds with Rsbuild. Run `vp run build` or `vp run dev`.");
    },
  };
}

export default defineConfig({
  assetsInclude: ["**/*.wasm"],
  plugins: [
    appBuildsWithRsbuildPlugin(),
    tanstackRouter({ autoCodeSplitting: true }),
    react({ compiler: true }),
    tailwindcss(),
  ],
  optimizeDeps: {
    include: [
      "@clerk/clerk-js",
      "@clerk/react/internal",
      "@pierre/diffs",
      "@pierre/diffs/edit",
      "@pierre/diffs/react",
      "@pierre/diffs/worker/worker.js",
      "@t3tools/client-runtime > @zip.js/zip.js/index-native.cjs",
      "effect/Array",
      "effect/Order",
      "react-dom/client",
    ],
  },
  define: publicEnvDefine(false),
  resolve: {
    tsconfigPaths: true,
    dedupe: ["react", "react-dom"],
  },
  test: {
    projects: [
      ...(namesUnitTest === false ? [] : [defineProject(unitTestProject)]),
      ...(namesBrowserTest === false ? [] : [defineProject(browserTestProject)]),
    ],
  },
});
