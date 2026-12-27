// oxlint-disable effecttsgo/node-builtin-import -- the executed suite runs the generated install script through a real POSIX shell.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { afterAll, expect } from "vite-plus/test";
import * as NodeChildProcess from "node:child_process";

import { ManagedPolicyFileError } from "@t3tools/shared/managedPolicyFile";
import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopManagedPolicy from "../app/DesktopManagedPolicy.ts";
import {
  DesktopWslEnvironment,
  layer as wslEnvironmentLayer,
  buildWslNodePtyProbeScript,
  buildWslRuntimeInstallScript,
  makeIsAvailable,
  makeWslServiceRegistryReader,
  buildWslRuntimePruneScript,
  buildWslRuntimeProbeScript,
  parseResolvedPath,
  parseWslRuntimeRoot,
  windowsToWslPathImpl,
  WslServiceRegistry,
  type WslServiceRegistryReader,
} from "./DesktopWslEnvironment.ts";

// The install script only fails the way this file cares about when a real shell
// runs it, so find one that has the tools it needs: bash directly on Linux, and
// the WSL distro on a Windows dev box, where Git Bash ships no flock. Anywhere
// else the executed suite skips and the generated-text assertions stand alone.
const REQUIRED_SHELL_TOOLS = ["flock", "sha256sum", "tar", "mktemp"] as const;

const posixShellRunner = (() => {
  const candidates = [
    { file: "bash", args: [] as ReadonlyArray<string> },
    { file: "wsl.exe", args: ["-e", "bash"] as ReadonlyArray<string> },
  ];
  const probe = [
    "[ -d /proc/1 ] || exit 1",
    ...REQUIRED_SHELL_TOOLS.map((tool) => `command -v ${tool} >/dev/null || exit 1`),
  ].join("\n");
  return (
    candidates.find((candidate) => {
      const result = NodeChildProcess.spawnSync(candidate.file, [...candidate.args, "-c", probe], {
        encoding: "utf8",
      });
      return result.status === 0;
    }) ?? null
  );
})();

const runShell = (script: string) => {
  if (posixShellRunner === null) throw new Error("no POSIX shell runner available");
  // Pass the script on stdin, as production does, to avoid matching its own /proc scan.
  const result = NodeChildProcess.spawnSync(
    posixShellRunner.file,
    [...posixShellRunner.args, "-s"],
    { input: script, encoding: "utf8" },
  );
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
};

const sh = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

const awaitHolder = (condition: string) =>
  `i=0; until ${condition}; do i=$((i + 1)); [ "$i" -lt 500 ] || exit 1; sleep 0.01; done`;

// Use runtime-entry argv[0] for /proc detection; an open pipe keeps it alive only while this script runs.
const holdRuntimeBusy = (entry: string) =>
  [
    `exec 7> >(exec -a ${entry} cat >/dev/null 2>&1)`,
    awaitHolder(`grep -qF -- ${entry} /proc/[0-9]*/cmdline 2>/dev/null`),
  ].join("\n");

const holdInstallLock = (lock: string) =>
  [
    `exec 6> >(exec 9> ${lock}; flock -x 9; cat >/dev/null 2>&1)`,
    awaitHolder(`! flock -n ${lock} true`),
  ].join("\n");

const readField = (stdout: string, field: string) => {
  const line = stdout.split("\n").find((candidate) => candidate.startsWith(`${field}:`));
  if (line === undefined) throw new Error(`missing ${field} in fixture output: ${stdout}`);
  return line.slice(field.length + 1).trim();
};

const SERVER_ENTRY_SOURCE = '#!/bin/sh\necho "t3code wsl runtime test server 0.0.0"\n';

