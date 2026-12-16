// oxlint-disable effecttsgo/node-builtin-import -- Tests use Node's glob matcher to verify electron-builder exclusions.
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import serverPackageJson from "../apps/server/package.json" with { type: "json" };

import * as NodeServices from "@effect/platform-node/NodeServices";
import { createPackageWithOptions, extractAll } from "@electron/asar";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as FileSystem from "effect/FileSystem";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { fromYaml } from "@t3tools/shared/schemaYaml";

import {
  assertStagedPathWithinStageDir,
  buildDesktopBundles,
  BundleNotSelfContainedError,
  BuildCommandFailedError,
  ConflictingMacSigningModeError,
  readWorkspaceConfig,
  createBuildConfig,
  createStageWorkspaceConfig,
  prepareElectronBuilderEnv,
  DESKTOP_FILE_EXCLUSIONS,
  StagePackageMutationOutsideStageError,
  InvalidMacPasskeyRpDomainError,
  InvalidMacPasskeyPublishableKeyError,
  UnsupportedDesktopBuildArchitectureError,
  MacPasskeySigningConfigurationResolutionError,
  MissingMacPasskeyProvisioningProfileError,
  renderMacPasskeyEntitlements,
  resolveMacFileExclusions,
  resolveMacWebAuthnEntitlements,
  resolveMacPasskeySigningConfiguration,
  resolveMergedStageDependencies,
  resolveBuildOptions,
  ancestorNodeModulesPaths,
  findStorePackageDirectory,
  copyDesktopBuildArtifacts,
  copyDirectoryPreservingSymlinks,
  LinuxBrowserSecretHostError,
  LinuxPackagedAppMissingError,
  LINUX_REQUIRED_RESOURCE_EXECUTABLES,
  MacPackagedAppMissingError,
  stageBrowserSecret,
  validateLinuxPackagedPayload,
  validateMacPackagedPayload,
  stageCursorSdkPlatformPackages,
} from "./build-desktop-artifact.ts";
import { resolveMacSignOptions } from "./sign-macos.ts";
import {
  ReleasePackageManifestError,
  releasePackageFiles,
} from "./update-release-package-versions.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";

const decodeSdkDependencies = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      dependencies: Schema.Record(Schema.String, Schema.String),
      peerDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    }),
  ),
);

// Keeps pnpm from auto-installing TypeScript, a types-only peer, into the app.

