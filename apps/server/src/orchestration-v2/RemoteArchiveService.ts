import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettings as ServerSettingsValue } from "@t3tools/contracts/settings";
import {
  RemoteArchiveError,
  type RemoteArchiveOffloadedInfo,
  type RemoteArchiveProtocol,
  type RemoteArchiveState,
} from "@t3tools/contracts/remoteArchive";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import {
  makeRemoteArchiveTransport,
  remotePathOf,
  RemoteArchiveTransportError,
  type RemoteArchiveDestination,
} from "../remoteArchive/transport.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  checksumFile,
  createBundle,
  deleteThreadLocalData,
  extractBundle,
  RemoteArchiveBundleError,
  restoreThreadLocalData,
  removeBundleWorkDir,
} from "./RemoteArchiveBundle.ts";
import { makeIsManagedWorktreePath } from "../worktreesDirectory.ts";

interface ArchiveRow {
  readonly thread_id: string;
  readonly protocol: RemoteArchiveProtocol;
  readonly location: string;
  readonly checksum: string;
  readonly size_bytes: number;
  readonly status: string;
  readonly error: string | null;
  readonly updated_at: string;
}

type Job = {
  readonly kind: "offload" | "restore";
  readonly threadId: ThreadId;
  readonly waiter?: Deferred.Deferred<void, RemoteArchiveError>;
};

const nowIso = (): Effect.Effect<string> => DateTime.now.pipe(Effect.map(DateTime.formatIso));

const isRemoteArchiveError = Schema.is(RemoteArchiveError);
const isRemoteArchiveBundleError = Schema.is(RemoteArchiveBundleError);
const isRemoteArchiveTransportError = Schema.is(RemoteArchiveTransportError);

const toRemoteArchiveError = (cause: Cause.Cause<unknown>): RemoteArchiveError => {
  const error = Cause.squash(cause);
  if (isRemoteArchiveError(error)) return error;
  if (isRemoteArchiveBundleError(error) || isRemoteArchiveTransportError(error)) {
    return new RemoteArchiveError({ reason: error.message });
  }
  if (error instanceof Error) return new RemoteArchiveError({ reason: error.message });
  return new RemoteArchiveError({ reason: "The remote archive operation failed." });
};

const errorMessage = (cause: Cause.Cause<unknown>): string => toRemoteArchiveError(cause).reason;

const destinationFromSettings = Effect.fn("RemoteArchiveService.destinationFromSettings")(
  function* (settings: ServerSettingsValue) {
    if (settings.remoteArchiveProtocol === null) {
      return yield* new RemoteArchiveError({
        reason: "No remote archive destination is configured.",
      });
    }
    if (settings.remoteArchiveUrl.length === 0) {
      return yield* new RemoteArchiveError({
        reason:
          settings.remoteArchiveProtocol === "smb"
            ? "The SMB mount path is empty."
            : "The remote archive server address is empty.",
      });
    }
    if (typeof settings.remoteArchivePassword !== "string") {
      return yield* new RemoteArchiveError({
        reason: "The remote archive password could not be resolved from its secret provider.",
      });
    }
    return {
      protocol: settings.remoteArchiveProtocol,
      url: settings.remoteArchiveUrl,
      directory:
        settings.remoteArchiveDirectory.length > 0
          ? settings.remoteArchiveDirectory
          : "t3code-archives",
      username: settings.remoteArchiveUsername,
      password: settings.remoteArchivePassword,
    } satisfies RemoteArchiveDestination;
  },
);

const rowToInfo = (row: ArchiveRow): RemoteArchiveOffloadedInfo => ({
  protocol: row.protocol,
  location: row.location,
  sizeBytes: row.size_bytes,
  checksum: row.checksum,
  uploadedAt: row.updated_at,
});

export class RemoteArchiveService extends Context.Service<
  RemoteArchiveService,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly offloadThread: (threadId: ThreadId) => Effect.Effect<void, RemoteArchiveError>;
    readonly restoreThread: (threadId: ThreadId) => Effect.Effect<void, RemoteArchiveError>;
    readonly drain: Effect.Effect<void>;
  }
>()("t3/orchestration-v2/RemoteArchiveService") {}

