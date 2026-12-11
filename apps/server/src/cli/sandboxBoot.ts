// @effect-diagnostics nodeBuiltinImport:off - Process supervisor manages child signals and files directly.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  SANDBOX_BOOT_STATUS_PATH,
  SandboxBackupCredentials,
  SandboxBootPhase,
  type SandboxBootFailureReason,
} from "@t3tools/contracts/sandbox";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import {
  createSandboxBackupSyncState,
  restoreSandboxFiles,
  syncSandboxFiles,
} from "./sandboxBackupSync.ts";

const encodeBootPhase = Schema.encodeSync(Schema.fromJsonString(SandboxBootPhase));

const BackupTargetSchema = Schema.fromJsonString(SandboxBackupCredentials);
const decodeBackupTarget = Schema.decodeUnknownOption(BackupTargetSchema);

export type SandboxBackupTarget = SandboxBackupCredentials;

export class SandboxBootStepError extends Schema.TaggedError<SandboxBootStepError>()(
  "SandboxBootStepError",
  {
    reason: Schema.Literals([
      "backup_credentials_failed",
      "backup_restore_failed",
      "server_crashed",
    ]),
    detail: Schema.String,
  },
) {}

export interface SandboxBootConfig {
  readonly stateDir: string;
  readonly statusPath: string;
  readonly serverArgs: ReadonlyArray<string>;
  readonly serverPort: number;
  readonly backupToken: string | undefined;
  readonly backupCredentialsUrl: string | undefined;
}

export interface SandboxBootDeps {
  readonly dbExists: (dbPath: string) => Effect.Effect<boolean>;
  readonly writeStatus: (statusPath: string, phase: SandboxBootPhase) => Effect.Effect<void>;
  readonly fetchBackupTarget: (
    url: string,
    token: string,
  ) => Effect.Effect<SandboxBackupTarget, SandboxBootStepError>;
  readonly restoreFiles: (
    stateDir: string,
    target: SandboxBackupTarget,
  ) => Effect.Effect<void, SandboxBootStepError>;
  readonly syncFiles: (
    stateDir: string,
    target: SandboxBackupTarget,
  ) => Effect.Effect<void, SandboxBootStepError>;
  readonly runCommand: (input: {
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly env?: Readonly<Record<string, string>>;
  }) => Effect.Effect<void, SandboxBootStepError>;
  readonly probeServerReady: (port: number) => Effect.Effect<boolean>;
  readonly startLongLived: (input: {
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly env?: Readonly<Record<string, string>>;
  }) => Effect.Effect<
    { readonly stop: Effect.Effect<void>; readonly exited: Effect.Effect<number> },
    SandboxBootStepError
  >;
  readonly awaitShutdownSignal: Effect.Effect<void>;
}

const BACKUP_CREDENTIALS_RETRIES = 4;
const BACKUP_RESTORE_RETRIES = 3;
const CREDENTIALS_REFRESH_MARGIN_MS = 5 * 60_000;
const SERVER_READY_TIMEOUT = Duration.seconds(30);

function r2Env(config: SandboxBootConfig): Readonly<Record<string, string>> {
  return {
    AWS_CONTAINER_CREDENTIALS_FULL_URI: config.backupCredentialsUrl ?? "",
    AWS_CONTAINER_AUTHORIZATION_TOKEN: config.backupToken ?? "",
    AWS_EC2_METADATA_DISABLED: "true",
  };
}

function replicaUrl(target: SandboxBackupTarget): string {
  return `s3://${target.Bucket}/${target.Prefix}statev2.sqlite?endpoint=${target.Endpoint}&region=auto`;
}

function isCredentialsNearExpiry(target: SandboxBackupTarget, nowMs: number): boolean {
  const expiresMs = Date.parse(target.Expiration);
  return !Number.isFinite(expiresMs) || expiresMs - nowMs <= CREDENTIALS_REFRESH_MARGIN_MS;
}

/**
 * Bounded Effect supervisor for a Plana sandbox container (`t3 sandbox-boot`).
 * Writes typed `SandboxBootPhase` transitions atomically so `SandboxWake` can distinguish
 * an active restore from a fatal restore error or a stuck container.
 */