function mockProcess(exitCode: number, stdout = "") {
  const encodedStdout = new TextEncoder().encode(stdout);
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(exitCode) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: stdout ? Stream.make(encodedStdout) : Stream.empty,
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

const writeCursorSdkFixture = Effect.fn("test.writeCursorSdkFixture")(function* (
  sourceDir: string,
  indexSource = "module.exports = { Agent: { create() {} }, Cursor: class Cursor {} };",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sdkDir = path.join(sourceDir, "node_modules/@cursor/sdk");
  yield* fs.makeDirectory(path.join(sdkDir, "dist/cjs"), { recursive: true });
  yield* fs.writeFileString(
    path.join(sdkDir, "package.json"),
    JSON.stringify({
      exports: { ".": "./dist/cjs/index.cjs", "./sqlite": "./dist/cjs/sqlite.cjs" },
    }),
  );
  yield* fs.writeFileString(path.join(sdkDir, "dist/cjs/index.cjs"), indexSource);
  yield* fs.writeFileString(
    path.join(sdkDir, "dist/cjs/sqlite.cjs"),
    "module.exports = { SqliteLocalAgentStore: class SqliteLocalAgentStore { static open() {} } };",
  );
});

const makePackagedAppFixture = Effect.fn("test.makePackagedAppFixture")(function* (input: {
  readonly serverEntrySource?: string;
  readonly cursorEntrySource?: string;
  readonly resourcesPath?: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mac-payload-test-" });
  const sourceDir = path.join(tempDir, "app-source");
  const serverEntryPath = path.join(sourceDir, "apps/server/dist/bin.mjs");
  yield* fs.makeDirectory(path.dirname(serverEntryPath), { recursive: true });
  yield* fs.writeFileString(serverEntryPath, input.serverEntrySource ?? "console.log('server');\n");
  yield* writeCursorSdkFixture(sourceDir, input.cursorEntrySource);

  const stageDistDir = path.join(tempDir, "dist");
  const resourcesDir = path.join(
    stageDistDir,
    input.resourcesPath ?? "mac-arm64/T3 Code.app/Contents/Resources",
  );
  yield* fs.makeDirectory(resourcesDir, { recursive: true });
  yield* Effect.promise(() =>
    createPackageWithOptions(sourceDir, path.join(resourcesDir, "app.asar"), {}),
  );
  return { stageDistDir } as const;
});

const elfHeader = (machine: number) => {
  const header = new Uint8Array(64);
  header.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  header[16] = 3;
  header[18] = machine & 0xff;
  header[19] = machine >> 8;
  return header;
};
const ELF_MACHINE_X86_64 = 0x3e;
const ELF_MACHINE_AARCH64 = 0xb7;

const makeLinuxPackagedAppFixture = Effect.fn("test.makeLinuxPackagedAppFixture")(
  function* (input: { readonly nativeElfMachine: number }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-linux-payload-test-" });
    const sourceDir = path.join(tempDir, "app-source");
    const serverEntryPath = path.join(sourceDir, "apps/server/dist/bin.mjs");
    yield* fs.makeDirectory(path.dirname(serverEntryPath), { recursive: true });
    yield* fs.writeFileString(serverEntryPath, "console.log('server');\n");
    const nativePath = path.join(sourceDir, "node_modules/native/addon.node");
    yield* fs.makeDirectory(path.dirname(nativePath), { recursive: true });
    yield* fs.writeFile(nativePath, elfHeader(input.nativeElfMachine));

    // x64 is electron-builder's default Linux arch, staged as plain linux-unpacked.
    const stageDistDir = path.join(tempDir, "dist");
    const resourcesDir = path.join(stageDistDir, "linux-unpacked/resources");
    yield* fs.makeDirectory(resourcesDir, { recursive: true });
    const asarPath = path.join(resourcesDir, "app.asar");
    yield* Effect.promise(() =>
      createPackageWithOptions(sourceDir, asarPath, { unpack: "*.node" }),
    );
    return { stageDistDir } as const;
  },
);

it.layer(NodeServices.layer)("build-desktop-artifact", (it) => {
  it.effect(
    "builds web, server and desktop with the resolved version, restores changed manifests and preserves edits to matching ones",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-desktop-build-version-" });
        const packageJson = `{
          "name": "desktop-version-fixture",
          "version": "0.0.42",
          "scripts": { "build:desktop": "node build.cjs" }
        }`;
        yield* fs.writeFileString(path.join(root, "package.json"), packageJson);
        const version = "0.0.43-nightly.20260920.2018";
        const matchingPath = "packages/contracts/package.json";
        const originals = releasePackageFiles.map((relativePath, index) => ({
          relativePath,
          contents: `{ "version": "${relativePath === matchingPath ? version : `0.0.${index + 1}`}", "name": "${relativePath}" }\r\n`,
        }));
        const afterBuild = originals.map(({ relativePath, contents }) => ({
          relativePath,
          contents:
            relativePath === matchingPath
              ? `${JSON.stringify({ version, name: matchingPath, description: "edited during compilation" })}\n`
              : contents,
        }));
        for (const { relativePath, contents } of originals) {
          const filePath = path.join(root, relativePath);
          yield* fs.makeDirectory(path.dirname(filePath), { recursive: true });
          yield* fs.writeFileString(filePath, contents);
        }
        yield* fs.writeFileString(
          path.join(root, "build.cjs"),
          `require("node:fs").writeFileSync("version.txt", [
            process.env.APP_VERSION,
            require("./apps/web/package.json").version,
            require("./apps/server/package.json").version,
            require("./apps/desktop/package.json").version
          ].join("\\n"));
          const manifest = require("./${matchingPath}");
          manifest.description = "edited during compilation";
          require("node:fs").writeFileSync("${matchingPath}", JSON.stringify(manifest) + "\\n");`,
        );
        yield* buildDesktopBundles(root, version, false);
        assert.equal(
          yield* fs.readFileString(path.join(root, "version.txt")),
          [version, version, version, version].join("\n"),
        );
        for (const { relativePath, contents } of afterBuild) {
          assert.equal(yield* fs.readFileString(path.join(root, relativePath)), contents);
        }
        assert.equal(yield* fs.readFileString(path.join(root, "package.json")), packageJson);
        yield* fs.writeFileString(path.join(root, "build.cjs"), "process.exit(1);");
        const failure = yield* Effect.flip(buildDesktopBundles(root, "0.0.44", false));
        assert.instanceOf(failure, BuildCommandFailedError);
        for (const { relativePath, contents } of afterBuild) {
          assert.equal(yield* fs.readFileString(path.join(root, relativePath)), contents);
        }
        const invalidPath = releasePackageFiles[releasePackageFiles.length - 1]!;
        yield* fs.writeFileString(path.join(root, invalidPath), "invalid manifest");
        // A successful child would leave a marker if partial alignment accidentally starts it.
        yield* fs.writeFileString(
          path.join(root, "build.cjs"),
          'require("node:fs").writeFileSync("unexpected-build.txt", "started");',
        );
        const alignmentFailure = yield* Effect.flip(buildDesktopBundles(root, "0.0.44", false));
        assert.instanceOf(alignmentFailure, ReleasePackageManifestError);
        for (const { relativePath, contents } of afterBuild) {
          assert.equal(
            yield* fs.readFileString(path.join(root, relativePath)),
            relativePath === invalidPath ? "invalid manifest" : contents,
          );
        }
        assert.isFalse(yield* fs.exists(path.join(root, "unexpected-build.txt")));
        assert.isFalse(yield* fs.exists(path.join(root, ".desktop-build.lock")));
        assert.equal(yield* fs.readFileString(path.join(root, "package.json")), packageJson);
      }),
  );

  it.effect("omits update feeds for pull request preview builds", () =>
    Effect.gen(function* () {
      const preview = yield* createBuildConfig(
        "mac",
        "dmg",
        "0.0.33-pr.8182.1",
        false,
        false,
        undefined,
        undefined,
      );
      const release = yield* createBuildConfig(
        "mac",
        "dmg",
        "0.0.33",
        false,
        false,
        undefined,
        undefined,
      );

      const previewChannel = yield* createBuildConfig(
        "mac",
        "dmg",
        "0.0.41-preview.20260912.1589",
        false,
        false,
        undefined,
        undefined,
      );

      assert.isNull(preview.publish);
      assert.isNull(previewChannel.publish);
      const standalone = yield* createBuildConfig(
        "mac",
        "dmg",
        "0.0.33",
        false,
        false,
        undefined,
        undefined,
      ).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: {
                GITHUB_REPOSITORY: "uiliugang/t3code",
                T3CODE_DESKTOP_DISABLE_UPDATE_FEED: "true",
              },
            }),
          ),
        ),
      );
      assert.isNull(standalone.publish);
      assert.deepNestedPropertyVal(standalone, "mac.target", ["dmg"]);
      assert.deepNestedPropertyVal(release, "mac.target", ["dmg", "zip"]);
      assert.deepStrictEqual(release.publish, [
        {
          provider: "github",
          owner: "pingdotgg",
          repo: "t3code",
          releaseType: "release",
        },
      ]);
    }).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({ env: { GITHUB_REPOSITORY: "pingdotgg/t3code" } }),
        ),
      ),
    ),
  );

  it.effect("keeps the fork Linux release's update feed pointed at its own repository", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workflow = yield* Schema.decodeEffect(
        fromYaml(
          Schema.Struct({
            jobs: Schema.Struct({
              linux: Schema.Struct({
                env: Schema.Record(Schema.String, Schema.String),
                steps: Schema.Array(
                  Schema.Struct({
                    with: Schema.optional(Schema.Struct({ path: Schema.optional(Schema.String) })),
                  }),
                ),
              }),
              publish: Schema.Struct({
                steps: Schema.Array(Schema.Struct({ run: Schema.optional(Schema.String) })),
              }),
            }),
          }),
        ),
      )(
        yield* fs.readFileString(
          NodePath.join(import.meta.dirname, "../.github/workflows/fork-release.yml"),
        ),
      );
      const config = yield* createBuildConfig(
        "linux",
        "AppImage",
        "0.0.4",
        false,
        false,
        undefined,
        undefined,
      ).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: {
                ...workflow.jobs.linux.env,
                GITHUB_REPOSITORY: "uiliugang/t3code",
                T3CODE_DESKTOP_UPDATE_REPOSITORY: "uiliugang/t3code",
              },
            }),
          ),
        ),
      );
      assert.deepStrictEqual(config.publish, [
        { provider: "github", owner: "uiliugang", repo: "t3code", releaseType: "release" },
      ]);
      const uploadPaths = workflow.jobs.linux.steps.flatMap(
        (step) => step.with?.path?.split("\n") ?? [],
      );
      const publishCommands = workflow.jobs.publish.steps.flatMap(
        (step) => step.run?.split("\n") ?? [],
      );
      const checksumFiles =
        publishCommands.find((command) => command.startsWith("sha256sum "))?.split(/\s+/) ?? [];
      const releaseFiles =
        publishCommands.find((command) => command.startsWith("gh release create "))?.split(/\s+/) ??
        [];
      const targets = ["AppImage", "deb"];
      assert.deepNestedPropertyVal(config, "linux.target", targets);
      for (const target of targets) {
        const glob = `*.${target}`;
        assert.include(uploadPaths, `release/${glob}`);
        assert.include(checksumFiles, glob);
        assert.include(releaseFiles, glob);
      }
    }),
  );

  it.effect("unpacks web fonts and device models for macOS differential updates", () =>
    Effect.gen(function* () {
      for (const [platform, target] of [
        ["mac", "zip"],
        ["linux", "AppImage"],
      ] as const) {
        const config = yield* createBuildConfig(
          platform,
          target,
          "1.2.3",
          false,
          false,
          undefined,
          undefined,
        );
        const unpacked = (file: string) =>
          (config.asarUnpack as string[]).some((glob) => NodePath.matchesGlob(file, glob));
        for (const ext of ["otf", "ttf", "woff", "woff2", "glb"]) {
          assert.equal(
            unpacked(`apps/server/dist/client/assets/example.${ext}`),
            platform === "mac",
          );
        }
        assert.isFalse(unpacked("apps/server/dist/client/assets/parser.wasm"));
        assert.isFalse(unpacked("apps/server/dist/client/assets/main.js"));
        assert.isFalse(unpacked("node_modules/example/font.ttf"));
      }
    }),
  );

  it.effect("names the Electron window class in the Linux desktop entry", () =>
    Effect.gen(function* () {
      const linux = yield* createBuildConfig(
        "linux",
        "AppImage",
        "0.0.33",
        false,
        false,
        undefined,
        undefined,
      );

      assert.nestedPropertyVal(linux, "linux.desktop.entry.StartupWMClass", "com.t3tools.T3Code");
    }),
  );

  it.effect("packages every platform with Node inspector flags off and run-as-Node left on", () =>
    Effect.gen(function* () {
      const fuses = (platform: "mac" | "linux", target: string, signed: boolean) =>
        createBuildConfig(platform, target, "0.0.33", signed, false, undefined, undefined).pipe(
          Effect.map((config) => config.electronFuses),
        );

      // The desktop app starts its server and the `t3` shim by running its own binary as Node.
      assert.deepEqual(yield* fuses("linux", "AppImage", false), {
        enableNodeCliInspectArguments: false,
        resetAdHocDarwinSignature: false,
      });
      // Nothing signs an unsigned macOS build after the flip, so the flip re-signs it ad hoc.
      assert.deepEqual(yield* fuses("mac", "dmg", false), {
        enableNodeCliInspectArguments: false,
        resetAdHocDarwinSignature: true,
      });
      assert.deepEqual(yield* fuses("mac", "dmg", true), {
        enableNodeCliInspectArguments: false,
        resetAdHocDarwinSignature: false,
      });
    }),
  );

  it.effect("names updatable AppImages without a version and apart per channel", () =>
    Effect.gen(function* () {
      const appImageName = (version: string) =>
        createBuildConfig("linux", "AppImage", version, false, false, undefined, undefined).pipe(
          Effect.map((config) => (config.appImage as { artifactName: string }).artifactName),
        );

      const stable = yield* appImageName("0.0.37");
      const nightly = yield* appImageName("0.0.38-nightly.20261026.3740");

      assert.notInclude(stable, "${version}");
      assert.notInclude(nightly, "${version}");
      assert.notEqual(stable, nightly);
    }).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({ env: { GITHUB_REPOSITORY: "pingdotgg/t3code" } }),
        ),
      ),
    ),
  );

  // pnpm writes "set this to true or false" placeholders into allowBuilds when a
  // tarball changes. pnpm ignores them, but the release build decode rejects them.
  it.effect("decodes the repo allowBuilds and every file: tarball it names exists", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { allowBuilds = {} } = yield* readWorkspaceConfig();
      const repoRoot = path.join(import.meta.dirname, "..");
      for (const key of Object.keys(allowBuilds)) {
        const tarball = key.split("@file:")[1]?.replace(/\(patch_hash=[a-f0-9]+\)$/, "");
        if (tarball === undefined) continue;
        assert.isTrue(
          yield* fs.exists(path.join(repoRoot, tarball)),
          `allowBuilds names a missing tarball: ${key}`,
        );
      }
    }),
  );

  it("stages Cursor's Zod peer dependency in standalone desktop packages", () => {
    const dependencies = resolveMergedStageDependencies({
      platform: "mac",
      serverDependencies: serverPackageJson.dependencies,
      desktopDependencies: {},
      arch: "arm64",
      fffNodeVersion: serverPackageJson.dependencies["@ff-labs/fff-node"],
    });
    assert.property(dependencies, "zod");
  });

  it.effect("ad-hoc signs local macOS builds without the hardened runtime", () =>
    Effect.gen(function* () {
      const config = yield* createBuildConfig(
        "mac",
        "dmg",
        "0.1.3-preview.20261027.2",
        false,
        false,
        undefined,
        undefined,
      );
      const mac = config.mac as Record<string, unknown>;
      assert.equal(mac.identity, "-");
      assert.equal(mac.hardenedRuntime, false);
      assert.equal(mac.notarize, false);
    }),
  );

  it("stages only the externals of both bundles in merged packages", () => {
    assert.deepStrictEqual(
      resolveMergedStageDependencies({
        platform: "mac",
        serverDependencies: {
          "@cursor/sdk": "1.0.22",
          "@anthropic-ai/claude-agent-sdk": "^0.3.170",
          "@ff-labs/fff-node": "0.9.4",
          "@opencode-ai/sdk": "^1.3.15",
          "@pierre/diffs": "1.3.0",
          "node-pty": "1.1.0",
        },
        desktopDependencies: {
          "@napi-rs/keyring": "1.3.0",
          "playwright-core": "1.60.0",
        },
        arch: "arm64",
        fffNodeVersion: "0.9.4",
      }),
      {
        "@cursor/sdk": "1.0.22",
        "@ff-labs/fff-node": "0.9.4",
        "node-pty": "1.1.0",
        "@napi-rs/keyring": "1.3.0",
        "playwright-core": "1.60.0",
        "@ff-labs/fff-bin-darwin-arm64": "0.9.4",
      },
    );

    assert.deepStrictEqual(
      resolveMergedStageDependencies({
        platform: "linux",
        serverDependencies: { "@ff-labs/fff-node": "0.9.4", "node-pty": "1.1.0", effect: "4.0.0" },
        desktopDependencies: { "@napi-rs/keyring": "1.3.0" },
        arch: "x64",
        fffNodeVersion: "0.9.4",
      }),
      {
        "@ff-labs/fff-node": "0.9.4",
        "node-pty": "1.1.0",
        "@napi-rs/keyring": "1.3.0",
        "@ff-labs/fff-bin-linux-x64-gnu": "0.9.4",
      },
    );
  });

  it("excludes unused SDK formats and build resources while retaining runtime assets", () => {
    const excluded = [
      "node_modules/@cursor/sdk/dist/esm/index.js",
      "node_modules/@cursor/sdk/dist/bundled/index.js",
      "apps/desktop/prod-resources/dmg/dmg-background-latest.png",
      "apps/desktop/prod-resources/linux/com.t3tools.t3code.metainfo.xml",
      "apps/desktop/prod-resources/icon.icns",
      "apps/desktop/prod-resources/resource-monitor/t3-resource-monitor",
    ];
    const retained = [
      "node_modules/@cursor/sdk/package.json",
      "node_modules/@cursor/sdk/LICENSE.md",
      "node_modules/@cursor/sdk/dist/cjs/index.js",
      "node_modules/@cursor/sdk/dist/cjs/sqlite.js",
      "node_modules/@cursor/sdk/dist/cjs/587.js",
      "apps/desktop/prod-resources/icon.png",
    ];
    const globs = DESKTOP_FILE_EXCLUSIONS.map((glob) => glob.slice(1));
    for (const file of excluded) {
      assert.isTrue(
        globs.some((glob) => NodePath.matchesGlob(file, glob)),
        file,
      );
    }
    for (const file of retained) {
      assert.isFalse(
        globs.some((glob) => NodePath.matchesGlob(file, glob)),
        file,
      );
    }
  });

  it.effect("loads the real Cursor SDK and opens SQLite after pruning its packaged formats", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cursor-package-test-" });
        const serverRequire = NodeModule.createRequire(
          new URL("../apps/server/package.json", import.meta.url),
        );
        const sdkRoot = path.dirname(
          path.dirname(path.dirname(serverRequire.resolve("@cursor/sdk"))),
        );
        const source = path.join(root, "source");
        const sdkDestination = path.join(source, "node_modules/@cursor/sdk");
        yield* Effect.promise(() => NodeFSP.cp(sdkRoot, sdkDestination, { recursive: true }));
        const archive = path.join(root, "app.asar");
        yield* Effect.promise(() =>
          createPackageWithOptions(source, archive, {
            globOptions: {
              cwd: source,
              ignore: DESKTOP_FILE_EXCLUSIONS.map((glob) => glob.slice(1)),
            },
          }),
        );
        const probe = path.join(root, "probe");
        yield* Effect.sync(() => extractAll(archive, probe));
        const probeModules = path.join(probe, "node_modules");
        const manifest = yield* decodeSdkDependencies(
          yield* fs.readFileString(path.join(sdkRoot, "package.json")),
        );
        // Only dependencies are linked to the install; the SDK under test is the pruned archive copy.
        for (const name of Object.keys({
          ...manifest.dependencies,
          ...manifest.peerDependencies,
        })) {
          const packageJson = NodeModule.findPackageJSON(name, path.join(sdkRoot, "package.json"));
          if (packageJson === undefined) throw new Error(`Cannot resolve SDK dependency ${name}`);
          const target = yield* fs.realPath(path.dirname(packageJson));
          const link = path.join(probeModules, name);
          yield* fs.makeDirectory(path.dirname(link), { recursive: true });
          yield* fs.symlink(target, link);
        }
        assert.isFalse(yield* fs.exists(path.join(probeModules, "@cursor/sdk/dist/esm/index.js")));
        assert.isFalse(
          yield* fs.exists(path.join(probeModules, "@cursor/sdk/dist/bundled/index.js")),
        );
        const handle = yield* spawner.spawn(
          ChildProcess.make(
            process.execPath,
            [
              "--no-global-search-paths",
              "--input-type=commonjs",
              "-e",
              `
const requireSdk = require("node:module").createRequire(process.argv[1]);
const { Agent, Cursor } = requireSdk("@cursor/sdk");
const { SqliteLocalAgentStore } = requireSdk("@cursor/sdk/sqlite");
if (typeof Agent.create !== "function" || typeof Cursor !== "function") throw Error("Invalid SDK exports");
SqliteLocalAgentStore.open({ workspaceRef: process.cwd(), stateRoot: require("node:path").join(process.cwd(), "state") })
  .then((store) => store.dispose()).then(() => console.log("Cursor SDK and SQLite OK"))
  .catch((error) => { console.error(error); process.exitCode = 1; });
`,
              path.join(probeModules, "@cursor/sdk/package.json"),
            ],
            { cwd: probe, env: { ...process.env, NODE_PATH: "" }, stdout: "pipe", stderr: "pipe" },
          ),
        );
        const [exitCode, stdout, stderr] = yield* Effect.all(
          [handle.exitCode, Stream.runCollect(handle.stdout), Stream.runCollect(handle.stderr)],
          { concurrency: "unbounded" },
        );
        const output = [...stdout, ...stderr]
          .map((bytes) => new TextDecoder().decode(bytes))
          .join("");
        assert.equal(exitCode, 0, output);
        assert.include(output, "Cursor SDK and SQLite OK");
      }),
    ),
  );

  it.effect("ships Cursor platform assets outside asar for spawning and native loading", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cursor-helpers-" });
        const nodeModules = path.join(root, "node_modules");
        const destination = path.join(root, "resources/node_modules/@cursor");
        const cursorDirectory = symlinksSupported
          ? path.join(root, "store/@cursor")
          : path.join(nodeModules, "@cursor");
        yield* fs.makeDirectory(path.join(cursorDirectory, "sdk"), { recursive: true });
        if (symlinksSupported) {
          yield* fs.makeDirectory(path.join(nodeModules, "@cursor"), { recursive: true });
          yield* fs.symlink(
            path.join(cursorDirectory, "sdk"),
            path.join(nodeModules, "@cursor/sdk"),
          );
        }
        const helpers = [
          "sdk-darwin-arm64/bin/rg",
          "sdk-darwin-arm64/bin/cursorsandbox",
          "sdk-darwin-arm64/vendor/tree-sitter/index.js",
          "sdk-darwin-arm64/vendor/tree-sitter/binding.node",
          "sdk-darwin-arm64/vendor/tree-sitter-bash/binding.node",
          "sdk-darwin-arm64/package.json",
          "sdk-linux-x64/bin/rg",
        ];
        for (const helper of helpers) {
          const source = path.join(cursorDirectory, helper);
          yield* fs.makeDirectory(path.dirname(source), { recursive: true });
          yield* fs.writeFileString(source, "fixture helper", { mode: 0o755 });
        }
        const retired = path.join(cursorDirectory, "sdk-win32-x64/bin");
        yield* fs.makeDirectory(retired, { recursive: true });
        yield* fs.writeFileString(path.join(retired, "rg.exe"), "must not ship");
        yield* stageCursorSdkPlatformPackages(nodeModules, destination);
        assert.isFalse(yield* fs.exists(path.join(destination, "sdk-win32-x64")));

        for (const helper of helpers) {
          assert.equal(yield* fs.readFileString(path.join(destination, helper)), "fixture helper");
          const packagedPath = `node_modules/@cursor/${helper}`;
          assert.isTrue(
            DESKTOP_FILE_EXCLUSIONS.some((glob) =>
              NodePath.matchesGlob(packagedPath, glob.slice(1)),
            ),
          );
        }
      }),
    ),
  );

  it("drops the other architecture's Darwin prebuilds from single-architecture Mac builds", () => {
    const excludes = (arch: "arm64" | "x64" | "universal", file: string) =>
      resolveMacFileExclusions(arch).some((glob) => NodePath.matchesGlob(file, glob.slice(1)));
    const x64 = [
      "node_modules/node-pty/prebuilds/darwin-x64/pty.node",
      "node_modules/objc-js/prebuilds/darwin-x64/node.napi.node",
    ];
    const arm64 = [
      "node_modules/node-pty/prebuilds/darwin-arm64/pty.node",
      "node_modules/objc-js/prebuilds/darwin-arm64/node.napi.armv8.node",
    ];

    for (const file of x64) {
      assert.isTrue(excludes("arm64", file), file);
      assert.isFalse(excludes("x64", file), file);
      assert.isFalse(excludes("universal", file), file);
    }
    for (const file of arm64) {
      assert.isTrue(excludes("x64", file), file);
      assert.isFalse(excludes("arm64", file), file);
      assert.isFalse(excludes("universal", file), file);
    }
  });

  it.effect("refuses a Linux build on a host that cannot build the browser secret helper", () => {
    const commands: Array<{ readonly command: string }> = [];
    const spawnerLayer = Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) => {
        commands.push(command as unknown as (typeof commands)[number]);
        return Effect.succeed(mockProcess(0));
      }),
    );

    return Effect.gen(function* () {
      const error = yield* stageBrowserSecret({
        repoRoot: "/repo",
        stageResourcesDir: "/stage/resources",
        platform: "linux",
        arch: "x64",
        verbose: false,
      }).pipe(Effect.flip);
      assert.instanceOf(error, LinuxBrowserSecretHostError);
      assert.equal(error.hostPlatform, "darwin");
      assert.include(error.message, "Linux host");
      assert.lengthOf(commands, 0);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          spawnerLayer,
          Layer.succeed(HostProcess.Platform, "darwin"),
          Layer.succeed(HostProcess.Architecture, "arm64"),
        ),
      ),
    );
  });

  it.effect("rejects a Linux x64 app whose unpacked native is an aarch64 ELF", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeLinuxPackagedAppFixture({
          nativeElfMachine: ELF_MACHINE_AARCH64,
        });
        const exit = yield* validateLinuxPackagedPayload({
          stageDistDir: fixture.stageDistDir,
        }).pipe(Effect.exit);

        assert.isTrue(Exit.isFailure(exit), "validation accepted an aarch64 native in the x64 app");
        if (Exit.isFailure(exit)) {
          assert.include(Cause.pretty(exit.cause), "node_modules/native/addon.node");
        }
      }),
    ),
  );

  it.effect("rejects a macOS app whose packaged server bundle cannot resolve", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makePackagedAppFixture({
          serverEntrySource: 'import "t3code-deliberately-missing-package";\n',
        });
        const error = yield* validateMacPackagedPayload({
          stageDistDir: fixture.stageDistDir,
        }).pipe(Effect.flip);

        assert.instanceOf(error, BundleNotSelfContainedError);
        assert.include(error.output, "t3code-deliberately-missing-package");
      }),
    ),
  );

  it.effect("accepts a macOS app whose packaged server bundle resolves", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makePackagedAppFixture({});
        yield* validateMacPackagedPayload({ stageDistDir: fixture.stageDistDir });
      }),
    ),
  );

  it.effect.each([
    'require("./missing-chunk.cjs");',
    'require("../esm/index.js");',
    "module.exports = {};",
  ])("rejects a packaged Cursor SDK with an unusable CJS entry: %s", (cursorEntrySource) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makePackagedAppFixture({ cursorEntrySource });
        const error = yield* validateMacPackagedPayload({
          stageDistDir: fixture.stageDistDir,
        }).pipe(Effect.flip);
        assert.instanceOf(error, BundleNotSelfContainedError);
        assert.include(error.output, "cursor");
      }),
    ),
  );

  it.effect("never runs an untrusted macOS bundle", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const marker = path.join(yield* fs.makeTempDirectoryScoped(), "ran");
        const fixture = yield* makePackagedAppFixture({
          serverEntrySource: `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "");\n`,
        });
        yield* validateMacPackagedPayload({ stageDistDir: fixture.stageDistDir });
        assert.isFalse(yield* fs.exists(marker));
      }),
    ).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({ env: { T3CODE_DESKTOP_UNTRUSTED_BUNDLE: "true" } }),
        ),
      ),
    ),
  );

  it.effect("packages the macOS preview's PR bundle as untrusted", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workflow = yield* fs.readFileString(
        yield* path.fromFileUrl(
          new URL("../.github/workflows/desktop-macos-preview-publish.yml", import.meta.url),
        ),
      );
      const { jobs } = yield* Schema.decodeEffect(
        fromYaml(
          Schema.Struct({
            jobs: Schema.Record(
              Schema.String,
              Schema.Struct({
                uses: Schema.optional(Schema.String),
                with: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
              }),
            ),
          }),
        ),
      )(workflow);
      const packaging = Object.values(jobs).filter(
        (job) => job.uses === "./.github/workflows/release-desktop.yml",
      );
      assert.isNotEmpty(packaging);
      for (const job of packaging) assert.strictEqual(job.with?.untrusted_bundle, true);
    }),
  );

  it.effect("rejects a macOS stage without a packaged app", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stageDistDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mac-payload-test-" });
        const error = yield* validateMacPackagedPayload({ stageDistDir }).pipe(Effect.flip);

        assert.instanceOf(error, MacPackagedAppMissingError);
      }),
    ),
  );

  it.effect("rejects a macOS app without app.asar", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stageDistDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mac-payload-test-" });
        yield* fs.makeDirectory(`${stageDistDir}/mac-arm64/T3 Code.app/Contents/Resources`, {
          recursive: true,
        });
        const error = yield* validateMacPackagedPayload({ stageDistDir }).pipe(Effect.flip);

        assert.instanceOf(error, BundleNotSelfContainedError);
      }),
    ),
  );

  it.effect("rejects a Linux app whose packaged server bundle cannot resolve", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const hostArch = yield* HostProcess.Architecture;
        const isArm64 = hostArch === "arm64";
        const resourcesPath = isArm64
          ? "linux-arm64-unpacked/resources"
          : "linux-unpacked/resources";
        const fixture = yield* makePackagedAppFixture({
          resourcesPath,
          serverEntrySource: 'import "t3code-deliberately-missing-package";\n',
        });
        const helperMachine = isArm64 ? ELF_MACHINE_AARCH64 : ELF_MACHINE_X86_64;
        for (const helper of LINUX_REQUIRED_RESOURCE_EXECUTABLES) {
          const helperPath = path.join(fixture.stageDistDir, resourcesPath, ...helper.split("/"));
          yield* fs.makeDirectory(path.dirname(helperPath), { recursive: true });
          yield* fs.writeFile(helperPath, elfHeader(helperMachine));
        }
        const error = yield* validateLinuxPackagedPayload({
          stageDistDir: fixture.stageDistDir,
        }).pipe(Effect.flip);
        assert.instanceOf(error, BundleNotSelfContainedError);
        assert.include(error.output, "t3code-deliberately-missing-package");

        const emptyStage = yield* fs.makeTempDirectoryScoped({ prefix: "t3-linux-payload-test-" });
        const missing = yield* validateLinuxPackagedPayload({ stageDistDir: emptyStage }).pipe(
          Effect.flip,
        );
        assert.instanceOf(missing, LinuxPackagedAppMissingError);
      }),
    ),
  );

  it("derives macOS passkey signing configuration from the Clerk publishable key", () => {
    const configuration = resolveMacPasskeySigningConfiguration({
      T3CODE_APPLE_TEAM_ID: "abc1234567",
      T3CODE_MACOS_PROVISIONING_PROFILE: "/tmp/t3code.provisionprofile",
      T3CODE_CLERK_PUBLISHABLE_KEY: `pk_test_${btoa("example.clerk.accounts.dev$")}`,
    });

    assert.deepStrictEqual(configuration, {
      appId: "com.t3tools.t3code",
      teamId: "ABC1234567",
      rpDomains: ["example.clerk.accounts.dev"],
      provisioningProfilePath: "/tmp/t3code.provisionprofile",
    });
  });

  it("normalizes explicit macOS passkey RP domains and renders required entitlements", () => {
    const configuration = resolveMacPasskeySigningConfiguration({
      T3CODE_APPLE_TEAM_ID: "ABC1234567",
      T3CODE_MACOS_PROVISIONING_PROFILE: "/tmp/t3code.provisionprofile",
      T3CODE_CLERK_PASSKEY_RP_DOMAINS:
        " Clerk.Example.com,example.clerk.accounts.dev,clerk.example.com ",
    });
    const entitlements = renderMacPasskeyEntitlements(configuration, {
      touchIdKeychainAccessGroup: undefined,
      browserPasskeys: false,
    });

    assert.deepStrictEqual(configuration.rpDomains, [
      "clerk.example.com",
      "example.clerk.accounts.dev",
    ]);
    assert.include(entitlements, "<string>ABC1234567.com.t3tools.t3code</string>");
    assert.include(entitlements, "<string>webcredentials:clerk.example.com</string>");
    assert.include(entitlements, "<string>webcredentials:example.clerk.accounts.dev</string>");
    assert.include(entitlements, "<key>com.apple.security.cs.allow-jit</key>");
    assert.match(
      entitlements,
      /<key>com\.apple\.security\.automation\.apple-events<\/key>\s*<true\/>/u,
    );
    assert.match(entitlements, /<key>com\.apple\.security\.device\.camera<\/key>\s*<true\/>/u);
    assert.match(entitlements, /<key>com\.apple\.security\.device\.audio-input<\/key>\s*<true\/>/u);
    assert.notInclude(entitlements, "keychain-access-groups");
    assert.notInclude(entitlements, "com.apple.developer.web-browser.public-key-credential");
  });

  it("grants in-app browser passkey entitlements only when the provisioning profile does", () => {
    const configuration = { appId: "com.t3tools.t3code", teamId: "ABC1234567" };
    const profile = (entitlements: string, outside = "") =>
      `0\x82\x1f\x9a\x06\t*\x86H<?xml version="1.0"?><plist version="1.0"><dict>${outside}<key>Entitlements</key><dict>${entitlements}</dict></dict></plist>\x00\x01`;
    const teamWildcardGroups = `<key>keychain-access-groups</key>
      <array>
        <string>ABC1234567.*</string>
        <string>com.apple.token</string>
      </array>`;

    assert.deepStrictEqual(resolveMacWebAuthnEntitlements(profile(""), configuration), {
      touchIdKeychainAccessGroup: undefined,
      browserPasskeys: false,
    });
    assert.deepStrictEqual(
      resolveMacWebAuthnEntitlements(
        profile("<key>keychain-access-groups</key><array><string>OTHERTEAM1.*</string></array>"),
        configuration,
      ),
      { touchIdKeychainAccessGroup: undefined, browserPasskeys: false },
    );
    assert.deepStrictEqual(
      resolveMacWebAuthnEntitlements(
        profile(
          `<!-- ${teamWildcardGroups}
          <key>com.apple.developer.web-browser.public-key-credential</key><true/> -->
          <key>com.apple.developer.web-browser.public-key-credential</key><false/>`,
          teamWildcardGroups,
        ),
        configuration,
      ),
      { touchIdKeychainAccessGroup: undefined, browserPasskeys: false },
    );
    assert.deepStrictEqual(
      resolveMacWebAuthnEntitlements(
        profile(
          `${teamWildcardGroups}
          <key>com.apple.developer.web-browser.public-key-credential</key>
          <true/>`,
        ),
        configuration,
      ),
      {
        touchIdKeychainAccessGroup: "ABC1234567.com.t3tools.t3code.webauthn",
        browserPasskeys: true,
      },
    );

    const entitlements = renderMacPasskeyEntitlements(
      { ...configuration, rpDomains: ["clerk.example.com"], provisioningProfilePath: "" },
      resolveMacWebAuthnEntitlements(
        profile(
          `${teamWildcardGroups}<key>com.apple.developer.web-browser.public-key-credential</key><true/>`,
        ),
        configuration,
      ),
    );
    assert.match(
      entitlements,
      /<key>keychain-access-groups<\/key>\s*<array>\s*<string>ABC1234567\.com\.t3tools\.t3code\.webauthn<\/string>\s*<\/array>/u,
    );
    assert.match(
      entitlements,
      /<key>com\.apple\.developer\.web-browser\.public-key-credential<\/key>\s*<true\/>/u,
    );
  });

  it("rejects incomplete macOS passkey signing configuration", () => {
    const captureError = (env: Readonly<Record<string, string | undefined>>) => {
      try {
        resolveMacPasskeySigningConfiguration(env);
      } catch (error) {
        return error;
      }
      return assert.fail("Expected passkey signing configuration to fail.");
    };

    const missingProfileError = captureError({
      T3CODE_APPLE_TEAM_ID: "ABC1234567",
      T3CODE_CLERK_PASSKEY_RP_DOMAINS: "example.clerk.accounts.dev",
    });
    assert.instanceOf(missingProfileError, MissingMacPasskeyProvisioningProfileError);
    assert.equal(
      missingProfileError.message,
      "T3CODE_MACOS_PROVISIONING_PROFILE must point to an Associated Domains provisioning profile.",
    );

    const unsafeDomain =
      "https://domain-user:domain-secret@example.clerk.accounts.dev/path?token=query-secret";
    const invalidDomainError = captureError({
      T3CODE_APPLE_TEAM_ID: "ABC1234567",
      T3CODE_MACOS_PROVISIONING_PROFILE: "/tmp/t3code.provisionprofile",
      T3CODE_CLERK_PASSKEY_RP_DOMAINS: unsafeDomain,
    });
    assert.instanceOf(invalidDomainError, InvalidMacPasskeyRpDomainError);
    assert.equal(invalidDomainError.reason, "scheme-not-allowed");
    assert.equal(invalidDomainError.inputLength, unsafeDomain.length);
    assert.equal(invalidDomainError.message, "Invalid passkey RP domain (scheme-not-allowed).");
    assert.notProperty(invalidDomainError, "domain");
    assert.notProperty(invalidDomainError, "cause");
    const serializedInvalidDomainError = JSON.stringify(invalidDomainError);
    assert.notInclude(serializedInvalidDomainError, unsafeDomain);
    assert.notInclude(serializedInvalidDomainError, "domain-user");
    assert.notInclude(serializedInvalidDomainError, "domain-secret");
    assert.notInclude(serializedInvalidDomainError, "query-secret");
    assert.throws(
      () =>
        resolveMacPasskeySigningConfiguration({
          T3CODE_APPLE_TEAM_ID: "ABC1234567",
          T3CODE_MACOS_PROVISIONING_PROFILE: "/tmp/t3code.provisionprofile",
          T3CODE_CLERK_PASSKEY_RP_DOMAINS: "example.clerk.accounts.dev:8443",
        }),
      /Invalid passkey RP domain/u,
    );
    const invalidPublishableKeyError = captureError({
      T3CODE_APPLE_TEAM_ID: "ABC1234567",
      T3CODE_MACOS_PROVISIONING_PROFILE: "/tmp/t3code.provisionprofile",
      T3CODE_CLERK_PUBLISHABLE_KEY: "pk_test_%",
    });
    assert.instanceOf(invalidPublishableKeyError, InvalidMacPasskeyPublishableKeyError);
    assert.ok(invalidPublishableKeyError.cause);
    assert.equal(invalidPublishableKeyError.message, "T3CODE_CLERK_PUBLISHABLE_KEY is invalid.");
    assert.notProperty(invalidPublishableKeyError, "publishableKey");
    assert.notInclude(invalidPublishableKeyError.message, "pk_test_%");
  });

  it("wraps unknown passkey signing configuration defects without copying cause text", () => {
    const secret = "pk_test_do-not-retain";
    const cause = new Error(secret);
    const error = MacPasskeySigningConfigurationResolutionError.fromCause(cause);

    assert.instanceOf(error, MacPasskeySigningConfigurationResolutionError);
    assert.strictEqual(error.cause, cause);
    assert.equal(error.message, "Failed to resolve macOS passkey signing configuration.");
    assert.notInclude(error.message, secret);
  });

  it.effect("rejects universal builds on Linux before staging binaries", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        resolveBuildOptions({
          platform: Option.some("linux"),
          target: Option.none(),
          arch: Option.some("universal"),
          buildVersion: Option.none(),
          outputDir: Option.none(),
          skipBuild: Option.none(),
          keepStage: Option.none(),
          signed: Option.none(),
          verbose: Option.none(),
          mockUpdates: Option.none(),
          mockUpdateServerPort: Option.none(),
        }),
      );
      assert.instanceOf(error, UnsupportedDesktopBuildArchitectureError);
      assert.deepStrictEqual(error.supportedArchitectures, ["x64", "arm64"]);
    }),
  );

  it.effect("preserves explicit false boolean flags over true env defaults", () =>
    Effect.gen(function* () {
      const resolved = yield* resolveBuildOptions({
        platform: Option.some("mac"),
        target: Option.none(),
        arch: Option.some("arm64"),
        buildVersion: Option.none(),
        outputDir: Option.some("release-test"),
        skipBuild: Option.some(false),
        keepStage: Option.some(false),
        signed: Option.some(false),
        verbose: Option.some(false),
        mockUpdates: Option.some(false),
        mockUpdateServerPort: Option.none(),
      }).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: {
                T3CODE_DESKTOP_SKIP_BUILD: "true",
                T3CODE_DESKTOP_KEEP_STAGE: "true",
                T3CODE_DESKTOP_SIGNED: "true",
                T3CODE_DESKTOP_VERBOSE: "true",
                T3CODE_DESKTOP_MOCK_UPDATES: "true",
              },
            }),
          ),
        ),
      );

      assert.equal(resolved.skipBuild, false);
      assert.equal(resolved.keepStage, false);
      assert.equal(resolved.signed, false);
      assert.equal(resolved.verbose, false);
      assert.equal(resolved.mockUpdates, false);
    }),
  );

  it.effect("configures macOS ad-hoc, self-signed, and Apple signed modes distinctly", () =>
    Effect.gen(function* () {
      const envLayer = ConfigProvider.layer(
        ConfigProvider.fromEnv({ env: { GITHUB_REPOSITORY: "uiliugang/t3code" } }),
      );
      const adHoc = yield* createBuildConfig(
        "mac",
        "dmg",
        "0.2.8-nightly.20261216.1",
        false,
        false,
        undefined,
        undefined,
        "arm64",
        false,
      ).pipe(Effect.provide(envLayer));
      const selfSigned = yield* createBuildConfig(
        "mac",
        "dmg",
        "0.2.8-nightly.20261216.1",
        false,
        false,
        undefined,
        undefined,
        "arm64",
        true,
      ).pipe(Effect.provide(envLayer));
      const appleSigned = yield* createBuildConfig(
        "mac",
        "dmg",
        "0.2.8-nightly.20261216.1",
        true,
        false,
        undefined,
        undefined,
        "arm64",
        false,
      ).pipe(Effect.provide(envLayer));

      assert.nestedPropertyVal(adHoc, "electronFuses.resetAdHocDarwinSignature", true);
      assert.nestedPropertyVal(adHoc, "mac.identity", "-");
      assert.nestedPropertyVal(adHoc, "mac.hardenedRuntime", false);
      assert.nestedPropertyVal(adHoc, "mac.notarize", false);
      assert.notNestedProperty(adHoc, "mac.sign");

      assert.nestedPropertyVal(selfSigned, "electronFuses.resetAdHocDarwinSignature", false);
      assert.match(
        String((selfSigned.mac as { sign?: unknown }).sign ?? ""),
        /scripts\/sign-macos\.ts$/u,
      );
      assert.nestedPropertyVal(selfSigned, "mac.hardenedRuntime", false);
      assert.nestedPropertyVal(selfSigned, "mac.notarize", false);
      assert.nestedPropertyVal(selfSigned, "mac.timestamp", "none");
      assert.notNestedProperty(selfSigned, "mac.identity");
      assert.deepStrictEqual(selfSigned.publish, [
        {
          provider: "github",
          owner: "uiliugang",
          repo: "t3code",
          releaseType: "prerelease",
          channel: "nightly",
        },
      ]);

      assert.nestedPropertyVal(appleSigned, "electronFuses.resetAdHocDarwinSignature", false);
      assert.match(
        String((appleSigned.mac as { sign?: unknown }).sign ?? ""),
        /scripts\/sign-macos\.ts$/u,
      );
      assert.notNestedProperty(appleSigned, "mac.hardenedRuntime");
      assert.notNestedProperty(appleSigned, "mac.notarize");
      assert.notNestedProperty(appleSigned, "mac.timestamp");

      const conflict = yield* Effect.flip(
        resolveBuildOptions({
          platform: Option.some("mac"),
          target: Option.none(),
          arch: Option.some("arm64"),
          buildVersion: Option.none(),
          outputDir: Option.none(),
          skipBuild: Option.none(),
          keepStage: Option.none(),
          signed: Option.some(true),
          selfSigned: Option.some(true),
          verbose: Option.none(),
          mockUpdates: Option.none(),
          mockUpdateServerPort: Option.none(),
        }),
      );
      assert.instanceOf(conflict, ConflictingMacSigningModeError);
    }),
  );

  it("scrubs electron-builder signing env vars per macOS signing mode and configures sign-macos", () => {
    const baseEnv: NodeJS.ProcessEnv = {
      CSC_LINK: "base64-p12",
      CSC_KEY_PASSWORD: "secret",
      CSC_NAME: "SHA1HASH",
      CSC_KEYCHAIN: "/tmp/sign.keychain-db",
      APPLE_API_KEY: "/tmp/key.p8",
      APPLE_API_KEY_ID: "KEYID",
      APPLE_API_ISSUER: "ISSUER",
      APPLE_ID: "dev@example.com",
      APPLE_APP_SPECIFIC_PASSWORD: "pw",
      APPLE_TEAM_ID: "TEAM123456",
      T3CODE_DESKTOP_MAC_SELF_SIGNED: "true",
    };

    const adHocEnv = prepareElectronBuilderEnv(baseEnv, {
      platform: "mac",
      signed: false,
      selfSigned: false,
      verbose: false,
      packageManager: "pnpm@10.0.0",
    });
    assert.equal(adHocEnv.CSC_IDENTITY_AUTO_DISCOVERY, "false");
    assert.isUndefined(adHocEnv.CSC_LINK);
    assert.isUndefined(adHocEnv.CSC_NAME);
    assert.isUndefined(adHocEnv.CSC_KEYCHAIN);
    assert.isUndefined(adHocEnv.APPLE_API_KEY);
    assert.isUndefined(adHocEnv.APPLE_ID);
    assert.isUndefined(adHocEnv.APPLE_APP_SPECIFIC_PASSWORD);
    assert.isUndefined(adHocEnv.APPLE_TEAM_ID);
    assert.isUndefined(adHocEnv.T3CODE_DESKTOP_MAC_SELF_SIGNED);

    const selfSignedEnv = prepareElectronBuilderEnv(baseEnv, {
      platform: "mac",
      signed: false,
      selfSigned: true,
      verbose: false,
      packageManager: "pnpm@10.0.0",
    });
    assert.equal(selfSignedEnv.T3CODE_DESKTOP_MAC_SELF_SIGNED, "true");
    assert.equal(selfSignedEnv.CSC_LINK, "base64-p12");
    assert.equal(selfSignedEnv.CSC_KEY_PASSWORD, "secret");
    assert.equal(selfSignedEnv.CSC_NAME, "SHA1HASH");
    assert.equal(selfSignedEnv.CSC_KEYCHAIN, "/tmp/sign.keychain-db");
    assert.isUndefined(selfSignedEnv.APPLE_API_KEY);
    assert.isUndefined(selfSignedEnv.APPLE_API_KEY_ID);
    assert.isUndefined(selfSignedEnv.APPLE_API_ISSUER);
    assert.isUndefined(selfSignedEnv.APPLE_ID);
    assert.isUndefined(selfSignedEnv.APPLE_APP_SPECIFIC_PASSWORD);
    assert.isUndefined(selfSignedEnv.APPLE_TEAM_ID);

    const appleSignedEnv = prepareElectronBuilderEnv(baseEnv, {
      platform: "mac",
      signed: true,
      selfSigned: false,
      verbose: false,
      packageManager: "pnpm@10.0.0",
    });
    assert.equal(appleSignedEnv.CSC_LINK, "base64-p12");
    assert.equal(appleSignedEnv.APPLE_API_KEY, "/tmp/key.p8");
    assert.isUndefined(appleSignedEnv.T3CODE_DESKTOP_MAC_SELF_SIGNED);

    const baseSignOpts = {
      app: "/tmp/T3 Code (Nightly).app",
      optionsForFile: () => ({ entitlements: "/tmp/entitlements.plist", hardenedRuntime: true }),
    };
    const appleSignOpts = resolveMacSignOptions(baseSignOpts, {});
    assert.isTrue(appleSignOpts.batchCodesignCalls);
    assert.deepStrictEqual(
      appleSignOpts.optionsForFile?.("/tmp/T3 Code (Nightly).app", { platform: "darwin" }),
      { entitlements: "/tmp/entitlements.plist", hardenedRuntime: true },
    );

    const selfSignedOpts = resolveMacSignOptions(baseSignOpts, {
      T3CODE_DESKTOP_MAC_SELF_SIGNED: "true",
    });
    assert.isTrue(selfSignedOpts.batchCodesignCalls);
    assert.isFalse(selfSignedOpts.preAutoEntitlements);
    assert.isFalse(selfSignedOpts.preEmbedProvisioningProfile);
    assert.deepStrictEqual(
      selfSignedOpts.optionsForFile?.("/tmp/T3 Code (Nightly).app", { platform: "darwin" }),
      {
        entitlements: "/tmp/entitlements.plist",
        hardenedRuntime: false,
        timestamp: "none",
      },
    );
  });

  it.effect("keeps staged artifact installs out of the global virtual store", () =>
    Effect.sync(() => {
      const config = createStageWorkspaceConfig({ platform: "mac", arch: "arm64" });
      assert.equal(config.enableGlobalVirtualStore, false);
    }),
  );

  it.effect("refuses to mutate staged paths that resolve outside the stage", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-stage-gvs-guard-" });
        const stageDir = path.join(root, "stage");
        const localPackage = path.join(stageDir, "node_modules/example");
        const externalStore = path.join(root, "global-virtual-store/example");
        yield* fs.makeDirectory(localPackage, { recursive: true });
        yield* fs.makeDirectory(externalStore, { recursive: true });
        const resolvedLocal = yield* fs.realPath(localPackage);
        assert.equal(
          yield* assertStagedPathWithinStageDir(stageDir, localPackage, "test staging"),
          resolvedLocal,
        );

        if (symlinksSupported) {
          const link = path.join(stageDir, "node_modules/linked-example");
          yield* fs.symlink(externalStore, link);
          const exit = yield* Effect.exit(
            assertStagedPathWithinStageDir(stageDir, link, "test staging"),
          );
          assert.isTrue(Exit.isFailure(exit));
          if (Exit.isFailure(exit)) {
            const error = Cause.squash(exit.cause);
            assert.instanceOf(error, StagePackageMutationOutsideStageError);
          }
        }
      }),
    ),
  );
});

