import * as Doctest from "@effect/doctest/Plugin"
import * as NativeVitest from "@effect/ui-native/node/NativeVitest"
import { defineConfig } from "vitest/config"

export default defineConfig({
  // NativeVitest loads the React Native modules @effect/ui-native's examples import.
  plugins: [Doctest.plugin(), NativeVitest.plugin()],
  resolve: {
    tsconfigPaths: true
  },
  test: {
    // Reuse loaded modules across files. Keep one worker to avoid duplicate module
    // instances when Vitest runs a source file's own doctests.
    isolate: false,
    maxWorkers: 1,
    passWithNoTests: true,
    testTimeout: 10_000,
    include: [],
    includeSource: [
      "packages/*/src/**/*.ts",
      "packages/*/*/src/**/*.ts"
    ]
  }
})
