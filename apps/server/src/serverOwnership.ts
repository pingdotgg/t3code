// oxlint-disable effecttsgo/node-builtin-import -- The ownership lock is a native SQLite handle held for the server's lifetime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { SERVER_EXIT_CODE_STATE_DIR_OWNED } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";

import {
  BOOT_SERVICE_LAUNCHD_LABEL,
  BOOT_SERVICE_PLIST_FILE,
  BOOT_SERVICE_UNIT_FILE,
  bootServiceBaseDirOf,
} from "./cloud/bootService.ts";
import { ServiceLauncherHostProcess } from "./cloud/serviceLauncherClient.ts";
import {
  SERVICE_LAUNCHER_CONTEXT_ENV,
  SERVICE_RESTART_PENDING_FILE,
  SERVICE_STATE_FILE,
  compareExactServiceVersions,
  serviceStateActiveVersion,
  serviceStateHasPendingUpdate,
} from "./cloud/serviceProtocol.ts";
import {
  legacyOwnerStartedBeforeRecord,
  legacyOwnerStartTimeCommand,
} from "./legacyServerOwner.ts";
import * as ProcessRunner from "./processRunner.ts";
import {
  clearPersistedServerRuntimeState,
  isProcessAlive,
  isRecordedOnOtherMachine,
  persistServerRuntimeState,
  readPersistedServerRuntimeState,
  type PersistedServerRuntimeState,
} from "./serverRuntimeState.ts";

export class ServerAlreadyRunningError extends Schema.TaggedError<ServerAlreadyRunningError>()(
  "ServerAlreadyRunningError",
  // Set when the owner runs on another machine that shares this home folder.
  { stateDir: Schema.String, ownerHostname: Schema.optional(Schema.String) },
) {
  // Distinct exit codes let supervisors stop restarting an already-owned server.
  override readonly [Runtime.errorExitCode] = SERVER_EXIT_CODE_STATE_DIR_OWNED;

  override get message(): string {
    if (this.ownerHostname !== undefined) {
      return `A T3 Code server on ${this.ownerHostname} already owns ${this.stateDir}. To use that server, pair with it on ${this.ownerHostname}. To run a server on this machine, use a separate T3 home. No server was stopped. server-owner.sqlite is the ownership lock; do not delete it while a server is running.`;
    }
    return `A T3 Code server already owns ${this.stateDir}. Stop that server, or use a separate T3 home and pair with it, then retry. No server was stopped. server-owner.sqlite is the ownership lock; do not delete it while a server is running.`;
  }
}

export class OlderBootServiceError extends Schema.TaggedError<OlderBootServiceError>()(
  "OlderBootServiceError",
  { baseDir: Schema.String },
) {
  override readonly [Runtime.errorExitCode] = SERVER_EXIT_CODE_STATE_DIR_OWNED;

  override get message(): string {
    return `A T3 Code background service set up for ${this.baseDir} may still run a release without the ownership lock. On that machine, try \`t3 update\` and let it restart (or run \`t3 service restart\` if the update is already installed). If the older launcher cannot update, run \`t3 service uninstall\`, then reinstall with \`t3 service install\` from a current CLI. You can also leave the service uninstalled. Pass \`--base-dir ${this.baseDir}\` to each command, and use \`npx t3@latest\` if \`t3\` is not installed or is outdated. Then retry. No server was stopped.`;
  }
}

export class BootServiceUpdatingError extends Schema.TaggedError<BootServiceUpdatingError>()(
  "BootServiceUpdatingError",
  { baseDir: Schema.String },
) {
  override readonly [Runtime.errorExitCode] = SERVER_EXIT_CODE_STATE_DIR_OWNED;

  override get message(): string {
    return `The T3 Code background service for ${this.baseDir} is updating. Wait for the update to finish or roll back, then retry.`;
  }
}

