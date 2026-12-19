// @effect-diagnostics-next-line nodeBuiltinImport:off - a directory junction needs no privilege on Windows.
import * as NodeFSP from "node:fs/promises";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Logger from "effect/Logger";
import * as PlatformError from "effect/PlatformError";
import { assert, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import { TestClock } from "effect/testing";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import packageJson from "../../package.json" with { type: "json" };
import * as DatabaseMigrationProgress from "../persistence/DatabaseMigrationProgress.ts";
import * as ProcessRunner from "../processRunner.ts";
import { SERVICE_LOG_MAX_BYTES } from "../serviceLauncher.ts";
import { BOOT_SERVICE_PLIST_FILE } from "./bootService.ts";
import {
  SERVICE_LAUNCHER_CONTEXT_ENV,
  SERVICE_LAUNCHER_PROTOCOL,
  SERVICE_UNIT_ENV,
  type ServiceLauncherChildMessage,
  type ServiceLauncherParentMessage,
} from "./serviceProtocol.ts";
import { generatedWindowsShimTarget, posixLauncherScript } from "./pinnedRuntime.ts";
import * as ServiceLauncherClient from "./serviceLauncherClient.ts";

class FakeLauncherProcess {
  readonly connected: boolean;
  readonly env: Record<string, string | undefined>;
  readonly sent: ServiceLauncherChildMessage[] = [];
  readonly #listeners = new Map<string, Set<(...args: ReadonlyArray<unknown>) => void>>();

  constructor(context: unknown, connected = true) {
    this.connected = connected;
    this.env = { [SERVICE_LAUNCHER_CONTEXT_ENV]: JSON.stringify(context) };
  }

  send = (message: ServiceLauncherChildMessage, callback?: (error: Error | null) => void) => {
    this.sent.push(message);
    callback?.(null);
    return true;
  };

  on = (event: "message" | "disconnect", listener: (...args: ReadonlyArray<unknown>) => void) => {
    const listeners = this.#listeners.get(event) ?? new Set();
    listeners.add(listener);
    this.#listeners.set(event, listeners);
  };

  off = (event: "message" | "disconnect", listener: (...args: ReadonlyArray<unknown>) => void) => {
    this.#listeners.get(event)?.delete(listener);
  };

  emit(message: ServiceLauncherParentMessage) {
    for (const listener of this.#listeners.get("message") ?? []) listener(message);
  }
}

const makeClient = (host: FakeLauncherProcess, currentVersion: string) =>
  ServiceLauncherClient.make({ currentVersion }).pipe(
    Effect.provideService(ServiceLauncherClient.ServiceLauncherHostProcess, host),
    Effect.provideService(HostProcess.Environment, host.env),
    Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  );

// regression: #34502 a remote update never replaces the launcher, so an installed one stays protocol 3
it.effect.each([
  { protocol: 3, launcherHome: "service spelling" },
  { protocol: 3, launcherHome: "symlink to the service home" },
  { protocol: SERVICE_LAUNCHER_PROTOCOL, launcherHome: "service spelling" },
])(
  "waits for a protocol-$protocol launcher to commit, then moves owned launchers using a $launcherHome",
  ({ protocol, launcherHome }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-trial-" });
      const baseDir = path.join(root, ".agentvela");
      const exe = (version: string) => path.join(baseDir, "runtime/versions", version, "agentvela");
      const installed = path.join(root, ".local/bin/agentvela");
      const recordedLauncher = path.join(root, "custom/bin/agentvela");
      for (const version of ["1.0.0", "1.1.0"]) {
        const file = exe(version);
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, `#!/bin/sh\necho '${version}'\n`, { mode: 0o755 });
      }
      yield* fs.makeDirectory(path.dirname(installed), { recursive: true });
      yield* fs.symlink(exe("1.0.0"), installed);
      yield* fs.makeDirectory(path.dirname(recordedLauncher), { recursive: true });
      const alias = path.join(root, "agentvela-home");
      yield* fs.symlink(baseDir, alias);
      const launcherTarget =
        launcherHome === "service spelling"
          ? exe("1.0.0")
          : path.join(alias, "runtime/versions/1.0.0/agentvela");
      yield* fs.writeFileString(recordedLauncher, posixLauncherScript(launcherTarget), {
        mode: 0o755,
      });
      yield* fs.writeFileString(path.join(baseDir, "runtime/launchers"), `${recordedLauncher}\n`);

      const pending = {
        id: "update-1",
        fromVersion: "1.0.0",
        targetVersion: "1.1.0",
        dbPath: "/tmp/state.sqlite",
        status: "pending" as const,
      };
      const host = new FakeLauncherProcess({ protocol, childVersion: "1.1.0", update: pending });
      host.env["HOME"] = root;
      // The launcher reloads the user manager after commit, so oomd's watch must already be mirrored.
      const bin = path.join(root, "bin");
      const calls = path.join(root, "systemctl-calls");
      yield* fs.makeDirectory(bin);
      yield* fs.writeFileString(
        path.join(bin, "systemctl"),
        [
          "#!/bin/sh",
          `echo "$*" >>'${calls}'`,
          'case "$*" in',
          "  *ControlGroup*) echo /user.slice/user-1000.slice/user@1000.service ;;",
          "  *ManagedOOMMemoryPressureLimit*) echo 0 ;;",
          "  *ManagedOOMMemoryPressure\\ *) echo kill ;;",
          "esac",
          "",
        ].join("\n"),
      );
      yield* fs.chmod(path.join(bin, "systemctl"), 0o755);
      host.env["PATH"] = `${bin}:/usr/bin:/bin`;
      const sentPrepared = yield* Deferred.make<void>();
      const send = host.send;
      host.send = (message, callback) => {
        Deferred.doneUnsafe(sentPrepared, Effect.void);
        return send(message, callback);
      };
      const client = yield* makeClient(host, "1.1.0").pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
      );
      const prepared = yield* Effect.forkChild(client.prepareTrial({ baseDir }), {
        startImmediately: true,
      });
      yield* Deferred.await(sentPrepared);
      // Nothing runs systemctl after "prepared", so the log is what ran before it.
      expect(yield* fs.readFileString(calls)).toContain(
        "--user set-property --runtime -- -.slice ManagedOOMMemoryPressure=kill",
      );
      expect(host.sent).toEqual([{ type: "prepared", updateId: "update-1" }]);
      assert.equal(yield* fs.readLink(installed), exe("1.0.0"));

      const committed = {
        id: pending.id,
        fromVersion: pending.fromVersion,
        targetVersion: pending.targetVersion,
        status: "committed" as const,
      };
      host.emit({ type: "committed", updateId: committed.id });
      expect(yield* Fiber.join(prepared)).toEqual(committed);
      assert.equal(yield* fs.readFileString(installed), posixLauncherScript(exe("1.1.0")));
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const version = yield* spawner.string(ChildProcess.make(recordedLauncher, ["--version"]));
      expect(version.trim()).toBe("1.1.0");

      // A later start replays the stored outcome; user pins made since then stay put.
      yield* fs.remove(installed);
      yield* fs.symlink(exe("1.0.0"), installed);
      const restarted = new FakeLauncherProcess({
        protocol,
        childVersion: "1.1.0",
        update: committed,
      });
      restarted.env["HOME"] = root;
      const restartedClient = yield* makeClient(restarted, "1.1.0");
      expect(yield* restartedClient.prepareTrial({ baseDir })).toEqual(committed);
      assert.equal(yield* fs.readLink(installed), exe("1.0.0"));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("returns the launcher-generated ID only after update acceptance", () =>
  Effect.gen(function* () {
    const host = new FakeLauncherProcess({
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      childVersion: "1.0.0",
    });
    const client = yield* makeClient(host, "1.0.0");
    const requested = yield* Effect.forkChild(
      client.requestUpdate({ targetVersion: "1.1.0", dbPath: "/tmp/state.sqlite" }),
      { startImmediately: true },
    );
    yield* Effect.yieldNow;
    host.emit({
      type: "update-accepted",
      updateId: "launcher-id",
    });
    expect(yield* Fiber.join(requested)).toBe("launcher-id");
  }),
);

it.effect("tells the launcher a trial is still migrating, and only then", () =>
  Effect.gen(function* () {
    const host = new FakeLauncherProcess({
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      childVersion: packageJson.version,
      update: {
        id: "update-id",
        fromVersion: "1.0.0",
        targetVersion: packageJson.version,
        dbPath: "/tmp/state.sqlite",
        status: "pending",
      },
    });
    const progress = yield* DatabaseMigrationProgress.DatabaseMigrationProgress;
    yield* Layer.build(ServiceLauncherClient.layerReportTrialMigrations).pipe(
      Effect.provideService(ServiceLauncherClient.ServiceLauncherHostProcess, host),
      Effect.provideService(HostProcess.Environment, host.env),
    );
    yield* TestClock.adjust("1 minute");
    expect(host.sent).toEqual([]);
    yield* Ref.set(progress.current, { current: 1, total: 2 });
    yield* TestClock.adjust("2 minutes");
    expect(host.sent).toEqual([
      { type: "migrating", updateId: "update-id" },
      { type: "migrating", updateId: "update-id" },
    ]);
    yield* Ref.set(progress.current, null);
    yield* TestClock.adjust("2 minutes");
    expect(host.sent).toHaveLength(2);
  }).pipe(Effect.provide(DatabaseMigrationProgress.layer)),
);

it.effect("preserves a launcher rejection as a distinct error", () =>
  Effect.gen(function* () {
    const host = new FakeLauncherProcess({
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      childVersion: "1.0.0",
    });
    const client = yield* makeClient(host, "1.0.0");
    const requested = yield* Effect.forkChild(
      client.requestUpdate({ targetVersion: "1.1.0", dbPath: "/tmp/state.sqlite" }),
      { startImmediately: true },
    );
    yield* Effect.yieldNow;
    host.emit({ type: "update-rejected", reason: "requires local update" });
    expect(yield* Fiber.join(requested).pipe(Effect.flip)).toMatchObject({
      _tag: "ServiceLauncherRejectedError",
      targetVersion: "1.1.0",
      reason: "requires local update",
    });
  }),
);

it.effect("stops the server when the launcher asks over IPC", () =>
  Effect.gen(function* () {
    const host = new FakeLauncherProcess({
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      childVersion: "1.0.0",
    });
    const stopped = yield* Effect.forkChild(
      ServiceLauncherClient.awaitServiceLauncherStop({ currentVersion: "1.0.0" }).pipe(
        Effect.provideService(ServiceLauncherClient.ServiceLauncherHostProcess, host),
        Effect.provideService(HostProcess.Environment, host.env),
      ),
      { startImmediately: true },
    );
    host.emit({ type: "stop" });
    yield* Fiber.join(stopped);
  }),
);

it.effect("rejects contradictory trial context instead of leaving activation closed", () =>
  Effect.gen(function* () {
    const host = new FakeLauncherProcess({
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      childVersion: "1.1.0",
      update: {
        id: "update-1",
        fromVersion: "1.0.0",
        targetVersion: "1.2.0",
        dbPath: "/tmp/state.sqlite",
        status: "pending",
      },
    });
    const error = yield* makeClient(host, "1.1.0").pipe(Effect.flip);
    expect(error.message).toBe("The service launcher supplied invalid startup context.");
  }),
);

it.effect("ignores launcher context inherited without an IPC channel", () =>
  Effect.gen(function* () {
    const host = new FakeLauncherProcess(
      { protocol: SERVICE_LAUNCHER_PROTOCOL, childVersion: "1.0.0" },
      false,
    );
    const client = yield* makeClient(host, "1.1.0");
    const error = yield* client
      .requestUpdate({ targetVersion: "1.2.0", dbPath: "/tmp/state.sqlite" })
      .pipe(Effect.flip);
    expect(error).toMatchObject({ _tag: "ServiceLauncherClientError", operation: "unmanaged" });
    expect(host.sent).toEqual([]);
  }),
);

it.layer(NodeServices.layer)("self-update launchers", (it) => {
  it.effect(
    "updates custom install and PATH launchers, including versions older than fromVersion",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-" });
        const baseDir = path.join(root, ".agentvela");
        const exe = (version: string) =>
          path.join(baseDir, "runtime/versions", version, "agentvela");
        const installed = path.join(root, "custom/bin/agentvela");
        const onPath = path.join(root, "bin/agentvela");
        for (const file of [exe("1.0.0"), exe("1.5.0"), exe("2.0.0")]) {
          yield* fs.makeDirectory(path.dirname(file), { recursive: true });
          yield* fs.writeFileString(file, "");
        }
        yield* fs.makeDirectory(path.dirname(installed), { recursive: true });
        yield* fs.writeFileString(installed, posixLauncherScript(exe("1.5.0")), { mode: 0o755 });
        yield* fs.makeDirectory(path.dirname(onPath), { recursive: true });
        yield* fs.symlink(exe("1.0.0"), onPath);

        yield* ServiceLauncherClient.repointLaunchers({ baseDir, targetVersion: "2.0.0" }).pipe(
          Effect.provideService(HostProcess.Environment, {
            HOME: root,
            T3CODE_INSTALL_BIN_DIR: path.dirname(installed),
            PATH: path.dirname(onPath),
          }),
        );

        // The script is rewritten and the legacy symlink becomes one.
        assert.equal(yield* fs.readFileString(installed), posixLauncherScript(exe("2.0.0")));
        assert.equal(yield* fs.readFileString(onPath), posixLauncherScript(exe("2.0.0")));
      }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect("moves a recorded Windows shim when the service home is a junction", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const home = path.join(root, "home");
      const alias = path.join(root, "alias");
      const exe = (dir: string, version: string) =>
        path.join(dir, "runtime", "versions", version, "agentvela.exe");
      for (const version of ["1.0.0", "2.0.0"]) {
        const file = exe(home, version);
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "");
      }
      yield* Effect.promise(() => NodeFSP.symlink(home, alias, "junction"));
      const shim = path.join(root, "agentvela.cmd");
      yield* fs.writeFileString(path.join(home, "runtime", "launchers"), `${shim}\r\n`);
      for (const baseDir of [home, alias]) {
        yield* fs.writeFileString(shim, `@echo off\r\n"${exe(home, "1.0.0")}" %*`);
        yield* ServiceLauncherClient.repointLaunchers({ baseDir, targetVersion: "2.0.0" }).pipe(
          Effect.provideService(HostProcess.Environment, {}),
        );
        const target = generatedWindowsShimTarget(yield* fs.readFileString(shim));
        assert.isDefined(target);
        assert.equal(path.basename(path.dirname(target)), "2.0.0");
      }
    }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "win32")),
  );

  // regression: #45698 an update from the app left the Windows agentvela.cmd shim on the old runtime
  it.effect("moves the Windows agentvela.cmd shim the installer wrote to the new runtime", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-" });
      const baseDir = path.join(root, ".agentvela");
      const exe = (version: string) =>
        path.join(baseDir, "runtime/versions", version, "agentvela.exe");
      const shim = path.join(root, ".local/bin/agentvela.cmd");
      for (const file of [exe("1.0.0"), exe("2.0.0")]) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "");
      }
      yield* fs.makeDirectory(path.dirname(shim), { recursive: true });
      yield* fs.writeFileString(shim, `@echo off\r\n"${exe("1.0.0")}" %*`);
      yield* fs.writeFileString(path.join(baseDir, "runtime/launchers"), `${shim}\n`);

      yield* ServiceLauncherClient.repointLaunchers({ baseDir, targetVersion: "2.0.0" }).pipe(
        Effect.provideService(HostProcess.Environment, {
          USERPROFILE: root,
          T3CODE_INSTALL_BIN_DIR: path.dirname(shim),
          PATH: path.dirname(shim),
        }),
      );

      assert.equal(yield* fs.readFileString(shim), `@echo off\r\n"${exe("2.0.0")}" %*`);
    }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect("still moves the PATH launcher when the install bin one cannot be rewritten", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-" });
      const baseDir = path.join(root, ".agentvela");
      const exe = (version: string) => path.join(baseDir, "runtime/versions", version, "agentvela");
      const installed = path.join(root, ".local/bin/agentvela");
      const onPath = path.join(root, "bin/agentvela");
      for (const file of [exe("1.0.0"), exe("2.0.0")]) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "");
      }
      for (const link of [installed, onPath]) {
        yield* fs.makeDirectory(path.dirname(link), { recursive: true });
        yield* fs.symlink(exe("1.0.0"), link);
      }
      const warnings: unknown[] = [];
      const logger = Logger.make(({ logLevel, message }) => {
        if (logLevel === "Warn") warnings.push(message);
      });
      const failingFs = FileSystem.FileSystem.of({
        ...fs,
        rename: (source, destination) =>
          destination === installed
            ? Effect.fail(
                new PlatformError.PlatformError(
                  new PlatformError.SystemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "rename",
                    pathOrDescriptor: destination,
                  }),
                ),
              )
            : fs.rename(source, destination),
      });

      yield* ServiceLauncherClient.repointLaunchers({ baseDir, targetVersion: "2.0.0" }).pipe(
        Effect.provideService(HostProcess.Environment, {
          HOME: root,
          PATH: path.dirname(onPath),
        }),
        Effect.provideService(FileSystem.FileSystem, failingFs),
        Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
      );

      assert.lengthOf(warnings, 1);
      assert.include(JSON.stringify(warnings), installed);
      assert.equal(yield* fs.readLink(installed), exe("1.0.0"));
      assert.equal(yield* fs.readFileString(onPath), posixLauncherScript(exe("2.0.0")));
    }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect("leaves unowned install files and PATH symlinks untouched after self-update", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-" });
      const baseDir = path.join(root, ".agentvela");
      const installed = path.join(root, ".local/bin/agentvela");
      const onPath = path.join(root, "bin/agentvela");
      const foreign = path.join(root, "other-home/runtime/versions/1.0.0/agentvela");
      const target = path.join(baseDir, "runtime/versions/2.0.0/agentvela");
      for (const file of [installed, foreign, target]) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "user-owned file");
      }
      yield* fs.makeDirectory(path.dirname(onPath), { recursive: true });
      yield* fs.symlink(foreign, onPath);

      yield* ServiceLauncherClient.repointLaunchers({ baseDir, targetVersion: "2.0.0" }).pipe(
        Effect.provideService(HostProcess.Environment, {
          HOME: root,
          PATH: path.dirname(onPath),
        }),
      );

      assert.equal(yield* fs.readFileString(installed), "user-owned file");
      assert.equal(yield* fs.readLink(onPath), foreign);
    }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect.each([
    // The working-directory t3 is checked by its execute bits, which Windows hosts do not set.
    ...(HostProcess.Platform.defaultValue() === "win32"
      ? []
      : [
          { name: "leading", searchPath: (missing: string) => `:${missing}`, moved: true },
          { name: "trailing", searchPath: (missing: string) => `${missing}:`, moved: true },
        ]),
    { name: "whole", searchPath: () => "", moved: false },
  ])("treats a $name empty PATH entry like the shell does", ({ searchPath, moved }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-" });
      const baseDir = path.join(root, ".agentvela");
      const exe = (version: string) => path.join(baseDir, "runtime/versions", version, "agentvela");
      const cwd = path.join(root, "work");
      const inCwd = path.join(cwd, "agentvela");
      for (const file of [exe("1.0.0"), exe("2.0.0")]) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "", { mode: 0o755 });
      }
      yield* fs.makeDirectory(cwd);
      yield* fs.symlink(exe("1.0.0"), inCwd);

      yield* ServiceLauncherClient.repointLaunchers({ baseDir, targetVersion: "2.0.0" }).pipe(
        Effect.provideService(HostProcess.Environment, {
          HOME: root,
          PATH: searchPath(path.join(root, "missing")),
        }),
        Effect.provideService(HostProcess.WorkingDirectory, cwd),
      );

      // A nonempty PATH searches the working directory there; an empty PATH searches nothing.
      if (moved) {
        assert.equal(yield* fs.readFileString(inCwd), posixLauncherScript(exe("2.0.0")));
      } else {
        assert.equal(yield* fs.readLink(inCwd), exe("1.0.0"));
      }
    }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect("passes over a working-directory agentvela the shell cannot run", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-" });
      const baseDir = path.join(root, ".agentvela");
      const exe = (version: string) => path.join(baseDir, "runtime/versions", version, "agentvela");
      const cwd = path.join(root, "work");
      const onPath = path.join(root, "bin/agentvela");
      for (const file of [exe("1.0.0"), exe("2.0.0")]) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "", { mode: 0o755 });
      }
      // A directory named agentvela in the working directory, which the shell skips.
      yield* fs.makeDirectory(path.join(cwd, "agentvela"), { recursive: true });
      yield* fs.makeDirectory(path.dirname(onPath), { recursive: true });
      yield* fs.symlink(exe("1.0.0"), onPath);

      yield* ServiceLauncherClient.repointLaunchers({ baseDir, targetVersion: "2.0.0" }).pipe(
        Effect.provideService(HostProcess.Environment, {
          HOME: root,
          PATH: `:${path.dirname(onPath)}`,
        }),
        Effect.provideService(HostProcess.WorkingDirectory, cwd),
      );

      assert.equal(yield* fs.readFileString(onPath), posixLauncherScript(exe("2.0.0")));
    }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );
});

