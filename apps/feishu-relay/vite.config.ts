import { defineConfig } from "vite-plus";

export default defineConfig({
  pack: {
    entry: ["src/bin.ts"],
    deps: { alwaysBundle: (id) => !id.startsWith("node:"), onlyBundle: false },
    outputOptions: { codeSplitting: false },
    shims: true,
  },
});