export class ServerOwnershipError extends Schema.TaggedError<ServerOwnershipError>()(
  "ServerOwnershipError",
  { stateDir: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not acquire server ownership of ${this.stateDir}.`;
  }
}

const isSqliteBusy = (cause: unknown) =>
  cause instanceof Error &&
  (("errcode" in cause && cause.errcode === 5) ||
    ("code" in cause && cause.code === "SQLITE_BUSY"));

// Pre-lock servers publish only runtime state; require start-time proof of PID reuse before treating it as stale.
const legacyOwnerIsLive = Effect.fn("legacyOwnerIsLive")(function* (
  state: PersistedServerRuntimeState,
) {
  if (!isProcessAlive(state.pid)) return false;
  const recordedAt = Date.parse(state.startedAt);
  if (!Number.isFinite(recordedAt)) return true;
  const platform = yield* HostProcess.Platform;
  const runner = yield* ProcessRunner.ProcessRunner;
  const result = yield* runner
    .run({
      ...legacyOwnerStartTimeCommand(state.pid, platform, yield* HostProcess.Environment),
      timeout: Duration.seconds(2),
      maxOutputBytes: 16_384,
    })
    .pipe(Effect.option);
  return legacyOwnerStartedBeforeRecord(
    Option.isSome(result) && result.value.code === 0 ? result.value.stdout : undefined,
    recordedAt,
    platform,
  );
});

// Unreadable configuration or an unavailable manager allows startup.
const bootServiceForStateDir = Effect.fn("bootServiceForStateDir")(
  function* (stateDir: string) {
    const env = yield* HostProcess.Environment;
    if (
      (yield* ServiceLauncherHostProcess).connected &&
      env[SERVICE_LAUNCHER_CONTEXT_ENV] !== undefined
    ) {
      return undefined;
    }
    const platform = yield* HostProcess.Platform;
    const uid = yield* HostProcess.UserId;
    if (platform !== "linux" && (platform !== "darwin" || uid === undefined)) return undefined;

    const homeDir = yield* HostProcess.HomeDirectory;
    const fs = yield* FileSystem.FileSystem;
    const runner = yield* ProcessRunner.ProcessRunner;
    const unitPath =
      platform === "darwin"
        ? NodePath.join(homeDir, "Library", "LaunchAgents", BOOT_SERVICE_PLIST_FILE)
        : NodePath.join(homeDir, ".config", "systemd", "user", BOOT_SERVICE_UNIT_FILE);
    const baseDir = bootServiceBaseDirOf(yield* fs.readFileString(unitPath));
    if (baseDir === undefined) return undefined;
    const serviceDir = NodePath.join(baseDir, "userdata");
    if (
      serviceDir !== stateDir &&
      (yield* fs.realPath(serviceDir)) !== (yield* fs.realPath(stateDir))
    ) {
      return undefined;
    }
    if (!(yield* fs.exists(NodePath.join(baseDir, "runtime", SERVICE_STATE_FILE)))) {
      return undefined;
    }
    // An SSH session without a login shell may not have the user bus in its environment.
    const userManagerEnv =
      platform === "linux" &&
      !env.XDG_RUNTIME_DIR &&
      uid !== undefined &&
      !(uid === 0 && env.SUDO_USER)
        ? { XDG_RUNTIME_DIR: `/run/user/${uid}` }
        : undefined;
    const run = (command: string, args: ReadonlyArray<string>) =>
      runner.run({
        command,
        args,
        env: userManagerEnv,
        timeout: Duration.seconds(5),
        maxOutputBytes: 65_536,
      });
    let loaded: boolean;
    if (platform === "darwin") {
      loaded =
        (yield* run("launchctl", ["print", `gui/${uid}/${BOOT_SERVICE_LAUNCHD_LABEL}`])).code === 0;
      if (!loaded) {
        const disabled = yield* run("launchctl", ["print-disabled", `gui/${uid}`]);
        // Older macOS versions print `true` instead of `disabled`.
        if (
          disabled.code !== 0 ||
          disabled.stdout.includes(`"${BOOT_SERVICE_LAUNCHD_LABEL}" => disabled`) ||
          disabled.stdout.includes(`"${BOOT_SERVICE_LAUNCHD_LABEL}" => true`)
        )
          return undefined;
      }
    } else {
      const active = yield* run("systemctl", ["--user", "is-active", BOOT_SERVICE_UNIT_FILE]);
      // A restarting unit is activating. A stopping launcher can still be finishing its backup.
      loaded =
        active.code === 0 ||
        (active.code === 3 && ["activating", "deactivating"].includes(active.stdout.trim()));
      if (!loaded) {
        const enabled = yield* run("systemctl", ["--user", "is-enabled", BOOT_SERVICE_UNIT_FILE]);
        if (enabled.code !== 0 || enabled.stdout.trim() !== "enabled") return undefined;
      }
    }
    return { baseDir, loaded };
  },
  Effect.orElseSucceed(() => undefined),
);

const checkBootService = Effect.fn("checkBootService")(
  function* (service: { readonly baseDir: string; readonly loaded: boolean } | undefined) {
    if (service === undefined) return;
    const { baseDir, loaded } = service;
    const fs = yield* FileSystem.FileSystem;
    const runtimeDir = NodePath.join(baseDir, "runtime");
    const state = yield* fs.readFileString(NodePath.join(runtimeDir, SERVICE_STATE_FILE));
    const version = serviceStateActiveVersion(state);
    if (version === undefined) return;
    // Even a protocol-4 launcher can crash before discarding its backup after exit 78.
    // A failed retry would restore that backup over writes made between children.
    if (loaded && serviceStateHasPendingUpdate(state)) {
      return yield* new BootServiceUpdatingError({ baseDir });
    }
    // A deferred update names the staged runtime, so the loaded service may still predate
    // the ownership lock. Only stable 0.1.0 and later are known to support it.
    if (
      compareExactServiceVersions(version, "0.1.0") < 0 ||
      (loaded && (yield* fs.exists(NodePath.join(runtimeDir, SERVICE_RESTART_PENDING_FILE))))
    ) {
      return yield* new OlderBootServiceError({ baseDir });
    }
  },
  Effect.catchTags({ PlatformError: () => Effect.void }),
);

const ownershipLockPath = (stateDir: string) => NodePath.join(stateDir, "server-owner.sqlite");

/**
 * The lock is an exclusive transaction on `server-owner.sqlite`, which never
 * holds data and must never be unlinked: the OS releases it when the process
 * exits, even on SIGKILL, so a crashed owner never blocks the next start.
 */
const openOwnershipLock = (stateDir: string) =>
  Effect.try({
    try: () => {
      const lockPath = ownershipLockPath(stateDir);
      NodeFS.mkdirSync(stateDir, { recursive: true });
      let before = NodeFS.statSync(lockPath, { bigint: true, throwIfNoEntry: false });
      if (before === undefined) {
        NodeFS.closeSync(NodeFS.openSync(lockPath, "a", 0o644));
        before = NodeFS.statSync(lockPath, { bigint: true });
      }
      const db = new NodeSqlite.DatabaseSync(lockPath);
      try {
        // An idle service launcher probes this lock for a moment; wait out that probe.
        db.exec("PRAGMA busy_timeout = 250; BEGIN EXCLUSIVE;");
        const identity = NodeFS.statSync(lockPath, { bigint: true });
        return {
          db,
          identity,
          replacedDuringAcquire: before.dev !== identity.dev || before.ino !== identity.ino,
        };
      } catch (cause) {
        db.close();
        throw cause;
      }
    },
    catch: (cause) =>
      isSqliteBusy(cause)
        ? new ServerAlreadyRunningError({ stateDir })
        : new ServerOwnershipError({ stateDir, cause }),
  });

/** Whether a running server holds the ownership lock. Read-only, so it never creates the lock file. */
export const isServerOwnershipHeld = (statePath: string): boolean => {
  let db: NodeSqlite.DatabaseSync | undefined;
  try {
    db = new NodeSqlite.DatabaseSync(ownershipLockPath(NodePath.dirname(statePath)), {
      readOnly: true,
      timeout: 0,
    });
    db.prepare("SELECT 1 FROM sqlite_schema").get();
    return false;
  } catch (cause) {
    return isSqliteBusy(cause);
  } finally {
    db?.close();
  }
};

/**
 * The other machine whose live server owns this state directory, if one does. Its record alone
 * proves nothing: a machine that lost power leaves it behind, so the lock must be held too.
 */
export const otherMachineOwner = Effect.fn("otherMachineOwner")(function* (statePath: string) {
  const state = yield* readPersistedServerRuntimeState(statePath);
  return Option.isSome(state) &&
    (yield* isRecordedOnOtherMachine(state.value)) &&
    isServerOwnershipHeld(statePath)
    ? state.value.hostname
    : undefined;
});

/** As `otherMachineOwner`, for the server a boot service runs on `baseDir`. */
export const otherMachineOwnerOfBaseDir = (baseDir: string) =>
  otherMachineOwner(NodePath.join(baseDir, "userdata", "server-runtime.json"));

const lockStateDir = (statePath: string) =>
  openOwnershipLock(NodePath.dirname(statePath)).pipe(
    Effect.catchTags({
      ServerAlreadyRunningError: (error) =>
        otherMachineOwner(statePath).pipe(
          Effect.flatMap((ownerHostname) =>
            Effect.fail(
              ownerHostname === undefined
                ? error
                : new ServerAlreadyRunningError({ stateDir: error.stateDir, ownerHostname }),
            ),
          ),
        ),
    }),
  );

/** Whether a server other than the one on `stateDir` runs on `baseDir`; mirrors the state directories `deriveServerPaths` picks. */
export const isOtherServerOnBaseDir = (baseDir: string, stateDir: string): boolean =>
  ["userdata", "dev"].some((name) => {
    const candidate = NodePath.resolve(baseDir, name);
    return (
      candidate !== NodePath.resolve(stateDir) &&
      isServerOwnershipHeld(NodePath.join(candidate, "server-runtime.json"))
    );
  });

/** Hold only the ownership lock until the scope closes, without claiming the runtime state. */
export const holdServerOwnershipLock = Effect.fn("holdServerOwnershipLock")(function* (
  statePath: string,
) {
  yield* Effect.acquireRelease(lockStateDir(statePath), ({ db }) => Effect.sync(() => db.close()));
});

/** Hold an exclusive lock on the state directory until the scope closes. */
export const acquireServerOwnership = Effect.fn("acquireServerOwnership")(function* (
  statePath: string,
) {
  const stateDir = NodePath.dirname(statePath);
  const random = yield* SecureRandom.SecureRandom;
  const ownerId = yield* random
    .uuidV4()
    .pipe(Effect.mapError((cause) => new ServerOwnershipError({ stateDir, cause })));
  const lockPath = ownershipLockPath(stateDir);
  // A slow service-manager probe under the lock can make the launcher's own trial exit 78.
  const service = yield* bootServiceForStateDir(stateDir);
  yield* checkBootService(service);
  const lock = yield* Effect.acquireRelease(lockStateDir(statePath), ({ db }) =>
    readPersistedServerRuntimeState(statePath).pipe(
      Effect.flatMap((state) =>
        Option.isSome(state) && state.value.ownerId === ownerId
          ? clearPersistedServerRuntimeState(statePath)
          : Effect.void,
      ),
      Effect.ignore({ log: true }),
      Effect.ensuring(Effect.sync(() => db.close())),
    ),
  );

  const previous = yield* readPersistedServerRuntimeState(statePath).pipe(
    Effect.orElseSucceed(() => Option.none<PersistedServerRuntimeState>()),
  );
  if (
    Option.isSome(previous) &&
    previous.value.ownerId === undefined &&
    (yield* legacyOwnerIsLive(previous.value))
  ) {
    return yield* new ServerAlreadyRunningError({ stateDir });
  }
  // Holding the lock proves another machine's record stale. Left until publish, it would make
  // this machine's commands name that machine as the owner while this server starts.
  if (Option.isSome(previous) && (yield* isRecordedOnOtherMachine(previous.value))) {
    yield* clearPersistedServerRuntimeState(statePath);
  }
  // Recheck under the lock. A launcher can mark an update pending while we wait for its child.
  yield* checkBootService(service);

  yield* Effect.gen(function* () {
    let lost = lock.replacedDuringAcquire;
    let statWarningLogged = false;
    while (!lost) {
      yield* Effect.sleep("5 seconds");
      // Closing another descriptor for this inode releases SQLite's POSIX locks. Stat by path only.
      // Off the event loop: a synchronous stat freezes the server until the volume answers.
      const current = yield* Effect.promise(() =>
        NodeFS.promises.stat(lockPath, { bigint: true }).catch((cause: unknown) => {
          const code = cause instanceof Error && "code" in cause ? String(cause.code) : "unknown";
          // ENOTDIR: a file replaced the state directory, so the lock is gone too.
          return code === "ENOENT" || code === "ENOTDIR" ? undefined : code;
        }),
      );
      if (typeof current === "string") {
        if (!statWarningLogged) {
          yield* Effect.logWarning(
            `Cannot check server ownership lock at ${lockPath} (${current}).`,
          );
          statWarningLogged = true;
        }
        continue;
      }
      statWarningLogged = false;
      lost =
        current === undefined ||
        current.dev !== lock.identity.dev ||
        current.ino !== lock.identity.ino;
    }
    yield* Effect.logError(
      `Server ownership lock at ${lockPath} was deleted or replaced. Another server may now share this T3 home. Stop any other server using this home, then restart this server. Do not delete server-owner.sqlite while a server is running.`,
    );
  }).pipe(Effect.forkScoped);

  return {
    publish: (state: PersistedServerRuntimeState) =>
      persistServerRuntimeState({ path: statePath, state: { ...state, ownerId } }),
  };
});