describe.skipIf(posixShellRunner === null)("WSL runtime install script (executed)", () => {
  const fixtures: Array<string> = [];

  afterAll(() => {
    for (const work of fixtures) runShell(`set -eu\nrm -rf ${sh(work)}`);
    fixtures.length = 0;
  });

  const createFixture = (serverEntry = SERVER_ENTRY_SOURCE) => {
    const result = runShell(
      [
        "set -eu",
        "work=$(mktemp -d)",
        'stage="$work/stage/t3-0.0.0-linux-x64"',
        'mkdir -p "$stage/node_modules/node-pty/build/Release" "$work/home"',
        `printf '%s' ${sh(serverEntry)} > "$stage/t3"`,
        'chmod +x "$stage/t3"',
        `printf '%s' 'pty-native-payload' > "$stage/node_modules/node-pty/build/Release/pty.node"`,
        `tar -czf "$work/wsl-runtime.tar.gz" -C "$work/stage" t3-0.0.0-linux-x64`,
        `printf 'work:%s\\n' "$work"`,
        `printf 'archiveSha:%s\\n' "$(sha256sum "$work/wsl-runtime.tar.gz" | cut -d ' ' -f 1)"`,
      ].join("\n"),
    );
    expect(result.status, result.stderr).toBe(0);

    const work = readField(result.stdout, "work");
    fixtures.push(work);
    const archivePath = `${work}/wsl-runtime.tar.gz`;
    const archiveSha = readField(result.stdout, "archiveSha");
    const runtimeId = `sha256-${archiveSha}`;
    // WSL does not inherit HOME; embed the fixture's override in the script.
    const installScript = (archive = archivePath, sha = archiveSha, t3Home: string | null = null) =>
      [
        `HOME=${sh(`${work}/home`)}`,
        "export HOME",
        buildWslRuntimeInstallScript(archive, runtimeId, sha, t3Home),
      ].join("\n");
    return {
      work,
      archivePath,
      archiveSha,
      runtimeId,
      runtimeParent: `${work}/home/.t3/wsl-runtime`,
      runtimeRoot: `${work}/home/.t3/wsl-runtime/${runtimeId}`,
      serverEntry: `${work}/home/.t3/wsl-runtime/${runtimeId}/t3`,
      installScript,
      install: (archive?: string, sha?: string, t3Home?: string | null) =>
        runShell(installScript(archive, sha, t3Home)),
    };
  };

  const probeFixture = (fixture: ReturnType<typeof createFixture>) =>
    runShell(
      [
        `export HOME=${sh(`${fixture.work}/home`)}`,
        'export NVM_DIR="$HOME/.nvm" FNM_DIR="$HOME/.fnm" VOLTA_HOME="$HOME/.volta"',
        "bash() { (",
        "  command() {",
        '    case "$*" in',
        '      "-v node"|"-v mise"|"-v fnm"|"-v nodenv") return 1 ;;',
        '      *) builtin command "$@" ;;',
        "    esac",
        "  }",
        '  eval "$2"',
        "); }",
        buildWslRuntimeProbeScript(),
      ].join("\n"),
    );

  it("discovers version-managed Node for providers with a standalone runtime", () => {
    const fixture = createFixture();
    expect(fixture.install().status).toBe(0);
    const nodeBin = `${fixture.work}/home/.nvm/versions/node/v24.15.0/bin`;
    const setup = runShell(
      [
        "set -eu",
        `mkdir -p ${sh(nodeBin)}`,
        `printf '%s' ${sh('#!/bin/sh\nprintf "linux-node-provider\\n"\n')} > ${sh(`${nodeBin}/node`)}`,
        `chmod +x ${sh(`${nodeBin}/node`)}`,
      ].join("\n"),
    );
    expect(setup.status, setup.stderr).toBe(0);

    const probe = probeFixture(fixture);

    expect(probe.status, probe.stderr).toBe(0);
    const resolvedPath = parseResolvedPath(probe.stdout);
    expect(resolvedPath?.split(":")).toContain(nodeBin);
    const provider = runShell(`export PATH=${sh(resolvedPath ?? "")}\nnode provider.js`);
    expect(provider.status, provider.stderr).toBe(0);
    expect(provider.stdout).toBe("linux-node-provider\n");
  });

  it("reuses a warm cache without touching the archive", () => {
    const fixture = createFixture();
    expect(fixture.install().status).toBe(0);
    expect(runShell(`set -eu\nrm ${sh(fixture.archivePath)}`).status).toBe(0);

    const warm = fixture.install();

    expect(warm.status, warm.stderr).toBe(0);
    expect(parseWslRuntimeRoot(warm.stdout)).toBe(fixture.runtimeRoot);
    // The t3 command in WSL runs whichever runtime the backend selected last.
    const current = runShell(`set -eu\nreadlink ${sh(`${fixture.runtimeParent}/current`)}`);
    expect(current.stdout.trim()).toBe(fixture.runtimeId);
  });

  it("reinstalls a cache whose executable was truncated", () => {
    const fixture = createFixture();
    expect(fixture.install().status).toBe(0);
    expect(runShell(`set -eu\n: > ${sh(fixture.serverEntry)}`).status).toBe(0);

    const repaired = fixture.install();

    expect(repaired.status, repaired.stderr).toBe(0);
    expect(parseWslRuntimeRoot(repaired.stdout)).toBe(fixture.runtimeRoot);
    const restored = runShell(`set -eu\ncat ${sh(fixture.serverEntry)}`);
    expect(restored.stdout).toBe(SERVER_ENTRY_SOURCE);
  });

  it("refuses an archive whose bytes do not match the digest recorded for it", () => {
    const fixture = createFixture();

    const refused = fixture.install(fixture.archivePath, "e".repeat(64));

    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain("does not match its recorded SHA-256");
    expect(parseWslRuntimeRoot(refused.stdout)).toBeNull();
    const leftovers = runShell(
      `set -eu\nfind ${sh(fixture.runtimeParent)} -mindepth 1 -maxdepth 1 -type d`,
    );
    expect(leftovers.stdout.trim()).toBe("");
  });

  it("prunes old and markerless caches without touching retained, active, locked, or unrelated roots", () => {
    const result = runShell(
      [
        "set -eu",
        "work=$(mktemp -d)",
        'home="$work/home"',
        'runtime_parent="$home/.t3/wsl-runtime"',
        'mkdir -p "$runtime_parent"',
        'make_ready() { mkdir -p "$runtime_parent/$1"; printf ready > "$runtime_parent/$1/.t3code-wsl-runtime-ready"; }',
        "make_ready sha256-current",
        "make_ready sha256-previous",
        "make_ready sha256-active",
        "make_ready sha256-old",
        "make_ready sha256-locked",
        'mkdir -p "$runtime_parent/sha256-markerless" "$runtime_parent/versions"',
        'touch -d "1 minute ago" "$runtime_parent/sha256-previous"',
        'touch -d "4 minutes ago" "$runtime_parent/sha256-active"',
        'touch -d "3 minutes ago" "$runtime_parent/sha256-old"',
        'touch -d "2 minutes ago" "$runtime_parent/sha256-locked"',
        holdRuntimeBusy('"$runtime_parent/sha256-active/t3"'),
        holdInstallLock('"$runtime_parent/.sha256-locked.install.lock"'),
        `HOME="$home"`,
        "export HOME",
        buildWslRuntimePruneScript("sha256-current", null),
        'test -d "$runtime_parent/sha256-current"',
        'test -d "$runtime_parent/sha256-previous"',
        'test -d "$runtime_parent/sha256-active"',
        'test -d "$runtime_parent/sha256-locked"',
        'test -d "$runtime_parent/versions"',
        'test ! -e "$runtime_parent/sha256-old"',
        'test ! -e "$runtime_parent/sha256-markerless"',
        'rm -rf "$work"',
      ].join("\n"),
    );

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
  });

  it("rejects mismatched host app and WSL distro architectures before extracting the archive", () => {
    const fixture = createFixture();
    // Simulate an x64 Windows build running under Prism emulation against an aarch64 WSL2 distro.
    const x64OnArm64 = runShell(
      [
        `HOME=${sh(`${fixture.work}/home`)}`,
        "export HOME",
        'uname() { if [ "${1:-}" = "-m" ]; then printf "aarch64\\n"; else command uname "$@"; fi; }',
        buildWslRuntimeInstallScript(
          fixture.archivePath,
          fixture.runtimeId,
          fixture.archiveSha,
          null,
          "x64",
        ),
      ].join("\n"),
    );
    expect(x64OnArm64.status).not.toBe(0);
    expect(x64OnArm64.stderr).toContain("Architecture mismatch");
    expect(x64OnArm64.stderr).toContain("Windows x64");
    expect(x64OnArm64.stderr).toContain("aarch64");
    expect(x64OnArm64.stderr).toContain("Windows ARM64");
    expect(parseWslRuntimeRoot(x64OnArm64.stdout)).toBeNull();

    // And the symmetric case: arm64 app targeting an x86_64 WSL distro.
    const arm64OnX64 = runShell(
      [
        `HOME=${sh(`${fixture.work}/home`)}`,
        "export HOME",
        'uname() { if [ "${1:-}" = "-m" ]; then printf "x86_64\\n"; else command uname "$@"; fi; }',
        buildWslRuntimeInstallScript(
          fixture.archivePath,
          fixture.runtimeId,
          fixture.archiveSha,
          null,
          "arm64",
        ),
      ].join("\n"),
    );
    expect(arm64OnX64.status).not.toBe(0);
    expect(arm64OnX64.stderr).toContain("Architecture mismatch");
    expect(arm64OnX64.stderr).toContain("Windows ARM64");
    expect(arm64OnX64.stderr).toContain("x86_64");
    expect(arm64OnX64.stderr).toContain("Windows x64");

    // Matching architecture proceeds normally.
    const matching = runShell(
      [
        `HOME=${sh(`${fixture.work}/home`)}`,
        "export HOME",
        'uname() { if [ "${1:-}" = "-m" ]; then printf "x86_64\\n"; else command uname "$@"; fi; }',
        buildWslRuntimeInstallScript(
          fixture.archivePath,
          fixture.runtimeId,
          fixture.archiveSha,
          null,
          "x64",
        ),
      ].join("\n"),
    );
    expect(matching.status, matching.stderr).toBe(0);
    expect(parseWslRuntimeRoot(matching.stdout)).toBe(fixture.runtimeRoot);
  });

  it("probe script exits 5 when mounted tree lacks Linux ffi-rs or fff-node bindings, and 0 when present", () => {
    const setupResult = runShell(
      [
        "set -eu",
        "work=$(mktemp -d)",
        'mkdir -p "$work/node_modules/node-pty/build/Release"',
        'mkdir -p "$work/node_modules/ffi-rs"',
        'mkdir -p "$work/node_modules/@ff-labs/fff-node"',
        `printf '%s' '{"name":"node-pty","main":"index.js"}' > "$work/node_modules/node-pty/package.json"`,
        `printf '%s' 'module.exports = {};' > "$work/node_modules/node-pty/index.js"`,
        `printf '%s' 'stub' > "$work/node_modules/node-pty/build/Release/pty.node"`,
        `printf '%s' '{"name":"ffi-rs","main":"index.js"}' > "$work/node_modules/ffi-rs/package.json"`,
        `printf '%s' 'throw new Error("Cannot find module @yuuang/ffi-rs-linux-x64-gnu");' > "$work/node_modules/ffi-rs/index.js"`,
        `printf '%s' '{"name":"@ff-labs/fff-node","main":"index.js"}' > "$work/node_modules/@ff-labs/fff-node/package.json"`,
        `printf '%s' 'module.exports = { binaryExists: () => true };' > "$work/node_modules/@ff-labs/fff-node/index.js"`,
        `printf 'work:%s\\n' "$work"`,
      ].join("\n"),
    );
    expect(setupResult.status, setupResult.stderr).toBe(0);
    const work = readField(setupResult.stdout, "work");
    fixtures.push(work);

    const missingFfi = runShell(buildWslNodePtyProbeScript(work));
    expect(missingFfi.status).toBe(5);

    expect(
      runShell(
        [
          "set -eu",
          `printf '%s' 'module.exports = {};' > ${sh(`${work}/node_modules/ffi-rs/index.js`)}`,
          `printf '%s' 'module.exports = { binaryExists: () => false };' > ${sh(`${work}/node_modules/@ff-labs/fff-node/index.js`)}`,
        ].join("\n"),
      ).status,
    ).toBe(0);
    const missingFffBin = runShell(buildWslNodePtyProbeScript(work));
    expect(missingFffBin.status).toBe(5);

    expect(
      runShell(
        `printf '%s' 'module.exports = { binaryExists: () => true };' > ${sh(`${work}/node_modules/@ff-labs/fff-node/index.js`)}`,
      ).status,
    ).toBe(0);
    const ready = runShell(buildWslNodePtyProbeScript(work));
    expect(ready.status, ready.stderr).toBe(0);
  });
});

