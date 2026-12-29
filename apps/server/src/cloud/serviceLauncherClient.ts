import type { ServerSelfUpdateOutcome } from "@t3tools/contracts/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import packageJson from "../../package.json" with { type: "json" };
import * as DatabaseMigrationProgress from "../persistence/DatabaseMigrationProgress.ts";
import { boundServiceLog, SERVICE_LOG_CHECK_INTERVAL_MS } from "../serviceLauncher.ts";
import { bootServiceUnitPath } from "./bootService.ts";
import {
  generatedWindowsShimTarget,
  isVersionExecutable,
  launcherOwnsVersionsDir,
  pinnedRuntimePaths,
  pinnedRuntimeVersionsDir,
  readPosixLauncherTarget,
  writePosixLauncher,
} from "./pinnedRuntime.ts";
import {
  decodeServiceLauncherContext,
  decodeServiceLauncherParentMessage,
  SERVICE_LAUNCHER_CONTEXT_ENV,
  SERVICE_UNIT_ENV,
  serviceUnitLogPathOf,
  type ServiceLauncherChildMessage,
  type ServiceLauncherParentMessage,
  type SupportedLauncherProtocol,
} from "./serviceProtocol.ts";
import { RESTORE_OOMD_WATCH_SCRIPT } from "./userManagerOom.ts";

export class ServiceLauncherClientError extends Schema.TaggedError<ServiceLauncherClientError>()(
  "ServiceLauncherClientError",
  {
    operation: Schema.Literals([
      "decode-context",
      "version-mismatch",
      "unmanaged",
      "send",
      "disconnect",
      "timeout",
    ]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.operation) {
      case "decode-context":
        return "The service launcher supplied invalid startup context.";
      case "version-mismatch":
        return "The service launcher started a different t3 version.";
      case "unmanaged":
        return "This server is not managed by the launcher.";
      case "send":
        return "Could not send a request to the service launcher.";
      case "disconnect":
        return "The service launcher disconnected before acknowledging the request.";
      case "timeout":
        return "The service launcher did not respond within 30 seconds.";
    }
  }
}

