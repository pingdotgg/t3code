// @effect-diagnostics nodeBuiltinImport:off
import { expect, it } from "@effect/vitest";
import * as NodeFS from "node:fs";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as ProviderLatestVersions from "./ProviderLatestVersions.ts";
import {
  createProviderVersionAdvisory,
  makeTargetedProviderUpdateAction,
  enrichProviderSnapshotWithVersionAdvisory,
  homebrewOwnershipFromCommandPath,
  invalidateLatestProviderVersion,
  makeCachedProviderMaintenanceResolution,
  makeManualOnlyProviderMaintenanceCapabilities,
  makePackageManagedProviderMaintenanceResolver,
  makeProviderMaintenanceCapabilities,
  normalizeCommandPath,
  npmGlobalPrefixFromCommandPath,
  parseChocolateyLatestVersion,
  parseHomebrewLatestVersion,
  resolveLatestProviderVersion,
  resolvePackageManagedProviderMaintenance,
  resolveProviderMaintenanceCapabilitiesEffect,
  type PackageManagedProviderMaintenanceDefinition,
  type ProviderMaintenanceCapabilities,
} from "./maintenanceResolver.ts";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";

const driver = (value: string) => ProviderDriverKind.make(value);
// Shell stubs use POSIX paths; Windows temp paths cannot split on colon.
const windowsHost = HostProcess.Platform.defaultValue() === "win32";
const makeTempDir = (name: string) =>
  SecureRandom.SecureRandom.pipe(
    Effect.flatMap((random) => random.uuidV4()),
    Effect.map((id) => NodePath.join(NodeFS.realpathSync(NodeOS.tmpdir()), `${name}-${id}`)),
  );
const isNativeTestCommandPath =
  (expectedPathSegment: string) =>
  (commandPath: string): boolean =>
    normalizeCommandPath(commandPath).includes(expectedPathSegment);
const packageToolUpdate = makePackageManagedProviderMaintenanceResolver({
  provider: driver("packageTool"),
  npmPackageName: "@example/package-tool",
  nativeUpdate: null,
});
const nativePackageToolUpdate = makePackageManagedProviderMaintenanceResolver({
  provider: driver("nativePackageTool"),
  npmPackageName: "@example/native-package-tool",
  nativeUpdate: {
    args: ["update"],
    isCommandPath: isNativeTestCommandPath("/.local/bin/native-package-tool"),
  },
});
const bunOutdatedTable = (row: string) => [
  "|-------------------------------------------------------|",
  "| Package               | Current | Update | Latest   |",
  "|-----------------------|---------|--------|----------|",
  row,
  "|-------------------------------------------------------|",
  "Note: The * indicates that version isn't true latest due to minimum release age",
];
const miseToolUpdate = makePackageManagedProviderMaintenanceResolver({
  provider: driver("packageTool"),
  npmPackageName: "@example/package-tool",
  mise: { tool: "package-tool" },
  nativeUpdate: null,
});
const installedPackageToolProvider: ServerProvider = {
  instanceId: ProviderInstanceId.make("packageTool"),
  driver: driver("packageTool"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-04-10T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};
const manualPackageTool: ProviderMaintenanceCapabilities = {
  provider: driver("packageTool"),
  packageName: "@example/package-tool",
  update: null,
};

function writeExecutable(path: string) {
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, "#!/bin/sh\n");
  NodeFS.chmodSync(path, 0o755);
}

function linkIntoPackage(tempDir: string, name: string, packageSegments: ReadonlyArray<string>) {
  const target = NodePath.join(tempDir, ...packageSegments, "bin", `${name}.js`);
  writeExecutable(target);
  const link = NodePath.join(tempDir, "bin", name);
  NodeFS.mkdirSync(NodePath.dirname(link), { recursive: true });
  NodeFS.symlinkSync(target, link);
  return link;
}

const noSpawn = ChildProcessSpawner.make(() =>
  Effect.die("maintenance resolution should not spawn a process here"),
);

function stdoutSpawner(
  onSpawn: (command: string, args: ReadonlyArray<string>) => string,
  exitCodeOf: (args: ReadonlyArray<string>) => number = () => 0,
) {
  return ChildProcessSpawner.make((command) => {
    const { command: executable, args } = command as unknown as {
      readonly command: string;
      readonly args: ReadonlyArray<string>;
    };
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCodeOf(args))),
        exitStatus: Effect.succeed({
          _tag: "Exited",
          code: ChildProcessSpawner.ExitCode(exitCodeOf(args)),
        }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.encodeText(Stream.make(onSpawn(executable, args))),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });
}

type MiseLatestAnswer = string | { readonly stdout?: string; readonly exitCode?: number } | "hang";

/** A `mise` answering `which`, `ls --json --installed [tool]`, and `latest`, recording each call. */
function miseSpawner(
  answers: {
    readonly which: string;
    readonly latest?: MiseLatestAnswer;
    readonly installed: Record<string, ReadonlyArray<unknown>>;
  },
  spawned: Array<ReadonlyArray<string>>,
) {
  return ChildProcessSpawner.make((command) => {
    const { command: executable, args } = command as unknown as {
      readonly command: string;
      readonly args: ReadonlyArray<string>;
    };
    spawned.push([executable, ...args]);
    const latest = answers.latest ?? "";
    const hang = args[0] === "latest" && latest === "hang";
    let stdout = "";
    let exitCode = 0;
    if (args[0] === "which") {
      stdout = `${answers.which}\n`;
    } else if (args[0] === "latest" && typeof latest === "string") {
      stdout = latest === "hang" ? "" : `${latest}\n`;
    } else if (args[0] === "latest" && typeof latest !== "string") {
      stdout = latest.stdout ?? "";
      exitCode = latest.exitCode ?? 0;
    } else if (args[0] === "ls") {
      // `mise ls --json <tool>` lists one tool's installs; without a tool, every tool's.
      // A registry short name also lists installs configured under a backend, like `npm:<pkg>`.
      const tool = args.slice(1).find((arg) => !arg.startsWith("-"));
      const configured = tool
        ? Object.keys(answers.installed).find((name) => name.replace(/^[^:]+:/, "") === tool)
        : undefined;
      stdout = JSON.stringify(
        tool
          ? (answers.installed[tool] ?? answers.installed[configured ?? ""] ?? [])
          : answers.installed,
      );
    } else {
      exitCode = 1;
    }
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: hang ? Effect.never : Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
        exitStatus: hang
          ? Effect.never
          : Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(exitCode) }),
        isRunning: Effect.succeed(hang),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: hang ? Stream.never : Stream.encodeText(Stream.make(stdout)),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });
}

/**
 * A mise binary on its own PATH dir and an install of `package-tool` 1.0.0 in its data dir,
 * with the `latest` link mise keeps pointing at the newest install.
 */
function miseFixture(
  tempDir: string,
  options: {
    readonly misePresent?: boolean;
    readonly tool?: string;
    readonly dataDir?: string;
    /** The backend name the config requests the tool by, such as `npm:package-tool`. */
    readonly backend?: string;
  } = {},
) {
  const miseBinDir = NodePath.join(tempDir, "mise-bin");
  const misePath = NodePath.join(miseBinDir, "mise");
  if (options.misePresent !== false) writeExecutable(misePath);
  const toolDir = NodePath.join(
    options.dataDir ?? NodePath.join(tempDir, "mise"),
    "installs",
    options.backend ? options.backend.replace(/[:@/]+/g, "-") : "package-tool",
  );
  if (options.backend) {
    NodeFS.mkdirSync(toolDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(toolDir, ".mise.backend.toml"),
      `short = "${options.backend}"\nfull = "${options.backend}"\nexplicit_backend = true\n`,
    );
  }
  const latestDir = NodePath.join(toolDir, "latest");
  let installPath = "";
  let binaryPath = "";
  /** Installs `version` and points `latest` at it, as `mise upgrade` does. */
  const install = (version: string) => {
    installPath = NodePath.join(toolDir, version);
    binaryPath = NodePath.join(installPath, "bin", "package-tool");
    writeExecutable(binaryPath);
    if (symlinksSupported) {
      NodeFS.rmSync(latestDir, { force: true });
      NodeFS.symlinkSync(installPath, latestDir);
    }
    return binaryPath;
  };
  install("1.0.0");
  const installed = (
    install: { readonly requested_version?: string; readonly active?: boolean } = {},
  ) => ({
    [options.tool ?? options.backend ?? "package-tool"]: [
      { install_path: installPath, requested_version: "latest", active: true, ...install },
    ],
  });
  return {
    miseBinDir,
    misePath,
    get binaryPath() {
      return binaryPath;
    },
    latestBinaryPath: NodePath.join(latestDir, "bin", "package-tool"),
    install,
    installed,
  };
}

/** A mise shim: a link named for the tool that points at mise itself. */
function linkShim(tempDir: string, misePath: string, name: string) {
  const shimPath = NodePath.join(tempDir, "mise", "shims", name);
  NodeFS.mkdirSync(NodePath.dirname(shimPath), { recursive: true });
  NodeFS.symlinkSync(misePath, shimPath);
  return shimPath;
}

