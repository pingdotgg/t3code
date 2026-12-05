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
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";

import { VIBE_PROVIDER } from "./appServerSupport.ts";
import { fetchLatestVibeVersionFromPypi, makeVibeMaintenanceResolver } from "./maintenance.ts";
import {
  isUnconstrainedVibeUvReceipt,
  pipxOwnsCommandPath,
  VIBE_PYPI_PACKAGE_NAME,
} from "./maintenanceParsing.ts";

const makeTempDir = (name: string) =>
  NodePath.join(NodeFS.realpathSync(NodeOS.tmpdir()), `${name}-${NodeCrypto.randomUUID()}`);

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
  it("recognizes the plain uv registry install", () => {
    expect(isUnconstrainedVibeUvReceipt(receipt())).toBe(true);
  });

  it.each([
    ["exact pin with extras", receipt(pinnedRequirement)],
    ["version range", receipt('{ name = "mistral-vibe", specifier = "~=2.25" }')],
    ["git install", receipt('{ name = "mistral-vibe", git = "https://example.test/vibe.git" }')],
    ["direct URL", receipt('{ name = "mistral-vibe", url = "https://example.test/vibe.whl" }')],
    ["local editable", receipt('{ name = "mistral-vibe", editable = "/somewhere" }')],
    ["resolver settings", `${receipt()}\n[tool.options]\nexclude-newer = "2026-01-01"`],
    ["missing requirement", "[tool]\nrequirements = []"],
    ["malformed receipt", '[tool]\nrequirements = [{ name = "mistral-vibe" }'],
  ])("rejects %s", (_, value) => {
    expect(isUnconstrainedVibeUvReceipt(value)).toBe(false);
  });
});

describe("pipxOwnsCommandPath", () => {
  it("recognizes pipx venvs under PIPX_HOME, the XDG layout, and the legacy home", () => {
    expect(
      pipxOwnsCommandPath("/px/venvs/mistral-vibe/bin/vibe-app-server", { PIPX_HOME: "/px/" }),
    ).toBe(true);
    expect(
      pipxOwnsCommandPath("/home/u/.local/share/pipx/venvs/mistral-vibe/bin/vibe-app-server", {
        HOME: "/home/u/",
      }),
    ).toBe(true);
    expect(
      pipxOwnsCommandPath("/xdg/pipx/venvs/mistral-vibe/bin/vibe-app-server", {
        HOME: "/home/u",
        XDG_DATA_HOME: "/xdg//",
      }),
    ).toBe(true);
    expect(
      pipxOwnsCommandPath("/home/u/.local/pipx/venvs/mistral-vibe/bin/vibe-app-server", {
        HOME: "/home/u/",
      }),
    ).toBe(true);
    expect(pipxOwnsCommandPath("/px/venvs/mistral-vibe-extra/bin/vibe", { PIPX_HOME: "/px" })).toBe(
      false,
    );
    expect(pipxOwnsCommandPath("/home/u/other/vibe-app-server", { HOME: "/home/u" })).toBe(false);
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

const PYPI_STUB = Effect.succeed("9.9.9" as string | null);
const canManageUvOnHost = HostProcess.Platform.defaultValue() !== "win32";

it.layer(Layer.mergeAll(NodeServices.layer, Layer.succeed(HostProcess.Environment, { PATH: "" })))(
  "vibeMaintenance",
  (it) => {
    it.effect.each(["3.1.0", null] as const)(
      "selects the uv upgrade for an owned install with PyPI latest %s",
      (latestVersion) =>
        Effect.gen(function* () {
          const fixture = uvFixture(makeTempDir("vibe-uv-owned"), receipt());
          const env = { PATH: `${fixture.uvBinDir}:${fixture.binDir}` };
          const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
            makeVibeMaintenanceResolver(Effect.succeed(latestVersion)),
            { binaryPath: "vibe-app-server", env },
          ).pipe(
            Effect.provideService(
              ChildProcessSpawner.ChildProcessSpawner,
              stubSpawner(uvAnswers(fixture.toolDir)),
            ),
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
          expect(yield* requireLookup(capabilities)).toBe(latestVersion);
          expect(
            createProviderVersionAdvisory({
              driver: VIBE_PROVIDER,
              currentVersion: "3.0.1",
              latestVersion,
              maintenanceCapabilities: capabilities,
            }).status,
          ).toBe(latestVersion === null ? "unknown" : "behind_latest");
        }),
      { skip: !canManageUvOnHost || !symlinksSupported },
    );

    it.effect("keeps an unrelated executable manual even when uv reports a Vibe tool", () =>
      Effect.gen(function* () {
        const tempDir = makeTempDir("vibe-uv-foreign");
        const fixture = uvFixture(tempDir, receipt());
        const foreign = NodePath.join(tempDir, "other-bin", "vibe-app-server");
        writeExecutable(foreign);
        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
          makeVibeMaintenanceResolver(PYPI_STUB),
          { binaryPath: foreign, env: { PATH: fixture.uvBinDir } },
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

    it.effect("keeps a Nix store binary manual-only", () =>
      Effect.gen(function* () {
        const realCommandPath = `/nix/store/abc123-${VIBE_PYPI_PACKAGE_NAME}-3.0.1/bin/vibe-app-server`;
        const capabilities = yield* makeVibeMaintenanceResolver(PYPI_STUB)
          .resolve({
            binaryPath: realCommandPath,
            resolvedCommandPath: realCommandPath,
            realCommandPath,
            env: { PATH: "" },
            platform: "linux",
          })
          .pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn));
        expect(capabilities.update).toBeNull();
        expect(capabilities.installPath).toBe(realCommandPath);
      }),
    );

    it.effect("recognizes a mise shim as mise-owned but manual", () =>
      Effect.gen(function* () {
        const tempDir = makeTempDir("vibe-mise");
        const shim = NodePath.join(tempDir, "mise", "shims", "vibe-app-server");
        writeExecutable(shim);
        const capabilities = yield* makeVibeMaintenanceResolver(PYPI_STUB)
          .resolve({
            binaryPath: "vibe-app-server",
            resolvedCommandPath: shim,
            realCommandPath: shim,
            env: { PATH: "" },
            platform: "linux",
          })
          .pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn));
        expect(capabilities.update).toBeNull();
        expect(capabilities.installPath).toBe(shim);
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
        const binary = NodePath.join(tempDir, "bin", "vibe-app-server");
        writeExecutable(binary);
        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
          makeVibeMaintenanceResolver(PYPI_STUB),
          { binaryPath: binary, env: { PATH: "", HOME: tempDir } },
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

    it.effect("stays manual when the binary cannot be resolved", () =>
      Effect.gen(function* () {
        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
          makeVibeMaintenanceResolver(PYPI_STUB),
          { env: { PATH: "" } },
        ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn));
        expect(capabilities.update).toBeNull();
        expect(capabilities.installPath).toBeUndefined();
        expect(capabilities.packageName).toBeNull();
      }),
    );
  },
);