export class ServiceLauncherRejectedError extends Schema.TaggedError<ServiceLauncherRejectedError>()(
  "ServiceLauncherRejectedError",
  {
    targetVersion: Schema.String,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

interface ServiceLauncherProcess {
  readonly connected: boolean;
  readonly send: (
    message: ServiceLauncherChildMessage,
    callback?: (error: Error | null) => void,
  ) => boolean;
  readonly on: (
    event: "message" | "disconnect",
    listener: (...args: ReadonlyArray<unknown>) => void,
  ) => void;
  readonly off: (
    event: "message" | "disconnect",
    listener: (...args: ReadonlyArray<unknown>) => void,
  ) => void;
}

export const ServiceLauncherHostProcess = Context.Reference<ServiceLauncherProcess>(
  "t3/cloud/serviceLauncherHostProcess",
  {
    defaultValue: () => ({
      connected: process.connected && process.send !== undefined,
      send: (message, callback) => {
        if (process.send === undefined) return false;
        return callback === undefined ? process.send(message) : process.send(message, callback);
      },
      on: (event, listener) => {
        process.on(event, listener);
      },
      off: (event, listener) => {
        process.off(event, listener);
      },
    }),
  },
);

export class ServiceLauncherClient extends Context.Service<
  ServiceLauncherClient,
  {
    readonly managed: boolean;
    /** The supervising launcher's protocol. A remote update never replaces the launcher,
        so it can be older than this runtime's own. */
    readonly protocol: SupportedLauncherProtocol | undefined;
    readonly requestUpdate: (input: {
      readonly targetVersion: string;
      readonly dbPath: string;
    }) => Effect.Effect<string, ServiceLauncherClientError | ServiceLauncherRejectedError>;
    /** Settles once the launcher is gone, after which it can neither stop nor update this server. */
    readonly disconnected: Effect.Effect<void>;
    /** Owned `t3` launchers move to the new runtime only when this start commits the trial. */
    readonly prepareTrial: (input: {
      readonly baseDir: string;
    }) => Effect.Effect<ServerSelfUpdateOutcome | undefined, ServiceLauncherClientError>;
  }
>()("t3/cloud/serviceLauncherClient") {}

const resolveStartup = Effect.fn("cloud.service_launcher_client.resolve_startup")(
  function* (options?: { readonly currentVersion?: string }) {
    const host = yield* ServiceLauncherHostProcess;
    const environment = yield* HostProcess.Environment;
    const currentVersion = options?.currentVersion ?? packageJson.version;
    // IPC channels are not inherited; without one, launcher context belongs to an ancestor.
    const rawContext = host.connected ? environment[SERVICE_LAUNCHER_CONTEXT_ENV] : undefined;
    const context = rawContext === undefined ? undefined : decodeServiceLauncherContext(rawContext);

    if (rawContext !== undefined && context === undefined) {
      return yield* new ServiceLauncherClientError({ operation: "decode-context" });
    }
    if (context !== undefined && context.childVersion !== currentVersion) {
      return yield* new ServiceLauncherClientError({ operation: "version-mismatch" });
    }

    const managed = context !== undefined;

    return { host, context, managed };
  },
);

export const resolveServiceLauncherMode = Effect.fn("cloud.service_launcher_client.resolve_mode")(
  function* () {
    const { managed } = yield* resolveStartup();
    return { managed };
  },
);

const repointWindowsShims = Effect.fn("cloud.service_launcher_client.repoint_windows_shims")(
  function* (input: { readonly baseDir: string; readonly targetVersion: string }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const environment = yield* HostProcess.Environment;
    const versionsDir = pinnedRuntimeVersionsDir(path, input.baseDir);
    const realVersionsDir = yield* fs
      .realPath(versionsDir)
      .pipe(Effect.orElseSucceed(() => versionsDir));
    const target = pinnedRuntimePaths(path, input.baseDir, input.targetVersion, "win32");
    const installBinDir =
      environment["T3CODE_INSTALL_BIN_DIR"] ||
      (environment["USERPROFILE"]
        ? path.join(environment["USERPROFILE"], ".local", "bin")
        : undefined);
    // The service does not see the installer's bin dir or PATH; the installer records its shim.
    const recorded = yield* fs
      .readFileString(path.join(path.dirname(versionsDir), "launchers"))
      .pipe(Effect.orElseSucceed(() => ""));
    const candidates = new Set(
      [
        ...(installBinDir === undefined ? [] : [path.join(installBinDir, "t3.cmd")]),
        ...(environment["PATH"] ?? environment["Path"] ?? "")
          .split(";")
          .filter((directory) => directory.trim().length > 0)
          .map((directory) => path.join(directory, "t3.cmd")),
        ...recorded.split(/\r?\n/).filter((shim) => path.basename(shim).toLowerCase() === "t3.cmd"),
      ]
        .filter((shim) => path.isAbsolute(shim))
        .map((shim) => path.resolve(shim)),
    );
    for (const shim of candidates) {
      yield* Effect.gen(function* () {
        const contents = yield* fs.readFileString(shim).pipe(Effect.option);
        if (Option.isNone(contents)) return;
        const current = generatedWindowsShimTarget(contents.value);
        if (current === undefined) return;
        // The installer may have reached the same T3 home through a junction.
        if (
          !isVersionExecutable(path, versionsDir, current) &&
          !isVersionExecutable(
            path,
            realVersionsDir,
            yield* fs.realPath(current).pipe(Effect.orElseSucceed(() => current)),
          )
        )
          return;
        yield* fs.writeFileString(shim, `@echo off\r\n"${target.entryPath}" %*`);
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.interrupt
            : Effect.logWarning("Could not move the t3 command to the updated version", {
                launchedAs: shim,
                cause,
              }),
        ),
      );
    }
  },
);

export const repointLaunchers = Effect.fn("cloud.service_launcher_client.repoint_launchers")(
  function* (input: { readonly baseDir: string; readonly targetVersion: string }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const environment = yield* HostProcess.Environment;
    const platform = yield* HostProcess.Platform;
    if (platform === "win32") return yield* repointWindowsShims(input);
    if (platform !== "linux" && platform !== "darwin") return;
    const installBinDir =
      environment["T3CODE_INSTALL_BIN_DIR"] ||
      (environment["HOME"] ? path.join(environment["HOME"], ".local", "bin") : undefined);
    const candidates = new Set<string>();
    if (installBinDir !== undefined) candidates.add(path.join(installBinDir, "t3"));
    const searchPath = environment["PATH"] ?? "";
    const cwd = yield* HostProcess.WorkingDirectory;
    for (const directory of searchPath.split(":")) {
      // Like the shell, an empty entry of a nonempty PATH is the working directory.
      if (directory.length === 0 && searchPath.length === 0) continue;
      const candidate = path.join(directory || cwd, "t3");
      if (directory.length === 0) {
        // The shell passes over a working-directory entry it cannot run and keeps searching.
        const info = yield* fs.stat(candidate).pipe(Effect.option);
        if (Option.isNone(info) || info.value.type !== "File" || (info.value.mode & 0o111) === 0) {
          continue;
        }
        candidates.add(candidate);
        break;
      }
      if (
        yield* fs.exists(candidate).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not check the t3 command on PATH", {
              launchedAs: candidate,
              cause,
            }).pipe(Effect.as(false)),
          ),
        )
      ) {
        candidates.add(candidate);
        break;
      }
    }
    const versionsDir = pinnedRuntimeVersionsDir(path, input.baseDir);
    const realVersionsDir = yield* fs
      .realPath(versionsDir)
      .pipe(Effect.orElseSucceed(() => versionsDir));
    // The service does not see the installer's bin dir or PATH; the installer records its launcher.
    const recorded = yield* fs
      .readFileString(path.join(path.dirname(versionsDir), "launchers"))
      .pipe(Effect.orElseSucceed(() => ""));
    for (const launcher of recorded.split(/\r?\n/)) {
      if (path.isAbsolute(launcher) && path.basename(launcher) === "t3") {
        candidates.add(path.resolve(launcher));
      }
    }
    const target = pinnedRuntimePaths(path, input.baseDir, input.targetVersion, platform);
    for (const launchedAs of candidates) {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const linkTarget = yield* fs.readLink(launchedAs).pipe(
            Effect.asSome,
            Effect.catchIf(
              (error) =>
                error.reason._tag === "NotFound" ||
                (error.reason.cause as NodeJS.ErrnoException | undefined)?.code === "EINVAL",
              () => Effect.succeedNone,
            ),
          );
          // A legacy symlink, or the script install.sh and `t3 update` write.
          const current = Option.isSome(linkTarget)
            ? path.resolve(path.dirname(launchedAs), linkTarget.value)
            : yield* readPosixLauncherTarget(launchedAs);
          if (current === undefined) return;
          // The installer may have reached the same T3 home through a symlink.
          if (
            !launcherOwnsVersionsDir(path, versionsDir, current) &&
            !launcherOwnsVersionsDir(
              path,
              realVersionsDir,
              yield* fs.realPath(current).pipe(Effect.orElseSucceed(() => current)),
            )
          )
            return;
          yield* writePosixLauncher({
            launcher: launchedAs,
            executable: target.entryPath,
            exclusive: false,
          });
        }),
      ).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.interrupt
            : Effect.logWarning("Could not move the t3 command to the updated version", {
                launchedAs,
                cause,
              }),
        ),
      );
    }
  },
);

