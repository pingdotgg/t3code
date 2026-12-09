import { defineConfig } from "vite-plus";

// Astro reads astro.config.mjs. This file only configures `vp run` tasks.
export default defineConfig({
  run: {
    tasks: {
      build: {
        command:
          "node scripts/stage-install-scripts.mjs && astro build && node scripts/copy-docs.mjs",
        dependsOn: ["@t3tools/docs#build"],
        // Vite+ withholds *_TOKEN from cached tasks; the star count in stats.ts needs it.
        cache: { untrackedEnv: ["GITHUB_TOKEN"] },
      },
      // `astro check` regenerates .astro/*.d.ts and then reads them, which
      // keeps a task out of the cache. Its real inputs are tracked as usual.
      typecheck: {
        command: "astro check",
        cache: { input: [{ auto: true }, "!.astro/**"] },
      },
    },
  },
});
