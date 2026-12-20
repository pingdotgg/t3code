import * as NativeVitest from "@effect/ui-native/node/NativeVitest"
import * as os from "node:os"
import * as path from "node:path"
import { defineConfig, mergeConfig, type ViteUserConfig } from "vitest/config"

const isDeno = process.versions.deno !== undefined
const isBun = process.versions.bun !== undefined
const isNode = typeof process !== "undefined" &&
  process.release.name === "node" &&
  !isDeno &&
  !isBun
const integrationTestsEnabled = process.env.EFFECT_INTEGRATION_TESTS === "1"
// Set EFFECT_MSSQL_INTEGRATION_TESTS=0 to skip only the MSSQL integration tests.
const mssqlIntegrationTestsDisabled = integrationTestsEnabled && process.env.EFFECT_MSSQL_INTEGRATION_TESTS === "0"
const clusterTestsEnabled = process.env.EFFECT_CLUSTER_TESTS === "1"
// Set EFFECT_UI_TESTS=0 to skip the effect/ui suites, so CI can run them in a
// process of their own and keep each run's memory within its runner.
const uiTestsEnabled = process.env.EFFECT_UI_TESTS !== "0"

// Use `test.dir` to share the root Vite server and transform cache.
// Projects that override Vite options get their own server.
const project = (
  name: string,
  directory: string,
  include: boolean = true,
  config: ViteUserConfig = {}
) => {
  if (!include) {
    return []
  }

  const merged = mergeConfig({
    test: {
      name,
      dir: path.join(import.meta.dirname, directory)
    }
  }, config)
  // Apply defaults here because mergeConfig concatenates arrays.
  merged.test!.include ??= ["test/**/*.test.{ts,tsx}"]
  merged.test!.exclude ??= [...exclude]
  return [merged]
}

export const exclude = [
  "**/.*/**",
  "**/node_modules/**",
  "**/dist/**",
  "**/benchmark/**",
  "**/bundle/**",
  "**/typetest/**",
  "**/coverage/**",
  "**/test/utils/**",
  "**/test/cluster-integration/**",
  ...(!uiTestsEnabled ? ["**/test/ui/**"] : []),
  ...(!integrationTestsEnabled ? ["**/*.integration.test.{ts,tsx}"] : []),
  "**/*.d.ts",
  "**/*.config.*",
  "**/vitest.*"
]

// Each of these files needs its own module graph: the schema suites install
// compilers into the global registry, which cannot be undone, and the
// effect/ui/kit suites leave DOM state behind that breaks later kit files.
const effectIsolatedTests = [
  "test/schema/HMR.test.ts",
  "test/schema/SchemaAOTCompiler*.test.ts",
  "test/schema/SchemaCompiler*.test.ts",
  "test/schema/SchemaJITCompiler*.test.ts",
  "test/ui/kit/**/*.test.ts"
]

