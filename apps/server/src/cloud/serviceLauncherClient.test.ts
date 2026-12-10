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
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";

import {
  SERVICE_LAUNCHER_CONTEXT_ENV,
  SERVICE_LAUNCHER_PROTOCOL,
  type ServiceLauncherChildMessage,
} from "./serviceProtocol.ts";
import { posixLauncherScript } from "./pinnedRuntime.ts";
import * as ServiceLauncherClient from "./serviceLauncherClient.ts";

class FakeLauncherProcess {
  #connected: boolean;
  readonly env: Record<string, string | undefined>;
  readonly sent: ServiceLauncherChildMessage[] = [];
  readonly #listeners = new Map<string, Set<(...args: ReadonlyArray<unknown>) => void>>();

  constructor(context: unknown, connected = true) {
    this.#connected = connected;
    this.env = { [SERVICE_LAUNCHER_CONTEXT_ENV]: JSON.stringify(context) };
  }

  get connected() {
    return this.#connected;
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

  emit(message: unknown) {
    for (const listener of this.#listeners.get("message") ?? []) listener(message);
  }

  disconnect() {
    this.#connected = false;
    for (const listener of this.#listeners.get("disconnect") ?? []) listener();
  }

  listenerCount(event: "message" | "disconnect") {
    return this.#listeners.get(event)?.size ?? 0;
  }
}

const makeClient = (host: FakeLauncherProcess, currentVersion: string) =>
  ServiceLauncherClient.make({ currentVersion }).pipe(
    Effect.provideService(ServiceLauncherClient.ServiceLauncherHostProcess, host),
    Effect.provideService(HostProcess.Environment, host.env),
    Effect.provide(NodeServices.layer),
  );

// regression: #34502 a remote update never replaces the launcher, so an installed one stays protocol 3
it.effect.each([3, SERVICE_LAUNCHER_PROTOCOL])(
  "waits for a protocol-%i launcher to durably commit the trial update ID, then moves owned launchers",
  (protocol) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-trial-" });
      const baseDir = path.join(root, ".t3");
      const exe = (version: string) => path.join(baseDir, "runtime/versions", version, "t3");
      const installed = path.join(root, ".local/bin/t3");
      for (const file of [exe("1.0.0"), exe("1.1.0")]) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "");
      }
      yield* fs.makeDirectory(path.dirname(installed), { recursive: true });
      yield* fs.symlink(exe("1.0.0"), installed);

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

const launcherContext = { protocol: SERVICE_LAUNCHER_PROTOCOL, childVersion: "1.0.0" };

const respondToLauncher = <CheckError>(
  host: FakeLauncherProcess,
  checkQuiet: () => Effect.Effect<boolean, CheckError>,
) =>
  ServiceLauncherClient.respondToServiceLauncherUpdates({
    currentVersion: "1.0.0",
    checkQuiet,
  }).pipe(
    Effect.provideService(ServiceLauncherClient.ServiceLauncherHostProcess, host),
    Effect.provideService(HostProcess.Environment, host.env),
  );

const startQuietResponder = <CheckError>(checkQuiet: () => Effect.Effect<boolean, CheckError>) =>
  Effect.gen(function* () {
    const host = new FakeLauncherProcess(launcherContext);
    const listening = yield* Deferred.make<void>();
    const replies = yield* Queue.unbounded<ServiceLauncherChildMessage>();
    const { on, send } = host;
    host.on = (event, listener) => {
      on(event, listener);
      if (event === "message") Deferred.doneUnsafe(listening, Effect.void);
    };
    host.send = (message, callback) => {
      const sent = send(message, callback);
      Queue.offerUnsafe(replies, message);
      return sent;
    };
    const fiber = yield* Effect.forkChild(respondToLauncher(host, checkQuiet));
    yield* Deferred.await(listening);
    return { host, fiber, nextReply: Queue.take(replies) };
  });

it.effect.each([
  ["quiet work", () => Effect.succeed(true), true],
  ["owed work", () => Effect.succeed(false), false],
  ["a failed check", () => Effect.fail("store unavailable"), false],
  ["a defective check", () => Effect.die("store crashed"), false],
  ["an interrupted check", () => Effect.interrupt, false],
  [
    "a thrown check",
    () => {
      throw new Error("store crashed before returning an effect");
    },
    false,
  ],
] as const)(
  "reports the same check id and the quiet result for %s",
  ([_scenario, checkQuiet, quiet]) =>
    Effect.gen(function* () {
      let nextCheck: () => Effect.Effect<boolean, string> = () => Effect.succeed(true);
      const { host, nextReply } = yield* startQuietResponder(() => nextCheck());
      host.emit({ type: "quiet-check", checkId: "previously-quiet" });
      expect(yield* nextReply).toEqual({
        type: "quiet-report",
        checkId: "previously-quiet",
        quiet: true,
      });
      nextCheck = checkQuiet;
      host.emit({ type: "quiet-check", checkId: " check-id " });
      expect(yield* nextReply).toEqual({ type: "quiet-report", checkId: " check-id ", quiet });
      expect(host.sent).toHaveLength(2);
    }),
);

it.effect.each(["check-1", "check-2"])(
  "answers a second request for %s with a fresh quiet result",
  (secondId) =>
    Effect.gen(function* () {
      let reads = 0;
      const { host, nextReply } = yield* startQuietResponder(() =>
        Effect.sync(() => ++reads === 1),
      );
      host.emit({ type: "quiet-check", checkId: "check-2" });
      expect(yield* nextReply).toEqual({ type: "quiet-report", checkId: "check-2", quiet: true });
      host.emit({ type: "quiet-check", checkId: secondId });
      expect(yield* nextReply).toEqual({ type: "quiet-report", checkId: secondId, quiet: false });
      expect(reads).toBe(2);
    }),
);

it.effect.each([
  null,
  {},
  { type: "quiet-check" },
  { type: "quiet-check", checkId: 0 },
  { type: "quiet-check", checkId: "" },
  { type: "quiet-check", checkId: " \t " },
  { type: "stop" },
] as const)("ignores unrelated or malformed IPC input %j", (message) =>
  Effect.gen(function* () {
    let reads = 0;
    const { host, nextReply } = yield* startQuietResponder(() => Effect.sync(() => ++reads === 1));
    host.emit(message);
    host.emit({ type: "quiet-check", checkId: "valid" });
    expect(yield* nextReply).toEqual({ type: "quiet-report", checkId: "valid", quiet: true });
    expect(reads).toBe(1);
    expect(host.sent).toHaveLength(1);
  }),
);

it.effect("only warns for a valid abort when no quiet check is pending", () =>
  Effect.gen(function* () {
    const warned = yield* Deferred.make<unknown>();
    const warnings: unknown[] = [];
    const logger = Logger.make(({ logLevel, message }) => {
      if (logLevel === "Warn") {
        warnings.push(message);
        Deferred.doneUnsafe(warned, Effect.succeed(message));
      }
    });
    const { host } = yield* startQuietResponder(() => Effect.succeed(true)).pipe(
      Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
    );
    const reason = "The server is not quiet.";
    host.emit({ type: "update-aborted", updateId: "malformed", reason: 0 });
    host.emit({ type: "update-aborted", updateId: "valid", reason });
    expect(JSON.stringify(yield* Deferred.await(warned))).toContain(reason);
    expect(warnings).toHaveLength(1);
    expect(host.sent).toEqual([]);
  }),
);

it.effect("warns once without replying to an abort while a quiet check is in flight", () =>
  Effect.gen(function* () {
    const checking = yield* Deferred.make<void>();
    const firstResult = yield* Deferred.make<boolean>();
    const warned = yield* Deferred.make<void>();
    const warnings: unknown[] = [];
    const logger = Logger.make(({ logLevel, message }) => {
      if (logLevel === "Warn") {
        warnings.push(message);
        Deferred.doneUnsafe(warned, Effect.void);
      }
    });
    let reads = 0;
    const { host, nextReply } = yield* startQuietResponder(() =>
      Effect.suspend(() =>
        ++reads === 1
          ? Deferred.succeed(checking, undefined).pipe(Effect.andThen(Deferred.await(firstResult)))
          : Effect.succeed(false),
      ),
    ).pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
    host.emit({ type: "quiet-check", checkId: "before-abort" });
    yield* Deferred.await(checking);
    const reason = "The fence expired while waiting for the backup.";
    host.emit({ type: "update-aborted", updateId: "update-1", reason });
    yield* Deferred.await(warned);
    expect(host.sent).toEqual([]);
    expect(reads).toBe(1);
    host.emit({ type: "quiet-check", checkId: "after-abort" });
    expect(yield* nextReply).toEqual({
      type: "quiet-report",
      checkId: "after-abort",
      quiet: false,
    });
    yield* Deferred.succeed(firstResult, true);
    expect(yield* nextReply).toEqual({
      type: "quiet-report",
      checkId: "before-abort",
      quiet: true,
    });
    expect(host.sent).toHaveLength(2);
    expect(reads).toBe(2);
    expect(warnings).toHaveLength(1);
    expect(JSON.stringify(warnings)).toContain(reason);
  }),
);

it.effect("continues answering when a quiet report cannot be sent", () =>
  Effect.gen(function* () {
    const attempted = yield* Deferred.make<ServiceLauncherChildMessage>();
    const { host, nextReply } = yield* startQuietResponder(() => Effect.succeed(true));
    const send = host.send;
    host.send = (message) => {
      host.send = send;
      Deferred.doneUnsafe(attempted, Effect.succeed(message));
      throw new Error("IPC write failed");
    };
    host.emit({ type: "quiet-check", checkId: "failed-send" });
    expect(yield* Deferred.await(attempted)).toEqual({
      type: "quiet-report",
      checkId: "failed-send",
      quiet: true,
    });
    host.emit({ type: "quiet-check", checkId: "next-send" });
    expect(yield* nextReply).toEqual({ type: "quiet-report", checkId: "next-send", quiet: true });
  }),
);

it.effect.each([
  ["missing launcher context", undefined, true],
  ["inherited launcher context without IPC", launcherContext, false],
  ["invalid launcher context", { ...launcherContext, protocol: 2 }, true],
  ["mismatched child version", { ...launcherContext, childVersion: "1.1.0" }, true],
] as const)("does not listen or reply with %s", ([_scenario, context, connected]) =>
  Effect.gen(function* () {
    const host = new FakeLauncherProcess(context, connected);
    const listen = host.on;
    let registrations = 0;
    host.on = (event, listener) => {
      registrations++;
      listen(event, listener);
    };
    let reads = 0;
    yield* respondToLauncher(host, () => Effect.sync(() => ++reads === 1));
    host.emit({ type: "quiet-check", checkId: "ignored" });
    expect(registrations).toBe(0);
    expect(reads).toBe(0);
    expect(host.sent).toEqual([]);
  }),
);

it.effect("removes the listener and cancels an in-flight quiet check on interruption", () =>
  Effect.gen(function* () {
    const checking = yield* Deferred.make<void>();
    const { host, fiber } = yield* startQuietResponder(() =>
      Deferred.succeed(checking, undefined).pipe(Effect.andThen(Effect.never)),
    );
    host.emit({ type: "quiet-check", checkId: "in-flight" });
    yield* Deferred.await(checking);
    yield* Fiber.interrupt(fiber);
    expect(host.listenerCount("message")).toBe(0);
    expect(host.sent).toEqual([]);
  }),
);

it.effect("stops listening when the launcher disconnects between quiet checks", () =>
  Effect.gen(function* () {
    const { host, fiber, nextReply } = yield* startQuietResponder(() => Effect.succeed(true));
    host.emit({ type: "quiet-check", checkId: "before-disconnect" });
    expect(yield* nextReply).toEqual({
      type: "quiet-report",
      checkId: "before-disconnect",
      quiet: true,
    });
    expect(host.listenerCount("disconnect")).toBe(1);
    host.disconnect();
    yield* Fiber.join(fiber);
    host.emit({ type: "quiet-check", checkId: "after-disconnect" });
    expect(host.listenerCount("message")).toBe(0);
    expect(host.listenerCount("disconnect")).toBe(0);
    expect(host.sent).toHaveLength(1);
  }),
);

it.effect("releases its listeners when IPC disconnects before they are registered", () =>
  Effect.gen(function* () {
    const host = new FakeLauncherProcess(launcherContext);
    const listening = yield* Deferred.make<void>();
    const on = host.on;
    host.on = (event, listener) => {
      if (event === "disconnect") host.disconnect();
      on(event, listener);
      if (event === "message") Deferred.doneUnsafe(listening, Effect.void);
    };
    let reads = 0;
    const responder = yield* respondToLauncher(host, () => Effect.sync(() => ++reads === 1)).pipe(
      Effect.timeout("1 second"),
      Effect.forkChild,
    );
    yield* Deferred.await(listening);
    yield* TestClock.adjust("1 second");
    yield* Fiber.join(responder);
    expect(host.listenerCount("message")).toBe(0);
    expect(host.listenerCount("disconnect")).toBe(0);
    host.emit({ type: "quiet-check", checkId: "disconnected" });
    expect(reads).toBe(0);
    expect(host.sent).toEqual([]);
  }),
);

it.effect("cancels a pending quiet check when the launcher disconnects", () =>
  Effect.gen(function* () {
    const checking = yield* Deferred.make<void>();
    const result = yield* Deferred.make<boolean>();
    const stopped = yield* Deferred.make<void>();
    const { host, fiber } = yield* startQuietResponder(() =>
      Deferred.succeed(checking, undefined).pipe(
        Effect.andThen(Deferred.await(result)),
        Effect.onInterrupt(() => Deferred.succeed(stopped, undefined)),
      ),
    );
    host.emit({ type: "quiet-check", checkId: "in-flight" });
    yield* Deferred.await(checking);
    expect(host.listenerCount("disconnect")).toBe(1);
    host.disconnect();
    yield* Fiber.join(fiber);
    expect(yield* Deferred.isDone(stopped)).toBe(true);
    yield* Deferred.succeed(result, true);
    expect(host.sent).toEqual([]);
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
        const baseDir = path.join(root, ".t3");
        const exe = (version: string) => path.join(baseDir, "runtime/versions", version, "t3");
        const installed = path.join(root, "custom/bin/t3");
        const onPath = path.join(root, "bin/t3");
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

  // regression: #45698 an update from the app left the Windows t3.cmd shim on the old runtime
  it.effect("moves the Windows t3.cmd shim the installer wrote to the new runtime", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-" });
      const baseDir = path.join(root, ".t3");
      const exe = (version: string) => path.join(baseDir, "runtime/versions", version, "t3.exe");
      const shim = path.join(root, ".local/bin/t3.cmd");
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
      const baseDir = path.join(root, ".t3");
      const exe = (version: string) => path.join(baseDir, "runtime/versions", version, "t3");
      const installed = path.join(root, ".local/bin/t3");
      const onPath = path.join(root, "bin/t3");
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
      const baseDir = path.join(root, ".t3");
      const installed = path.join(root, ".local/bin/t3");
      const onPath = path.join(root, "bin/t3");
      const foreign = path.join(root, "other-home/runtime/versions/1.0.0/t3");
      const target = path.join(baseDir, "runtime/versions/2.0.0/t3");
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
      const baseDir = path.join(root, ".t3");
      const exe = (version: string) => path.join(baseDir, "runtime/versions", version, "t3");
      const cwd = path.join(root, "work");
      const inCwd = path.join(cwd, "t3");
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

  it.effect("passes over a working-directory t3 the shell cannot run", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-" });
      const baseDir = path.join(root, ".t3");
      const exe = (version: string) => path.join(baseDir, "runtime/versions", version, "t3");
      const cwd = path.join(root, "work");
      const onPath = path.join(root, "bin/t3");
      for (const file of [exe("1.0.0"), exe("2.0.0")]) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "", { mode: 0o755 });
      }
      // A directory named t3 in the working directory, which the shell skips.
      yield* fs.makeDirectory(path.join(cwd, "t3"), { recursive: true });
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
