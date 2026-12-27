import { defineConfig } from "vite-plus";

export default defineConfig({
  pack: {
    entry: ["src/bin.ts"],
    deps: { alwaysBundle: [/^@t3tools\/contracts\//] },
  },
});
