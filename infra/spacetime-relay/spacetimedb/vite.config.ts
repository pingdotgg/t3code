import "vite-plus/test/config";
import { defineConfig } from "vite-plus";
import { spacetimedbModuleTestPlugin } from "spacetimedb/server/test-utils/vitest";

export default defineConfig({
  // Runs the module against Spacetime's in-process datastore for `createModuleTestHarness`.
  plugins: [spacetimedbModuleTestPlugin()],
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
  },
});