export const runSandboxBoot = Effect.fn("SandboxBoot.run")(function* (
  config: SandboxBootConfig,
  deps: SandboxBootDeps,
) {
  const dbPath = NodePath.join(config.stateDir, "statev2.sqlite");

  const reportPhase = (
    phase:
      | { readonly phase: "restoring" }
      | { readonly phase: "starting" }
      | { readonly phase: "serving" }
      | {
          readonly phase: "failed";
          readonly reason: SandboxBootFailureReason;
          readonly detail?: string;
        },
  ) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((updatedAtMs) =>
        deps.writeStatus(config.statusPath, { ...phase, updatedAtMs }),
      ),
    );

  const backupsEnabled =
    Boolean(config.backupToken?.trim()) && Boolean(config.backupCredentialsUrl?.trim());
  const hasDbInitially = yield* deps.dbExists(dbPath);
  const needsRestore = backupsEnabled && !hasDbInitially;

  let backupTarget: SandboxBackupTarget | undefined;
  if (backupsEnabled) {
    if (needsRestore) {
      yield* reportPhase({ phase: "restoring" });
    }
    const fetchResult = yield* deps
      .fetchBackupTarget(config.backupCredentialsUrl!, config.backupToken!)
      .pipe(
        Effect.tapError(() => (needsRestore ? reportPhase({ phase: "restoring" }) : Effect.void)),
        Effect.retry({
          schedule: Schedule.spaced("2 seconds"),
          times: BACKUP_CREDENTIALS_RETRIES,
        }),
        Effect.result,
      );
    if (fetchResult._tag === "Success") {
      backupTarget = fetchResult.success;
    } else if (needsRestore) {
      // No local database exists yet: fail boot rather than starting an empty database over an unverified restore.
      yield* reportPhase({
        phase: "failed",
        reason: "backup_credentials_failed",
        detail: fetchResult.failure.detail,
      });
      return yield* fetchResult.failure;
    } else {
      // Existing local database is intact: degrade gracefully and keep the workspace available.
      yield* Effect.logWarning(
        "Backup credentials unavailable on boot; continuing with existing database without backups.",
        { detail: fetchResult.failure.detail },
      );
    }
  }

  if (needsRestore && backupTarget !== undefined) {
    const target = backupTarget;
    const env = r2Env(config);
    const restoreAttempt = Effect.scoped(
      Effect.gen(function* () {
        yield* reportPhase({ phase: "restoring" });
        // Keep the restoring heartbeat fresh while long R2/Litestream restores run.
        yield* Effect.sleep("15 seconds").pipe(
          Effect.andThen(reportPhase({ phase: "restoring" })),
          Effect.forever,
          Effect.forkScoped,
        );
        yield* deps.restoreFiles(config.stateDir, target);
        yield* deps.runCommand({
          command: "litestream",
          args: [
            "restore",
            "-if-db-not-exists",
            "-if-replica-exists",
            "-o",
            dbPath,
            replicaUrl(target),
          ],
          env,
        });
      }),
    );

    yield* restoreAttempt.pipe(
      Effect.retry({
        schedule: Schedule.spaced("3 seconds"),
        times: BACKUP_RESTORE_RETRIES,
      }),
      Effect.tapError((error) =>
        reportPhase({
          phase: "failed",
          reason: "backup_restore_failed",
          detail: error.detail,
        }),
      ),
    );
  }

  yield* reportPhase({ phase: "starting" });

  const syncFilesFor = Effect.fn("SandboxBoot.syncFiles")(function* (
    getTarget: () => SandboxBackupTarget | undefined,
    setTarget: (next: SandboxBackupTarget) => void,
  ) {
    let target = getTarget();
    if (target === undefined) return;
    const nowMs = yield* Clock.currentTimeMillis;
    if (
      isCredentialsNearExpiry(target, nowMs) &&
      config.backupCredentialsUrl !== undefined &&
      config.backupToken !== undefined
    ) {
      const refreshed = yield* deps
        .fetchBackupTarget(config.backupCredentialsUrl, config.backupToken)
        .pipe(Effect.option);
      if (Option.isSome(refreshed)) {
        target = refreshed.value;
        setTarget(target);
      }
    }
    yield* deps
      .syncFiles(config.stateDir, target)
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Periodic R2 file sync failed.", { detail: error.detail }),
        ),
      );
  });

  // Scoped supervision ensures every spawned child is stopped on readiness failure, crash, or shutdown.
  yield* Effect.scoped(
    Effect.gen(function* () {
      let shuttingDown = false;
      let activeBackupTarget: SandboxBackupTarget | undefined = backupTarget;
      let currentLitestream:
        | { readonly stop: Effect.Effect<void>; readonly exited: Effect.Effect<number> }
        | undefined;
      let currentServer:
        | { readonly stop: Effect.Effect<void>; readonly exited: Effect.Effect<number> }
        | undefined;

      const startBackupLoops = Effect.fn("SandboxBoot.startBackupLoops")(function* (
        target: SandboxBackupTarget,
      ) {
        activeBackupTarget = target;
        const startLitestream = deps.startLongLived({
          command: "litestream",
          args: ["replicate", dbPath, replicaUrl(target)],
          env: r2Env(config),
        });
        const initialLitestream = yield* startLitestream;
        currentLitestream = initialLitestream;
        // Supervise Litestream so unexpected exits restart replication instead of silently dropping backups.
        yield* Effect.gen(function* () {
          let handle = initialLitestream;
          for (;;) {
            const exitCode = yield* handle.exited;
            if (shuttingDown) break;
            yield* Effect.logWarning("Litestream replication exited; restarting.", { exitCode });
            yield* Effect.sleep("2 seconds");
            if (shuttingDown) break;
            handle = yield* startLitestream;
            currentLitestream = handle;
          }
        }).pipe(Effect.ignoreCause, Effect.forkScoped);

        yield* Effect.sleep("60 seconds").pipe(
          Effect.andThen(
            syncFilesFor(
              () => activeBackupTarget,
              (next) => {
                activeBackupTarget = next;
              },
            ),
          ),
          Effect.forever,
          Effect.forkScoped,
        );
      });

      // Register finalizers in reverse LIFO shutdown order: 1. stop t3 -> 2. sync files -> 3. stop Litestream.
      if (backupsEnabled) {
        yield* Effect.addFinalizer(() =>
          Effect.suspend(() => {
            shuttingDown = true;
            return currentLitestream === undefined
              ? Effect.void
              : currentLitestream.stop.pipe(Effect.ignore);
          }),
        );
        yield* Effect.addFinalizer(() =>
          syncFilesFor(
            () => activeBackupTarget,
            (next) => {
              activeBackupTarget = next;
            },
          ).pipe(Effect.ignore),
        );

        if (backupTarget !== undefined) {
          yield* startBackupLoops(backupTarget);
        } else {
          // Existing DB booted while backup credentials were down: retry in the background until available.
          yield* Effect.gen(function* () {
            for (;;) {
              yield* Effect.sleep("30 seconds");
              if (shuttingDown) break;
              const recovered = yield* deps
                .fetchBackupTarget(config.backupCredentialsUrl!, config.backupToken!)
                .pipe(Effect.option);
              if (Option.isSome(recovered) && !shuttingDown) {
                yield* Effect.logInfo(
                  "Backup credentials recovered; starting Litestream and file sync.",
                );
                yield* startBackupLoops(recovered.value);
                break;
              }
            }
          }).pipe(Effect.ignoreCause, Effect.forkScoped);
        }
      }

      yield* Effect.addFinalizer(() =>
        Effect.suspend(() => {
          shuttingDown = true;
          return currentServer === undefined ? Effect.void : currentServer.stop.pipe(Effect.ignore);
        }),
      );

      const startServer = deps.startLongLived({
        command: "t3",
        args: config.serverArgs,
      });

      // Retry transient initial startup exits (e.g. policy-API outage) before reporting failure.
      let serverHandle = yield* Effect.gen(function* () {
        const handle = yield* startServer;
        currentServer = handle;
        const readyCheck = yield* deps.probeServerReady(config.serverPort).pipe(
          Effect.repeat({
            schedule: Schedule.spaced("250 millis"),
            until: (ready) => ready,
          }),
          Effect.timeoutOption(SERVER_READY_TIMEOUT),
          Effect.raceFirst(
            handle.exited.pipe(
              Effect.flatMap((code) =>
                Effect.fail(
                  new SandboxBootStepError({
                    reason: "server_crashed",
                    detail: `t3 exited with code ${code} before serving`,
                  }),
                ),
              ),
            ),
          ),
        );
        if (Option.isSome(readyCheck)) {
          yield* reportPhase({ phase: "serving" });
        }
        return handle;
      }).pipe(
        Effect.retry({
          schedule: Schedule.spaced("3 seconds"),
          times: 3,
        }),
        Effect.tapError((error) =>
          reportPhase({
            phase: "failed",
            reason: error.reason,
            detail: error.detail,
          }),
        ),
      );

      // Supervise t3 after readiness: unexpected runtime crashes restart until shutdown is requested.
      const superviseServer = Effect.gen(function* () {
        for (;;) {
          const exitCode = yield* serverHandle.exited;
          if (shuttingDown) break;
          yield* Effect.logWarning("t3 server exited unexpectedly; restarting.", { exitCode });
          yield* reportPhase({ phase: "starting" });
          yield* Effect.sleep("2 seconds");
          if (shuttingDown) break;
          serverHandle = yield* startServer;
          currentServer = serverHandle;
          const recovered = yield* deps.probeServerReady(config.serverPort).pipe(
            Effect.repeat({
              schedule: Schedule.spaced("250 millis"),
              until: (ready) => ready,
            }),
            Effect.timeoutOption(SERVER_READY_TIMEOUT),
          );
          if (Option.isSome(recovered)) {
            yield* reportPhase({ phase: "serving" });
          }
        }
      });

      yield* Effect.raceFirst(deps.awaitShutdownSignal, superviseServer);
    }),
  );
});

