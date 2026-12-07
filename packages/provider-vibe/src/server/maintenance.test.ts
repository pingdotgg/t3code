// @effect-diagnostics nodeBuiltinImport:off
import { describe, expect, it } from "@effect/vitest";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import {
  createProviderVersionAdvisory,
  makeTargetedProviderUpdateAction,
  normalizeCommandPath,
  resolveProviderMaintenanceCapabilitiesEffect,
  type ProviderMaintenanceCapabilities,
} from "@t3tools/provider-core/server/maintenanceResolver";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";

import { VIBE_PROVIDER } from "./appServerSupport.ts";
import {
  fetchLatestVibeVersionFromPypi,
  isUnconstrainedVibeUvReceipt,
  makeVibeMaintenanceResolver,
  VIBE_PYPI_PACKAGE_NAME,
} from "./maintenance.ts";

const makeTempDir = (name: string) =>
  NodePath.join(NodeFS.realpathSync(NodeOS.tmpdir()), `${name}-${NodeCrypto.randomUUID()}`);
const hostVibeFilename =
  HostProcess.Platform.defaultValue() === "win32" ? "vibe-app-server.exe" : "vibe-app-server";

function writeExecutable(path: string) {
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, "#!/bin/sh\n");
  NodeFS.chmodSync(path, 0o755);
}

interface StubAnswer {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: number;
}

/** A spawner that answers from a table keyed on argv, recording every spawn. */
function stubSpawner(
  answer: (command: string, args: ReadonlyArray<string>) => StubAnswer,
  spawned: Array<ReadonlyArray<string>> = [],
) {
  return ChildProcessSpawner.make((command) => {
    const { command: executable, args } = command as unknown as {
      readonly command: string;
      readonly args: ReadonlyArray<string>;
    };
    spawned.push([executable, ...args]);
    const result = answer(executable, args);
    const code = ChildProcessSpawner.ExitCode(result.exitCode ?? 0);
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(code),
        exitStatus: Effect.succeed({ _tag: "Exited", code }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.encodeText(Stream.make(result.stdout ?? "")),
        stderr: Stream.encodeText(Stream.make(result.stderr ?? "")),
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });
}

const noSpawn = ChildProcessSpawner.make(() => Effect.die("no probe should run here"));

function requireLookup(capabilities: ProviderMaintenanceCapabilities) {
  const lookup = capabilities.lookupLatestVersion;
  if (!lookup) throw new Error("expected lookupLatestVersion to be set");
  return lookup;
}

const receipt = (requirement = '{ name = "mistral-vibe" }') => `
[tool]
requirements = [${requirement}]
entrypoints = [
    { name = "vibe-app-server", install-path = "/home/u/.local/bin/vibe-app-server" },
]
`;

const pinnedRequirement = '{ name = "mistral-vibe", extras = ["x"], specifier = "==3.0.1" }';

describe("uv receipt parsing", () => {
  it.each([
    ["git install", receipt('{ name = "mistral-vibe", git = "https://example.test/vibe.git" }')],
    ["resolver settings", `${receipt()}\n[tool.options]\nexclude-newer = "2026-01-01"`],
    ["malformed receipt", '[tool]\nrequirements = [{ name = "mistral-vibe" }'],
  ])("rejects %s", (_, value) => {
    expect(isUnconstrainedVibeUvReceipt(value)).toBe(false);
  });
});

describe("fetchLatestVibeVersionFromPypi", () => {
  it.effect.each([
    { status: 200, version: "3.1.0", yanked: false, expected: "3.1.0" },
    { status: 200, version: "3.1.0", yanked: true, expected: null },
    { status: 200, version: "3.1.0rc1", yanked: false, expected: null },
    { status: 503, version: "3.1.0", yanked: false, expected: null },
  ])("reads public PyPI release metadata ($status, $version, yanked: $yanked)", (test) =>
    Effect.gen(function* () {
      const client = HttpClient.make((request) => {
        expect(request.url).toBe(`https://pypi.org/pypi/${VIBE_PYPI_PACKAGE_NAME}/json`);
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json(
              {
                info: { version: test.version },
                urls: [{ yanked: test.yanked }],
              },
              { status: test.status },
            ),
          ),
        );
      });
      const version = yield* fetchLatestVibeVersionFromPypi().pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      );
      expect(version).toBe(test.expected);
    }),
  );
});