it.layer(
  Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    Layer.succeed(HostProcess.Environment, { PATH: "" }),
  ),
)("providerMaintenance", (it) => {
  it.effect("prefers the installer's own latest version over the npm registry", () =>
    resolveLatestProviderVersion({ ...manualPackageTool, latestVersion: "1.2.0" }).pipe(
      Effect.provide(ProviderLatestVersions.layer),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make(() =>
          Effect.die("installer-reported latest should not make an HTTP request"),
        ),
      ),
      Effect.map((version) => {
        expect(version).toBe("1.2.0");
      }),
    ),
  );

  it.effect("reads the latest version from the npm registry", () =>
    resolveLatestProviderVersion(manualPackageTool).pipe(
      Effect.provide(ProviderLatestVersions.layer),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ version: "1.2.3" }))),
        ),
      ),
      Effect.map((version) => {
        expect(version).toBe("1.2.3");
      }),
    ),
  );

  it.effect("gives up on a registry body that stalls after the headers", () =>
    Effect.gen(function* () {
      const lookup = yield* resolveLatestProviderVersion(manualPackageTool).pipe(
        Effect.provide(ProviderLatestVersions.layer),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.succeed(HttpClientResponse.fromWeb(request, new Response(new ReadableStream()))),
          ),
        ),
        Effect.forkChild({ startImmediately: true }),
      );
      yield* TestClock.adjust("4 seconds");
      expect(lookup.pollUnsafe()).toBeDefined();
      expect(yield* Fiber.join(lookup)).toBeNull();
    }),
  );

  it.effect("does not fetch latest provider versions when update checks are disabled", () =>
    enrichProviderSnapshotWithVersionAdvisory(
      { ...installedPackageToolProvider, installedVersion: "1.1.0" },
      manualPackageTool,
      { enableProviderUpdateChecks: false },
    ).pipe(
      Effect.provide(ProviderLatestVersions.layer),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make(() =>
          Effect.die("disabled provider update checks should not make an HTTP request"),
        ),
      ),
      Effect.map((provider) => {
        expect(provider.versionAdvisory).toMatchObject({
          status: "unknown",
          currentVersion: "1.1.0",
          latestVersion: null,
          checkedAt: "2026-04-10T00:00:00.000Z",
        });
      }),
    ),
  );

  // npm-global installs ask `npm outdated` instead; see the npm-global cases below.
  it.effect.each([
    { install: "native", stdout: '"1.2.0"', exitCode: 0, latest: "1.2.0" },
    { install: "manual", stdout: '["1.2.0"]', exitCode: 0, latest: "1.2.0" },
    { install: "native", stdout: "", exitCode: 1, latest: null },
    { install: "native", stdout: "not json", exitCode: 0, latest: null },
    { install: "manual", stdout: '["1.2.0", "1.3.0"]', exitCode: 0, latest: null },
    { install: "manual", stdout: '""', exitCode: 0, latest: null },
  ])(
    "uses npm's registry for $install installs (exit $exitCode, output $stdout)",
    (fixture) =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-registry-version");
        const npmBinDir = NodePath.join(tempDir, "npm-bin");
        writeExecutable(NodePath.join(npmBinDir, "npm"));
        const binaryPath = NodePath.join(tempDir, ".local/bin/native-package-tool");
        writeExecutable(binaryPath);
        let probes = 0;
        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
          fixture.install === "native" ? nativePackageToolUpdate : packageToolUpdate,
          { binaryPath, env: { PATH: "" } },
        ).pipe(
          Effect.provideService(HostProcess.Environment, { PATH: npmBinDir }),
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            stdoutSpawner(
              (command, args) => {
                probes++;
                expect(command).toBe(NodePath.join(npmBinDir, "npm"));
                expect(args).toEqual([
                  "view",
                  "--global",
                  "--json",
                  `${capabilities.packageName}@latest`,
                  "version",
                ]);
                return fixture.stdout;
              },
              () => fixture.exitCode,
            ),
          ),
        );
        const program = Effect.gen(function* () {
          yield* enrichProviderSnapshotWithVersionAdvisory(
            installedPackageToolProvider,
            capabilities,
            { enableProviderUpdateChecks: false },
          );
          expect(probes).toBe(0);
          const snapshot = yield* enrichProviderSnapshotWithVersionAdvisory(
            installedPackageToolProvider,
            capabilities,
          );
          expect(snapshot.versionAdvisory?.latestVersion).toBe(fixture.latest);
          expect(probes).toBe(1);
          expect(yield* resolveLatestProviderVersion(capabilities)).toBe(fixture.latest);
          expect(probes).toBe(1);
          yield* invalidateLatestProviderVersion(capabilities);
          expect(yield* resolveLatestProviderVersion(capabilities)).toBe(fixture.latest);
          expect(probes).toBe(2);
        });
        yield* program.pipe(
          Effect.provideServiceEffect(
            ProviderLatestVersions.ProviderLatestVersions,
            ProviderLatestVersions.make([
              ["@example/package-tool", "9.9.9"],
              ["@example/native-package-tool", "9.9.9"],
            ]),
          ),
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make(() =>
              Effect.die("a configured npm lookup must not fall back to public npm"),
            ),
          ),
        );
      }),
    { skip: !symlinksSupported || windowsHost },
  );

  // A killed `npm view` leaves its partial packument in npm's cache tmp dir.
  it.effect.skipIf(!symlinksSupported || windowsHost)(
    "neither a refresh nor the probe timeout kills a slow npm version check or starts another download",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-interrupted-npm-view");
        const npmBinDir = NodePath.join(tempDir, "npm-bin");
        writeExecutable(NodePath.join(npmBinDir, "npm"));
        const binaryPath = NodePath.join(tempDir, ".local/bin/native-package-tool");
        writeExecutable(binaryPath);
        const spawned = yield* Deferred.make<void>();
        const download = yield* Deferred.make<void>();
        let spawns = 0;
        let downloaded = false;
        let killedMidDownload = 0;
        const slowNpmView = ChildProcessSpawner.make(() =>
          Effect.sync(() => {
            spawns++;
            Deferred.doneUnsafe(spawned, Effect.void);
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(spawns),
              exitCode: Deferred.await(download).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
              exitStatus: Deferred.await(download).pipe(
                Effect.as({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
              ),
              isRunning: Effect.succeed(true),
              kill: () =>
                Effect.sync(() => {
                  if (!downloaded) killedMidDownload++;
                }),
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.fromEffect(Deferred.await(download)).pipe(
                Stream.as('"1.2.0"'),
                Stream.encodeText,
              ),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            });
          }),
        );
        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
          nativePackageToolUpdate,
          { binaryPath, env: { PATH: "" } },
        ).pipe(
          Effect.provideService(HostProcess.Environment, { PATH: npmBinDir }),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, slowNpmView),
        );
        const check = enrichProviderSnapshotWithVersionAdvisory(
          installedPackageToolProvider,
          capabilities,
        );

        const first = yield* Effect.forkChild(check);
        yield* Deferred.await(spawned);
        // A provider refresh interrupts the enrichment still in flight.
        yield* Fiber.interrupt(first);
        const second = yield* Effect.forkChild(check);
        yield* Effect.yieldNow;
        // A slow registry outlasts the probe timeout.
        yield* TestClock.adjust("1 minute");
        downloaded = true;
        yield* Deferred.succeed(download, undefined);
        const snapshot = yield* Fiber.join(second);

        expect(snapshot.versionAdvisory?.latestVersion).toBe("1.2.0");
        expect({ spawns, killedMidDownload }).toEqual({ spawns: 1, killedMidDownload: 0 });
      }).pipe(
        Effect.provide(ProviderLatestVersions.layer),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() =>
            Effect.die("a configured npm lookup must not fall back to public npm"),
          ),
        ),
      ),
  );

  it.effect.skipIf(windowsHost)(
    "does not offer a Vite+ update npm's release-age policy will not install",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-release-age");
        const npmBinDir = NodePath.join(tempDir, "npm-bin");
        const npmPath = NodePath.join(npmBinDir, "npm");
        writeExecutable(npmPath);
        const vitePlusNodePath = NodePath.join(tempDir, "vite-plus-node/bin/node");
        const binaryPath = NodePath.join(tempDir, ".vite-plus/bin/package-tool");
        writeExecutable(binaryPath);
        const advise = (env: NodeJS.ProcessEnv, vitePlusPacks: string, nodeSource = "lts") =>
          resolveProviderMaintenanceCapabilitiesEffect(packageToolUpdate, {
            binaryPath,
            env: { PATH: npmBinDir, ...env },
          }).pipe(
            Effect.provideService(
              ChildProcessSpawner.ChildProcessSpawner,
              // `vp i -g` runs the npm beside Vite+'s Node; `npm view` ignores min-release-age.
              stdoutSpawner((command, args) => {
                if (command === "vp") {
                  return JSON.stringify({
                    node: { source: nodeSource, bin_path: vitePlusNodePath, installed: true },
                  });
                }
                if (command === npmPath) {
                  return args[0] === "view" ? '"1.2.0"' : "example-package-tool-1.2.0.tgz\n";
                }
                return command === NodePath.join(NodePath.dirname(vitePlusNodePath), "npm") &&
                  args[0] === "pack"
                  ? `example-package-tool-${vitePlusPacks}.tgz\n`
                  : "";
              }),
            ),
            Effect.flatMap((capabilities) =>
              enrichProviderSnapshotWithVersionAdvisory(
                { ...installedPackageToolProvider, version: "1.1.0" },
                capabilities,
              ),
            ),
            Effect.map((snapshot) => snapshot.versionAdvisory),
          );

        expect(yield* advise({ npm_config_min_release_age: "7" }, "1.1.0")).toMatchObject({
          status: "current",
          currentVersion: "1.1.0",
          latestVersion: "1.1.0",
        });
        expect((yield* advise({}, "1.2.0"))?.latestVersion).toBe("1.2.0");
        // Install never uses the system Node `vp env off` reports, so this falls back to `npm view`.
        expect(
          (yield* advise(
            { npm_config_min_release_age: "7", VP_HOME: "system-first" },
            "1.1.0",
            "system PATH",
          ))?.latestVersion,
        ).toBe("1.2.0");
      }).pipe(
        Effect.provide(ProviderLatestVersions.layer),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() =>
            Effect.die("a configured npm lookup must not fall back to public npm"),
          ),
        ),
      ),
  );

  it.effect.skipIf(windowsHost)(
    "gives npm view T3's own lasting npm cache and drops its partial download on interrupt",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-npm-view-cache");
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true })),
        );
        const npmBinDir = NodePath.join(tempDir, "npm-bin");
        writeExecutable(NodePath.join(npmBinDir, "npm"));
        const binaryPath = NodePath.join(tempDir, ".local/bin/native-package-tool");
        writeExecutable(binaryPath);
        const npmCacheDir = NodePath.join(tempDir, "t3-caches", "npm");
        const cacheDirs: Array<unknown> = [];
        const viewStarted = yield* Deferred.make<void>();
        const spawner = ChildProcessSpawner.make((command) => {
          const { options } = command as unknown as {
            readonly options: { readonly env: Record<string, unknown> };
          };
          const cacheDir = options.env.npm_config_cache;
          cacheDirs.push(cacheDir);
          if (typeof cacheDir === "string") {
            NodeFS.mkdirSync(NodePath.join(cacheDir, "_cacache", "tmp"), { recursive: true });
            NodeFS.writeFileSync(NodePath.join(cacheDir, "_cacache", "index"), "");
            NodeFS.writeFileSync(
              NodePath.join(cacheDir, "_cacache", "tmp", "partial-packument"),
              '{"name":"@example/native-package-tool"',
            );
          }
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(1),
              exitCode: Effect.never,
              exitStatus: Effect.never,
              isRunning: Effect.succeed(true),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.fromEffect(Deferred.succeed(viewStarted, undefined)).pipe(
                Stream.flatMap(() => Stream.never),
              ),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          );
        });
        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
          nativePackageToolUpdate,
          { binaryPath, env: { PATH: "" }, npmCacheDir },
        ).pipe(
          Effect.provideService(HostProcess.Environment, { PATH: npmBinDir }),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        const fiber = yield* Effect.forkChild(capabilities.lookupLatestVersion!);
        yield* Deferred.await(viewStarted);
        yield* Fiber.interrupt(fiber);
        expect(cacheDirs).toHaveLength(1);
        const cacheDir = cacheDirs[0] as string;
        expect(cacheDir.startsWith(npmCacheDir)).toBe(true);
        expect(NodeFS.existsSync(NodePath.join(cacheDir, "_cacache", "tmp"))).toBe(false);
        expect(NodeFS.existsSync(NodePath.join(cacheDir, "_cacache", "index"))).toBe(true);
      }),
  );

  it.effect.skipIf(!symlinksSupported || windowsHost)(
    "keeps configured npm registries' latest versions apart for one install",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-npm-registry-isolation");
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true })),
        );
        const npmBinDir = NodePath.join(tempDir, "npm-bin");
        writeExecutable(NodePath.join(npmBinDir, "npm"));
        const binaryPath = linkIntoPackage(tempDir, "package-tool", [
          "lib",
          "node_modules",
          "@example",
          "package-tool",
        ]);
        let probes = 0;
        const latest = (registry: string, version: string) =>
          resolveProviderMaintenanceCapabilitiesEffect(packageToolUpdate, {
            binaryPath,
            env: { PATH: npmBinDir, NPM_CONFIG_REGISTRY: registry },
          }).pipe(
            Effect.provideService(
              ChildProcessSpawner.ChildProcessSpawner,
              stdoutSpawner(() => {
                probes++;
                return JSON.stringify({ "@example/package-tool": { latest: version } });
              }),
            ),
            Effect.tap((capabilities) =>
              Effect.sync(() => {
                expect(capabilities.latestVersionCacheKey ?? "").not.toContain("private-token");
              }),
            ),
            Effect.flatMap(resolveLatestProviderVersion),
          );
        const first = "https://user:private-token@first.example.test";
        const second = "https://second.example.test";
        expect(yield* latest(first, "1.1.0")).toBe("1.1.0");
        expect(yield* latest(second, "2.0.0")).toBe("2.0.0");
        expect(yield* latest(first, "1.2.0")).toBe("1.1.0");
        expect(probes).toBe(2);
      }).pipe(
        Effect.provide(ProviderLatestVersions.layer),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("configured registries must not use public npm")),
        ),
      ),
  );

  it("pins the advertised stable version in a pnpm-global update command", () => {
    const advisoryFor = (
      maintenanceCapabilities: ReturnType<typeof makeProviderMaintenanceCapabilities>,
      latestVersion: string,
    ) =>
      createProviderVersionAdvisory({
        driver: driver("packageTool"),
        currentVersion: "1.0.0",
        latestVersion,
        maintenanceCapabilities,
      }).updateCommand;
    const pnpmTool = makeProviderMaintenanceCapabilities({
      provider: driver("packageTool"),
      packageName: "@example/package-tool",
      updateExecutable: "pnpm",
      updateArgs: [
        "add",
        "-g",
        "--allow-build=@example/package-tool",
        "@example/package-tool@latest",
      ],
      updateLockKey: "pnpm-global",
    });

    expect(advisoryFor(pnpmTool, "1.1.0")).toBe(
      "pnpm add -g --allow-build=@example/package-tool @example/package-tool@1.1.0",
    );
    // A prerelease cannot be pinned safely, so pnpm keeps @latest.
    expect(advisoryFor(pnpmTool, "1.1.0-beta.1")).toBe(
      "pnpm add -g --allow-build=@example/package-tool @example/package-tool@latest",
    );
    // npm keeps @latest; its outdated probe already reports what that resolves to.
    expect(
      advisoryFor(
        makeProviderMaintenanceCapabilities({
          provider: driver("packageTool"),
          packageName: "@example/package-tool",
          updateExecutable: "npm",
          updateArgs: ["install", "-g", "@example/package-tool@latest"],
          updateLockKey: "npm-global:/opt/node",
        }),
        "1.1.0",
      ),
    ).toBe("npm install -g @example/package-tool@latest");
  });

  it("names the install to update when it is behind but unowned", () => {
    expect(
      createProviderVersionAdvisory({
        driver: driver("packageTool"),
        currentVersion: "2.1.110",
        latestVersion: "2.1.117",
        maintenanceCapabilities: {
          ...manualPackageTool,
          installPath: "/Applications/Tool.app/Contents/Resources/bin/package-tool",
        },
      }),
    ).toMatchObject({
      status: "behind_latest",
      latestVersion: "2.1.117",
      updateCommand: null,
      canUpdate: false,
      message:
        "Version 2.1.117 is out. AgentVela runs /Applications/Tool.app/Contents/Resources/bin/package-tool; update it with the app or tool that installed it.",
    });
  });

  it("offers the update when an owned install is behind", () => {
    expect(
      createProviderVersionAdvisory({
        driver: driver("packageTool"),
        currentVersion: "2.1.110",
        latestVersion: "2.1.117",
        maintenanceCapabilities: makeProviderMaintenanceCapabilities({
          provider: driver("packageTool"),
          packageName: "@example/package-tool",
          updateExecutable: "npm",
          updateArgs: ["install", "-g", "@example/package-tool@latest"],
          updateLockKey: "npm-global:/usr/local",
        }),
      }),
    ).toMatchObject({
      status: "behind_latest",
      canUpdate: true,
      message: "Install the update now or review provider settings.",
    });
  });

  it("shows the Chocolatey upgrade command without offering to run it", () => {
    expect(
      createProviderVersionAdvisory({
        driver: driver("claudeAgent"),
        currentVersion: "2.1.304",
        latestVersion: "2.1.306",
        maintenanceCapabilities: makeManualOnlyProviderMaintenanceCapabilities({
          provider: driver("claudeAgent"),
          packageName: "@anthropic-ai/claude-code",
          installPath: "C:\\ProgramData\\chocolatey\\bin\\claude.exe",
          manualCommand: "choco upgrade claude-code",
        }),
      }),
    ).toMatchObject({
      canUpdate: false,
      canInstallVersion: false,
      updateCommand: "choco upgrade claude-code",
    });
  });

  it.effect("stays manual-only when the binary cannot be located", () =>
    resolveProviderMaintenanceCapabilitiesEffect(packageToolUpdate, {
      binaryPath: "package-tool",
      env: { PATH: "" },
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
      Effect.map((capabilities) => {
        expect(capabilities).toEqual(manualPackageTool);
      }),
    ),
  );

  it.effect.skipIf(!symlinksSupported)(
    "pins npm updates to the global prefix that owns the package and the provider's PATH",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-npm-capabilities");
        const link = linkIntoPackage(tempDir, "package-tool", [
          "lib",
          "node_modules",
          "@example",
          "package-tool",
        ]);
        // A version manager's Node, which only the provider's settings put on PATH.
        const providerEnv = { PATH: NodePath.join(tempDir, "bin") };

        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
          packageToolUpdate,
          {
            binaryPath: link,
            env: providerEnv,
          },
        ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn));

        expect(capabilities).toEqual({
          provider: driver("packageTool"),
          packageName: "@example/package-tool",
          latestVersion: null,
          lookupLatestVersion: expect.anything(),
          latestVersionCacheKey: expect.any(String),
          update: {
            command: `npm install -g --prefix ${tempDir} --allow-scripts=@example/package-tool @example/package-tool@latest`,
            executable: "npm",
            args: [
              "install",
              "-g",
              "--prefix",
              tempDir,
              "--allow-scripts=@example/package-tool",
              "@example/package-tool@latest",
            ],
            lockKey: `npm-global:${normalizeCommandPath(tempDir)}`,
            env: providerEnv,
          },
          commandPath: normalizeCommandPath(NodeFS.realpathSync(link)),
        });
        // A global under another Node version's prefix is another installation.
        const otherNode = NodePath.join(tempDir, "node", "v22.14.0");
        const otherLink = linkIntoPackage(otherNode, "package-tool", [
          "lib",
          "node_modules",
          "@example",
          "package-tool",
        ]);
        const other = yield* resolveProviderMaintenanceCapabilitiesEffect(packageToolUpdate, {
          binaryPath: otherLink,
          env: { PATH: NodePath.join(otherNode, "bin") },
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn));
        expect(other.commandPath).toBe(normalizeCommandPath(NodeFS.realpathSync(otherLink)));
        // A server that runs the package's own script names the same installation.
        const direct = yield* resolveProviderMaintenanceCapabilitiesEffect(packageToolUpdate, {
          binaryPath: NodeFS.realpathSync(link),
          env: providerEnv,
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn));
        expect(direct.commandPath).toBe(capabilities.commandPath);
      }),
  );

  // Omarchy puts a plain-script dispatcher first on PATH; it drops its own folder from PATH and execs the next match.
  // Omarchy 4.6.1 moved the dispatchers to ~/.local/state; older sessions keep ~/.local/share.
  for (const base of [".local/share", ".local/state"]) {
    it.effect.skipIf(!symlinksSupported)(
      `sees past Omarchy's account dispatcher in ~/${base}/omarchy to the npm install it runs`,
      () =>
        Effect.gen(function* () {
          const tempDir = yield* makeTempDir("t3-omarchy-dispatcher");
          linkIntoPackage(tempDir, "package-tool", [
            "lib",
            "node_modules",
            "@example",
            "package-tool",
          ]);
          const dispatcherDir = NodePath.join(tempDir, base, "omarchy/agent-accounts/bin");
          NodeFS.mkdirSync(dispatcherDir, { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(dispatcherDir, "package-tool"),
            '#!/bin/bash\nexec omarchy-agent-account-exec package-tool "$@"\n',
            { mode: 0o755 },
          );
          const env = {
            HOME: tempDir,
            PATH: [dispatcherDir, NodePath.join(tempDir, "bin")].join(NodePath.delimiter),
          };

          const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
            packageToolUpdate,
            { binaryPath: "package-tool", env },
          ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn));

          expect(capabilities.update?.lockKey).toBe(`npm-global:${normalizeCommandPath(tempDir)}`);
          expect(capabilities.commandPath).toBe(
            normalizeCommandPath(
              NodeFS.realpathSync(NodePath.join(tempDir, "bin", "package-tool")),
            ),
          );
        }),
    );
  }

  it("derives the npm prefix only from the global lib/node_modules layout", () => {
    expect(
      npmGlobalPrefixFromCommandPath(
        "/usr/local/lib/node_modules/@openai/codex/bin/codex.js",
        "@openai/codex",
      ),
    ).toBe("/usr/local");
    expect(
      npmGlobalPrefixFromCommandPath(
        "/usr/local/lib/node_modules/other/node_modules/@openai/codex/bin/codex.js",
        "@openai/codex",
      ),
    ).toBeNull();
    expect(
      npmGlobalPrefixFromCommandPath(
        "/lib/node_modules/@openai/codex/bin/codex.js",
        "@openai/codex",
      ),
    ).toBe("/");
    expect(
      npmGlobalPrefixFromCommandPath(
        "/work/app/node_modules/@openai/codex/bin/codex.js",
        "@openai/codex",
      ),
    ).toBeNull();
  });

  // The Windows Codex bin junction resolves into CODEX_HOME/packages/standalone/current/bin.
  it.effect("recognizes a Windows standalone install through its junctioned bin dir", () =>
    Effect.gen(function* () {
      const visiblePath =
        "C:\\Users\\Theo\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe";
      const realPath =
        "C:\\Users\\Theo\\.codex\\packages\\standalone\\releases\\0.120.0-x86_64\\bin\\codex.exe";
      const capabilities = yield* resolvePackageManagedProviderMaintenance(
        {
          provider: driver("codex"),
          npmPackageName: "@openai/codex",
          nativeUpdate: {
            args: ["update"],
            isCommandPath: isNativeTestCommandPath("/packages/standalone/"),
          },
        },
        {
          binaryPath: "codex",
          resolvedCommandPath: visiblePath,
          realCommandPath: realPath,
          env: {},
          platform: "win32",
        },
      ).pipe(Effect.provideService(HostProcess.Platform, "win32"));

      expect(capabilities.update).toMatchObject({
        executable: visiblePath,
        args: ["update"],
        lockKey: "codex-native",
      });
    }),
  );

  it.effect(
    "keeps an unrecognized install manual-only when the native updater requires its path",
    () =>
      Effect.gen(function* () {
        const systemPath =
          "/usr/local/lib/codex/releases/rust-v0.162.1-x86_64-unknown-linux-musl/bin/codex";
        const capabilities = yield* resolvePackageManagedProviderMaintenance(
          {
            provider: driver("codex"),
            npmPackageName: "@openai/codex",
            nativeUpdate: {
              args: ["update"],
              isCommandPath: isNativeTestCommandPath("/packages/standalone/"),
              requiresCommandPath: true,
            },
          },
          {
            binaryPath: "codex",
            resolvedCommandPath: "/usr/local/bin/codex",
            realCommandPath: systemPath,
            env: {},
            platform: "linux",
          },
        ).pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
        );

        expect(capabilities.update).toBeNull();
        expect(capabilities.installPath).toBe(systemPath);
      }),
  );

  const claudeUpdate = {
    provider: driver("claudeAgent"),
    npmPackageName: "@anthropic-ai/claude-code",
    nativeUpdate: {
      args: ["update"],
      isCommandPath: isNativeTestCommandPath("/.local/bin/claude"),
    },
  };
  const otherProviderUpdate = {
    provider: driver("nativePackageTool"),
    npmPackageName: "@example/native-package-tool",
    nativeUpdate: {
      args: ["update"],
      isCommandPath: isNativeTestCommandPath("/.local/bin/native-package-tool"),
    },
  };
  for (const fixture of [
    { name: "a launcher outside the prefix's bin", npm: false, alias: true, owner: "claude-code" },
    { name: "an unreadable registry", npm: true, alias: false, owner: null },
    { name: "files MacPorts does not own", npm: true, alias: false, owner: "" },
  ]) {
    it.effect.skipIf(windowsHost)(`checks MacPorts ownership for ${fixture.name}`, () =>
      Effect.gen(function* () {
        const prefix = yield* makeTempDir("t3-macports-owner");
        const port = NodePath.join(prefix, "bin", "port");
        writeExecutable(port);
        const real = fixture.npm
          ? NodePath.join(prefix, "lib", "node_modules", "@anthropic-ai", "claude-code", "cli.js")
          : NodePath.join(prefix, "share", "claude-code", "claude");
        const resolved = fixture.alias
          ? NodePath.join(prefix, ".local", "bin", "claude")
          : NodePath.join(prefix, "bin", "claude");
        writeExecutable(real);
        writeExecutable(resolved);
        const capabilities = yield* resolvePackageManagedProviderMaintenance(claudeUpdate, {
          binaryPath: resolved,
          resolvedCommandPath: resolved,
          realCommandPath: real,
          env: { PATH: "" },
          platform: "darwin",
        }).pipe(
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            stdoutSpawner(
              (command, args) => {
                expect(command).toBe(port);
                expect(args).toEqual(["provides", resolved, real]);
                return [resolved, real]
                  .map((file) =>
                    fixture.owner
                      ? `${file} is provided by: ${fixture.owner}\n`
                      : `${file} is not provided by a MacPorts port.\n`,
                  )
                  .join("");
              },
              () => (fixture.owner === null ? 1 : 0),
            ),
          ),
        );
        if (fixture.owner === "") {
          expect(capabilities.update?.lockKey).toBe(`npm-global:${normalizeCommandPath(prefix)}`);
        } else {
          expect(capabilities.update).toBeNull();
          expect(capabilities.manualCommand).toBe(
            fixture.owner ? `sudo port upgrade ${fixture.owner}` : undefined,
          );
        }
      }),
    );
  }
  const resolveInstall = (input: {
    readonly definition: PackageManagedProviderMaintenanceDefinition;
    readonly resolved: string;
    readonly real: string;
    readonly platform?: NodeJS.Platform;
    readonly env?: NodeJS.ProcessEnv;
  }) =>
    resolvePackageManagedProviderMaintenance(input.definition, {
      binaryPath: "claude",
      resolvedCommandPath: input.resolved,
      realCommandPath: input.real,
      env: input.env ?? {},
      platform: input.platform ?? "win32",
    }).pipe(
      Effect.provideService(HostProcess.Platform, input.platform ?? "win32"),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
    );
  const userWinGetLink = "C:\\Users\\me\\AppData\\Local\\Microsoft\\WinGet\\Links\\claude.exe";
  const userWinGetPackage =
    "C:\\Users\\me\\AppData\\Local\\Microsoft\\WinGet\\Packages\\Anthropic.ClaudeCode_Microsoft.Winget.Source_8wekyb3d8bbwe\\claude.exe";
  const machineWinGetLink = "C:\\Program Files\\WinGet\\Links\\claude.exe";
  const machineWinGetPackage =
    "C:\\Program Files\\WinGet\\Packages\\Anthropic.ClaudeCode_Microsoft.Winget.Source_8wekyb3d8bbwe\\claude.exe";
  const nativeClaude = "C:\\Users\\me\\.local\\bin\\claude.exe";

  it.effect.each([
    { name: "a user-scope link", resolved: userWinGetLink, real: userWinGetPackage },
    { name: "a user-scope package", resolved: userWinGetPackage, real: userWinGetPackage },
    { name: "a machine-scope package", resolved: machineWinGetPackage, real: machineWinGetPackage },
    { name: "a machine-scope link alone", resolved: machineWinGetLink, real: machineWinGetLink },
    {
      name: "a mixed-case link",
      resolved: "c:\\USERS\\me\\appdata\\local\\MICROSOFT\\winget\\links\\Claude.EXE",
      real: userWinGetPackage.toUpperCase(),
    },
    { name: "a native-looking alias", resolved: nativeClaude, real: userWinGetPackage },
  ] as const)("keeps a WinGet Claude install manual-only through $name", (fixture) =>
    Effect.gen(function* () {
      const capabilities = yield* resolveInstall({ definition: claudeUpdate, ...fixture });

      expect(capabilities.update).toBeNull();
    }),
  );

  const chocolateyShim = "C:\\ProgramData\\chocolatey\\bin\\claude.exe";
  const chocolateyPackage = "C:\\ProgramData\\chocolatey\\lib\\claude-code\\tools\\claude.exe";

  it.effect.each([
    { name: "the shimgen shim", resolved: chocolateyShim, real: chocolateyShim },
    { name: "the package binary", resolved: chocolateyPackage, real: chocolateyPackage },
    {
      name: "a custom root",
      resolved: "D:\\Tools\\Choco\\bin\\claude.exe",
      real: "D:\\Tools\\Choco\\bin\\claude.exe",
      env: { ChocolateyInstall: "D:\\Tools\\Choco" },
    },
    {
      name: "a custom root package",
      resolved: "D:\\Tools\\Choco\\lib\\claude-code\\tools\\claude.exe",
      real: "D:\\Tools\\Choco\\lib\\claude-code\\tools\\claude.exe",
      env: { ChocolateyInstall: "D:\\Tools\\Choco" },
    },
    {
      name: "a mixed-case custom root with a trailing separator",
      resolved: "D:\\Tools\\Choco\\bin\\Claude.EXE",
      real: "D:\\Tools\\Choco\\bin\\Claude.EXE",
      env: { ChocolateyInstall: "d:/tools/choco/" },
    },
    { name: "a native-looking alias", resolved: nativeClaude, real: chocolateyPackage },
  ] as const)("keeps a Chocolatey Claude install manual-only through $name", (fixture) =>
    Effect.gen(function* () {
      const capabilities = yield* resolveInstall({ definition: claudeUpdate, ...fixture });

      expect(capabilities.update).toBeNull();
      expect(capabilities.installPath).toBe(fixture.real);
      expect(capabilities.latestVersion).toBeNull();
      expect(capabilities.lookupLatestVersion).toBeDefined();
      expect(capabilities.manualCommand).toBe("choco upgrade claude-code");
    }),
  );

  it.effect("keeps a Chocolatey-shaped path off Windows on the native updater", () =>
    Effect.gen(function* () {
      const commandPath = "/home/me/chocolatey/bin/claude.exe";
      const capabilities = yield* resolveInstall({
        definition: claudeUpdate,
        resolved: commandPath,
        real: commandPath,
        platform: "linux",
      });

      expect(capabilities.update).toMatchObject({ lockKey: "claudeAgent-native" });
    }),
  );

  // Chocolatey publishes behind npm, so comparing against the registry would
  // report an update `choco upgrade` cannot install yet.
  it.effect("compares a Chocolatey Claude install against choco search", () =>
    Effect.gen(function* () {
      const probes: Array<{ command: string; args: ReadonlyArray<string> }> = [];
      const capabilities = yield* resolvePackageManagedProviderMaintenance(claudeUpdate, {
        binaryPath: "claude",
        resolvedCommandPath: chocolateyShim,
        realCommandPath: chocolateyShim,
        env: {},
        platform: "win32",
      }).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          stdoutSpawner((command, args) => {
            probes.push({ command, args });
            return "claude-code|2.1.304\r\n";
          }),
        ),
      );
      expect(probes).toEqual([]);

      const latest = yield* resolveLatestProviderVersion(capabilities).pipe(
        Effect.provide(ProviderLatestVersions.layer),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("the installer's latest should not come from npm")),
        ),
      );

      expect(latest).toBe("2.1.304");
      expect(probes.map(({ command }) => NodePath.basename(command).replace(/\.\w+$/, ""))).toEqual(
        ["choco"],
      );
      expect(probes[0]?.args).toEqual(["search", "claude-code", "--exact", "--limit-output"]);
      expect(
        createProviderVersionAdvisory({
          driver: driver("claudeAgent"),
          currentVersion: "2.1.304",
          latestVersion: latest,
          maintenanceCapabilities: capabilities,
        }),
      ).toMatchObject({ status: "current", canUpdate: false, canInstallVersion: false });
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("stays unknown when choco search fails instead of asking npm", () =>
    Effect.gen(function* () {
      const capabilities = yield* resolvePackageManagedProviderMaintenance(claudeUpdate, {
        binaryPath: "claude",
        resolvedCommandPath: chocolateyShim,
        realCommandPath: chocolateyShim,
        env: {},
        platform: "win32",
      }).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          stdoutSpawner(
            () => "",
            () => 1,
          ),
        ),
      );

      const latest = yield* resolveLatestProviderVersion(capabilities).pipe(
        Effect.provide(ProviderLatestVersions.layer),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("a failed choco search should not fall back to npm")),
        ),
      );

      expect(latest).toBeNull();
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect.each([
    {
      name: "a native install",
      definition: claudeUpdate,
      resolved: nativeClaude,
      real: nativeClaude,
    },
    {
      name: "a WinGet-shaped path off Windows",
      definition: claudeUpdate,
      resolved: "/home/me/winget/links/claude.exe",
      real: "/home/me/winget/links/claude.exe",
      platform: "linux",
    },
    {
      name: "a WinGet-named folder outside the WinGet roots",
      definition: claudeUpdate,
      resolved: "C:\\Work\\WinGet\\Links\\claude.exe",
      real: "C:\\Work\\WinGet\\Links\\claude.exe",
    },
    {
      name: "a WinGet-named folder inside another directory",
      definition: claudeUpdate,
      resolved: "C:\\Work\\Microsoft\\WinGet\\Links\\claude.exe",
      real: "C:\\Work\\Microsoft\\WinGet\\Links\\claude.exe",
    },
    {
      name: "another provider in WinGet",
      definition: otherProviderUpdate,
      resolved: userWinGetLink,
      real: userWinGetPackage,
    },
    {
      name: "a claude-code tools path outside Chocolatey",
      definition: claudeUpdate,
      resolved: "C:\\Work\\lib\\claude-code\\tools\\claude.exe",
      real: "C:\\Work\\lib\\claude-code\\tools\\claude.exe",
    },
    {
      name: "another WinGet package",
      definition: claudeUpdate,
      resolved: userWinGetPackage.replace("ClaudeCode_", "ClaudeCodeOther_"),
      real: userWinGetPackage.replace("ClaudeCode_", "ClaudeCodeOther_"),
    },
  ] as const)("keeps the native updater for $name", (fixture) =>
    Effect.gen(function* () {
      const capabilities = yield* resolveInstall(fixture);

      expect(capabilities.update).toMatchObject({
        executable: fixture.resolved,
        args: ["update"],
        lockKey: `${fixture.definition.provider}-native`,
      });
    }),
  );

  it.effect.each([
    {
      name: "the default home",
      resolved: "/Users/theo/.vite-plus/bin/claude",
      real: "/Users/theo/.vite-plus/current/bin/vp",
      platform: "darwin",
    },
    {
      name: "the XDG home",
      resolved: "/home/theo/.local/share/vite-plus/bin/claude",
      real: "/home/theo/.local/share/vite-plus/current/bin/vp",
      platform: "linux",
    },
    {
      name: "the Windows home",
      resolved: "C:\\Users\\Theo\\AppData\\Local\\vite-plus\\bin\\claude.cmd",
      real: "C:\\Users\\Theo\\AppData\\Local\\vite-plus\\packages\\@anthropic-ai\\claude-code\\lib\\node_modules\\@anthropic-ai\\claude-code\\cli.js",
      platform: "win32",
    },
  ] as const)("updates a Vite+ global install in $name with vp", (fixture) =>
    Effect.gen(function* () {
      const capabilities = yield* resolveInstall({ definition: claudeUpdate, ...fixture });

      expect(capabilities.update).toMatchObject({
        command: "vp i -g @anthropic-ai/claude-code",
        lockKey: "vite-plus-global",
      });
    }),
  );

  // `vp env off` makes each shim run the next matching executable on PATH instead.
  it.effect.each([
    {
      name: "a system_first shim (VP_HOME layout) to a later install",
      vpHome: ".vite-plus",
      setVpHome: true,
      configs: { ".vite-plus": "system_first" },
      vitePlus: false,
    },
    {
      name: "a system_first shim (XDG layout) to a later install",
      vpHome: ".local/share/vite-plus",
      setVpHome: false,
      configs: { ".config/vite-plus": "system_first" },
      vitePlus: false,
    },
    {
      name: "a managed VP_HOME shim despite a system_first XDG config",
      vpHome: ".local/share/vite-plus",
      setVpHome: true,
      configs: { ".local/share/vite-plus": "managed", ".config/vite-plus": "system_first" },
      vitePlus: true,
    },
  ] as const)("updates through vp only for the install the shim runs: $name", (fixture) =>
    Effect.gen(function* () {
      const tempDir = yield* makeTempDir("vite-plus-system-first");
      const vpHome = NodePath.join(tempDir, fixture.vpHome);
      for (const [dir, shimMode] of Object.entries(fixture.configs)) {
        NodeFS.mkdirSync(NodePath.join(tempDir, dir), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(tempDir, dir, "config.json"),
          JSON.stringify({ shimMode }),
        );
      }
      const shim = NodePath.join(vpHome, "bin", "package-tool");
      writeExecutable(shim);
      const otherInstall = linkIntoPackage(NodePath.join(tempDir, "npm"), "package-tool", [
        "lib",
        "node_modules",
        "@example",
        "package-tool",
      ]);

      const capabilities = yield* packageToolUpdate
        .resolve({
          binaryPath: "package-tool",
          resolvedCommandPath: shim,
          realCommandPath: NodePath.join(vpHome, "current", "bin", "vp"),
          env: {
            ...(fixture.setVpHome ? { VP_HOME: vpHome } : {}),
            PATH: [NodePath.dirname(shim), NodePath.dirname(otherInstall)].join(":"),
          },
          platform: "linux",
        })
        .pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
          Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

      expect(capabilities.update?.lockKey === "vite-plus-global").toBe(fixture.vitePlus);
    }),
  );

  it.effect("keeps a project folder named vite-plus manual-only", () =>
    Effect.gen(function* () {
      const capabilities = yield* resolveInstall({
        definition: claudeUpdate,
        resolved: "/work/vite-plus/bin/claude",
        real: "/work/vite-plus/node_modules/@anthropic-ai/claude-code/cli.js",
        platform: "linux",
      });

      expect(capabilities.update).toBeNull();
    }),
  );

  it.effect.each([
    {
      name: "a home-manager link in the native location",
      definition: claudeUpdate,
      resolved: "/home/me/.local/bin/claude",
      real: "/nix/store/0c2kbzqz3m0m4hcx2g7hq1n5wfs9a6xd-claude-code-with-bun/bin/claude",
    },
    {
      name: "another provider's profile link",
      definition: otherProviderUpdate,
      resolved: "/etc/profiles/per-user/me/bin/native-package-tool",
      real: "/nix/store/0c2kbzqz3m0m4hcx2g7hq1n5wfs9a6xd-native-package-tool-1.0.0/bin/native-package-tool",
    },
  ] as const)("keeps a Nix store install manual-only through $name", (fixture) =>
    Effect.gen(function* () {
      const capabilities = yield* resolveInstall({ ...fixture, platform: "linux" });

      expect(capabilities.update).toBeNull();
    }),
  );

  it.effect.skipIf(windowsHost)("upgrades a mise tool through a shim of a Nix-installed mise", () =>
    Effect.gen(function* () {
      const tempDir = yield* makeTempDir("t3-nix-mise-shim");
      const mise = miseFixture(tempDir, { misePresent: false });
      const nixMise = "/nix/store/0c2kbzqz3m0m4hcx2g7hq1n5wfs9a6xd-mise-2026.1.0/bin/mise";
      const spawned: Array<ReadonlyArray<string>> = [];

      const capabilities = yield* resolvePackageManagedProviderMaintenance(
        {
          provider: driver("packageTool"),
          npmPackageName: "@example/package-tool",
          mise: { tool: "package-tool" },
          nativeUpdate: null,
        },
        {
          binaryPath: "package-tool",
          resolvedCommandPath: NodePath.join(tempDir, "mise", "shims", "package-tool"),
          realCommandPath: nixMise,
          env: { PATH: "" },
          platform: "linux",
        },
      ).pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          miseSpawner({ which: mise.binaryPath, installed: mise.installed() }, spawned),
        ),
      );

      expect(capabilities.update).toMatchObject({
        executable: nixMise,
        args: ["upgrade", "package-tool"],
      });
    }),
  );

  it.effect("proves Windows npm ownership from the package manifest beside the shim", () =>
    Effect.gen(function* () {
      const tempDir = yield* makeTempDir("t3-npm-windows-capabilities");
      const shim = NodePath.join(tempDir, "package-tool.cmd");
      NodeFS.mkdirSync(tempDir, { recursive: true });
      NodeFS.writeFileSync(shim, "@echo off\r\n");
      NodeFS.mkdirSync(NodePath.join(tempDir, "node_modules", "@example", "package-tool"), {
        recursive: true,
      });
      NodeFS.writeFileSync(
        NodePath.join(tempDir, "node_modules", "@example", "package-tool", "package.json"),
        "{}",
      );

      const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(packageToolUpdate, {
        binaryPath: shim,
        env: { PATH: "", PATHEXT: ".COM;.EXE;.BAT;.CMD" },
      }).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
      );

      expect(capabilities.update).toMatchObject({
        executable: "npm",
        args: ["install", "-g", "--prefix", tempDir, expect.any(String), expect.any(String)],
      });

      const script = NodePath.join(tempDir, "package-tool");
      writeExecutable(script);
      const posix = yield* resolveProviderMaintenanceCapabilitiesEffect(packageToolUpdate, {
        binaryPath: script,
        env: { PATH: "" },
      }).pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
      );
      expect(posix.update).toBeNull();
    }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "switches to pnpm updates when the real path lives in pnpm's global store",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-pnpm-capabilities");
        const link = linkIntoPackage(tempDir, "package-tool", [
          ".local",
          "share",
          "pnpm",
          "global",
          "5",
          "node_modules",
          "@example",
          "package-tool",
        ]);

        const updateCommand = (spawner: ChildProcessSpawner.ChildProcessSpawner["Service"]) =>
          resolveProviderMaintenanceCapabilitiesEffect(packageToolUpdate, {
            binaryPath: link,
            env: { PATH: "" },
          }).pipe(
            Effect.map((capabilities) => capabilities.update),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          );
        const pnpmVersion = (version: string) =>
          stdoutSpawner((command, args) => {
            expect([command, ...args].join(" ")).toMatch(/pnpm(\.cmd)?"? --version$/);
            return `${version}
`;
          });

        expect(yield* updateCommand(pnpmVersion("11.1.3"))).toMatchObject({
          command: "pnpm add -g --allow-build=@example/package-tool @example/package-tool@latest",
          lockKey: "pnpm-global",
        });
        expect((yield* updateCommand(pnpmVersion("10.3.0")))?.command).toBe(
          "pnpm add -g @example/package-tool@latest",
        );
        expect((yield* updateCommand(noSpawn))?.command).toBe(
          "pnpm add -g @example/package-tool@latest",
        );
      }),
  );

  it.effect.each([
    {
      case: "the eligible release with an inherited PATH",
      inheritPath: true,
      outdated: { "@example/package-tool": { current: "1.0.0", latest: "1.1.0" } },
      exitCode: 1,
      npmOutput: '"1.2.0"',
      expected: "1.1.0",
    },
    {
      case: "no update during cooldown",
      outdated: {},
      exitCode: 0,
      npmOutput: '"1.2.0"',
      expected: "1.0.0",
    },
    {
      case: "the public registry fallback when pnpm fails and npm is unavailable",
      outdated: { "@example/package-tool": { current: "1.0.0", latest: "1.1.0" } },
      exitCode: 2,
      expected: "9.9.9",
    },
    {
      case: "the configured npm registry when the pnpm probe fails",
      outdated: {},
      exitCode: 2,
      npmOutput: '"1.2.0"',
      expected: "1.2.0",
    },
    {
      case: "an unknown version when both configured lookups fail",
      outdated: {},
      exitCode: 2,
      npmOutput: "not json",
      expected: null,
    },
  ])(
    "advertises $case for pnpm-global installs",
    (fixture) =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-pnpm-latest");
        const pnpmBinDir = NodePath.join(tempDir, "pnpm-bin");
        writeExecutable(NodePath.join(pnpmBinDir, "pnpm"));
        if (fixture.npmOutput !== undefined) writeExecutable(NodePath.join(pnpmBinDir, "npm"));
        const link = linkIntoPackage(tempDir, "package-tool", [
          ".local",
          "share",
          "pnpm",
          "global",
          "5",
          "node_modules",
          "@example",
          "package-tool",
        ]);

        let npmProbes = 0;
        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
          packageToolUpdate,
          { binaryPath: link, env: fixture.inheritPath ? {} : { PATH: pnpmBinDir } },
        ).pipe(
          Effect.provideService(HostProcess.Environment, {
            PATH: fixture.inheritPath ? pnpmBinDir : "",
          }),
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            stdoutSpawner(
              (_command, args) => {
                if (args[0] === "view") {
                  npmProbes++;
                  return fixture.npmOutput ?? "";
                }
                return args[0] === "outdated"
                  ? JSON.stringify(fixture.outdated)
                  : JSON.stringify([
                      { dependencies: { "@example/package-tool": { version: "1.0.0" } } },
                    ]);
              },
              (args) => (args[0] === "outdated" ? fixture.exitCode : 0),
            ),
          ),
        );

        const provider = yield* enrichProviderSnapshotWithVersionAdvisory(
          installedPackageToolProvider,
          capabilities,
        ).pipe(
          Effect.provideServiceEffect(
            ProviderLatestVersions.ProviderLatestVersions,
            ProviderLatestVersions.make([["@example/package-tool", "9.9.9"]]),
          ),
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("the npm version is already cached")),
          ),
        );
        expect(provider.versionAdvisory).toMatchObject({
          status:
            fixture.expected === null
              ? "unknown"
              : fixture.expected === "1.0.0"
                ? "current"
                : "behind_latest",
          currentVersion: "1.0.0",
          latestVersion: fixture.expected,
        });
        expect(npmProbes).toBe(fixture.exitCode === 2 && fixture.npmOutput !== undefined ? 1 : 0);
      }),
    { skip: !symlinksSupported || windowsHost },
  );

  it.effect.each([
    {
      case: "the eligible release",
      outdated: { "@example/package-tool": { current: "1.0.0", wanted: "1.1.0", latest: "1.1.0" } },
      exitCode: 1,
      status: "behind_latest",
      latestVersion: "1.1.0",
    },
    {
      case: "the eligible release beside an outdated nested copy",
      outdated: {
        "@example/package-tool": [
          { current: "0.9.0", wanted: "0.9.0", latest: "1.1.0", dependent: "other-tool" },
          { current: "1.0.0", wanted: "1.1.0", latest: "1.1.0", dependent: "lib" },
        ],
      },
      exitCode: 1,
      status: "behind_latest",
      latestVersion: "1.1.0",
    },
    {
      case: "no update during cooldown",
      outdated: {},
      exitCode: 0,
      status: "current",
      latestVersion: "1.0.0",
    },
    {
      case: "no update during cooldown beside a broken global",
      outdated: {},
      exitCode: 0,
      listExitCode: 1,
      status: "current",
      latestVersion: "1.0.0",
    },
    {
      case: "no registry version when npm cannot reach the registry",
      outdated: { error: { code: "ECONNREFUSED" } },
      exitCode: 1,
      status: "unknown",
      latestVersion: null,
    },
  ])(
    "advertises $case for npm-global installs",
    (fixture) =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-npm-latest");
        const npmBinDir = NodePath.join(tempDir, "npm-bin");
        const npmPath = NodePath.join(npmBinDir, "npm");
        writeExecutable(npmPath);
        const link = linkIntoPackage(tempDir, "package-tool", [
          "lib",
          "node_modules",
          "@example",
          "package-tool",
        ]);

        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
          packageToolUpdate,
          { binaryPath: link, env: { PATH: npmBinDir } },
        ).pipe(
          // The updater's npm comes from the provider's PATH.
          Effect.provideService(HostProcess.Environment, { PATH: "" }),
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            stdoutSpawner(
              (command, args) => {
                expect(command).toBe(npmPath);
                expect(args.slice(1, 4)).toEqual(["-g", "--prefix", tempDir]);
                return JSON.stringify(
                  args[0] === "outdated"
                    ? fixture.outdated
                    : {
                        dependencies: { "@example/package-tool": { version: "1.0.0" } },
                      },
                );
              },
              (args) => (args[0] === "outdated" ? fixture.exitCode : (fixture.listExitCode ?? 0)),
            ),
          ),
        );

        const provider = yield* enrichProviderSnapshotWithVersionAdvisory(
          installedPackageToolProvider,
          capabilities,
        ).pipe(
          Effect.provideServiceEffect(
            ProviderLatestVersions.ProviderLatestVersions,
            ProviderLatestVersions.make([["@example/package-tool", "9.9.9"]]),
          ),
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("the npm version is already cached")),
          ),
        );
        expect(provider.versionAdvisory).toMatchObject({
          status: fixture.status,
          currentVersion: "1.0.0",
          latestVersion: fixture.latestVersion,
          updateCommand: expect.stringMatching(/@example\/package-tool@latest$/),
        });
      }),
    { skip: !symlinksSupported || windowsHost },
  );

  it.effect(
    "asks npm about every provider package installed into the same global prefix",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-npm-latest-shared");
        const npmBinDir = NodePath.join(tempDir, "npm-bin");
        writeExecutable(NodePath.join(npmBinDir, "npm"));
        const binaryPath = linkIntoPackage(tempDir, "package-tool", [
          "lib",
          "node_modules",
          "@example",
          "package-tool",
        ]);
        const otherToolDir = NodePath.join(
          tempDir,
          "lib",
          "node_modules",
          "@example",
          "other-tool",
        );
        NodeFS.mkdirSync(otherToolDir, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(otherToolDir, "package.json"), "{}");
        // Registers a second provider package; the others this file registers are not installed.
        makePackageManagedProviderMaintenanceResolver({
          provider: driver("otherTool"),
          npmPackageName: "@example/other-tool",
          nativeUpdate: null,
        });
        const spawned: Array<ReadonlyArray<string>> = [];
        const latestVersion = yield* resolveProviderMaintenanceCapabilitiesEffect(
          packageToolUpdate,
          { binaryPath, env: { PATH: npmBinDir } },
        ).pipe(
          Effect.flatMap(resolveLatestProviderVersion),
          Effect.provideService(HostProcess.Environment, { PATH: "" }),
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            stdoutSpawner(
              (_command, args) => {
                spawned.push(args);
                return JSON.stringify(
                  args[0] === "outdated"
                    ? { "@example/other-tool": { current: "1.0.0", latest: "1.1.0" } }
                    : { dependencies: { "@example/package-tool": { version: "1.0.0" } } },
                );
              },
              (args) => (args[0] === "outdated" ? 1 : 0),
            ),
          ),
          Effect.provideServiceEffect(
            ProviderLatestVersions.ProviderLatestVersions,
            ProviderLatestVersions.make(),
          ),
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("npm answers for the package")),
          ),
        );

        expect(latestVersion).toBe("1.0.0");
        expect(spawned).toEqual([
          [
            "outdated",
            "-g",
            "--prefix",
            tempDir,
            "--json",
            "@example/package-tool",
            "@example/other-tool",
          ],
          ["ls", "-g", "--prefix", tempDir, "--depth", "0", "--json", "@example/package-tool"],
        ]);
      }),
    { skip: !symlinksSupported || windowsHost },
  );

  it.effect.each([
    {
      case: "the eligible release under minimumReleaseAge",
      row: "| @example/package-tool | 1.0.0   | 1.0.0  | 1.1.0 *  |",
      expected: "1.1.0",
    },
    {
      case: "no update when the installed version is the eligible release",
      row: "| @example/package-tool | 1.0.0   | 1.0.0 * | 1.0.0 * |",
      expected: "1.0.0",
    },
    {
      // bun prints only its banner both when nothing is outdated and when the registry fails.
      case: "the npm fallback when bun reports no row",
      row: null,
      expected: "1.2.0",
    },
  ])(
    "advertises $case for bun-global installs",
    (fixture) =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-bun-latest");
        const bunBinDir = NodePath.join(tempDir, ".bun", "bin");
        writeExecutable(NodePath.join(bunBinDir, "bun"));
        writeExecutable(NodePath.join(bunBinDir, "package-tool"));
        const outdated = [
          "bun outdated v1.3.3 (274e01c7)",
          ...(fixture.row === null ? [] : bunOutdatedTable(fixture.row)),
          "",
        ].join("\n");

        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
          packageToolUpdate,
          { binaryPath: "package-tool", env: { PATH: bunBinDir } },
        ).pipe(
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.provideService(HostProcess.Environment, { PATH: "" }),
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            stdoutSpawner((_command, args) =>
              args[0] === "outdated"
                ? outdated
                : `${tempDir} node_modules (1)\n└── @example/package-tool@1.0.0\n`,
            ),
          ),
        );

        const provider = yield* enrichProviderSnapshotWithVersionAdvisory(
          installedPackageToolProvider,
          capabilities,
        ).pipe(
          Effect.provideServiceEffect(
            ProviderLatestVersions.ProviderLatestVersions,
            ProviderLatestVersions.make([["@example/package-tool", "1.2.0"]]),
          ),
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("the npm version is already cached")),
          ),
        );
        expect(provider.versionAdvisory).toMatchObject({
          status: fixture.expected === "1.0.0" ? "current" : "behind_latest",
          currentVersion: "1.0.0",
          latestVersion: fixture.expected,
        });
      }),
    { skip: windowsHost },
  );

  it.effect.skipIf(windowsHost)(
    "switches to bun updates when the resolved binary lives in bun's global bin",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-bun-capabilities");
        const bunBinDir = NodePath.join(tempDir, ".bun", "bin");
        writeExecutable(NodePath.join(bunBinDir, "package-tool"));

        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
          packageToolUpdate,
          {
            binaryPath: "package-tool",
            env: { PATH: bunBinDir },
          },
        ).pipe(
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
        );

        expect(capabilities.update).toMatchObject({
          command: "bun i -g @example/package-tool@latest",
          lockKey: "bun-global",
          env: { PATH: bunBinDir, BUN_INSTALL: NodePath.join(tempDir, ".bun") },
        });
      }),
  );

  it.effect.skipIf(windowsHost)("switches to native updates and runs the resolved executable", () =>
    Effect.gen(function* () {
      const tempDir = yield* makeTempDir("t3-native-capabilities");
      const nativeBinDir = NodePath.join(tempDir, ".local", "bin");
      const nativePath = NodePath.join(nativeBinDir, "native-package-tool");
      // An updater re-points the command's link to each version it installs.
      const versionPath = NodePath.join(tempDir, "versions", "1.0.0", "native-package-tool");
      writeExecutable(versionPath);
      NodeFS.mkdirSync(nativeBinDir, { recursive: true });
      NodeFS.symlinkSync(versionPath, nativePath);
      const aliasPath = NodePath.join(tempDir, "alias", "native-package-tool");
      NodeFS.mkdirSync(NodePath.dirname(aliasPath));
      NodeFS.symlinkSync(nativePath, aliasPath);

      const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
        nativePackageToolUpdate,
        {
          binaryPath: "native-package-tool",
          env: {
            PATH: nativeBinDir,
            MISE_SHIMS_DIR: nativeBinDir,
            MISE_SYSTEM_SHIMS_DIR: nativeBinDir,
          },
        },
      ).pipe(
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
      );

      expect(capabilities).toEqual({
        provider: driver("nativePackageTool"),
        packageName: "@example/native-package-tool",
        update: {
          command: `${nativePath} update`,
          executable: nativePath,
          args: ["update"],
          lockKey: "nativePackageTool-native",
        },
        // The version folder an update re-points the link to is masked.
        commandPath: `${normalizeCommandPath(NodeFS.realpathSync(tempDir))}/versions/*/native-package-tool`,
      });
      // A server launching through an alias of the link names the same installation.
      const viaAlias = yield* resolveProviderMaintenanceCapabilitiesEffect(
        nativePackageToolUpdate,
        {
          binaryPath: aliasPath,
          env: { PATH: nativeBinDir },
        },
      ).pipe(
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
      );
      expect(viaAlias.commandPath).toBe(capabilities.commandPath);
    }),
  );

  it.effect.each(["wrapper", "symlink", "custom-data"])(
    "keeps a mise-owned %s in a native install location manual-only",
    (launcher, { skip }) => {
      if (windowsHost || (launcher !== "wrapper" && !symlinksSupported)) skip();
      return Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-native-mise");
        const nativePath = NodePath.join(tempDir, ".local", "bin", "native-package-tool");
        if (launcher === "wrapper") {
          writeExecutable(nativePath);
          NodeFS.writeFileSync(
            nativePath,
            '#!/bin/sh\nexec mise x native-package-tool -- native-package-tool "$@"\n',
          );
        } else {
          const target = NodePath.join(
            tempDir,
            launcher === "custom-data" ? "managed-tools" : "mise",
            "installs",
            "native-package-tool",
            "1.0.0",
            "native-package-tool",
          );
          writeExecutable(target);
          NodeFS.mkdirSync(NodePath.dirname(nativePath), { recursive: true });
          NodeFS.symlinkSync(target, nativePath);
        }

        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
          nativePackageToolUpdate,
          {
            binaryPath: nativePath,
            env: {
              PATH: "",
              ...(launcher === "custom-data"
                ? { MISE_DATA_DIR: NodePath.join(tempDir, "managed-tools") }
                : {}),
            },
          },
        ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn));

        expect(capabilities.update).toBeNull();
      });
    },
  );

  it.effect.skipIf(!symlinksSupported || windowsHost)(
    "updates an npm-owned launcher in a native install location with npm",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-native-npm");
        const prefix = NodePath.join(tempDir, ".local");
        const packageBin = NodePath.join("node_modules", "@example", "native-package-tool", "bin");
        writeExecutable(NodePath.join(prefix, "lib", packageBin, "native-package-tool.exe"));
        const launcher = NodePath.join(prefix, "bin", "native-package-tool");
        NodeFS.mkdirSync(NodePath.dirname(launcher), { recursive: true });
        NodeFS.symlinkSync(
          NodePath.join("..", "lib", packageBin, "native-package-tool.exe"),
          launcher,
        );

        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
          nativePackageToolUpdate,
          { binaryPath: launcher, env: { PATH: "" } },
        ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn));

        expect(capabilities.update).toMatchObject({
          executable: "npm",
          args: expect.arrayContaining(["--prefix", prefix]),
          lockKey: `npm-global:${normalizeCommandPath(prefix)}`,
        });
      }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "prefers npm ownership over the Node keg the package lives under",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-homebrew-node-capabilities");
        const keg = NodePath.join(tempDir, "Cellar", "node", "22.1.0");
        const target = NodePath.join(
          keg,
          "lib",
          "node_modules",
          "@example",
          "package-tool",
          "bin",
          "package-tool.js",
        );
        writeExecutable(target);
        const link = NodePath.join(tempDir, "bin", "package-tool");
        NodeFS.mkdirSync(NodePath.dirname(link), { recursive: true });
        NodeFS.symlinkSync(target, link);

        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
          packageToolUpdate,
          {
            binaryPath: link,
            env: { PATH: "" },
          },
        ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn));

        expect(capabilities.update).toMatchObject({
          executable: "npm",
          args: expect.arrayContaining(["--prefix", keg]),
          lockKey: `npm-global:${normalizeCommandPath(keg)}`,
        });
      }),
  );

  for (const fixture of [
    {
      name: "an npm-shaped package",
      definition: packageToolUpdate,
      target: ["lib", "node_modules", "@example", "package-tool", "bin", "package-tool.exe"],
    },
    {
      name: "a launcher script",
      definition: nativePackageToolUpdate,
      target: ["share", "native-package-tool", "native-package-tool"],
    },
  ]) {
    it.effect.skipIf(!symlinksSupported || windowsHost)(
      `leaves ${fixture.name} owned by MacPorts to MacPorts`,
      () =>
        Effect.gen(function* () {
          const prefix = yield* makeTempDir("t3-macports");
          writeExecutable(NodePath.join(prefix, "bin", "port"));
          const target = NodePath.join(prefix, ...fixture.target);
          writeExecutable(target);
          const launcher = NodePath.join(prefix, "bin", NodePath.basename(target, ".exe"));
          NodeFS.symlinkSync(target, launcher);

          const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
            fixture.definition,
            { binaryPath: launcher, env: { PATH: NodePath.join(prefix, "bin") } },
          ).pipe(
            Effect.provideService(HostProcess.Platform, "darwin"),
            Effect.provideService(
              ChildProcessSpawner.ChildProcessSpawner,
              stdoutSpawner((command, args) =>
                NodePath.basename(command) === "port" && args.includes("provides")
                  ? args.includes("-q")
                    ? "package-tool\n"
                    : args
                        .filter((arg) => arg.startsWith("/"))
                        .map((file) => `${file} is provided by: package-tool\n`)
                        .join("")
                  : "",
              ),
            ),
          );

          expect(capabilities.update).toBeNull();
          expect(capabilities.manualCommand).toBe("sudo port upgrade package-tool");
        }),
    );
  }

  it("quotes copyable command words the shell would split", () => {
    const posix = makeProviderMaintenanceCapabilities({
      provider: driver("packageTool"),
      packageName: "@example/package-tool",
      updateExecutable: "npm",
      updateArgs: [
        "install",
        "-g",
        "--prefix",
        "/Users/Jane Doe/.npm-global",
        "@example/package-tool@latest",
      ],
      updateLockKey: "npm-global",
      platform: "darwin",
    });
    expect(posix.update?.command).toBe(
      "npm install -g --prefix '/Users/Jane Doe/.npm-global' @example/package-tool@latest",
    );
    const windows = makeProviderMaintenanceCapabilities({
      provider: driver("packageTool"),
      packageName: null,
      updateExecutable: "C:\\Program Files\\Tool\\tool.exe",
      updateArgs: ["update"],
      updateLockKey: "tool",
      platform: "win32",
    });
    expect(windows.update?.command).toBe("& 'C:\\Program Files\\Tool\\tool.exe' update");
  });

  it.effect.skipIf(windowsHost)("carries the native updater's environment into the action", () =>
    Effect.gen(function* () {
      const tempDir = yield* makeTempDir("t3-native-env");
      const nativePath = NodePath.join(tempDir, ".local", "bin", "native-package-tool");
      writeExecutable(nativePath);
      const resolver = makePackageManagedProviderMaintenanceResolver({
        provider: driver("nativePackageTool"),
        npmPackageName: "@example/native-package-tool",
        nativeUpdate: {
          args: ["update"],
          isCommandPath: isNativeTestCommandPath("/.local/bin/native-package-tool"),
          env: { TOOL_HOME: tempDir },
        },
      });

      const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(resolver, {
        binaryPath: nativePath,
        env: { PATH: "" },
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn));

      expect(capabilities.update?.env).toEqual({ TOOL_HOME: tempDir });
    }),
  );

  it("reads the Chocolatey package version from choco search --limit-output", () => {
    expect(parseChocolateyLatestVersion("claude-code|2.1.304\r\n", "claude-code")).toBe("2.1.304");
    expect(parseChocolateyLatestVersion("Claude-Code|2.1.304\r\n", "claude-code")).toBe("2.1.304");
    expect(parseChocolateyLatestVersion("claude-code-other|9.9.9\r\n", "claude-code")).toBeNull();
    expect(parseChocolateyLatestVersion("", "claude-code")).toBeNull();
  });

  it("recognizes Homebrew kegs and casks from the real executable path", () => {
    expect(
      homebrewOwnershipFromCommandPath("/opt/homebrew/Cellar/claude-code@latest/2.1.0/bin/claude"),
    ).toEqual({ kind: "formula", name: "claude-code@latest", prefix: "/opt/homebrew" });
    expect(homebrewOwnershipFromCommandPath("/usr/local/Caskroom/codex/0.148.0/codex")).toEqual({
      kind: "cask",
      name: "codex",
      prefix: "/usr/local",
    });
    expect(homebrewOwnershipFromCommandPath("/usr/local/bin/codex")).toBeNull();
    expect(homebrewOwnershipFromCommandPath("/srv/Cellar/claude/1.0.0/bin/claude")).toMatchObject({
      prefix: "/srv",
    });
  });

  it.effect("shares installer lookups only for the same executable and update target", () =>
    Effect.gen(function* () {
      let lookups = 0;
      const capabilities = (executable: string, args: ReadonlyArray<string>, version: string) =>
        makeProviderMaintenanceCapabilities({
          provider: driver("packageTool"),
          packageName: "@example/package-tool",
          updateExecutable: executable,
          updateArgs: args,
          updateLockKey: "homebrew",
          latestVersion: null,
          lookupLatestVersion: Effect.sync(() => {
            lookups += 1;
            return version;
          }),
        });

      const formula = capabilities("/opt/homebrew/bin/brew", ["upgrade", "package-tool"], "2.0.0");
      const cask = capabilities(
        "/opt/homebrew/bin/brew",
        ["upgrade", "--cask", "package-tool"],
        "3.0.0",
      );
      const otherBrew = capabilities("/usr/local/bin/brew", ["upgrade", "package-tool"], "4.0.0");

      expect(yield* resolveLatestProviderVersion(formula)).toBe("2.0.0");
      expect(yield* resolveLatestProviderVersion(cask)).toBe("3.0.0");
      expect(yield* resolveLatestProviderVersion(otherBrew)).toBe("4.0.0");
      const refreshed = capabilities(
        "/opt/homebrew/bin/brew",
        ["upgrade", "package-tool"],
        "5.0.0",
      );
      expect(yield* resolveLatestProviderVersion(refreshed)).toBe("2.0.0");
      expect(lookups).toBe(3);

      yield* invalidateLatestProviderVersion(refreshed);
      expect(yield* resolveLatestProviderVersion(refreshed)).toBe("5.0.0");
      expect(yield* resolveLatestProviderVersion(cask)).toBe("3.0.0");
      expect(yield* resolveLatestProviderVersion(otherBrew)).toBe("4.0.0");
      expect(lookups).toBe(4);
    }).pipe(
      Effect.provide(ProviderLatestVersions.layer),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("Homebrew's latest should not come from npm")),
      ),
    ),
  );

  it.effect(
    "refreshes installer versions without letting an older lookup overwrite the result",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<string>();
        let lookups = 0;
        const capabilities = makeProviderMaintenanceCapabilities({
          provider: driver("packageTool"),
          packageName: "@example/package-tool",
          updateExecutable: "/opt/homebrew/bin/brew",
          updateArgs: ["upgrade", "package-tool"],
          updateLockKey: "homebrew",
          latestVersion: null,
          lookupLatestVersion: Effect.suspend(() =>
            ++lookups === 1
              ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release)))
              : Effect.succeed("2.0.0"),
          ),
        });
        const pending = yield* resolveLatestProviderVersion(capabilities).pipe(Effect.forkChild);
        yield* Deferred.await(started);
        yield* invalidateLatestProviderVersion(capabilities);
        expect(yield* resolveLatestProviderVersion(capabilities)).toBe("2.0.0");

        yield* Deferred.succeed(release, "1.0.0");
        expect(yield* Fiber.join(pending)).toBe("1.0.0");
        expect(yield* resolveLatestProviderVersion(capabilities)).toBe("2.0.0");
        expect(lookups).toBe(2);
      }).pipe(
        Effect.provide(ProviderLatestVersions.layer),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("Homebrew's latest should not come from npm")),
        ),
      ),
  );

  it.effect.skipIf(windowsHost)(
    "stays manual-only when the keg is not under the resolved brew's prefix",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-homebrew-foreign-prefix");
        const brewBinDir = NodePath.join(tempDir, "brew-bin");
        writeExecutable(NodePath.join(brewBinDir, "brew"));
        const kegBinary = NodePath.join(
          tempDir,
          "elsewhere",
          "Cellar",
          "package-tool",
          "1.0.0",
          "bin",
          "package-tool",
        );
        writeExecutable(kegBinary);

        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
          packageToolUpdate,
          {
            binaryPath: kegBinary,
            env: { PATH: brewBinDir },
          },
        ).pipe(
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            stdoutSpawner(() => "/opt/homebrew\n"),
          ),
        );

        expect(capabilities).toEqual({
          ...manualPackageTool,
          installPath: NodeFS.realpathSync(kegBinary),
          commandPath: normalizeCommandPath(NodeFS.realpathSync(kegBinary)).replace(
            "/1.0.0/",
            "/*/",
          ),
        });
      }),
  );

  it("reads the stable formula version from brew info", () => {
    const info = JSON.stringify({ formulae: [{ versions: { stable: "2.1.5" } }] });
    const formula = { kind: "formula", name: "claude-code", prefix: "/opt/homebrew" } as const;
    expect(parseHomebrewLatestVersion(info, formula)).toBe("2.1.5");
    expect(parseHomebrewLatestVersion("not json", formula)).toBeNull();
  });

  it("treats Homebrew's latest cask version as unknown", () => {
    const info = JSON.stringify({ casks: [{ version: "latest" }] });
    const cask = { kind: "cask", name: "package-tool", prefix: "/opt/homebrew" } as const;
    expect(parseHomebrewLatestVersion(info, cask)).toBeNull();
  });

  it.effect.skipIf(windowsHost)(
    "disables one-click updates for explicit custom binary paths it cannot safely map",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-custom-capabilities");
        const customPath = NodePath.join(tempDir, "tools", "package-tool");
        writeExecutable(customPath);

        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
          packageToolUpdate,
          {
            binaryPath: customPath,
            env: { PATH: "" },
          },
        ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn));

        expect(capabilities).toEqual({
          ...manualPackageTool,
          installPath: NodeFS.realpathSync(customPath),
          commandPath: normalizeCommandPath(customPath),
        });
      }),
  );

  it.effect.skipIf(windowsHost)(
    "falls back to the provider's own updater when no installer is proven",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-self-update-fallback");
        const customPath = NodePath.join(tempDir, "tools", "package-tool");
        writeExecutable(customPath);
        const selfUpdating = makePackageManagedProviderMaintenanceResolver({
          provider: driver("packageTool"),
          npmPackageName: "@example/package-tool",
          nativeUpdate: { args: ["update", "--self"] },
        });

        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(selfUpdating, {
          binaryPath: customPath,
          env: { PATH: "" },
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn));
        expect(capabilities.update).toMatchObject({
          executable: customPath,
          args: ["update", "--self"],
          lockKey: "packageTool-native",
        });

        const misePath = NodePath.join(tempDir, "mise", "installs", "package-tool", "1.0.0", "bin");
        writeExecutable(NodePath.join(misePath, "package-tool"));
        const mise = yield* resolveProviderMaintenanceCapabilitiesEffect(selfUpdating, {
          binaryPath: NodePath.join(misePath, "package-tool"),
          env: { PATH: "" },
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn));
        expect(mise.update).toBeNull();

        // A mise command wrapper is a symlink to the mise binary, not to the tool.
        const miseBinary = NodePath.join(tempDir, "usr", "bin", "mise");
        writeExecutable(miseBinary);
        const wrapper = NodePath.join(
          tempDir,
          ".local",
          "share",
          "mise",
          "command-wrappers",
          "bin",
          "package-tool",
        );
        NodeFS.mkdirSync(NodePath.dirname(wrapper), { recursive: true });
        NodeFS.symlinkSync(miseBinary, wrapper);
        const viaWrapper = yield* resolveProviderMaintenanceCapabilitiesEffect(selfUpdating, {
          binaryPath: wrapper,
          env: { PATH: "" },
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn));
        expect(viaWrapper.update).toBeNull();
      }),
  );

  it.effect.each([
    { name: "its latest link", via: "latest" },
    { name: "a latest link in a custom data dir", via: "latest", dataDir: "data" },
    { name: "a shim", via: "shim" },
    // `mise upgrade package-tool` skips a tool configured by its backend name.
    { name: "a shim to a backend-configured install", via: "shim", backend: "npm:package-tool" },
  ])(
    "upgrades the mapped mise tool through $name requested as latest",
    (fixture) =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-mise-upgrade");
        const mise = miseFixture(tempDir, {
          ...(fixture.dataDir ? { dataDir: NodePath.join(tempDir, fixture.dataDir) } : {}),
          ...(fixture.backend ? { backend: fixture.backend } : {}),
        });
        const upgradeTool = fixture.backend ?? "package-tool";
        const binaryPath =
          fixture.via === "latest"
            ? mise.latestBinaryPath
            : linkShim(tempDir, mise.misePath, "package-tool");
        const spawned: Array<ReadonlyArray<string>> = [];

        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(miseToolUpdate, {
          binaryPath,
          env: { PATH: mise.miseBinDir },
        }).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            miseSpawner({ which: mise.binaryPath, installed: mise.installed() }, spawned),
          ),
        );

        expect(capabilities.update).toMatchObject({
          command: `mise upgrade ${upgradeTool}`,
          executable: mise.misePath,
          args: ["upgrade", upgradeTool],
        });
        expect(spawned).toContainEqual([mise.misePath, "which", "package-tool"]);
        // The shim, the `latest` link and a server without mise name one installation.
        const toolDir = NodeFS.realpathSync(NodePath.resolve(mise.latestBinaryPath, "../../.."));
        expect(capabilities.commandPath).toBe(
          `${normalizeCommandPath(toolDir)}/*/bin/package-tool`,
        );
        const withoutMise = yield* resolveProviderMaintenanceCapabilitiesEffect(miseToolUpdate, {
          binaryPath: mise.latestBinaryPath,
          env: { PATH: "" },
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn));
        expect(withoutMise.commandPath).toBe(capabilities.commandPath);
        // Resolution proves ownership but never asks mise for releases.
        expect(spawned.some((args) => args[1] === "latest")).toBe(false);
      }),
    { skip: !symlinksSupported || windowsHost },
  );

  it.effect.each([
    { name: "a pinned version", installed: { requested_version: "1.0.0" } },
    { name: "an inactive install", installed: { active: false } },
    { name: "an install of another mise tool", tool: "other-tool" },
    { name: "an install mise which does not run", which: "elsewhere" },
    { name: "an install without mise on PATH", misePresent: false },
    { name: "a provider with no mise tool", definition: "unmapped" },
    { name: "a mise x wrapper", via: "wrapper" },
    { name: "a fixed version path", via: "versioned" },
    { name: "a version mise activate put on PATH", via: "activated" },
  ] as const)(
    "leaves $name manual-only",
    (fixture) =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-mise-manual");
        const mise = miseFixture(tempDir, {
          misePresent: !("misePresent" in fixture),
          tool: "tool" in fixture ? fixture.tool : "package-tool",
        });
        let binaryPath = symlinksSupported ? mise.latestBinaryPath : mise.binaryPath;
        let path = mise.miseBinDir;
        if ("via" in fixture && fixture.via === "versioned") {
          binaryPath = mise.binaryPath;
        } else if ("via" in fixture && fixture.via === "activated") {
          binaryPath = "package-tool";
          path = [NodePath.dirname(mise.binaryPath), mise.miseBinDir].join(NodePath.delimiter);
        } else if ("via" in fixture) {
          binaryPath = NodePath.join(tempDir, "bin", "package-tool");
          NodeFS.mkdirSync(NodePath.dirname(binaryPath), { recursive: true });
          NodeFS.writeFileSync(
            binaryPath,
            '#!/bin/sh\nexec mise x package-tool -- package-tool "$@"\n',
          );
          NodeFS.chmodSync(binaryPath, 0o755);
        }
        const which =
          "which" in fixture
            ? NodePath.join(tempDir, "elsewhere", "package-tool")
            : mise.binaryPath;

        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
          "definition" in fixture ? packageToolUpdate : miseToolUpdate,
          { binaryPath, env: { PATH: path } },
        ).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            miseSpawner(
              {
                which,
                installed: mise.installed("installed" in fixture ? fixture.installed : {}),
              },
              [],
            ),
          ),
        );

        expect(capabilities.update).toBeNull();
        expect(capabilities.lookupLatestVersion).toBeUndefined();
      }),
    { skip: windowsHost },
  );

  it.effect.skipIf(windowsHost)(
    "keeps the provider's own updater for an install mise does not own",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-mise-native");
        const nativePath = NodePath.join(tempDir, ".local", "bin", "native-package-tool");
        writeExecutable(nativePath);
        const miseMappedNative = makePackageManagedProviderMaintenanceResolver({
          provider: driver("nativePackageTool"),
          npmPackageName: "@example/native-package-tool",
          mise: { tool: "native-package-tool" },
          nativeUpdate: {
            args: ["update"],
            isCommandPath: isNativeTestCommandPath("/.local/bin/native-package-tool"),
          },
        });

        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(miseMappedNative, {
          binaryPath: nativePath,
          env: { PATH: "" },
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn));

        expect(capabilities.update).toEqual({
          command: `${nativePath} update`,
          executable: nativePath,
          args: ["update"],
          lockKey: "nativePackageTool-native",
        });
      }),
  );

  it.effect.each([
    {
      name: "a mise tool whose upgrades are disabled",
      mise: { tool: "package-tool", upgrade: false },
    },
    { name: "a pinned mise tool", mise: { tool: "package-tool" }, pinned: true },
    {
      name: "an inactive version of a mise tool",
      mise: { tool: "package-tool" },
      inactive: true,
    },
    {
      name: "an inactive version of a mise tool whose upgrades are disabled",
      mise: { tool: "package-tool", upgrade: false },
      inactive: true,
    },
  ] as const)(
    "keeps $name in a custom data dir manual-only instead of running its own updater",
    (fixture) =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-mise-custom-manual");
        const mise = miseFixture(tempDir, { dataDir: NodePath.join(tempDir, "data") });
        let binaryPath = mise.latestBinaryPath;
        let installed = mise.installed("pinned" in fixture ? { requested_version: "1.0.0" } : {});
        if ("inactive" in fixture) {
          // Configured to 1.0.0 while mise resolves its active 2.0.0 instead.
          binaryPath = mise.binaryPath;
          const inactive = { ...installed["package-tool"]![0]!, active: false };
          mise.install("2.0.0");
          installed = { "package-tool": [inactive, ...mise.installed()["package-tool"]!] };
        }
        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
          makePackageManagedProviderMaintenanceResolver({
            provider: driver("packageTool"),
            npmPackageName: "@example/package-tool",
            mise: fixture.mise,
            nativeUpdate: { args: ["upgrade"] },
          }),
          { binaryPath, env: { PATH: mise.miseBinDir } },
        ).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            miseSpawner({ which: mise.binaryPath, installed }, []),
          ),
        );

        expect(capabilities.update).toBeNull();
      }),
    { skip: !symlinksSupported || windowsHost },
  );

  it.effect.skipIf(!symlinksSupported || windowsHost)(
    "updates an npm global under mise's Node with npm even when mise runs it",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-mise-node-npm");
        const mise = miseFixture(tempDir);
        const nodePrefix = NodePath.join(tempDir, "mise", "installs", "node", "22.0.0");
        const binaryPath = NodePath.join(nodePrefix, "bin", "package-tool");
        const target = NodePath.join(
          nodePrefix,
          "lib",
          "node_modules",
          "@example",
          "package-tool",
          "bin",
          "package-tool.js",
        );
        writeExecutable(target);
        NodeFS.mkdirSync(NodePath.dirname(binaryPath), { recursive: true });
        NodeFS.symlinkSync(target, binaryPath);

        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(miseToolUpdate, {
          binaryPath,
          env: { PATH: mise.miseBinDir },
        }).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            // mise resolves the npm global through its Node; no `package-tool` tool is installed.
            miseSpawner({ which: binaryPath, installed: {} }, []),
          ),
        );

        expect(capabilities.update?.args).toEqual([
          "install",
          "-g",
          "--prefix",
          NodeFS.realpathSync(nodePrefix),
          "--allow-scripts=@example/package-tool",
          "@example/package-tool@latest",
        ]);
      }),
  );

  it.effect.skipIf(!symlinksSupported || windowsHost)(
    "asks mise for its latest release only while update checks are enabled",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-mise-latest");
        const mise = miseFixture(tempDir);
        const spawned: Array<ReadonlyArray<string>> = [];
        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(miseToolUpdate, {
          binaryPath: mise.latestBinaryPath,
          env: { PATH: mise.miseBinDir },
        }).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            miseSpawner(
              // mise's `minimum_release_age` can hold it behind npm's 1.2.0.
              { which: mise.binaryPath, latest: "1.1.0", installed: mise.installed() },
              spawned,
            ),
          ),
        );
        const advise = (enableProviderUpdateChecks: boolean) =>
          enrichProviderSnapshotWithVersionAdvisory(installedPackageToolProvider, capabilities, {
            enableProviderUpdateChecks,
          });

        expect((yield* advise(false)).versionAdvisory).toMatchObject({
          status: "unknown",
          latestVersion: null,
        });
        expect(spawned.filter((args) => args[1] === "latest")).toEqual([]);

        expect((yield* advise(true)).versionAdvisory).toMatchObject({
          status: "behind_latest",
          latestVersion: "1.1.0",
        });
        expect((yield* advise(true)).versionAdvisory?.latestVersion).toBe("1.1.0");
        expect(spawned.filter((args) => args[1] === "latest")).toEqual([
          [mise.misePath, "latest", "package-tool"],
        ]);
      }).pipe(
        Effect.provide(ProviderLatestVersions.layer),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("mise answers for its own installs")),
        ),
      ),
  );

  it.effect.skipIf(!symlinksSupported || windowsHost)(
    "keeps each mise environment's latest release apart",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-mise-latest-env");
        const mise = miseFixture(tempDir);
        const advise = (env: NodeJS.ProcessEnv, latest: string) =>
          resolveProviderMaintenanceCapabilitiesEffect(miseToolUpdate, {
            binaryPath: mise.latestBinaryPath,
            env: { PATH: mise.miseBinDir, ...env },
          }).pipe(
            Effect.provideService(
              ChildProcessSpawner.ChildProcessSpawner,
              miseSpawner({ which: mise.binaryPath, latest, installed: mise.installed() }, []),
            ),
            Effect.flatMap((capabilities) =>
              enrichProviderSnapshotWithVersionAdvisory(
                installedPackageToolProvider,
                capabilities,
                {
                  enableProviderUpdateChecks: true,
                },
              ),
            ),
            Effect.map((snapshot) => snapshot.versionAdvisory?.latestVersion),
          );

        expect(yield* advise({ MISE_MINIMUM_RELEASE_AGE: "7d" }, "1.1.0")).toBe("1.1.0");
        expect(yield* advise({}, "1.2.0")).toBe("1.2.0");
        expect(yield* advise({ MISE_MINIMUM_RELEASE_AGE: "7d" }, "1.2.0")).toBe("1.1.0");
      }).pipe(
        Effect.provide(ProviderLatestVersions.layer),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("mise answers for its own installs")),
        ),
      ),
  );

  it.effect.each([
    { name: "fails", latest: { exitCode: 1 } },
    { name: "prints nothing", latest: { stdout: "" } },
    { name: "never answers", latest: "hang" },
  ] as const)(
    "reports an unknown latest version when mise latest $name",
    (fixture) =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-mise-latest-unknown");
        const mise = miseFixture(tempDir);
        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(miseToolUpdate, {
          binaryPath: mise.latestBinaryPath,
          env: { PATH: mise.miseBinDir },
        }).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            miseSpawner(
              { which: mise.binaryPath, latest: fixture.latest, installed: mise.installed() },
              [],
            ),
          ),
        );
        expect(capabilities.update).toMatchObject({ args: ["upgrade", "package-tool"] });

        const advisory = yield* enrichProviderSnapshotWithVersionAdvisory(
          installedPackageToolProvider,
          capabilities,
          { enableProviderUpdateChecks: true },
        ).pipe(Effect.forkChild);
        yield* TestClock.adjust("1 minute");

        expect((yield* Fiber.join(advisory)).versionAdvisory).toMatchObject({
          status: "unknown",
          latestVersion: null,
        });
      }).pipe(
        Effect.provide(ProviderLatestVersions.layer),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("an offline mise must not fall back to npm")),
        ),
      ),
    { skip: !symlinksSupported || windowsHost },
  );

  it.effect.skipIf(!symlinksSupported)("updates Yarn global installs with yarn", () =>
    Effect.gen(function* () {
      const tempDir = yield* makeTempDir("t3-yarn-capabilities");
      const link = linkIntoPackage(tempDir, "package-tool", [
        ".config",
        "yarn",
        "global",
        "node_modules",
        "@example",
        "package-tool",
      ]);

      const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(packageToolUpdate, {
        binaryPath: link,
        env: { PATH: "" },
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn));

      expect(capabilities.update).toMatchObject({
        command: "yarn global add @example/package-tool@latest",
        lockKey: "yarn-global",
      });
      expect(makeTargetedProviderUpdateAction(capabilities, "2.0.0")?.args).toEqual([
        "global",
        "add",
        "@example/package-tool@2.0.0",
      ]);
    }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "updates Volta installs only when Volta has the package",
    () =>
      Effect.gen(function* () {
        const voltaHome = NodePath.join(yield* makeTempDir("t3-volta-capabilities"), ".volta");
        const shim = NodePath.join(voltaHome, "bin", "volta-shim");
        writeExecutable(shim);
        const link = NodePath.join(voltaHome, "bin", "package-tool");
        NodeFS.symlinkSync(shim, link);
        const resolve = resolveProviderMaintenanceCapabilitiesEffect(packageToolUpdate, {
          binaryPath: link,
          env: { PATH: "" },
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn));

        expect((yield* resolve).update).toBeNull();
        NodeFS.mkdirSync(
          NodePath.join(voltaHome, "tools", "image", "packages", "@example", "package-tool"),
          { recursive: true },
        );
        expect((yield* resolve).update).toMatchObject({
          command: "volta install @example/package-tool@latest",
          lockKey: "volta",
        });
      }),
  );

  it.effect.each([
    { name: "Volta's script shim", script: "@echo off\r\nvolta run %~n0 %*\r\n", owned: true },
    {
      name: "a fixed-target wrapper",
      script: '#!/bin/bash\nvolta run node /other/opencode/index.js "$@"\n',
      owned: false,
    },
    {
      name: "an unreachable forwarding line",
      script: "@echo off\r\nexit /b 0\r\nvolta run %~n0 %*\r\n",
      owned: false,
    },
    {
      name: "Volta's bash shim without a final newline",
      script: '#!/bin/bash\nvolta run "$(basename $0)" "$@"',
      owned: true,
    },
  ])(
    "updates Windows Volta installs from $name only when Volta has the package",
    ({ script, owned }) =>
      Effect.gen(function* () {
        const voltaHome = NodePath.join(yield* makeTempDir("t3-volta-windows"), "Volta");
        const shim = NodePath.join(voltaHome, "bin", "package-tool.CMD");
        NodeFS.mkdirSync(NodePath.dirname(shim), { recursive: true });
        NodeFS.writeFileSync(shim, script);
        const resolve = resolveProviderMaintenanceCapabilitiesEffect(packageToolUpdate, {
          binaryPath: shim,
          env: { PATH: "" },
        }).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
        );

        expect((yield* resolve).update).toBeNull();
        NodeFS.mkdirSync(
          NodePath.join(voltaHome, "tools", "image", "packages", "@example", "package-tool"),
          { recursive: true },
        );
        expect((yield* resolve).update).toEqual(
          owned
            ? expect.objectContaining({
                command: "volta install @example/package-tool@latest",
                lockKey: "volta",
              })
            : null,
        );
      }),
  );

  it.effect.skipIf(windowsHost)("upgrades with the keg's own brew when brew is not on PATH", () =>
    Effect.gen(function* () {
      const tempDir = yield* makeTempDir("t3-homebrew-keg-brew");
      const brewPath = NodePath.join(tempDir, "bin", "brew");
      writeExecutable(brewPath);
      const kegBinary = NodePath.join(tempDir, "Cellar", "package-tool", "1.0.0", "bin", "tool");
      writeExecutable(kegBinary);
      const kegDir = NodePath.join(tempDir, "Cellar", "package-tool", "1.0.0");
      NodeFS.mkdirSync(NodePath.join(tempDir, "opt"));
      NodeFS.symlinkSync(kegDir, NodePath.join(tempDir, "opt", "package-tool"));
      NodeFS.symlinkSync(kegBinary, NodePath.join(tempDir, "bin", "tool"));
      const resolve = (binaryPath: string) =>
        resolveProviderMaintenanceCapabilitiesEffect(packageToolUpdate, {
          binaryPath,
          env: { PATH: "" },
        }).pipe(
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            stdoutSpawner((_command, args) => (args[0] === "--prefix" ? `${tempDir}\n` : "{}")),
          ),
        );

      const capabilities = yield* resolve(kegBinary);
      expect(capabilities.update).toMatchObject({
        executable: brewPath,
        args: ["upgrade", "package-tool"],
        lockKey: "homebrew",
      });
      // The keg's `opt` and `bin` links name one installation, whichever version is current.
      for (const link of [
        NodePath.join(tempDir, "opt", "package-tool", "bin", "tool"),
        NodePath.join(tempDir, "bin", "tool"),
      ]) {
        expect((yield* resolve(link)).commandPath).toBe(capabilities.commandPath);
      }
    }),
  );

  it.effect("starts a fresh read instead of joining the resolution already running", () =>
    Effect.gen(function* () {
      const releaseStale = yield* Deferred.make<void>();
      let resolutions = 0;
      const resolve = yield* makeCachedProviderMaintenanceResolution(
        Effect.suspend(() => {
          resolutions += 1;
          return resolutions === 1
            ? Deferred.await(releaseStale).pipe(Effect.as(manualPackageTool))
            : Effect.succeed(manualPackageTool);
        }),
      );

      const advisory = yield* Effect.forkChild(resolve(), { startImmediately: true });
      const fresh = yield* Effect.forkChild(resolve({ fresh: true }), { startImmediately: true });
      expect(resolutions).toBe(2);
      expect(fresh.pollUnsafe()).toBeDefined();
      yield* Deferred.succeed(releaseStale, undefined);
      expect(yield* Fiber.join(fresh)).toEqual(manualPackageTool);
      yield* Fiber.join(advisory);
    }),
  );

  it.effect.skipIf(windowsHost)(
    "prefers a brew wrapper on PATH only when it owns the keg's prefix",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-homebrew-wrapper-brew");
        const kegBrewPath = NodePath.join(tempDir, "bin", "brew");
        writeExecutable(kegBrewPath);
        const wrapperDir = NodePath.join(tempDir, "wrapper");
        const wrapperBrewPath = NodePath.join(wrapperDir, "brew");
        writeExecutable(wrapperBrewPath);
        const kegBinary = NodePath.join(tempDir, "Cellar", "package-tool", "1.0.0", "bin", "tool");
        writeExecutable(kegBinary);

        const resolveWithWrapperPrefix = (wrapperPrefix: string) =>
          resolveProviderMaintenanceCapabilitiesEffect(packageToolUpdate, {
            binaryPath: kegBinary,
            env: { PATH: wrapperDir },
          }).pipe(
            Effect.provideService(HostProcess.Platform, "darwin"),
            Effect.provideService(
              ChildProcessSpawner.ChildProcessSpawner,
              stdoutSpawner((command, args) =>
                args[0] === "--prefix"
                  ? `${command === wrapperBrewPath ? wrapperPrefix : tempDir}\n`
                  : "{}",
              ),
            ),
          );

        expect((yield* resolveWithWrapperPrefix(tempDir)).update?.executable).toBe(wrapperBrewPath);
        expect((yield* resolveWithWrapperPrefix("/elsewhere")).update?.executable).toBe(
          kegBrewPath,
        );
      }),
  );

  it.effect.skipIf(windowsHost)(
    "finds a Homebrew release that local metadata has not fetched yet",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-homebrew-stale-metadata");
        writeExecutable(NodePath.join(tempDir, "bin", "brew"));
        const kegBinary = NodePath.join(tempDir, "Caskroom", "package-tool", "1.0.0", "tool");
        writeExecutable(kegBinary);
        // Like Homebrew, `brew info` reads cached metadata; only `brew update` refreshes it.
        let metadataRefreshed = false;
        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
          packageToolUpdate,
          { binaryPath: kegBinary, env: { PATH: "" } },
        ).pipe(
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            stdoutSpawner((_command, args) => {
              if (args[0] === "--prefix") return `${tempDir}\n`;
              if (args[0] === "update") {
                metadataRefreshed = true;
                return "";
              }
              const version = metadataRefreshed ? "1.1.0" : "1.0.0";
              return JSON.stringify({ formulae: [], casks: [{ version }] });
            }),
          ),
        );

        // A status probe only reads; the refresh an explicit check runs is what fetches.
        expect(yield* capabilities.lookupLatestVersion!).toBe("1.0.0");
        expect(metadataRefreshed).toBe(false);
        yield* capabilities.refreshLatestVersionSource!.run;
        expect(yield* capabilities.lookupLatestVersion!).toBe("1.1.0");
      }),
  );

  it.effect.skipIf(windowsHost)(
    "shares one Homebrew refresh between kegs and skips it when auto-update is off",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-homebrew-refresh-opt-out");
        writeExecutable(NodePath.join(tempDir, "bin", "brew"));
        const subcommands: Array<string | undefined> = [];
        let brewConfig = "HOMEBREW_PREFIX: /opt/homebrew\n";
        const resolveKeg = (name: string) => {
          const kegBinary = NodePath.join(tempDir, "Caskroom", name, "1.0.0", "tool");
          writeExecutable(kegBinary);
          return resolveProviderMaintenanceCapabilitiesEffect(packageToolUpdate, {
            binaryPath: kegBinary,
            env: { PATH: "" },
          }).pipe(
            Effect.provideService(HostProcess.Platform, "darwin"),
            Effect.provideService(
              ChildProcessSpawner.ChildProcessSpawner,
              stdoutSpawner((_command, args) => {
                if (args[0] === "--prefix") return `${tempDir}\n`;
                subcommands.push(args[0]);
                return args[0] === "config" ? brewConfig : "";
              }),
            ),
          );
        };
        const capabilities = yield* resolveKeg("package-tool");
        const refresh = capabilities.refreshLatestVersionSource!;
        expect(refresh.lockKey).toBe(capabilities.update?.lockKey);
        // Both kegs take the same update lock, so an explicit check runs one refresh for them.
        expect((yield* resolveKeg("other-tool")).refreshLatestVersionSource!.key).toBe(refresh.key);

        yield* refresh.run;
        expect(subcommands).toEqual(["config", "update"]);

        // Set in the environment or in brew.env, Homebrew's own opt-out shows up here.
        brewConfig += "HOMEBREW_NO_AUTO_UPDATE: set\n";
        subcommands.length = 0;
        yield* refresh.run;
        expect(subcommands).toEqual(["config"]);
      }),
  );

  it.effect("resolves again after the first read is interrupted", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      let resolutions = 0;
      const resolve = yield* makeCachedProviderMaintenanceResolution(
        Effect.suspend(() => {
          resolutions += 1;
          return resolutions === 1
            ? Effect.never
            : Deferred.await(release).pipe(Effect.as(manualPackageTool));
        }),
      );

      const first = yield* Effect.forkChild(resolve(), { startImmediately: true });
      yield* Fiber.interrupt(first);

      const owner = yield* Effect.forkChild(resolve(), { startImmediately: true });
      const waiter = yield* Effect.forkChild(resolve(), { startImmediately: true });
      yield* Fiber.interrupt(owner);
      yield* Deferred.succeed(release, undefined);
      expect(yield* Fiber.join(waiter)).toEqual(manualPackageTool);
      expect(yield* resolve()).toEqual(manualPackageTool);
      expect(resolutions).toBe(2);
    }),
  );
});