// regression: #37705 a protocol-3 launcher predates the 10 MiB cap on the log launchd appends to
it.layer(NodeServices.layer)("legacy launcher log", (it) => {
  it.effect("caps the log a launchd unit appends to, and only for a server the unit started", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-legacy-log-" });
      const log = path.join(root, "logs/boot-service.log");
      const plist = path.join(root, "Library/LaunchAgents", BOOT_SERVICE_PLIST_FILE);
      yield* fs.makeDirectory(path.dirname(log), { recursive: true });
      yield* fs.makeDirectory(path.dirname(plist), { recursive: true });
      yield* fs.writeFileString(
        plist,
        `<plist><dict>\n<key>StandardOutPath</key>\n<string>${log}</string>\n</dict></plist>\n`,
      );
      const oversized = "x".repeat(SERVICE_LOG_MAX_BYTES + 1);
      yield* fs.writeFileString(log, oversized);
      const cap = (environment: Record<string, string>) =>
        ServiceLauncherClient.capLegacyLauncherLog().pipe(
          Effect.provideService(HostProcess.Environment, environment),
          Effect.provideService(HostProcess.HomeDirectory, root),
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.provide(ProcessRunner.layer),
        );

      yield* cap({});
      assert.equal((yield* fs.stat(log)).size, BigInt(oversized.length));

      yield* cap({ [SERVICE_UNIT_ENV]: BOOT_SERVICE_PLIST_FILE });
      assert.equal((yield* fs.stat(log)).size, 0n);
      assert.equal(yield* fs.readFileString(`${log}.1`), oversized);
    }),
  );
});
