import { defineConfig } from "vite-plus";
import workspace, { untranslatedCopy } from "./vite.config.ts";

// This counter needs an AST rule, not the full Effect-aware lint and type check.
export default defineConfig({
  lint: {
    ignorePatterns: workspace.lint.ignorePatterns,
    categories: { correctness: "off" },
    jsPlugins: ["./oxlint-plugin-t3code/index.ts"],
    overrides: [untranslatedCopy],
    options: { typeAware: false, typeCheck: false },
  },
});
