import "vite-plus/test/config";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- tsdown needs the asset path when it reads this config.
import * as NodePath from "node:path";
import { defineConfig, mergeConfig, parseSync, type ESTree } from "vite-plus";

import baseConfig from "../../vite.config.ts";
import { loadRepoEnv } from "../../scripts/lib/public-config.ts";
import { resolveTaggedSourceVersion } from "../../scripts/lib/tagged-source-version.ts";
import rootPackageJson from "../../package.json" with { type: "json" };
import packageJson from "./package.json" with { type: "json" };
import { WeightedShardSequencer } from "./src/testUtils/weightedShardSequencer.ts";

// NSIS install time tracks file count, not bytes.
import { cliAssets } from "../../scripts/lib/cli-assets.ts";
import {
  isExternalCliDependency,
  shouldBundleCliDependency,
} from "../../scripts/lib/cli-external-packages.ts";

export { shouldBundleCliDependency };

const repoEnv = loadRepoEnv();
const serverManifestPath = NodePath.join(import.meta.dirname, "package.json");
// The desktop packager passes APP_VERSION; it can equal the manifest at a commit tagged otherwise.
const buildVersion =
  process.env.APP_VERSION?.trim() ||
  resolveTaggedSourceVersion(NodePath.join(import.meta.dirname, "../.."), packageJson.version);
const cliBuildChannel = /^[^-+]+-(?:nightly|preview)\./.test(buildVersion) ? "nightly" : "latest";
// Official release workflows set the telemetry channel; local builds and forks use "dev".
const TELEMETRY_CHANNELS = ["stable", "nightly", "preview", "dev"];
const telemetryChannel = process.env.T3CODE_TELEMETRY_CHANNEL?.trim() || "dev";
if (!TELEMETRY_CHANNELS.includes(telemetryChannel)) {
  throw new Error(
    `T3CODE_TELEMETRY_CHANNEL must be one of ${TELEMETRY_CHANNELS.join(", ")}, got "${telemetryChannel}".`,
  );
}

// tsdown SEA needs one chunk (sourcemaps count) and Node >=25.7, so package separately.
// "bundle" emits the embedded CLI. "1" builds dist-exe/t3 from the bootstrap.
// TEMPORARY one-time Node fix. Remove when fixed: https://github.com/nodejs/node/issues/67048
// "bootstrap" stops at bin.mjs for scripts/cli.ts to inject (linux-arm64).
const packMode = process.env.T3CODE_PACK_EXE;
const packBootstrap = packMode === "1" || packMode === "bootstrap";
const packExecutable = packBootstrap || packMode === "bundle";
const cliAssetDir = process.env.T3CODE_CLI_ASSET_DIR ?? "";
if (packExecutable && !cliAssetDir) throw new Error("Build the executable with build:exe.");
// TEMPORARY one-time Node fix. Remove when fixed: https://github.com/nodejs/node/issues/67048
// No linux-arm64: --build-sea output cannot load on 16/64 KiB page kernels, so it builds natively.
const SEA_TARGETS = {
  "darwin-arm64": { platform: "darwin", arch: "arm64" },
  "darwin-x64": { platform: "darwin", arch: "x64" },
  "linux-x64": { platform: "linux", arch: "x64" },
  "win-arm64": { platform: "win", arch: "arm64" },
  "win-x64": { platform: "win", arch: "x64" },
} as const;
const packExecutableTarget = process.env.T3CODE_PACK_EXE_TARGET?.trim();
const cliNodeVersion = rootPackageJson.engines.node;
if (packExecutable && !packExecutableTarget && process.versions.node !== cliNodeVersion) {
  throw new Error(
    `Native CLI executables must be built with Node ${cliNodeVersion}; running ${process.versions.node}.`,
  );
}
if (packExecutableTarget && !Object.hasOwn(SEA_TARGETS, packExecutableTarget)) {
  throw new Error(
    `T3CODE_PACK_EXE_TARGET must be one of ${Object.keys(SEA_TARGETS).join(", ")}, got "${packExecutableTarget}".`,
  );
}
const packExecutableTargets = packExecutableTarget
  ? [
      {
        ...SEA_TARGETS[packExecutableTarget as keyof typeof SEA_TARGETS],
        nodeVersion: cliNodeVersion,
      },
    ]
  : undefined;

// The root config's `projects` route repo-root runs to package configs,
// including this one. Inheriting them would make this config a container.
const { projects: _rootTestProjects, ...baseTestConfig } = baseConfig.test ?? {};
// Workspace cache configuration is invalid on a package config.
const { run: _rootRunConfig, ...basePackageConfig } = baseConfig;