// Path.layer joins with POSIX separators here, so the test windir is a POSIX path.
const WSL_EXE = "/windows/System32/wsl.exe";
const STORE_SERVICE = "HKLM\\SYSTEM\\CurrentControlSet\\Services\\WSLService";
const INBOX_SERVICE = "HKLM\\SYSTEM\\CurrentControlSet\\Services\\LxssManager";
const SERVICES_ROOT = "HKLM\\SYSTEM\\CurrentControlSet\\Services";

const registrySpawner = (keys: ReadonlyArray<string>) =>
  ChildProcessSpawner.make((command) =>
    Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        stdout: Stream.empty,
        stderr: Stream.empty,
        all: Stream.empty,
        exitCode: Effect.succeed(
          ChildProcessSpawner.ExitCode(
            command._tag === "StandardCommand" &&
              command.command === "reg.exe" &&
              [SERVICES_ROOT, ...keys].some((key) => command.args.includes(key))
              ? 0
              : 1,
          ),
        ),
        exitStatus: Effect.succeed({
          _tag: "Exited",
          code: ChildProcessSpawner.ExitCode(
            command._tag === "StandardCommand" &&
              command.command === "reg.exe" &&
              [SERVICES_ROOT, ...keys].some((key) => command.args.includes(key))
              ? 0
              : 1,
          ),
        }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.drain,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      }),
    ),
  );