it("clears ancestor module lookup paths through the POSIX root", () => {
  assert.deepStrictEqual(ancestorNodeModulesPaths("/tmp/isolated/app/"), [
    "/tmp/isolated/node_modules",
    "/tmp/node_modules",
    "/node_modules",
  ]);
  assert.deepStrictEqual(ancestorNodeModulesPaths("/"), []);
});

it.effect.each(["local", "global"])("finds native packages in the %s virtual store", (store) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-virtual-store-" });
    const packageName = "@native/example";
    const packageDir = path.join(
      root,
      "node_modules/.pnpm",
      store === "global" ? "node_modules" : "@native+example@1/node_modules",
      packageName,
    );
    yield* fs.makeDirectory(packageDir, { recursive: true });
    yield* fs.writeFileString(path.join(packageDir, "binding.gyp"), "{}");
    assert.equal(yield* findStorePackageDirectory(root, packageName), packageDir);
    assert.isNull(yield* findStorePackageDirectory(root, "missing"));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect.skipIf(!symlinksSupported)("rebases packaged links into the isolated tree", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-copy-symlinks-" });
    const source = path.join(root, "source");
    const destination = path.join(root, "destination");
    const packageDir = path.join(source, "node_modules/.pnpm/example@1/node_modules/example");
    const relativePackageLink = path.join(source, "node_modules/example-relative");
    const absolutePackageLink = path.join(source, "node_modules/example-absolute");

    yield* fs.makeDirectory(packageDir, { recursive: true });
    yield* fs.writeFileString(path.join(packageDir, "index.js"), "module.exports = true;\n");
    yield* fs.symlink(
      path.join(".pnpm", "example@1", "node_modules", "example"),
      relativePackageLink,
    );
    yield* fs.symlink(packageDir, absolutePackageLink);

    yield* copyDirectoryPreservingSymlinks(source, destination);

    const copiedPackage = path.join(
      destination,
      "node_modules/.pnpm/example@1/node_modules/example",
    );
    const resolvedCopiedPackage = yield* fs.realPath(copiedPackage);
    assert.equal(
      yield* fs.readLink(path.join(destination, "node_modules/example-relative")),
      copiedPackage,
    );
    assert.equal(
      yield* fs.readLink(path.join(destination, "node_modules/example-absolute")),
      copiedPackage,
    );
    assert.equal(
      yield* fs.realPath(path.join(destination, "node_modules/example-relative")),
      resolvedCopiedPackage,
    );
    assert.equal(
      yield* fs.realPath(path.join(destination, "node_modules/example-absolute")),
      resolvedCopiedPackage,
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("preserves packaged app directories from the dir target", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-dir-artifact-" });
    const stage = path.join(root, "stage");
    const output = path.join(root, "output");
    const app = path.join("mac-arm64", "T3 Code.app", "Contents");
    yield* fs.makeDirectory(path.join(stage, app), { recursive: true });
    yield* fs.writeFileString(path.join(stage, app, "Info.plist"), "built-app");
    yield* fs.writeFileString(path.join(stage, "builder-debug.yml"), "debug");
    const copied = yield* copyDesktopBuildArtifacts(stage, output, true);
    assert.include(copied, path.join(output, "mac-arm64"));
    assert.equal(yield* fs.readFileString(path.join(output, app, "Info.plist")), "built-app");
    assert.equal(yield* fs.readFileString(path.join(stage, app, "Info.plist")), "built-app");
    yield* fs.remove(path.join(stage, app, "Info.plist"));
    yield* fs.writeFileString(path.join(stage, app, "New.plist"), "rebuilt-app");
    yield* copyDesktopBuildArtifacts(stage, output, true);
    assert.isFalse(yield* fs.exists(path.join(output, app, "Info.plist")));
    assert.equal(yield* fs.readFileString(path.join(output, app, "New.plist")), "rebuilt-app");
    const filesOnly = yield* copyDesktopBuildArtifacts(stage, path.join(root, "files-only"));
    assert.deepEqual(filesOnly, [path.join(root, "files-only", "builder-debug.yml")]);
    assert.isFalse(yield* fs.exists(path.join(root, "files-only", "mac-arm64")));
    yield* fs.remove(path.join(stage, "mac-arm64"), { recursive: true });
    yield* fs.writeFileString(path.join(stage, "mac-arm64"), "flattened");
    yield* copyDesktopBuildArtifacts(stage, output, true);
    assert.equal(yield* fs.readFileString(path.join(output, "mac-arm64")), "flattened");
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect.skipIf(!symlinksSupported)("preserves relative links when replacing dir artifacts", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-dir-artifact-links-" });
    const stage = path.join(root, "stage");
    const output = path.join(root, "output");
    const app = path.join("mac-arm64", "T3 Code.app", "Contents");
    yield* fs.makeDirectory(path.join(stage, app), { recursive: true });
    yield* fs.writeFileString(path.join(stage, app, "Info.plist"), "built-app");
    yield* fs.symlink("Info.plist", path.join(stage, app, "Current"));
    yield* copyDesktopBuildArtifacts(stage, output, true);
    assert.equal(yield* fs.readLink(path.join(output, app, "Current")), "Info.plist");
    assert.equal(yield* fs.readFileString(path.join(output, app, "Current")), "built-app");

    yield* fs.remove(path.join(stage, app, "Current"));
    yield* fs.writeFileString(path.join(stage, app, "New.plist"), "rebuilt-app");
    yield* fs.symlink("New.plist", path.join(stage, app, "Current"));
    yield* copyDesktopBuildArtifacts(stage, output, true);
    assert.equal(yield* fs.readLink(path.join(output, app, "Current")), "New.plist");
    assert.equal(yield* fs.readFileString(path.join(output, app, "Current")), "rebuilt-app");
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
