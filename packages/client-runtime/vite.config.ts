import "vite-plus/test/config";
import { defineConfig } from "vite-plus";

const wireBenchmarkTests = ["benchmarks/wireEfficiency.test.ts"];

export default defineConfig({
  run: {
    tasks: {
      // Keep the wire benchmark uncached in `test` so CI always writes the
      // client-wire-benchmark-results artifact required by `Check`.
      "test:suite": {
        command: "vp test run --project suite",
        cache: {
          // Vitest reads and rewrites these caches while running otherwise unchanged tests.
          input: [{ auto: true }, "!**/node_modules/.vite/**", "!**/node_modules/.vitest-cache/**"],
          output: [],
          untrackedEnv: ["GITHUB_ACTIONS", "GITHUB_STEP_SUMMARY"],
        },
      },
      test: {
        command: "vp test run --project wire-benchmark",
        dependsOn: ["test:suite"],
        cache: false,
      },
    },
  },
  test: {
    environment: "node",
    setupFiles: [
      "../shared/src/testing/i18n.ts",
      "../shared/src/testing/longTempDir.ts",
      "../shared/src/testing/providerEnv.ts",
      "../shared/src/testing/gitEnv.ts",
    ],
    projects: [
      {
        extends: true,
        test: {
          name: "suite",
          include: ["src/**/*.test.ts", "stories/**/*.story.ts", "benchmarks/**/*.test.ts"],
          exclude: ["**/node_modules/**", ...wireBenchmarkTests],
        },
      },
      {
        extends: true,
        test: {
          name: "wire-benchmark",
          include: wireBenchmarkTests,
        },
      },
    ],
  },
});