it("pins only owned package-manager installs and preserves their execution context", () => {
  const capabilities = makeProviderMaintenanceCapabilities({
    provider: driver("codex"),
    packageName: "@openai/codex",
    updateExecutable: "npm",
    updateLockKey: "npm-global:/opt/node",
    updateArgs: [
      "install",
      "-g",
      "--prefix",
      "/opt/node",
      "--allow-scripts=@openai/codex",
      "@openai/codex@latest",
    ],
    env: { PATH: "/opt/node/bin" },
  });
  const pinned = makeTargetedProviderUpdateAction(capabilities, "2.0.0");
  expect(pinned).toMatchObject({
    executable: "npm",
    lockKey: capabilities.update?.lockKey,
    env: capabilities.update?.env,
    args: [
      "install",
      "-g",
      "--prefix",
      "/opt/node",
      "--allow-scripts=@openai/codex",
      "@openai/codex@2.0.0",
    ],
  });
  expect(pinned?.command).toContain("@openai/codex@2.0.0");
  for (const lockKey of ["codex-native", "homebrew", "manual"]) {
    expect(
      makeTargetedProviderUpdateAction(
        { ...capabilities, update: { ...capabilities.update!, lockKey } },
        "2.0.0",
      ),
    ).toBeNull();
  }
  expect(makeTargetedProviderUpdateAction(capabilities, "2.0.0; rm -rf /")).toBeNull();
});
