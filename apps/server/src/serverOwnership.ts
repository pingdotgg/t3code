// oxlint-disable effecttsgo/node-builtin-import -- The ownership lock is a native SQLite handle held for the server's lifetime.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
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
} from "./cloud/serviceProtocol.ts";
import {
  legacyOwnerStartedBeforeRecord,
  legacyOwnerStartTimeCommand,
} from "./legacyServerOwner.ts";
import * as ProcessRunner from "./processRunner.ts";
import {
  clearPersistedServerRuntimeState,
  isProcessAlive,
  isRuntimeStateFromAnotherMachine,
  persistServerRuntimeState,
  readPersistedServerRuntimeState,
  type PersistedServerRuntimeState,
} from "./serverRuntimeState.ts";

export class ServerAlreadyRunningError extends Schema.TaggedError<ServerAlreadyRunningError>()(
  "ServerAlreadyRunningError",
  {
    stateDir: Schema.String,
    /** The machine recorded as owning the home, when it is another machine. */
    hostname: Schema.optional(Schema.String),
  },
) {
  // Distinct exit codes let supervisors stop restarting an already-owned server.
  override readonly [Runtime.errorExitCode] = SERVER_EXIT_CODE_STATE_DIR_OWNED;

  override get message(): string {
    return this.hostname === undefined
      ? `A T3 Code server already owns ${this.stateDir}. Stop that server, or use a separate T3 home and pair with it, then retry. No server was stopped. server-owner.sqlite is the ownership lock; do not delete it while a server is running.`
      : `A T3 Code server on \`${this.hostname}\` already owns ${this.stateDir}. Stop that server on \`${this.hostname}\`, or run \`t3 pair\` on \`${this.hostname}\` to use it, or use a separate T3 home, then retry. No server was stopped. server-owner.sqlite is the ownership lock; do not delete it while a server is running.`;
  }
}

export class OlderBootServiceError extends Schema.TaggedError<OlderBootServiceError>()(
  "OlderBootServiceError",
  {
    baseDir: Schema.String,
    /** The machine recorded as owning the home, when it is another machine. */
    hostname: Schema.optional(Schema.String),
  },
) {
  override readonly [Runtime.errorExitCode] = SERVER_EXIT_CODE_STATE_DIR_OWNED;

  override get message(): string {
    const machine = this.hostname === undefined ? "that machine" : `\`${this.hostname}\``;
    return `A T3 Code background service set up for ${this.baseDir} may still run a release without the ownership lock. On ${machine}, try \`t3 update\` and let it restart (or run \`t3 service restart\` if the update is already installed). If the older launcher cannot update, run \`t3 service uninstall\`, then reinstall with \`t3 service install\` from a current CLI. You can also leave the service uninstalled. Pass \`--base-dir ${this.baseDir}\` to each command, and use \`npx t3@latest\` if \`t3\` is not installed or is outdated. Then retry. No server was stopped.`;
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

// Pre-lock services become invisible when another server replaces their runtime
// record. Unreadable configuration or an unavailable manager allows startup.
const olderBootServiceHome = Effect.fn("olderBootServiceHome")(
  function* (stateDir: string) {
    if (
      (yield* ServiceLauncherHostProcess).connected &&
      (yield* HostProcess.Environment)[SERVICE_LAUNCHER_CONTEXT_ENV] !== undefined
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
    if (
      baseDir === undefined ||
      (yield* fs.realPath(NodePath.join(baseDir, "userdata"))) !== (yield* fs.realPath(stateDir))
    ) {
      return undefined;
    }
    const runtimeDir = NodePath.join(baseDir, "runtime");
    const version = serviceStateActiveVersion(
      yield* fs.readFileString(NodePath.join(runtimeDir, SERVICE_STATE_FILE)),
    );
    if (version === undefined) return undefined;
    const run = (command: string, args: ReadonlyArray<string>) =>
      runner.run({ command, args, timeout: Duration.seconds(5), maxOutputBytes: 65_536 });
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
      // A unit waiting out its Restart= delay is activating, with exit code 3.
      loaded = active.code === 0 || (active.code === 3 && active.stdout.trim() === "activating");
      if (!loaded) {
        const enabled = yield* run("systemctl", ["--user", "is-enabled", BOOT_SERVICE_UNIT_FILE]);
        if (enabled.code !== 0 || enabled.stdout.trim() !== "enabled") return undefined;
      }
    }
    // A deferred update names the staged runtime, not the loaded service's runtime.
    const restartPending =
      loaded && (yield* fs.exists(NodePath.join(runtimeDir, SERVICE_RESTART_PENDING_FILE)));
    // Stable 0.1.0 shipped the ownership lock. Earlier lock-aware prereleases
    // are conservatively refused because older runtimes expose no capability marker.
    if (!restartPending && compareExactServiceVersions(version, "0.1.0") >= 0) return undefined;
    // The unit file is shared with the home, so the older service may run on
    // another machine; its runtime record names that machine.
    const record = yield* readPersistedServerRuntimeState(
      NodePath.join(stateDir, "server-runtime.json"),
    );
    const hostname =
      Option.isSome(record) && isRuntimeStateFromAnotherMachine(record.value)
        ? record.value.hostname
        : undefined;
    return { baseDir, ...(hostname === undefined ? {} : { hostname }) };
  },
  Effect.orElseSucceed(() => undefined),
);

const ownershipLockPath = (stateDir: string) => NodePath.join(stateDir, "server-owner.sqlite");

// The runtime record names the machine that wrote it; a foreign record means
// the lock holder runs on another machine sharing this T3 home.
const foreignOwnerHostname = (stateDir: string): string | undefined => {
  try {
    const record = JSON.parse(
      NodeFS.readFileSync(NodePath.join(stateDir, "server-runtime.json"), "utf8"),
    ) as unknown;
    if (typeof record !== "object" || record === null) return undefined;
    const hostname = "hostname" in record ? record.hostname : undefined;
    return typeof hostname === "string" && hostname !== NodeOS.hostname() ? hostname : undefined;
  } catch {
    return undefined;
  }
};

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
    catch: (cause) => {
      if (!isSqliteBusy(cause)) return new ServerOwnershipError({ stateDir, cause });
      const hostname = foreignOwnerHostname(stateDir);
      return new ServerAlreadyRunningError({
        stateDir,
        ...(hostname === undefined ? {} : { hostname }),
      });
    },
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

/** Hold only the ownership lock until the scope closes, without claiming the runtime state. */
export const holdServerOwnershipLock = Effect.fn("holdServerOwnershipLock")(function* (
  statePath: string,
) {
  yield* Effect.acquireRelease(openOwnershipLock(NodePath.dirname(statePath)), ({ db }) =>
    Effect.sync(() => db.close()),
  );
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
  const lock = yield* Effect.acquireRelease(openOwnershipLock(stateDir), ({ db }) =>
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
    const hostname = isRuntimeStateFromAnotherMachine(previous.value)
      ? previous.value.hostname
      : undefined;
    return yield* new ServerAlreadyRunningError({
      stateDir,
      ...(hostname === undefined ? {} : { hostname }),
    });
  }
  const olderServiceHome = yield* olderBootServiceHome(stateDir);
  if (olderServiceHome !== undefined) {
    return yield* new OlderBootServiceError(olderServiceHome);
  }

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
