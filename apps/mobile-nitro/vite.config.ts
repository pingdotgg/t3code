import "vite-plus/test/config";
import { defineConfig } from "vite-plus";

export default defineConfig({
  run: {
    tasks: {
      test: {
        command: "vp test run",
        cache: {
          // Vitest reads and rewrites these caches while running otherwise unchanged tests.
          input: [{ auto: true }, "!**/node_modules/.vite/**", "!**/node_modules/.vitest-cache/**"],
          output: [],
        },
      },
    },
  },
  test: {
    environment: "node",
    setupFiles: [
      "../../packages/shared/src/testing/i18n.ts",
      "../../packages/shared/src/testing/gitEnv.ts",
    ],
    include: ["src/**/*.test.ts", "scripts/**/*.test.ts"],
  },
});
