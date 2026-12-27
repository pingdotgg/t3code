import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite-plus";

// The dashboard calls its own origin: the reverse proxy sends these to the cloud, as Vite does here.
const cloud = process.env.CABRICODE_CLOUD_DEV_URL ?? "http://127.0.0.1:8080";

export default defineConfig({
  plugins: [tailwindcss()],
  server: {
    host: "127.0.0.1",
    port: Number(process.env.PORT ?? 5743),
    proxy: { "/api/auth": cloud, "/v1": cloud },
  },
  // Tests borrow the root vite.config.ts.
  run: {
    tasks: {
      test: {
        command: "vp test run --config ../../vite.config.ts --dir . --passWithNoTests",
        cache: {
          // Vitest reads and rewrites these caches while running otherwise unchanged tests.
          input: [{ auto: true }, "!**/node_modules/.vite/**", "!**/node_modules/.vitest-cache/**"],
          output: [],
          untrackedEnv: ["GITHUB_ACTIONS", "GITHUB_STEP_SUMMARY"],
        },
      },
    },
  },
});