/** Completes when the launcher asks this server to stop, which Windows cannot signal. */
export const awaitServiceLauncherStop = Effect.fn("cloud.service_launcher_client.await_stop")(
  function* (options?: { readonly currentVersion?: string }) {
    const startup = yield* resolveStartup(options).pipe(Effect.option);
    if (Option.isNone(startup) || !startup.value.managed) return yield* Effect.never;
    const { host } = startup.value;
    return yield* Effect.callback<void>((resume) => {
      const onMessage = (...args: ReadonlyArray<unknown>) => {
        if (decodeServiceLauncherParentMessage(args[0])?.type === "stop") resume(Effect.void);
      };
      host.on("message", onMessage);
      return Effect.sync(() => host.off("message", onMessage));
    });
  },
);

/**
 * A protocol-3 launcher predates the launcher's 10 MiB log cap, and a remote update never
 * replaces it, so the server caps the log that launchd or systemd appends to. Caps it once,
 * then every 10 minutes for the rest of the scope.
 */
export const capLegacyLauncherLog = Effect.fn(
  "cloud.service_launcher_client.cap_legacy_launcher_log",
)(function* () {
  // Only a server the service manager started; tests and manual launches leave the unit alone.
  const unitName = (yield* HostProcess.Environment)[SERVICE_UNIT_ENV]?.trim();
  if (!unitName) return;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const defaultUnitPath = yield* bootServiceUnitPath();
  if (defaultUnitPath === undefined) return;
  const unitPath = path.join(path.dirname(defaultUnitPath), path.basename(unitName));
  const contents = yield* fs.readFileString(unitPath).pipe(Effect.option);
  // A Windows task passes its log to the launcher as a flag, so it has no path here.
  const logPath = Option.isSome(contents) ? serviceUnitLogPathOf(contents.value) : undefined;
  if (logPath === undefined) return;
  const cap = Effect.promise(() => boundServiceLog(logPath));
  yield* cap;
  yield* cap.pipe(
    Effect.delay(Duration.millis(SERVICE_LOG_CHECK_INTERVAL_MS)),
    Effect.forever,
    Effect.forkScoped,
  );
});