const isAvailable = (
  policy?: Parameters<typeof DesktopManagedPolicy.layerTest>[0],
  serviceKeys: ReadonlyArray<string> = [STORE_SERVICE],
  registryReader?: WslServiceRegistryReader,
) =>
  makeIsAvailable("win32", "/windows").pipe(
    Effect.provide(
      Layer.mergeAll(
        FileSystem.layerNoop({ exists: (path) => Effect.succeed(path === WSL_EXE) }),
        Path.layer,
        DesktopManagedPolicy.layerTest(policy),
      ),
    ),
    Effect.provideService(WslServiceRegistry, registryReader),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, registrySpawner(serviceKeys)),
  );

const fakeKoffiRegistry = (statusBySubKey: Readonly<Record<string, number>>) => {
  const closedHandles: Array<string> = [];
  let nextHandle = 1;
  const reader = makeWslServiceRegistryReader(
    async () =>
      ({
        out: (type: unknown) => type,
        pointer: (type: unknown) => type,
        load: (library: string | null) => {
          assert.strictEqual(library, "advapi32.dll");
          return {
            func: (_cc: string, name: string) => {
              if (name === "RegOpenKeyExW") {
                const fn = Object.assign(() => 0, {
                  async: (
                    _root: number,
                    subKey: string,
                    _options: number,
                    _access: number,
                    handleOut: [unknown],
                    callback: (error: Error | null, status: number) => void,
                  ) => {
                    const status = statusBySubKey[subKey] ?? 2;
                    if (status === 0) {
                      handleOut[0] = `hkey-${nextHandle++}:${subKey}`;
                    }
                    callback(null, status);
                  },
                });
                return fn;
              }
              if (name === "RegCloseKey") {
                return (handle: string) => {
                  closedHandles.push(handle);
                  return 0;
                };
              }
              throw new Error(`Unexpected Win32 call: ${name}`);
            },
          };
        },
      }) as unknown as typeof import("koffi"),
  );
  return { reader, closedHandles };
};