const generatedSchemaPaths = new Set(
  [
    "packages/effect-codex-app-server/src/_generated/schema.gen.ts",
    "packages/effect-acp/src/_generated/schema.gen.ts",
    "packages/effect-acp/src/_generated/schema-v1.gen.ts",
  ].map((path) => NodePath.resolve(import.meta.dirname, "../..", path)),
);
const schemaValues = new Set(["Boolean", "Finite", "Json", "Never", "Null", "Number", "String"]);
const schemaCalls = new Set([
  "Array",
  "Literal",
  "Literals",
  "Record",
  "Struct",
  "StructWithRest",
  "Union",
  "isFinite",
  "isGreaterThanOrEqualTo",
  "isInt",
  "isLessThanOrEqualTo",
  "isMinLength",
  "isPattern",
  "optionalKey",
  "suspend",
]);

export default mergeConfig(
  { ...basePackageConfig, test: baseTestConfig },
  defineConfig({
    run: {
      tasks: {
        build: {
          command: "node scripts/cli.ts build",
          dependsOn: ["@t3tools/web#build"],
          cache: false,
        },
        // A local tsbuildinfo is leftover build state, not a typecheck input.
        typecheck: {
          command: "effect-tsgo tsrs --noEmit",
          cache: { input: [{ auto: true }, "!*.tsbuildinfo"] },
        },
      },
    },
    pack: {
      // Rolldown's native edits retain character-level mappings without another build dependency.
      inputOptions: { experimental: { nativeMagicString: true } },
      plugins: [
        {
          name: "t3code:generated-schema-purity",
          transform(code, id, { magicString }) {
            if (!generatedSchemaPaths.has(NodePath.resolve(id))) return;
            const { program, errors } = parseSync(id, code);
            if (errors.length > 0 || magicString === undefined) {
              this.error(`Cannot safely annotate generated schema: ${id}`);
            }
            const declarations = program.body.flatMap((statement) =>
              statement.type === "ExportNamedDeclaration" &&
              statement.declaration?.type === "VariableDeclaration" &&
              statement.declaration.kind === "const"
                ? statement.declaration.declarations
                : [],
            );
            const names = new Set(
              declarations.flatMap(({ id }) => (id.type === "Identifier" ? [id.name] : [])),
            );
            const calls: number[] = [];
            const schema = (node: ESTree.Expression): boolean =>
              (node.type === "Identifier" && names.has(node.name)) ||
              (node.type === "MemberExpression" &&
                !node.computed &&
                !node.optional &&
                node.object.type === "Identifier" &&
                node.object.name === "Schema" &&
                node.property.type === "Identifier" &&
                schemaValues.has(node.property.name)) ||
              (node.type === "CallExpression" && pure(node));
            const pure = (node: ESTree.Expression): boolean => {
              switch (node.type) {
                case "Literal":
                  return true;
                case "Identifier":
                case "MemberExpression":
                  return schema(node);
                case "ArrayExpression":
                  return node.elements.every(
                    (item) => item !== null && item.type !== "SpreadElement" && pure(item),
                  );
                case "ObjectExpression":
                  return node.properties.every(
                    (property) =>
                      property.type === "Property" &&
                      property.kind === "init" &&
                      !property.computed &&
                      !property.method &&
                      pure(property.value),
                  );
                case "UnaryExpression":
                  return (
                    node.operator === "-" &&
                    node.argument.type === "Literal" &&
                    typeof node.argument.value === "number"
                  );
                case "ArrowFunctionExpression":
                  return (
                    !node.async &&
                    node.params.length === 0 &&
                    node.body.type !== "BlockStatement" &&
                    schema(node.body)
                  );
                case "NewExpression":
                  return (
                    ((node.callee.type === "Identifier" && node.callee.name === "RegExp") ||
                      (node.callee.type === "MemberExpression" &&
                        !node.callee.computed &&
                        !node.callee.optional &&
                        node.callee.object.type === "Identifier" &&
                        node.callee.object.name === "globalThis" &&
                        node.callee.property.type === "Identifier" &&
                        node.callee.property.name === "RegExp")) &&
                    node.arguments.length >= 1 &&
                    node.arguments.length <= 2 &&
                    node.arguments.every(
                      (argument) =>
                        argument.type === "Literal" && typeof argument.value === "string",
                    )
                  );
                case "CallExpression": {
                  const callee = node.callee;
                  if (
                    node.optional ||
                    callee.type !== "MemberExpression" ||
                    callee.computed ||
                    callee.optional ||
                    callee.property.type !== "Identifier"
                  )
                    return false;
                  const valid =
                    callee.object.type === "Identifier" && callee.object.name === "Schema"
                      ? schemaCalls.has(callee.property.name)
                      : ["annotate", "check", "pipe"].includes(callee.property.name) &&
                        schema(callee.object);
                  if (
                    !valid ||
                    !node.arguments.every(
                      (argument) => argument.type !== "SpreadElement" && pure(argument),
                    )
                  )
                    return false;
                  calls.push(node.start);
                  return true;
                }
                default:
                  return false;
              }
            };
            const valid = program.body.every((statement) => {
              if (statement.type === "ImportDeclaration") {
                return (
                  statement.source.value === "effect/Schema" &&
                  statement.specifiers.length === 1 &&
                  statement.specifiers[0]?.type === "ImportNamespaceSpecifier" &&
                  statement.specifiers[0].local.name === "Schema"
                );
              }
              if (statement.type !== "ExportNamedDeclaration") return false;
              if (statement.declaration?.type === "TSTypeAliasDeclaration") return true;
              return (
                statement.declaration?.type === "VariableDeclaration" &&
                statement.declaration.kind === "const" &&
                statement.declaration.declarations.every(
                  ({ id, init }) => id.type === "Identifier" && init !== null && schema(init),
                )
              );
            });
            if (!valid) this.error(`Unfamiliar generated schema expression: ${id}`);
            for (const start of new Set(calls)) magicString.prependLeft(start, "/*#__PURE__*/");
            return {
              code: magicString.toString(),
              map: {
                version: 3,
                sources: [id],
                sourcesContent: [code],
                names: [],
                mappings: magicString.generateMap({ hires: true, source: id }).mappings,
              },
            };
          },
        },
        {
          // Every server module reads its version from this manifest import.
          name: "t3code:build-version",
          load(id) {
            if (NodePath.resolve(id) !== serverManifestPath) return;
            return {
              code: JSON.stringify({ ...packageJson, version: buildVersion }),
              moduleType: "json",
            };
          },
        },
      ],
      // SEA embeds one entry; expose the workers as hidden subcommands.
      entry: packBootstrap
        ? ["src/bin.ts"]
        : packExecutable
          ? ["src/binMain.ts"]
          : ["src/bin.ts", "src/claude-history-worker.ts"],
      outDir: packBootstrap ? "dist-exe" : packExecutable ? cliAssetDir : "dist",
      sourcemap: !packExecutable,
      minify: true,
      clean: true,
      // The SEA main can only resolve built-ins; bin.ts serves the CLI's chunks from SEA assets.
      outputOptions: {
        charset: "ascii",
        keepNames: true,
        ...(packBootstrap ? { codeSplitting: false } : {}),
      },
      ...(packMode === "1"
        ? {
            exe: {
              fileName: "t3",
              outDir: "dist-exe",
              ...(packExecutableTargets ? { targets: packExecutableTargets } : {}),
              // Node SEA useCodeCache breaks import(), which the server needs.
              seaConfig: {
                useCodeCache: false,
                // The bootstrap loads the embedded CLI with require(esm).
                execArgv: ["--require-module"],
                assets: cliAssets(cliAssetDir),
              },
            },
          }
        : {}),
      // jsonc-parser's UMD main requires its own files at runtime, which the bundle cannot follow.
      alias: { "jsonc-parser": "jsonc-parser/lib/esm/main.js" },
      deps: {
        // alwaysBundle=false has no opinion; neverBundle must retain transitive native acceleration.
        alwaysBundle: shouldBundleCliDependency,
        neverBundle: (id: string) =>
          (packBootstrap && id === "./binMain.ts") || isExternalCliDependency(id),
        onlyBundle: false,
      },
      banner: {
        js: "#!/usr/bin/env node\n",
      },
      define: {
        __T3CODE_BUILD_CHANNEL__: JSON.stringify(cliBuildChannel),
        __T3CODE_TELEMETRY_CHANNEL__: JSON.stringify(telemetryChannel),
        __T3CODE_BUILD_RELAY_URL__: JSON.stringify(repoEnv.T3CODE_RELAY_URL?.trim() ?? ""),
        __T3CODE_BUILD_CLERK_PUBLISHABLE_KEY__: JSON.stringify(
          repoEnv.T3CODE_CLERK_PUBLISHABLE_KEY?.trim() ?? "",
        ),
        __T3CODE_BUILD_CLERK_CLI_OAUTH_CLIENT_ID__: JSON.stringify(
          repoEnv.T3CODE_CLERK_CLI_OAUTH_CLIENT_ID?.trim() ?? "",
        ),
        __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_URL__: JSON.stringify(
          repoEnv.T3CODE_RELAY_CLIENT_OTLP_TRACES_URL?.trim() ?? "",
        ),
        __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_DATASET__: JSON.stringify(
          repoEnv.T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET?.trim() ?? "",
        ),
        __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_TOKEN__: JSON.stringify(
          repoEnv.T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN?.trim() ?? "",
        ),
      },
    },
    test: {
      // Parallel sqlite/git/worktree/orchestration tests introduce load-sensitive flakes.
      fileParallelism: false,
      sequence: { sequencer: WeightedShardSequencer },
      setupFiles: [
        "./src/testUtils/gitConfig.setup.ts",
        "./src/testUtils/managedServiceEnv.setup.ts",
      ],
      hookTimeout: 120_000,
      testTimeout: 120_000,
    },
  }),
);