export default defineConfig({
  optimizeDeps: {
    exclude: ["bun:sqlite"]
  },
  server: {
    watch: {
      ignored: exclude
    }
  },
  resolve: {
    tsconfigPaths: true
  },
  test: {
    passWithNoTests: true,
    setupFiles: [path.join(import.meta.dirname, "vitest.setup.ts")],
    sequence: {
      concurrent: true
    },
    coverage: {
      provider: "v8",
      reporter: ["html"],
      reportsDirectory: "coverage",
      exclude
    },
    // The shared cluster storage suite runs MSSQL alongside the other databases.
    ...(mssqlIntegrationTestsDisabled ? { testNamePattern: /^(?!.*SqlMessageStorage > mssql > )/ } : {}),
    projects: [
      ...project("scripts", "scripts", true, { test: { include: ["**/*.test.ts"] } }),
      // Node reuses workers across effect test files, which skips re-importing
      // the effect module graph for every file.
      ...project("effect", "packages/effect", true, {
        test: {
          isolate: !isNode,
          exclude: [
            ...exclude,
            ...effectIsolatedTests,
            ...(isBun
              ? [
                // These tests assert Node-specific Web API or stack trace behavior.
                "test/reactivity/Atom.test.ts",
                "test/schema/Schema.test.ts",
                "test/schema/SchemaGetter.test.ts",
                "test/schema/toCodec.test.ts",
                "test/schema/toDifferJsonPatch.test.ts",
                "test/http/HttpEffect.test.ts",
                "test/http/HttpServerRequest.test.ts"
              ]
              : [])
          ]
        }
      }),
      ...project("effect-isolated", "packages/effect", true, { test: { include: effectIsolatedTests } }),
      ...project("@effect/ai-amazon-bedrock", "packages/ai/amazon-bedrock"),
      ...project("@effect/ai-anthropic", "packages/ai/anthropic"),
      ...project("@effect/ai-cloudflare", "packages/ai/cloudflare"),
      ...project("@effect/ai-openai", "packages/ai/openai"),
      ...project("@effect/ai-typesafe", "packages/ai/typesafe"),
      ...project("@effect/ai-openai-compat", "packages/ai/openai-compat"),
      ...project("@effect/ai-openrouter", "packages/ai/openrouter"),
      ...project("@effect/chat-slack", "packages/chat/slack"),
      ...project("@effect/chat-whatsapp", "packages/chat/whatsapp"),
      // dfx imports `effect`, which has to be the same instance as the tests'
      // for things like `Redacted` to work, so vite resolves it too.
      ...project("@effect/chat-discord", "packages/chat/discord", true, {
        test: { server: { deps: { inline: ["dfx"] } } }
      }),
      ...project("@effect/chat-teams", "packages/chat/teams"),
      ...project("@effect/chat-telegram", "packages/chat/telegram"),
      ...project("@effect/atom-react", "packages/atom/react", true, {
        test: {
          environment: "jsdom",
          setupFiles: [path.join(import.meta.dirname, "packages/atom/react/vitest.setup.ts")]
        }
      }),
      ...project("@effect/atom-solid", "packages/atom/solid", true, {
        resolve: {
          conditions: ["browser"]
        },
        test: {
          environment: "jsdom"
        }
      }),
      ...project("@effect/atom-vue", "packages/atom/vue", true, {
        test: {
          environment: "happy-dom"
        }
      }),
      ...project("@effect/opentelemetry", "packages/opentelemetry"),
      // The UI host packages run on Node: NativeVitest needs Node's module hooks and OpenTUI needs its FFI.
      ...project("@effect/ui-devtools", "packages/ui/devtools", isNode && uiTestsEnabled),
      ...project("@effect/ui-native", "packages/ui/native", isNode && uiTestsEnabled, {
        // NativeVitest and the relative setup file resolve from the Vite root.
        root: "packages/ui/native",
        plugins: [NativeVitest.plugin()],
        // Load the kit during setup to check that the plugin's hooks are already installed.
        test: {
          setupFiles: ["test/utils/setup.ts"],
          sequence: { setupFiles: "list" }
        }
      }),
      ...project("@effect/ui-opentui", "packages/ui/opentui", isNode && uiTestsEnabled, {
        test: { execArgv: ["--experimental-ffi"] }
      }),
      ...project("@effect/platform-browser", "packages/platform/browser", true, {
        test: {
          environment: "happy-dom",
          // Bun interprets Node's --localstorage-file value as a module path.
          execArgv: isBun
            ? []
            : [
              "--localstorage-file",
              path.resolve(os.tmpdir(), `vitest-${process.pid}.localstorage`)
            ],
          setupFiles: [path.join(import.meta.dirname, "packages/platform/browser/vitest.setup.ts")]
        }
      }),
      ...project("@effect/platform-bun", "packages/platform/bun", isBun),
      ...project("@effect/platform-cloudflare", "packages/platform/cloudflare", !isDeno, {
        test: {
          setupFiles: [path.join(import.meta.dirname, "packages/platform/cloudflare/vitest.setup.ts")]
        }
      }),
      ...project("@effect/platform-deno", "packages/platform/deno", isDeno),
      ...project("@effect/platform-node", "packages/platform/node", isNode),
      ...project(
        "cluster-integration",
        "packages/platform/node",
        isNode && clusterTestsEnabled,
        {
          test: {
            globalSetup: [
              path.join(import.meta.dirname, "packages/platform/node/test/cluster-integration/globalSetup.ts")
            ],
            include: ["test/cluster-integration/**/*.test.ts"],
            exclude: exclude.filter((path) => path !== "**/test/cluster-integration/**"),
            retry: 0,
            sequence: {
              concurrent: false
            },
            testTimeout: 60_000
          }
        }
      ),
      ...project("@effect/platform-node-shared", "packages/platform/node-shared", isNode),
      ...project("@effect/vitest", "packages/vitest"),
      ...project("@effect/sql-clickhouse", "packages/sql/clickhouse"),
      ...project("@effect/sql-d1", "packages/sql/d1", !isDeno),
      ...project("@effect/sql-libsql", "packages/sql/libsql"),
      ...project(
        "@effect/sql-mssql",
        "packages/sql/mssql",
        true,
        mssqlIntegrationTestsDisabled ? { test: { exclude: [...exclude, "**/*.integration.test.{ts,tsx}"] } } : {}
      ),
      ...project(
        "@effect/sql-mysql2",
        "packages/sql/mysql2",
        true,
        integrationTestsEnabled
          ? { test: { globalSetup: [path.join(import.meta.dirname, "packages/sql/mysql2/vitest.globalSetup.ts")] } }
          : {}
      ),
      ...project("@effect/sql-pg", "packages/sql/pg"),
      // A PGlite instance costs hundreds of MB, so these files run one at a time.
      ...project("@effect/sql-pglite", "packages/sql/pglite", true, { test: { fileParallelism: false } }),
      ...project("@effect/sql-sqlite-bun", "packages/sql/sqlite-bun"),
      ...project(
        "@effect/sql-sqlite-do",
        "packages/sql/sqlite-do",
        true,
        // Miniflare needs Node/Bun; keep the in-process client tests on Deno.
        isDeno ? { test: { exclude: [...exclude, "test/Miniflare.test.ts"] } } : {}
      ),
      ...project("@effect/sql-sqlite-node", "packages/sql/sqlite-node", isNode || isDeno),
      ...project("@effect/sql-sqlite-react-native", "packages/sql/sqlite-react-native"),
      ...project("@effect/sql-sqlite-wasm", "packages/sql/sqlite-wasm"),
      ...project("@effect/ai-codegen", "packages/tools/ai-codegen", isNode),
      // Allow for the initial TypeScript lib parse on loaded CI workers.
      ...project("@effect/api-diff", "packages/tools/api-diff", true, { test: { testTimeout: 30_000 } }),
      ...project("@effect/bundle", "packages/tools/bundle"),
      ...project("@effect/doctest", "packages/tools/doctest"),
      ...project("@effect/docgen", "packages/tools/docgen"),
      ...project("@effect/jsdocs", "packages/tools/jsdocs"),
      ...project("@effect/npm-promote", "packages/tools/npm-promote"),
      ...project("@effect/openapi-generator", "packages/tools/openapi-generator"),
      ...project("@effect/graphql-generator", "packages/tools/graphql-generator"),
      ...project("@effect/utils", "packages/tools/utils", isNode),
      ...project("@effect/oxc", "packages/tools/oxc")
    ]
  }
})