interface UvFixture {
  readonly uvBinDir: string;
  readonly uvPath: string;
  readonly toolDir: string;
  readonly toolEnvBinary: string;
  readonly binDir: string;
}

function uvFixture(tempDir: string, receipt: string): UvFixture {
  const uvBinDir = NodePath.join(tempDir, "uv-bin");
  const uvPath = NodePath.join(uvBinDir, "uv");
  writeExecutable(uvPath);
  const toolDir = NodePath.join(tempDir, "uv-tools");
  const toolEnvBinary = NodePath.join(toolDir, VIBE_PYPI_PACKAGE_NAME, "bin", "vibe-app-server");
  writeExecutable(toolEnvBinary);
  NodeFS.mkdirSync(NodePath.join(toolDir, VIBE_PYPI_PACKAGE_NAME), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(toolDir, VIBE_PYPI_PACKAGE_NAME, "uv-receipt.toml"), receipt);
  const binDir = NodePath.join(tempDir, "bin");
  const shim = NodePath.join(binDir, "vibe-app-server");
  NodeFS.mkdirSync(binDir, { recursive: true });
  if (symlinksSupported) NodeFS.symlinkSync(toolEnvBinary, shim);
  return { uvBinDir, uvPath, toolDir, toolEnvBinary, binDir };
}

const uvAnswers = (toolDir: string) => (_command: string, args: ReadonlyArray<string>) => {
  expect(args).toEqual(["tool", "dir"]);
  return { stdout: `${toolDir}\n` };
};

function uvConfigHome() {
  const home = makeTempDir("vibe-uv-config");
  NodeFS.mkdirSync(NodePath.join(home, "uv"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(home, "uv", "uv.toml"), "");
  return home;
}
// A uv.toml installed on the host would decide these tests instead of their fixtures.
const withoutHostUvConfig = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    return yield* effect.pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fileSystem,
        exists: (path) =>
          path.startsWith("/etc/") ? Effect.succeed(false) : fileSystem.exists(path),
      }),
    );
  });
const PYPI_STUB = Effect.succeed("9.9.9" as string | null);
const canManageUvOnHost = HostProcess.Platform.defaultValue() !== "win32";

