// oxlint-disable effecttsgo/node-builtin-import -- lays out fake install trees with symlinks and executable bits synchronously
import { expect, it } from "@effect/vitest";
import * as NodeFS from "node:fs";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodePath from "node:path";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as FileSystem from "effect/FileSystem";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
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
  makePackageManagedProviderMaintenanceResolver,
  makeProviderMaintenanceCapabilities,
  normalizeCommandPath,
  npmGlobalPrefixFromCommandPath,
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
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: `${name}-` }));
  });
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
    { install: "native", stdout: "", exitCode: 1, latest: null },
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
        "Version 2.1.117 is out. T3 Code runs /Applications/Tool.app/Contents/Resources/bin/package-tool; update it with the app or tool that installed it.",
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
        writeExecutable(NodePath.join(tempDir, "bin", "npm"));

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
          writeExecutable(NodePath.join(tempDir, "bin", "npm"));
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

  const claudeUpdate = {
    provider: driver("claudeAgent"),
    npmPackageName: "@anthropic-ai/claude-code",
    nativeUpdate: {
      args: ["update"],
      isCommandPath: isNativeTestCommandPath("/.local/bin/claude"),
    },
  };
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
  const nativeClaude = "C:\\Users\\me\\.local\\bin\\claude.exe";

  it.effect.each([
    { name: "a user-scope link", resolved: userWinGetLink, real: userWinGetPackage },
  ] as const)("keeps a WinGet Claude install manual-only through $name", (fixture) =>
    Effect.gen(function* () {
      const capabilities = yield* resolveInstall({ definition: claudeUpdate, ...fixture });

      expect(capabilities.update).toBeNull();
    }),
  );

  const chocolateyShim = "C:\\ProgramData\\chocolatey\\bin\\claude.exe";

  it.effect.each([
    { name: "the shimgen shim", resolved: chocolateyShim, real: chocolateyShim },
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

  it.effect.each([
    {
      name: "a native install",
      definition: claudeUpdate,
      resolved: nativeClaude,
      real: nativeClaude,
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

  it.effect("does not offer an npm update for a Windows .exe that npm did not install", () =>
    Effect.gen(function* () {
      const tempDir = yield* makeTempDir("t3-npm-windows-stray-exe");
      const packageDir = NodePath.join(tempDir, "node_modules", "@example", "package-tool");
      NodeFS.mkdirSync(packageDir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(packageDir, "package.json"), "{}");
      NodeFS.writeFileSync(NodePath.join(tempDir, "package-tool.cmd"), "@echo off\r\n");
      NodeFS.writeFileSync(NodePath.join(tempDir, "npm.cmd"), "@echo off\r\n");
      const strayExe = NodePath.join(tempDir, "package-tool.exe");
      NodeFS.writeFileSync(strayExe, "");

      const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(packageToolUpdate, {
        binaryPath: strayExe,
        env: { PATH: tempDir, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
      }).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
      );

      expect(capabilities.update).toBeNull();
    }),
  );

  it.effect("proves Windows npm ownership from the package manifest beside the shim", () =>
    Effect.gen(function* () {
      const tempDir = yield* makeTempDir("t3-npm-windows-capabilities");
      const shim = NodePath.join(tempDir, "package-tool.cmd");
      NodeFS.mkdirSync(tempDir, { recursive: true });
      NodeFS.writeFileSync(shim, "@echo off\r\n");
      NodeFS.writeFileSync(NodePath.join(tempDir, "npm.cmd"), "@echo off\r\n");
      NodeFS.mkdirSync(NodePath.join(tempDir, "node_modules", "@example", "package-tool"), {
        recursive: true,
      });
      NodeFS.writeFileSync(
        NodePath.join(tempDir, "node_modules", "@example", "package-tool", "package.json"),
        "{}",
      );

      const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(packageToolUpdate, {
        binaryPath: shim,
        env: { PATH: tempDir, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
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

  it.effect("limits NVM for Windows updates to the npm package its proxy runs", () =>
    Effect.gen(function* () {
      const root = yield* makeTempDir("t3-nvm-windows");
      const shim = NodePath.join(root, "data", ".shim");
      const proxy = NodePath.join(root, "data", "proxy.exe");
      const cli = NodePath.join(shim, "package-tool.exe");
      const node = NodePath.join(shim, "node.exe");
      const prefix = NodePath.join(root, "versions", "v26.13.1");
      const pkg = NodePath.join(prefix, "node_modules", "@example", "package-tool");
      const wrapper = NodePath.join(prefix, "package-tool.cmd");
      writeExecutable(proxy);
      writeExecutable(node);
      NodeFS.linkSync(proxy, cli);
      writeExecutable(NodePath.join(prefix, "node.exe"));
      writeExecutable(NodePath.join(prefix, "npm.cmd"));
      writeExecutable(NodePath.join(pkg, "bin", "tool.js"));
      NodeFS.writeFileSync(
        NodePath.join(pkg, "package.json"),
        JSON.stringify({ name: "@example/package-tool", bin: { "package-tool": "bin/tool.js" } }),
      );
      const head =
        "@ECHO off\nGOTO start\n:find_dp0\nSET dp0=%~dp0\nEXIT /b\n:start\nSETLOCAL\nCALL :find_dp0\n";
      const target = '"%dp0%\\node_modules\\@example\\package-tool\\bin\\tool.js"';
      const nodeWrapper = (elsePathext: string, launchPathext: string) =>
        `${head}\nIF EXIST "%dp0%\\node.exe" (\n  SET "_prog=%dp0%\\node.exe"\n) ELSE (\n  SET "_prog=node"\n${elsePathext})\n\n` +
        `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & ${launchPathext}"%_prog%"  ${target} %*\n`;
      const direct = `${head}${target}   %*\n`;
      const updateFor = (script: string) => {
        NodeFS.writeFileSync(wrapper, script.replaceAll("\n", "\r\n"));
        return resolveProviderMaintenanceCapabilitiesEffect(packageToolUpdate, {
          binaryPath: cli,
          env: { PATH: shim },
        }).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            stdoutSpawner((_command, args) =>
              args[0] === "--nvm-shim-version"
                ? "2.1.0\r\n"
                : `${prefix}${NodePath.sep}node.exe\r\n`,
            ),
          ),
          Effect.map((capabilities) => capabilities.update),
        );
      };

      const owned = {
        executable: NodePath.join(prefix, "npm.cmd"),
        args: expect.arrayContaining(["--prefix", prefix, "@example/package-tool@latest"]),
      };
      for (const script of [
        direct,
        nodeWrapper("  SET PATHEXT=%PATHEXT:;.JS;=;%\n", ""),
        nodeWrapper("", "set PATHEXT=%PATHEXT:;.JS;=;% & "),
      ]) {
        expect(yield* updateFor(script)).toMatchObject(owned);
      }

      writeExecutable(NodePath.join(pkg, "bin", "other.js"));
      expect(yield* updateFor(direct.replace("tool.js", "other.js"))).toBeNull();
      expect(yield* updateFor(`${head}other.exe\nexit /b 0\n${target}   %*\n`)).toBeNull();
      const shadow = NodePath.join(prefix, "package-tool.exe");
      writeExecutable(shadow);
      expect(yield* updateFor(direct)).toBeNull();
      NodeFS.unlinkSync(shadow);
      NodeFS.unlinkSync(cli);
      NodeFS.copyFileSync(proxy, cli);
      expect(yield* updateFor(direct)).toBeNull();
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

        const pnpmBinDir = NodePath.join(tempDir, "pnpm-bin");
        writeExecutable(NodePath.join(pnpmBinDir, windowsHost ? "pnpm.cmd" : "pnpm"));

        const updateCommand = (
          spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
          path = pnpmBinDir,
        ) =>
          resolveProviderMaintenanceCapabilitiesEffect(packageToolUpdate, {
            binaryPath: link,
            env: { PATH: path },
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
        // Without pnpm on PATH the update could only fail, so it stays manual.
        expect(yield* updateCommand(noSpawn, "")).toBeNull();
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

  it.effect.each([
    {
      case: "the eligible release under minimumReleaseAge",
      row: "| @example/package-tool | 1.0.0   | 1.0.0  | 1.1.0 *  |",
      expected: "1.1.0",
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
        writeExecutable(NodePath.join(bunBinDir, "bun"));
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

  it("reads the stable formula version from brew info", () => {
    const info = JSON.stringify({ formulae: [{ versions: { stable: "2.1.5" } }] });
    const formula = { kind: "formula", name: "claude-code", prefix: "/opt/homebrew" } as const;
    expect(parseHomebrewLatestVersion(info, formula)).toBe("2.1.5");
    expect(parseHomebrewLatestVersion("not json", formula)).toBeNull();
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
        writeExecutable(NodePath.join(mise.miseBinDir, "npm"));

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
        const unversionedBinary = NodePath.join(
          tempDir,
          "Caskroom",
          "package-tool",
          "latest",
          "tool",
        );
        writeExecutable(unversionedBinary);
        // Like Homebrew, `brew info` reads cached metadata; only `brew update` refreshes it.
        let metadataRefreshed = false;
        const resolve = (binaryPath: string) =>
          resolveProviderMaintenanceCapabilitiesEffect(packageToolUpdate, {
            binaryPath,
            env: { PATH: "" },
          }).pipe(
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
        const capabilities = yield* resolve(kegBinary);

        // A status probe only reads; the refresh an explicit check runs is what fetches.
        expect(yield* capabilities.lookupLatestVersion!).toBe("1.0.0");
        expect(metadataRefreshed).toBe(false);
        yield* capabilities.refreshLatestVersionSource!.run;
        expect(yield* capabilities.lookupLatestVersion!).toBe("1.1.0");

        // Without a release to compare, a lookup would always read as a failed check.
        const unversioned = yield* resolve(unversionedBinary);
        expect(unversioned.lookupLatestVersion).toBeUndefined();
        expect(unversioned.refreshLatestVersionSource).toBeUndefined();
        expect(unversioned.latestVersion).toBeNull();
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