describe("makeIsAvailable", () => {
  it.effect("needs a registered WSL service, not just the System32 install stub", () =>
    Effect.gen(function* () {
      assert.isFalse(yield* isAvailable(undefined, []));
      assert.isTrue(yield* isAvailable(undefined, [INBOX_SERVICE]));
    }),
  );

  it.effect("turns WSL off on a machine with a managed policy, even an invalid one", () =>
    Effect.gen(function* () {
      assert.isTrue(yield* isAvailable());
      assert.isFalse(yield* isAvailable({ schemaVersion: 1, organization: "Example Corp" }));
      assert.isFalse(
        yield* isAvailable(new ManagedPolicyFileError({ path: "/test", reason: "bad JSON" })),
      );
    }),
  );

  it.effect("reads the service keys in-process without reg.exe and closes every handle", () =>
    Effect.gen(function* () {
      const noSpawn = ChildProcessSpawner.make(() =>
        Effect.die("reg.exe should not be spawned when koffi succeeds"),
      );
      const checkWith = (statusBySubKey: Readonly<Record<string, number>>) => {
        const { reader, closedHandles } = fakeKoffiRegistry(statusBySubKey);
        return makeIsAvailable("win32", "/windows").pipe(
          Effect.provide(
            Layer.mergeAll(
              FileSystem.layerNoop({ exists: (path) => Effect.succeed(path === WSL_EXE) }),
              Path.layer,
              DesktopManagedPolicy.layerTest(),
            ),
          ),
          Effect.provideService(WslServiceRegistry, reader),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
          Effect.map((available) => ({ available, closedHandles })),
        );
      };

      const withStore = yield* checkWith({
        "SYSTEM\\CurrentControlSet\\Services": 0,
        "SYSTEM\\CurrentControlSet\\Services\\WSLService": 0,
      });
      assert.isTrue(withStore.available);
      assert.lengthOf(withStore.closedHandles, 2);

      const withInbox = yield* checkWith({
        "SYSTEM\\CurrentControlSet\\Services": 0,
        "SYSTEM\\CurrentControlSet\\Services\\LxssManager": 0,
      });
      assert.isTrue(withInbox.available);
      assert.lengthOf(withInbox.closedHandles, 2);

      const stubOnly = yield* checkWith({ "SYSTEM\\CurrentControlSet\\Services": 0 });
      assert.isFalse(stubOnly.available);
      assert.lengthOf(stubOnly.closedHandles, 1);

      const rootDenied = yield* checkWith({ "SYSTEM\\CurrentControlSet\\Services": 5 });
      assert.isTrue(rootDenied.available);
      assert.lengthOf(rootDenied.closedHandles, 0);
    }),
  );

  it.effect("falls back to reg.exe when koffi fails to load", () =>
    Effect.gen(function* () {
      const brokenReader = makeWslServiceRegistryReader(() =>
        Promise.reject(new Error("koffi native binding missing")),
      );
      assert.isTrue(yield* isAvailable(undefined, [STORE_SERVICE], brokenReader));
      assert.isFalse(yield* isAvailable(undefined, [], brokenReader));
    }),
  );
});

