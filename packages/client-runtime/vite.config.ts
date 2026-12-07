import "vite-plus/test/config";
import { defineConfig } from "vite-plus";
import { haloSkippedUpstreamTests } from "./vite.halo.ts";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    exclude: haloSkippedUpstreamTests,
    setupFiles: [
      "../shared/src/testing/longTempDir.ts",
      "../shared/src/testing/providerEnv.ts",
      "../shared/src/testing/gitEnv.ts",
    ],
  },
});
