import "vite-plus/test/config";
import { defineConfig } from "vite-plus";

import { testWorkerLimit } from "../shared/src/testing/workerLimit.ts";

export default defineConfig({
  test: {
    ...testWorkerLimit(),
    environment: "node",
    include: ["src/**/*.test.ts"],
    // This config does not inherit the root one, so it repeats the project timeout. The 5s default
    // left about 1.5s of headroom for the megabyte approval-text test on 4 vCPU CI runners.
    testTimeout: 60_000,
    hookTimeout: 60_000,
    setupFiles: [
      "../shared/src/testing/longTempDir.ts",
      "../shared/src/testing/providerEnv.ts",
      "../shared/src/testing/gitEnv.ts",
    ],
  },
});