describe("recheckAvailability", () => {
  it.effect("keeps using the in-process registry reader after the layer is built", () => {
    const spawned: Array<string> = [];
    const recordingSpawner = ChildProcessSpawner.make((command) => {
      if (command._tag === "StandardCommand") {
        spawned.push([command.command, ...command.args].join(" "));
      }
      return registrySpawner([STORE_SERVICE]).spawn(command);
    });
    const { reader } = fakeKoffiRegistry({
      "SYSTEM\\CurrentControlSet\\Services": 0,
      "SYSTEM\\CurrentControlSet\\Services\\WSLService": 0,
    });
    const environmentLayer = DesktopEnvironment.layer({
      dirname: "/repo/apps/desktop/src",
      homeDirectory: "/home/test",
      platform: "win32",
      processArch: "x64",
      appVersion: "1.2.3",
      appPath: "/repo",
      isPackaged: true,
      resourcesPath: "/missing/resources",
      runningUnderArm64Translation: false,
    }).pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeServices.layer,
          DesktopConfig.layerTest({ T3CODE_HOME: "/home/test/.t3" }),
        ),
      ),
    );
    // The reader reaches only the layer's construction, as in main.ts.
    const testLayer = wslEnvironmentLayer.pipe(
      Layer.provide(
        Layer.mergeAll(
          environmentLayer,
          FileSystem.layerNoop({ exists: () => Effect.succeed(true) }),
          DesktopManagedPolicy.layerTest(),
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, recordingSpawner),
          Layer.succeed(HostProcess.Environment, { WINDIR: "/windows" }),
          Layer.succeed(WslServiceRegistry, reader),
        ),
      ),
    );

    return Effect.gen(function* () {
      const wsl = yield* DesktopWslEnvironment;
      assert.isTrue(yield* wsl.isAvailable);
      assert.deepStrictEqual(spawned, []);

      assert.isTrue(yield* wsl.recheckAvailability);
      assert.deepStrictEqual(spawned, []);
    }).pipe(Effect.provide(testLayer));
  });
});