export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const config = yield* ServerConfig.ServerConfig;
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const isManagedWorktreePath = yield* makeIsManagedWorktreePath;

  const queue = yield* Queue.unbounded<Job>();
  const busy = new Set<ThreadId>();
  const idleWaiters: Array<Deferred.Deferred<void>> = [];

  const resolveError = (reason: string) => new RemoteArchiveError({ reason });
  const dispatchRemoteState = Effect.fn("RemoteArchiveService.dispatchRemoteState")(function* (
    threadId: ThreadId,
    remoteArchive: RemoteArchiveState | null,
  ) {
    const uuid = yield* random.uuidV4();
    yield* orchestrator
      .dispatch({
        type: "thread.remote-archive.set",
        commandId: CommandId.make(`server:remote-archive:${threadId}:${uuid}`),
        threadId,
        remoteArchive,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new RemoteArchiveError({
              reason: `Could not update the thread's remote archive state: ${errorMessage(
                Cause.fail(cause),
              )}`,
            }),
        ),
      );
  });

  const readArchiveRow = (threadId: ThreadId) =>
    sql
      .unsafe<ArchiveRow>(
        `SELECT thread_id, protocol, location, checksum, size_bytes, status, error, updated_at
         FROM orchestration_v2_remote_archives WHERE thread_id = ?`,
        [threadId],
      )
      .pipe(
        Effect.map((rows) => rows[0] ?? null),
        Effect.mapError(() => resolveError("Could not read the remote archive record.")),
      );

  const upsertArchiveRow = (input: {
    readonly threadId: ThreadId;
    readonly projectId: string;
    readonly protocol: RemoteArchiveProtocol;
    readonly location: string;
    readonly checksum: string;
    readonly sizeBytes: number;
    readonly status: string;
    readonly error: string | null;
    readonly now: string;
  }) => {
    return sql.unsafe(
      `INSERT INTO orchestration_v2_remote_archives (
         thread_id, project_id, protocol, location, checksum, size_bytes, status, operation, error, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 'offload', ?, ?, ?)
       ON CONFLICT(thread_id) DO UPDATE SET
         project_id = excluded.project_id,
         protocol = excluded.protocol,
         location = excluded.location,
         checksum = excluded.checksum,
         size_bytes = excluded.size_bytes,
         status = excluded.status,
         operation = excluded.operation,
         error = excluded.error,
         updated_at = excluded.updated_at`,
      [
        input.threadId,
        input.projectId,
        input.protocol,
        input.location,
        input.checksum,
        input.sizeBytes,
        input.status,
        input.error,
        input.now,
        input.now,
      ],
    );
  };

  const updateArchiveStatus = (
    threadId: ThreadId,
    status: string,
    error: string | null,
    now: string,
  ) =>
    sql
      .unsafe(
        `UPDATE orchestration_v2_remote_archives
         SET status = ?, error = ?, updated_at = ? WHERE thread_id = ?`,
        [status, error, now, threadId],
      )
      .pipe(Effect.ignore);

  const deleteArchiveRow = (threadId: ThreadId) =>
    sql
      .unsafe("DELETE FROM orchestration_v2_remote_archives WHERE thread_id = ?", [threadId])
      .pipe(Effect.ignore);

  const pendingOutboxCount = (threadId: ThreadId) =>
    sql
      .unsafe<{ readonly count: number }>(
        `SELECT COUNT(*) AS count FROM orchestration_v2_effect_outbox
         WHERE thread_id = ? AND status IN ('pending', 'running')`,
        [threadId],
      )
      .pipe(
        Effect.map((rows) => Number(rows[0]?.count ?? 0)),
        Effect.mapError(() => resolveError("Could not check pending thread cleanup.")),
      );

  const failRemoteCleanupBestEffort = (destination: RemoteArchiveDestination, remotePath: string) =>
    Effect.try({
      try: () => makeRemoteArchiveTransport(destination),
      catch: (cause) =>
        new RemoteArchiveTransportError({
          reason: `The remote archive destination is invalid: ${
            cause instanceof Error ? cause.message : String(cause)
          }`,
        }),
    }).pipe(
      Effect.flatMap((transport) => transport.remove(remotePath)),
      Effect.ignore,
    );

  const processOffload = Effect.fn("RemoteArchiveService.processOffload")(function* (
    threadId: ThreadId,
  ) {
    const settings = yield* settingsService.getSettings;
    const destination = yield* destinationFromSettings(settings);
    const initial = yield* projections
      .getThread(threadId)
      .pipe(Effect.mapError(() => resolveError("Could not read the thread.")));
    if (initial.deletedAt !== null) {
      return yield* resolveError("A deleted thread cannot be offloaded.");
    }
    if (initial.archivedAt === null) {
      return yield* resolveError("Only archived threads can be offloaded.");
    }
    if (
      initial.remoteArchive?.state === "offloaded" ||
      initial.remoteArchive?.state === "offloading" ||
      initial.remoteArchive?.state === "restoring"
    ) {
      return yield* resolveError("The thread is already stored remotely.");
    }
    if (
      initial.remoteArchive?.state === "failed" &&
      initial.remoteArchive.operation === "restore"
    ) {
      return yield* resolveError("The last restore failed. Try restoring the thread again.");
    }
    if ((yield* pendingOutboxCount(threadId)) > 0) {
      return yield* resolveError(
        "The thread still has background cleanup running. Try again shortly.",
      );
    }

    yield* dispatchRemoteState(threadId, { state: "offloading" });
    const workId = yield* random.uuidV4();
    const workDir = path.join(config.stateDir, "remote-archive-tmp", `offload-${workId}`);
    yield* fs
      .makeDirectory(workDir, { recursive: true })
      .pipe(Effect.mapError(() => resolveError("Could not prepare the remote archive workspace.")));

    let finalized = false;
    const remotePath = remotePathOf(destination.directory, `${threadId}.t3archive`);
    let uploadedInfo: RemoteArchiveOffloadedInfo | null = null;
    yield* Effect.gen(function* () {
      const thread = yield* projections
        .getThread(threadId)
        .pipe(Effect.mapError(() => resolveError("Could not read the thread.")));
      const includeWorktree =
        thread.worktreePath !== null && (yield* isManagedWorktreePath(thread.worktreePath));
      const created = yield* createBundle({
        sql,
        thread,
        workDir,
        attachmentsDir: config.attachmentsDir,
        providerLogsDir: config.providerLogsDir,
        includeWorktree,
      });
      const transport = yield* Effect.try({
        try: () => makeRemoteArchiveTransport(destination),
        catch: (cause) =>
          resolveError(
            `The remote archive destination is invalid: ${
              cause instanceof Error ? cause.message : String(cause)
            }`,
          ),
      });
      yield* transport.upload(created.bundlePath, remotePath);
      const verifyPath = path.join(workDir, "verify.t3archive");
      yield* transport.download(remotePath, verifyPath);
      const downloadedChecksum = yield* Effect.tryPromise({
        try: () => checksumFile(verifyPath),
        catch: () => resolveError("Could not checksum the uploaded archive."),
      });
      if (downloadedChecksum !== created.checksum) {
        return yield* resolveError("The uploaded archive did not match the local bundle.");
      }
      const beforeFinalize = yield* projections
        .getThread(threadId)
        .pipe(Effect.mapError(() => resolveError("Could not read the thread.")));
      if (beforeFinalize.archivedAt === null) {
        return yield* resolveError("The thread is no longer archived.");
      }
      const uploadedAt = yield* nowIso();
      uploadedInfo = {
        protocol: destination.protocol,
        location: remotePath,
        sizeBytes: created.sizeBytes,
        checksum: created.checksum,
        uploadedAt,
      };
      yield* deleteThreadLocalData({
        sql,
        manifest: created.manifest,
        data: created.data,
        attachmentsDir: config.attachmentsDir,
        providerLogsDir: config.providerLogsDir,
        beforeCommit: upsertArchiveRow({
          threadId,
          projectId: created.manifest.projectId,
          protocol: destination.protocol,
          location: remotePath,
          checksum: created.checksum,
          sizeBytes: created.sizeBytes,
          status: "stored",
          error: null,
          now: uploadedAt,
        }),
      });
      finalized = true;
      yield* dispatchRemoteState(threadId, { state: "offloaded", ...uploadedInfo });
    }).pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          Effect.gen(function* () {
            const message = errorMessage(cause);
            if (finalized) {
              if (uploadedInfo !== null) {
                yield* dispatchRemoteState(threadId, {
                  state: "offloaded",
                  ...uploadedInfo,
                }).pipe(Effect.ignore);
              }
              return yield* resolveError(message);
            }
            const current = yield* Effect.option(projections.getThread(threadId));
            if (
              Option.isSome(current) &&
              current.value.archivedAt !== null &&
              current.value.remoteArchive?.state === "offloading"
            ) {
              yield* dispatchRemoteState(threadId, {
                state: "failed",
                operation: "offload",
                error: message,
                failedAt: yield* nowIso(),
              }).pipe(Effect.ignore);
            }
            yield* failRemoteCleanupBestEffort(destination, remotePath);
            return yield* resolveError(message);
          }),
      ),
      Effect.ensuring(removeBundleWorkDir(workDir)),
    );
  });

  const processRestore = Effect.fn("RemoteArchiveService.processRestore")(function* (
    threadId: ThreadId,
  ) {
    const settings = yield* settingsService.getSettings;
    const destination = yield* destinationFromSettings(settings);
    const row = yield* readArchiveRow(threadId);
    if (row === null) {
      return yield* resolveError("No remote archive exists for this thread.");
    }
    const thread = yield* projections
      .getThread(threadId)
      .pipe(Effect.mapError(() => resolveError("Could not read the thread.")));
    if (thread.archivedAt === null) {
      return yield* resolveError("Only archived threads can be restored.");
    }
    const state = thread.remoteArchive;
    if (
      state?.state === "offloading" ||
      state?.state === "restoring" ||
      (state?.state === "failed" && state.operation === "offload")
    ) {
      return yield* resolveError("The thread is not stored remotely.");
    }
    const previous = rowToInfo(row);
    yield* dispatchRemoteState(threadId, { state: "restoring" });
    yield* updateArchiveStatus(threadId, "restoring", null, yield* nowIso());
    const workId = yield* random.uuidV4();
    const workDir = path.join(config.stateDir, "remote-archive-tmp", `restore-${workId}`);
    yield* fs
      .makeDirectory(workDir, { recursive: true })
      .pipe(Effect.mapError(() => resolveError("Could not prepare the restore workspace.")));
    let restored = false;
    yield* Effect.gen(function* () {
      const transport = yield* Effect.try({
        try: () => makeRemoteArchiveTransport(destination),
        catch: (cause) =>
          resolveError(
            `The remote archive destination is invalid: ${
              cause instanceof Error ? cause.message : String(cause)
            }`,
          ),
      });
      const downloadedPath = path.join(workDir, "downloaded.t3archive");
      yield* transport.download(row.location, downloadedPath);
      const checksum = yield* Effect.tryPromise({
        try: () => checksumFile(downloadedPath),
        catch: () => resolveError("Could not checksum the downloaded archive."),
      });
      if (checksum !== row.checksum) {
        return yield* resolveError("The downloaded archive did not match its checksum.");
      }
      const extracted = yield* extractBundle({ bundlePath: downloadedPath, workDir, threadId });
      yield* restoreThreadLocalData({
        sql,
        extracted,
        attachmentsDir: config.attachmentsDir,
        providerLogsDir: config.providerLogsDir,
      });
      restored = true;
      yield* updateArchiveStatus(threadId, "restored", null, yield* nowIso());
      yield* dispatchRemoteState(threadId, null);
      yield* deleteArchiveRow(threadId);
      yield* transport.remove(row.location).pipe(Effect.ignore);
    }).pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          Effect.gen(function* () {
            const message = errorMessage(cause);
            if (restored) {
              yield* dispatchRemoteState(threadId, null).pipe(Effect.ignore);
              yield* deleteArchiveRow(threadId);
              return yield* resolveError(message);
            }
            yield* updateArchiveStatus(threadId, "stored", message, yield* nowIso());
            const current = yield* Effect.option(projections.getThread(threadId));
            if (
              Option.isSome(current) &&
              current.value.archivedAt !== null &&
              current.value.remoteArchive?.state !== "offloaded"
            ) {
              yield* dispatchRemoteState(threadId, {
                state: "failed",
                operation: "restore",
                error: message,
                failedAt: yield* nowIso(),
                previous,
              }).pipe(Effect.ignore);
            }
            return yield* resolveError(message);
          }),
      ),
      Effect.ensuring(removeBundleWorkDir(workDir)),
    );
  });

  const runJob = Effect.fn("RemoteArchiveService.runJob")(function* (job: Job) {
    yield* Effect.gen(function* () {
      const outcome =
        job.kind === "offload" ? processOffload(job.threadId) : processRestore(job.threadId);
      yield* outcome.pipe(
        Effect.matchCauseEffect({
          onSuccess: () =>
            job.waiter === undefined
              ? Effect.void
              : Deferred.succeed(job.waiter, undefined).pipe(Effect.asVoid),
          onFailure: (cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.void;
            const error = toRemoteArchiveError(cause);
            return Effect.gen(function* () {
              yield* Effect.logWarning("remote archive operation failed", {
                threadId: job.threadId,
                kind: job.kind,
                reason: error.reason,
              });
              if (job.waiter !== undefined) {
                yield* Deferred.fail(job.waiter, error).pipe(Effect.ignore);
              }
            });
          },
        }),
      );
    }).pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          busy.delete(job.threadId);
          if (busy.size === 0) {
            const waiters = idleWaiters.splice(0);
            yield* Effect.forEach(waiters, (waiter) => Deferred.succeed(waiter, undefined), {
              discard: true,
            });
          }
        }),
      ),
    );
  });

  const enqueue = (
    kind: Job["kind"],
    threadId: ThreadId,
    waiter?: Deferred.Deferred<void, RemoteArchiveError>,
  ) =>
    Effect.suspend(() => {
      if (busy.has(threadId)) {
        return waiter === undefined
          ? Effect.void
          : Effect.fail(
              resolveError("A remote archive operation is already running for this thread."),
            );
      }
      busy.add(threadId);
      return Queue.offer(queue, {
        kind,
        threadId,
        ...(waiter === undefined ? {} : { waiter }),
      });
    });

  const enqueueAuto = (kind: Job["kind"], threadId: ThreadId) =>
    enqueue(kind, threadId).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("could not queue remote archive operation", {
          threadId,
          cause: Cause.pretty(cause),
        }),
      ),
    );

  const autoOffloadSweep = Effect.fn("RemoteArchiveService.autoOffloadSweep")(function* () {
    const settings = yield* settingsService.getSettings;
    if (!settings.remoteArchiveAutoOffload || settings.remoteArchiveProtocol === null) return;
    const rows = yield* sql
      .unsafe<{ readonly thread_id: string }>(
        `SELECT thread_id FROM orchestration_v2_projection_threads
         WHERE deleted_at IS NULL AND archived_at IS NOT NULL AND json_valid(payload_json)
           AND json_extract(payload_json, '$.remoteArchive') IS NULL`,
      )
      .pipe(Effect.orElseSucceed(() => []));
    for (const row of rows) {
      const threadId = row.thread_id as ThreadId;
      if (!busy.has(threadId)) yield* enqueueAuto("offload", threadId);
    }
  });

  const recover = Effect.fn("RemoteArchiveService.recover")(function* () {
    const rows = yield* sql
      .unsafe<{ readonly thread_id: string; readonly state: string }>(
        `SELECT thread_id, json_extract(payload_json, '$.remoteArchive.state') AS state
         FROM orchestration_v2_projection_threads
         WHERE deleted_at IS NULL AND json_valid(payload_json)
           AND json_extract(payload_json, '$.remoteArchive.state') IN ('offloading', 'restoring')`,
      )
      .pipe(Effect.orElseSucceed(() => []));
    for (const row of rows) {
      const threadId = row.thread_id as ThreadId;
      const archive = yield* readArchiveRow(threadId).pipe(Effect.orElseSucceed(() => null));
      if (row.state === "offloading") {
        if (archive?.status === "stored") {
          yield* dispatchRemoteState(threadId, {
            state: "offloaded",
            ...rowToInfo(archive),
          }).pipe(Effect.ignore);
        } else {
          yield* dispatchRemoteState(threadId, {
            state: "failed",
            operation: "offload",
            error: "The remote archive was interrupted. Try again.",
            failedAt: yield* nowIso(),
          }).pipe(Effect.ignore);
        }
      } else if (row.state === "restoring") {
        if (archive?.status === "restored") {
          yield* dispatchRemoteState(threadId, null).pipe(Effect.ignore);
          yield* deleteArchiveRow(threadId);
        } else if (archive !== null) {
          yield* dispatchRemoteState(threadId, {
            state: "failed",
            operation: "restore",
            error: "The restore was interrupted. Try again.",
            failedAt: yield* nowIso(),
            previous: rowToInfo(archive),
          }).pipe(Effect.ignore);
        } else {
          yield* dispatchRemoteState(threadId, null).pipe(Effect.ignore);
        }
      }
    }
  });

  const start: RemoteArchiveService["Service"]["start"] = Effect.fn("RemoteArchiveService.start")(
    function* () {
      yield* forkParked(
        Queue.take(queue).pipe(
          Effect.flatMap(runJob),
          Effect.catchCause((cause) =>
            Effect.logWarning("remote archive worker failed", { cause: Cause.pretty(cause) }),
          ),
          Effect.forever,
        ),
      );
      yield* forkParked(recover());
      yield* forkParked(
        autoOffloadSweep().pipe(
          Effect.repeat(Schedule.spaced("15 seconds")),
          Effect.asVoid,
          Effect.catchCause((cause) =>
            Effect.logWarning("automatic remote archive sweep failed", {
              cause: Cause.pretty(cause),
            }),
          ),
        ),
      );
      yield* forkParked(
        Stream.runForEach(orchestrator.streamReactorEvents("lifecycle"), (event) => {
          if (event.type === "thread.archived") {
            const thread = event.payload;
            if (thread.archivedAt === null || thread.remoteArchive != null) return Effect.void;
            return settingsService.getSettings.pipe(
              Effect.flatMap((settings) =>
                settings.remoteArchiveAutoOffload && settings.remoteArchiveProtocol !== null
                  ? enqueueAuto("offload", event.threadId)
                  : Effect.void,
              ),
              Effect.catchCause((cause) =>
                Effect.logWarning("automatic remote archive failed", {
                  threadId: event.threadId,
                  cause: Cause.pretty(cause),
                }),
              ),
            );
          }
          if (event.type === "thread.deleted") {
            return readArchiveRow(event.threadId).pipe(
              Effect.flatMap((row) =>
                row === null
                  ? Effect.void
                  : Effect.gen(function* () {
                      const settings = yield* settingsService.getSettings;
                      const destination = yield* destinationFromSettings(settings).pipe(
                        Effect.orElseSucceed(() => null),
                      );
                      if (destination !== null) {
                        yield* failRemoteCleanupBestEffort(destination, row.location);
                      }
                      yield* deleteArchiveRow(event.threadId);
                    }),
              ),
              Effect.ignore,
            );
          }
          return Effect.void;
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("remote archive event stream failed", { cause: Cause.pretty(cause) }),
          ),
        ),
      );
    },
  );

  const offloadThread = Effect.fn("RemoteArchiveService.offloadThread")(function* (
    threadId: ThreadId,
  ) {
    const waiter = yield* Deferred.make<void, RemoteArchiveError>();
    yield* enqueue("offload", threadId, waiter);
    yield* Deferred.await(waiter);
  });

  const restoreThread = Effect.fn("RemoteArchiveService.restoreThread")(function* (
    threadId: ThreadId,
  ) {
    const waiter = yield* Deferred.make<void, RemoteArchiveError>();
    yield* enqueue("restore", threadId, waiter);
    yield* Deferred.await(waiter);
  });

  const drain = Effect.suspend(function loop(): Effect.Effect<void> {
    if (busy.size === 0) return Effect.void;
    return Effect.gen(function* () {
      const waiter = yield* Deferred.make<void>();
      idleWaiters.push(waiter);
      yield* Deferred.await(waiter);
    }).pipe(Effect.andThen(Effect.suspend(loop)));
  });

  return {
    start,
    offloadThread,
    restoreThread,
    drain,
  } satisfies RemoteArchiveService["Service"];
});

export const layer = Layer.effect(RemoteArchiveService, make);