export const make = Effect.fn("cloud.service_launcher_client.make")(function* (options?: {
  readonly currentVersion?: string;
}) {
  const { host, context, managed } = yield* resolveStartup(options);
  // prepareTrial runs later, outside whatever context built the client.
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const environment = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  if (context?.protocol === 3) yield* Effect.forkScoped(capLegacyLauncherLog());
  // The launcher that commits a remote update is the old one; its reload after commit
  // keeps oomd's watch only if the policy is mirrored before it.
  const keepOomdWatch =
    platform === "linux"
      ? spawner
          .exitCode(
            ChildProcess.make("/bin/sh", ["-c", RESTORE_OOMD_WATCH_SCRIPT], {
              env: environment,
              stdin: "ignore",
              stdout: "ignore",
              stderr: "ignore",
            }),
          )
          .pipe(Effect.timeout("30 seconds"), Effect.ignore)
      : Effect.void;

  const exchange = (
    message: ServiceLauncherChildMessage,
    accept: (reply: ServiceLauncherParentMessage) => boolean,
  ) =>
    Effect.callback<ServiceLauncherParentMessage, ServiceLauncherClientError>((resume) => {
      if (!managed) {
        resume(Effect.fail(new ServiceLauncherClientError({ operation: "unmanaged" })));
        return;
      }

      let settled = false;
      const cleanup = () => {
        host.off("message", onMessage);
        host.off("disconnect", onDisconnect);
      };
      const settle = (
        effect: Effect.Effect<ServiceLauncherParentMessage, ServiceLauncherClientError>,
      ) => {
        if (settled) return;
        settled = true;
        cleanup();
        resume(effect);
      };
      const onMessage = (...args: ReadonlyArray<unknown>) => {
        const reply = decodeServiceLauncherParentMessage(args[0]);
        if (reply !== undefined && accept(reply)) settle(Effect.succeed(reply));
      };
      const onDisconnect = () =>
        settle(Effect.fail(new ServiceLauncherClientError({ operation: "disconnect" })));

      host.on("message", onMessage);
      host.on("disconnect", onDisconnect);
      try {
        host.send(message, (error) => {
          if (error !== null) {
            settle(
              Effect.fail(new ServiceLauncherClientError({ operation: "send", cause: error })),
            );
          }
        });
      } catch (cause) {
        settle(Effect.fail(new ServiceLauncherClientError({ operation: "send", cause })));
      }

      return Effect.sync(cleanup);
    }).pipe(
      Effect.timeoutOrElse({
        duration: "30 seconds",
        orElse: () => Effect.fail(new ServiceLauncherClientError({ operation: "timeout" })),
      }),
    );

  // Listens from the start: the event comes once, also right after the launcher accepts an update.
  const disconnected = yield* Deferred.make<void>();
  const onDisconnected = () => Deferred.doneUnsafe(disconnected, Effect.void);
  host.on("disconnect", onDisconnected);
  yield* Effect.addFinalizer(() => Effect.sync(() => host.off("disconnect", onDisconnected)));

  const requestUpdate = (input: { readonly targetVersion: string; readonly dbPath: string }) =>
    exchange(
      { type: "request-update", ...input },
      (reply) => reply.type === "update-accepted" || reply.type === "update-rejected",
    ).pipe(
      Effect.flatMap((reply) =>
        reply.type === "update-accepted"
          ? Effect.succeed(reply.updateId)
          : reply.type === "update-rejected"
            ? Effect.fail(
                new ServiceLauncherRejectedError({
                  targetVersion: input.targetVersion,
                  reason: reply.reason,
                }),
              )
            : Effect.die("service launcher returned an impossible update response"),
      ),
    );

  const pending = context?.update?.status === "pending" ? context.update : undefined;
  const outcome =
    context?.update === undefined || context.update.status === "pending"
      ? undefined
      : context.update;
  const prepareTrial = (input: { readonly baseDir: string }) =>
    pending !== undefined
      ? Effect.andThen(
          keepOomdWatch,
          exchange(
            { type: "prepared", updateId: pending.id },
            (reply) => reply.type === "committed" && reply.updateId === pending.id,
          ).pipe(
            Effect.flatMap((reply) =>
              reply.type !== "committed"
                ? Effect.die("service launcher returned an impossible prepared response")
                : repointLaunchers({
                    baseDir: input.baseDir,
                    targetVersion: pending.targetVersion,
                  }).pipe(
                    Effect.provideService(FileSystem.FileSystem, fs),
                    Effect.provideService(Path.Path, path),
                    Effect.provideService(HostProcess.Environment, environment),
                    Effect.provideService(HostProcess.Platform, platform),
                    Effect.as({
                      id: pending.id,
                      fromVersion: pending.fromVersion,
                      targetVersion: pending.targetVersion,
                      status: "committed" as const,
                    }),
                  ),
            ),
          ),
        )
      : Effect.succeed(outcome);

  return ServiceLauncherClient.of({
    managed,
    protocol: context?.protocol,
    requestUpdate,
    disconnected: Deferred.await(disconnected),
    prepareTrial,
  });
});

// Well inside the launcher's prepared deadline.
const MIGRATING_REPORT_INTERVAL = "1 minute";

/**
 * The launcher restarts its prepared deadline on each report, so a long migration is not rolled
 * back. Built before persistence, unlike the client, so it runs while migrations do.
 */
export const layerReportTrialMigrations = Layer.effectDiscard(
  Effect.gen(function* () {
    const { host, context } = yield* resolveStartup();
    const pending = context?.update?.status === "pending" ? context.update : undefined;
    if (pending === undefined) return;
    const migration = yield* DatabaseMigrationProgress.DatabaseMigrationProgress;
    yield* Ref.get(migration.current).pipe(
      Effect.flatMap((step) =>
        step === null
          ? Effect.void
          : // A closed channel reaches the callback instead of throwing.
            Effect.sync(() => host.send({ type: "migrating", updateId: pending.id }, () => {})),
      ),
      Effect.repeat(Schedule.spaced(MIGRATING_REPORT_INTERVAL)),
      Effect.forkScoped,
    );
  }).pipe(Effect.ignore),
);

export const layer = Layer.effect(ServiceLauncherClient, make());