describe("windowsToWslPathImpl", () => {
  it.effect("runs wslpath without a shell so folder names stay one literal argument", () =>
    Effect.gen(function* () {
      const spawned: Array<ChildProcess.Command> = [];
      const stdout = Stream.make(new TextEncoder().encode("/mnt/c/a$b & c;(d)\n"));
      const spawner = ChildProcessSpawner.make((command) => {
        spawned.push(command);
        return Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            stdout,
            stderr: Stream.empty,
            all: stdout,
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            stdin: Sink.drain,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void),
          }),
        );
      });

      const converted = yield* windowsToWslPathImpl("Ubuntu", "C:\\a$b & c;(d)").pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );

      assert.deepStrictEqual(converted, Option.some("/mnt/c/a$b & c;(d)"));
      assert.lengthOf(spawned, 1);
      const [command] = spawned;
      assert(command?._tag === "StandardCommand");
      assert.strictEqual(command.command, "wsl.exe");
      assert.deepStrictEqual(command.args, [
        "-d",
        "Ubuntu",
        "--exec",
        "wslpath",
        "-u",
        "C:/a$b & c;(d)",
      ]);
    }),
  );
});

describe("ensureNodePty native binding probe", () => {
  it.effect(
    "returns a fatal error without invoking node-gyp rebuild when Linux native bindings exit 5",
    () => {
      let spawnCount = 0;
      const probeStdout = [
        "nodePath:/usr/bin/node",
        "nodeVersion:24.12.0",
        "resolvedPath:/usr/bin:/bin",
        "t3Home:",
      ].join("\n");
      const spawner = ChildProcessSpawner.make(() => {
        spawnCount += 1;
        return Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            stdout: Stream.make(new TextEncoder().encode(probeStdout)),
            stderr: Stream.empty,
            all: Stream.empty,
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(5)),
            exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(5) }),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            stdin: Sink.drain,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void),
          }),
        );
      });
      const environmentLayer = DesktopEnvironment.layer({
        dirname: "/repo/apps/desktop/src",
        homeDirectory: "/home/test",
        platform: "win32",
        processArch: "arm64",
        appVersion: "1.2.3",
        appPath: "/repo",
        isPackaged: false,
        resourcesPath: "/missing/resources",
        runningUnderArm64Translation: false,
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeServices.layer,
            DesktopConfig.layerTest({ T3CODE_HOME: "/home/test/.t3" }),
          ),
        ),
      );
      const testLayer = wslEnvironmentLayer.pipe(
        Layer.provide(
          Layer.mergeAll(
            environmentLayer,
            FileSystem.layerNoop({ exists: () => Effect.succeed(false) }),
            DesktopManagedPolicy.layerTest(),
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Layer.succeed(HostProcess.Environment, { WINDIR: "/windows" }),
          ),
        ),
      );

      return Effect.gen(function* () {
        const wsl = yield* DesktopWslEnvironment;
        const result = yield* wsl.ensureNodePty("Ubuntu", "/mnt/c/repo", {
          allowBuild: true,
          nodeEngineRange: "^22.16 || >=24.10",
        });

        assert.isFalse(result.ok);
        if (!result.ok) {
          assert.isTrue(result.fatal);
          assert.include(result.reason, "ffi-rs");
        }
        assert.equal(spawnCount, 1);
      }).pipe(Effect.provide(testLayer));
    },
  );

  it.effect(
    "reports Node.js engine mismatch instead of missing native bindings when Node < 22.12 exits 5",
    () => {
      const probeStdout = [
        "nodePath:/usr/bin/node",
        "nodeVersion:20.18.0",
        "resolvedPath:/usr/bin:/bin",
        "t3Home:",
      ].join("\n");
      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            stdout: Stream.make(new TextEncoder().encode(probeStdout)),
            stderr: Stream.empty,
            all: Stream.empty,
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(5)),
            exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(5) }),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            stdin: Sink.drain,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void),
          }),
        ),
      );
      const environmentLayer = DesktopEnvironment.layer({
        dirname: "/repo/apps/desktop/src",
        homeDirectory: "/home/test",
        platform: "win32",
        processArch: "x64",
        appVersion: "1.2.3",
        appPath: "/repo",
        isPackaged: false,
        resourcesPath: "/missing/resources",
        runningUnderArm64Translation: false,
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeServices.layer,
            DesktopConfig.layerTest({ T3CODE_HOME: "/home/test/.t3" }),
          ),
        ),
      );
      const testLayer = wslEnvironmentLayer.pipe(
        Layer.provide(
          Layer.mergeAll(
            environmentLayer,
            FileSystem.layerNoop({ exists: () => Effect.succeed(false) }),
            DesktopManagedPolicy.layerTest(),
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Layer.succeed(HostProcess.Environment, { WINDIR: "/windows" }),
          ),
        ),
      );

      return Effect.gen(function* () {
        const wsl = yield* DesktopWslEnvironment;
        const result = yield* wsl.ensureNodePty("Ubuntu", "/mnt/c/repo", {
          allowBuild: true,
          nodeEngineRange: "^22.16 || ^23.11 || >=24.10",
        });

        assert.isFalse(result.ok);
        if (!result.ok) {
          assert.isTrue(result.fatal);
          assert.include(result.reason, "20.18.0");
          assert.include(result.reason, "does not satisfy");
        }
      }).pipe(Effect.provide(testLayer));
    },
  );

  it.effect(
    "marks wsl.exe spawn transport failures as retryable in probeRuntime and prepareRuntime",
    () => {
      const failingSpawner = ChildProcessSpawner.make(() =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "Unknown",
            module: "ChildProcess",
            method: "spawn",
            description: "wsl.exe temporarily unavailable",
          }),
        ),
      );
      const environmentLayer = DesktopEnvironment.layer({
        dirname: "/repo/apps/desktop/src",
        homeDirectory: "/home/test",
        platform: "win32",
        processArch: "arm64",
        appVersion: "1.2.3",
        appPath: "/repo",
        isPackaged: true,
        resourcesPath: "/missing/resources",
        runningUnderArm64Translation: false,
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeServices.layer,
            DesktopConfig.layerTest({ T3CODE_HOME: "/home/test/.t3" }),
          ),
        ),
      );
      const testLayer = wslEnvironmentLayer.pipe(
        Layer.provide(
          Layer.mergeAll(
            environmentLayer,
            FileSystem.layerNoop({ exists: () => Effect.succeed(false) }),
            DesktopManagedPolicy.layerTest(),
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, failingSpawner),
            Layer.succeed(HostProcess.Environment, { WINDIR: "/windows" }),
          ),
        ),
      );

      return Effect.gen(function* () {
        const wsl = yield* DesktopWslEnvironment;
        const probeResult = yield* wsl.probeRuntime("Ubuntu");
        assert.isFalse(probeResult.ok);
        if (!probeResult.ok) {
          assert.isTrue(probeResult.retryable);
        }
        const prepareResult = yield* wsl.prepareRuntime(
          "Ubuntu",
          {
            windowsPath: "C:\\app\\wsl-runtime.tar.gz",
            runtimeId: "sha256-abc",
            sha256: "a".repeat(64),
            arch: "arm64",
          },
          null,
        );
        assert.isFalse(prepareResult.ok);
        if (!prepareResult.ok) {
          assert.isTrue(prepareResult.retryable);
        }
      }).pipe(Effect.provide(testLayer));
    },
  );
});