function makeLiveDeps(httpClient: HttpClient.HttpClient): SandboxBootDeps {
  const syncState = createSandboxBackupSyncState();
  return {
    dbExists: (dbPath) => Effect.sync(() => NodeFS.existsSync(dbPath)),
    writeStatus: (statusPath, phase) =>
      Effect.sync(() => {
        const tmpPath = `${statusPath}.tmp.${process.pid}`;
        NodeFS.writeFileSync(tmpPath, `${encodeBootPhase(phase)}\n`, { mode: 0o644 });
        NodeFS.renameSync(tmpPath, statusPath);
      }),
    fetchBackupTarget: Effect.fn("SandboxBoot.fetchBackupTarget")(function* (url, token) {
      const request = HttpClientRequest.get(url).pipe(
        HttpClientRequest.setHeader("authorization", token),
      );
      const response = yield* httpClient.execute(request).pipe(
        Effect.timeoutOption("15 seconds"),
        Effect.mapError(
          (error) =>
            new SandboxBootStepError({
              reason: "backup_credentials_failed",
              detail: String(error),
            }),
        ),
      );
      if (Option.isNone(response)) {
        return yield* new SandboxBootStepError({
          reason: "backup_credentials_failed",
          detail: "backup credentials request timed out",
        });
      }
      if (response.value.status < 200 || response.value.status >= 300) {
        return yield* new SandboxBootStepError({
          reason: "backup_credentials_failed",
          detail: `backup credentials returned HTTP ${response.value.status}`,
        });
      }
      const text = yield* response.value.text.pipe(
        Effect.mapError(
          (error) =>
            new SandboxBootStepError({
              reason: "backup_credentials_failed",
              detail: String(error),
            }),
        ),
      );
      const decoded = decodeBackupTarget(text);
      if (Option.isNone(decoded)) {
        return yield* new SandboxBootStepError({
          reason: "backup_credentials_failed",
          detail: "backup credentials payload was malformed",
        });
      }
      return decoded.value;
    }),
    restoreFiles: (stateDir, credentials) =>
      restoreSandboxFiles({ stateDir, credentials, httpClient, syncState }).pipe(
        Effect.mapError(
          (error) =>
            new SandboxBootStepError({
              reason: "backup_restore_failed",
              detail: error.detail,
            }),
        ),
      ),
    syncFiles: (stateDir, credentials) =>
      syncSandboxFiles({ stateDir, credentials, httpClient, syncState }).pipe(
        Effect.mapError(
          (error) =>
            new SandboxBootStepError({
              reason: "backup_restore_failed",
              detail: error.detail,
            }),
        ),
      ),
    runCommand: ({ command, args, env }) =>
      Effect.tryPromise({
        try: () =>
          new Promise<void>((resolve, reject) => {
            const child = NodeChildProcess.spawn(command, [...args], {
              env: env ? { ...process.env, ...env } : process.env,
              stdio: "inherit",
            });
            child.once("error", reject);
            child.once("exit", (code) => {
              if (code === 0) resolve();
              else reject(new Error(`${command} exited with code ${code ?? -1}`));
            });
          }),
        catch: (error) =>
          new SandboxBootStepError({
            reason: "backup_restore_failed",
            detail: error instanceof Error ? error.message : String(error),
          }),
      }),
    probeServerReady: (port) =>
      httpClient
        .execute(HttpClientRequest.get(`http://127.0.0.1:${port}/.well-known/t3/environment`))
        .pipe(
          Effect.timeoutOption("2 seconds"),
          Effect.map(
            (response) =>
              Option.isSome(response) &&
              response.value.status >= 200 &&
              response.value.status < 300,
          ),
          Effect.orElseSucceed(() => false),
        ),
    startLongLived: ({ command, args, env }) =>
      Effect.sync(() => {
        const exitedDeferred = Deferred.makeUnsafe<number>();
        const child = NodeChildProcess.spawn(command, [...args], {
          env: env ? { ...process.env, ...env } : process.env,
          stdio: "inherit",
        });
        child.once("exit", (code) => {
          Deferred.doneUnsafe(exitedDeferred, Exit.succeed(code ?? 0));
        });
        child.once("error", () => {
          Deferred.doneUnsafe(exitedDeferred, Exit.succeed(1));
        });
        return {
          exited: Deferred.await(exitedDeferred),
          stop: Effect.sync(() => {
            if (child.exitCode === null && !child.killed) {
              child.kill("SIGTERM");
            }
          }).pipe(
            Effect.andThen(Deferred.await(exitedDeferred).pipe(Effect.timeoutOption("10 seconds"))),
            Effect.asVoid,
          ),
        };
      }),
    awaitShutdownSignal: Effect.callback<void>((resume) => {
      const onSignal = () => resume(Effect.void);
      process.once("SIGTERM", onSignal);
      process.once("SIGINT", onSignal);
      return Effect.sync(() => {
        process.off("SIGTERM", onSignal);
        process.off("SIGINT", onSignal);
      });
    }),
  };
}

export async function runSandboxBootCli(args: ReadonlyArray<string>): Promise<void> {
  const home = process.env.T3CODE_HOME?.trim() || NodePath.join(NodeOS.homedir(), ".t3");
  const port = Number(process.env.T3CODE_PORT ?? 3773);
  const config: SandboxBootConfig = {
    stateDir: NodePath.join(home, "userdata"),
    statusPath: SANDBOX_BOOT_STATUS_PATH,
    serverArgs: args,
    serverPort: Number.isInteger(port) && port > 0 ? port : 3773,
    backupToken: process.env.PLANA_BACKUP_TOKEN,
    backupCredentialsUrl: process.env.PLANA_BACKUP_CREDENTIALS_URL,
  };
  await Effect.runPromise(
    HttpClient.HttpClient.pipe(
      Effect.flatMap((httpClient) => runSandboxBoot(config, makeLiveDeps(httpClient))),
      Effect.provide(FetchHttpClient.layer),
      Effect.catch((error) =>
        Effect.sync(() => {
          process.stderr.write(`t3 sandbox-boot failed (${error.reason}): ${error.detail}\n`);
          process.exitCode = 1;
        }),
      ),
    ),
  );
}