it.layer(Layer.mergeAll(NodeServices.layer, Layer.succeed(HostProcess.Environment, { PATH: "" })))(
  "vibeMaintenance",
  (it) => {
    it.effect(
      "selects the uv upgrade for an owned install",
      () =>
        Effect.gen(function* () {
          const fixture = uvFixture(makeTempDir("vibe-uv-owned"), receipt());
          const env = { PATH: `${fixture.uvBinDir}:${fixture.binDir}` };
          const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
            makeVibeMaintenanceResolver(PYPI_STUB),
            { binaryPath: "vibe-app-server", env },
          ).pipe(
            Effect.provideService(
              ChildProcessSpawner.ChildProcessSpawner,
              stubSpawner(uvAnswers(fixture.toolDir)),
            ),
            withoutHostUvConfig,
          );
          expect(capabilities.packageName).toBeNull();
          expect(capabilities.update).toEqual({
            executable: fixture.uvPath,
            args: ["tool", "upgrade", VIBE_PYPI_PACKAGE_NAME],
            lockKey: `uv-tool:${normalizeCommandPath(fixture.toolDir)}`,
            command: `uv tool upgrade ${VIBE_PYPI_PACKAGE_NAME}`,
            env,
          });
          expect(makeTargetedProviderUpdateAction(capabilities, "3.1.0")).toBeNull();
          expect(yield* requireLookup(capabilities)).toBe("9.9.9");
        }),
      { skip: !canManageUvOnHost || !symlinksSupported },
    );

    it.effect("keeps an unrelated executable manual even when uv reports a Vibe tool", () =>
      Effect.gen(function* () {
        const tempDir = makeTempDir("vibe-uv-foreign");
        const fixture = uvFixture(tempDir, receipt());
        const foreign = NodePath.join(tempDir, "other-bin", hostVibeFilename);
        writeExecutable(foreign);
        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
          makeVibeMaintenanceResolver(PYPI_STUB),
          { binaryPath: foreign, env: { PATH: fixture.uvBinDir, PATHEXT: ".EXE" } },
        ).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            stubSpawner(uvAnswers(fixture.toolDir)),
          ),
        );
        expect(capabilities.update).toBeNull();
        expect(capabilities.installPath).toBe(foreign);
      }),
    );

    it.effect.each([
      { name: "pinned", receipt: receipt(pinnedRequirement), env: {} },
      { name: "a custom index", receipt: receipt(), env: { UV_INDEX_URL: "https://example.test" } },
      {
        name: "a user-level uv.toml",
        receipt: receipt(),
        env: { XDG_CONFIG_HOME: uvConfigHome() },
      },
    ])(
      "keeps uv installs with $name on manual updates on Unix",
      (input) =>
        Effect.gen(function* () {
          const fixture = uvFixture(makeTempDir("vibe-uv-manual"), input.receipt);
          const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
            makeVibeMaintenanceResolver(PYPI_STUB),
            { binaryPath: fixture.toolEnvBinary, env: { PATH: fixture.uvBinDir, ...input.env } },
          ).pipe(
            Effect.provideService(
              ChildProcessSpawner.ChildProcessSpawner,
              stubSpawner(uvAnswers(fixture.toolDir)),
            ),
            withoutHostUvConfig,
          );
          expect(capabilities.update).toBeNull();
          expect(capabilities.manualCommand).toBe(`uv tool upgrade ${VIBE_PYPI_PACKAGE_NAME}`);
          expect(capabilities.lookupLatestVersion).toBeUndefined();
        }),
      { skip: !canManageUvOnHost },
    );

    it.effect("keeps Windows manual without probing uv", () =>
      Effect.gen(function* () {
        const fixture = uvFixture(makeTempDir("vibe-uv-win"), receipt());
        const capabilities = yield* makeVibeMaintenanceResolver(PYPI_STUB)
          .resolve({
            binaryPath: fixture.toolEnvBinary,
            resolvedCommandPath: fixture.toolEnvBinary,
            realCommandPath: fixture.toolEnvBinary,
            env: { PATH: fixture.uvBinDir },
            platform: "win32",
          })
          .pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn));
        expect(capabilities.update).toBeNull();
      }),
    );

    it.effect("hands a Homebrew keg to `brew upgrade mistral-vibe`", () =>
      Effect.gen(function* () {
        const tempDir = makeTempDir("vibe-brew");
        const prefix = NodePath.join(tempDir, "brew");
        const kegBinary = NodePath.join(
          prefix,
          "Cellar",
          VIBE_PYPI_PACKAGE_NAME,
          "3.0.1",
          "bin",
          "vibe-app-server",
        );
        writeExecutable(kegBinary);
        const brewPath = NodePath.join(prefix, "bin", "brew");
        writeExecutable(brewPath);
        const spawned: Array<ReadonlyArray<string>> = [];
        const capabilities = yield* makeVibeMaintenanceResolver(PYPI_STUB)
          .resolve({
            binaryPath: kegBinary,
            resolvedCommandPath: kegBinary,
            realCommandPath: kegBinary,
            env: { PATH: "", HOME: tempDir },
            platform: "darwin",
          })
          .pipe(
            Effect.provideService(
              ChildProcessSpawner.ChildProcessSpawner,
              stubSpawner((command, args) => {
                if (args[0] === "--prefix") return { stdout: `${prefix}\n` };
                if (args[0] === "info") {
                  return {
                    stdout: JSON.stringify({
                      formulae: [{ name: VIBE_PYPI_PACKAGE_NAME, versions: { stable: "3.1.0" } }],
                    }),
                  };
                }
                return { exitCode: 1 };
              }, spawned),
            ),
          );
        expect(capabilities.update?.executable).toBe(brewPath);
        expect(capabilities.update?.args).toEqual(["upgrade", VIBE_PYPI_PACKAGE_NAME]);
        expect(capabilities.update?.command).toBe(`brew upgrade ${VIBE_PYPI_PACKAGE_NAME}`);
        expect(yield* requireLookup(capabilities)).toBe("3.1.0");
      }),
    );

    it.effect("keeps a Homebrew keg of another package manual", () =>
      Effect.gen(function* () {
        const tempDir = makeTempDir("vibe-brew-other");
        const kegBinary = NodePath.join(
          tempDir,
          "Cellar",
          "other-tool",
          "1.0",
          "bin",
          "vibe-app-server",
        );
        writeExecutable(kegBinary);
        const capabilities = yield* makeVibeMaintenanceResolver(PYPI_STUB)
          .resolve({
            binaryPath: kegBinary,
            resolvedCommandPath: kegBinary,
            realCommandPath: kegBinary,
            env: { PATH: "", HOME: tempDir },
            platform: "darwin",
          })
          .pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn));
        expect(capabilities.update).toBeNull();
        expect(capabilities.installPath).toBe(kegBinary);
      }),
    );

    it.effect("names `pipx upgrade mistral-vibe` for a pipx-owned venv", () =>
      Effect.gen(function* () {
        const tempDir = makeTempDir("vibe-pipx");
        const pipxHome = NodePath.join(tempDir, "pipx");
        const binary = NodePath.join(
          pipxHome,
          "venvs",
          VIBE_PYPI_PACKAGE_NAME,
          "bin",
          "vibe-app-server",
        );
        writeExecutable(binary);
        const capabilities = yield* makeVibeMaintenanceResolver(PYPI_STUB)
          .resolve({
            binaryPath: binary,
            resolvedCommandPath: binary,
            realCommandPath: binary,
            env: { PATH: "", PIPX_HOME: pipxHome },
            platform: "linux",
          })
          .pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn));
        expect(capabilities.update).toBeNull();
        expect(capabilities.manualCommand).toBe(`pipx upgrade ${VIBE_PYPI_PACKAGE_NAME}`);
        expect(yield* requireLookup(capabilities)).toBe("9.9.9");
      }),
    );

    it.effect("keeps an ambiguous install manual and advertises PyPI's latest for it", () =>
      Effect.gen(function* () {
        const tempDir = makeTempDir("vibe-manual");
        const binary = NodePath.join(tempDir, "bin", hostVibeFilename);
        writeExecutable(binary);
        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
          makeVibeMaintenanceResolver(PYPI_STUB),
          { binaryPath: binary, env: { PATH: "", PATHEXT: ".EXE", HOME: tempDir } },
        ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn));
        expect(capabilities.update).toBeNull();
        expect(capabilities.packageName).toBeNull();
        expect(capabilities.installPath).toBe(binary);
        expect(yield* requireLookup(capabilities)).toBe("9.9.9");
        const advisory = createProviderVersionAdvisory({
          driver: VIBE_PROVIDER,
          currentVersion: "3.0.1",
          latestVersion: "9.9.9",
          maintenanceCapabilities: capabilities,
        });
        expect(advisory.status).toBe("behind_latest");
        expect(advisory.canUpdate).toBe(false);
        expect(advisory.updateCommand).toBeNull();
        expect(advisory.message).toContain("update it with the app or tool that installed it");
      }),
    );
  },
);
