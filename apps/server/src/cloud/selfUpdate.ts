import { DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE } from "@t3tools/contracts/desktopBootstrap";
import type { ServerSelfUpdateCapability } from "@t3tools/contracts/environment";
import {
  ServerSelfUpdateError,
  type ServerSelfUpdateInput,
  type ServerSelfUpdateProgressEvent,
  type ServerSelfUpdateProgressStage,
  type ServerSelfUpdateResult,
} from "@t3tools/contracts/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";

import {
  CLI_RELEASE_BASE_URL_ENV,
  cliReleaseChannelOf,
  crossesReleaseTrack,
} from "@t3tools/shared/cliRelease";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { resolveMirrorVersion, resolveNewestVersion } from "../cli/update.ts";
import * as ServerConfig from "../config.ts";
import * as DesktopAppUpdate from "../desktopUpdate/DesktopAppUpdate.ts";
import * as DesktopUpdateMarker from "../desktopUpdate/DesktopUpdateMarker.ts";
import { databaseMigrationHead } from "../persistence/databaseMigrationHead.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { managedUpdateMirror, managedUpdateRefusal } from "../policy/managedUpdates.ts";
import * as ProcessRunner from "../processRunner.ts";
import { forkParked } from "../serverActivation.ts";
import {
  ensurePinnedRuntimeInstalled,
  isUnpublishedRelease,
  pinnedRuntimePaths,
  PinnedRuntimePreflightBlockedError,
  prunePinnedRuntimes,
} from "./pinnedRuntime.ts";
import { readAlwaysOn } from "./alwaysOn.ts";
import { bootServiceProgramOf, bootServiceUnitPath } from "./bootService.ts";
import { runStagedServicePreflight } from "./servicePreflight.ts";
import * as ServiceLauncherClient from "./serviceLauncherClient.ts";
import {
  compareExactServiceVersions,
  decodeServiceUnit,
  isExactServiceVersion,
} from "./serviceProtocol.ts";

export const CUE_SERVER_BUILD_STATUS_FILE = "cue-server-build.json";

const CueServerBuildStatus = Schema.Struct({
  version: Schema.String,
  status: Schema.Literals(["building", "failed"]),
  pid: Schema.optionalKey(Schema.Number),
  logPath: Schema.optionalKey(Schema.String),
  exitCode: Schema.optionalKey(Schema.Number),
});

const decodeCueServerBuildStatus = Schema.decodeUnknownOption(
  Schema.fromJsonString(CueServerBuildStatus),
);

function isLocalProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return typeof error === "object" && error !== null && "code" in error && error.code === "EPERM";
  }
}

export const cueLocalBuildUnavailableReason = Effect.fn(
  "cloud.server_self_update.cue_local_build_unavailable_reason",
)(function* (input: {
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly baseDir: string;
  readonly targetVersion: string;
  readonly isProcessAlive?: (pid: number) => boolean;
}) {
  const statusPath = input.path.join(input.baseDir, "runtime", CUE_SERVER_BUILD_STATUS_FILE);
  const raw = yield* input.fs.readFileString(statusPath).pipe(Effect.option);
  const record = Option.flatMap(raw, decodeCueServerBuildStatus);
  const isAlive = input.isProcessAlive ?? isLocalProcessAlive;

  if (Option.isSome(record)) {
    const status = record.value;
    const logSuffix = status.logPath?.trim() ? ` (log: ${status.logPath.trim()})` : "";
    if (status.version === input.targetVersion) {
      if (status.status === "building") {
        if (status.pid !== undefined && isAlive(status.pid)) {
          return `Cue ${input.targetVersion} is still building on this machine. Try again in a few minutes.`;
        }
        return `Cue ${input.targetVersion} build stopped unexpectedly on this machine${logSuffix}.`;
      }
      return `Cue ${input.targetVersion} failed to build on this machine${logSuffix}.`;
    }
    if (status.status === "building" && status.pid !== undefined && isAlive(status.pid)) {
      return `Cue ${input.targetVersion} is not installed on this machine (currently building ${status.version}).`;
    }
  }

  return `Cue ${input.targetVersion} is not published yet and is not building on this machine. If you just deployed, wait a few minutes for the GitHub server release workflow to finish, then try again.`;
});

const isPreflightBlocked = Schema.is(PinnedRuntimePreflightBlockedError);

export function resolveServerSelfUpdateCapability(input: {
  readonly desktopManaged: boolean;
  readonly launcherManaged: boolean;
}): ServerSelfUpdateCapability | null {
  if (input.desktopManaged) return "desktop-managed" as const;
  return input.launcherManaged ? ("boot-service" as const) : null;
}

export class ServerSelfUpdate extends Context.Service<
  ServerSelfUpdate,
  {
    readonly update: (
      input: ServerSelfUpdateInput,
      reportProgress?: (
        stage: ServerSelfUpdateProgressStage,
      ) => Effect.Effect<void, ServerSelfUpdateError>,
      onHandoffAccepted?: () => Effect.Effect<void>,
    ) => Effect.Effect<ServerSelfUpdateResult, ServerSelfUpdateError>;
    readonly commitDesktopUpdate: (
      requestId: string,
      onHandoffAccepted?: () => Effect.Effect<void>,
    ) => Effect.Effect<never, ServerSelfUpdateError>;
  }
>()("t3/cloud/selfUpdate/ServerSelfUpdate") {}

/**
 * A server starting from the runtime its launcher settled on means runtimes left by earlier
 * updates can go. The boot service says so through its IPC context. The SSH launcher and the
 * install script's `t3` start this home's pinned runtime directly, without one.
 */
export const pruneRuntimes = Effect.fn("cloud.server_self_update.prune")(function* (input: {
  readonly baseDir: string;
  readonly managed: boolean;
  readonly staged?: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const executablePath = yield* HostProcess.ExecutablePath;
  const { entryPath } = pinnedRuntimePaths(path, input.baseDir, packageJson.version, platform);
  // The executable path is resolved, so it names the real path of a symlinked T3 home.
  const realEntryPath = yield* fs.realPath(entryPath).pipe(Effect.orElseSucceed(() => entryPath));
  if (!input.managed && executablePath !== entryPath && executablePath !== realEntryPath) {
    return [];
  }
  const unitPath = yield* bootServiceUnitPath();
  // A stopped service's unit still names the launcher runtime it will start.
  const unit =
    unitPath === undefined
      ? Option.none<string>()
      : yield* fs.readFile(unitPath).pipe(Effect.map(decodeServiceUnit), Effect.option);
  const program = Option.flatMapNullishOr(unit, bootServiceProgramOf);
  // The unit may name it through another spelling of a symlinked T3 home.
  const references = Option.isNone(program)
    ? []
    : [
        program.value,
        yield* fs.realPath(program.value).pipe(Effect.orElseSucceed(() => program.value)),
      ];
  const removed = yield* prunePinnedRuntimes({
    baseDir: input.baseDir,
    keep: input.staged === undefined ? [packageJson.version] : [packageJson.version, input.staged],
    ...(input.managed && input.staged === undefined
      ? { preserveUpdateFor: packageJson.version }
      : {}),
    references,
  });
  if (removed.length > 0) {
    yield* Effect.logInfo("Removed unused t3 runtimes.", { versions: removed });
  }
  return removed;
});

/** The client checks this when planning; the host checks again because its database may have
 * moved on since (another client updated it). Stable and Nightly each build their own commits,
 * so crossing tracks needs the target release to know every migration this database holds. */
export function trackSwitchBlockReason(input: {
  readonly serverVersion: string;
  readonly targetVersion: string;
  readonly targetDatabaseMigration: number | undefined;
  /** Read only for a crossing; undefined when the database cannot be read. */
  readonly databaseMigration: () => number | undefined;
}): string | null {
  if (!crossesReleaseTrack(input.serverVersion, input.targetVersion)) return null;
  const databaseMigration = input.databaseMigration();
  if (input.targetDatabaseMigration === undefined || databaseMigration === undefined) {
    return `Cannot confirm this database works with Cue ${input.targetVersion}. Switch tracks from Settings → About → Update track, which checks it first.`;
  }
  return input.targetDatabaseMigration < databaseMigration
    ? `This database has changes Cue ${input.targetVersion} does not support yet; it stays on this release.`
    : null;
}

export const make = Effect.fn("cloud.server_self_update.make")(function* () {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const desktopAppUpdate = yield* DesktopAppUpdate.DesktopAppUpdate;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const launcher = yield* ServiceLauncherClient.ServiceLauncherClient;
  const runner = yield* ProcessRunner.ProcessRunner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const httpClient = yield* HttpClient.HttpClient;
  const mirror = managedUpdateMirror(policy.document);
  const releaseBaseUrl =
    mirror?.feedUrl ??
    Option.getOrUndefined(yield* Config.String(CLI_RELEASE_BASE_URL_ENV).pipe(Config.option));
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const installing = yield* Ref.make(false);

  yield* pruneRuntimes({ baseDir: serverConfig.baseDir, managed: launcher.managed }).pipe(
    Effect.forkScoped,
  );

  const capability: ServerSelfUpdateCapability | null =
    serverConfig.mode === "desktop" ? "desktop-managed" : launcher.managed ? "boot-service" : null;
  const failWith = (reason: string, cause?: unknown) =>
    cause === undefined
      ? new ServerSelfUpdateError({ reason })
      : new ServerSelfUpdateError({ reason, cause });

  const crossesTrackUnsafely = (input: ServerSelfUpdateInput) =>
    trackSwitchBlockReason({
      serverVersion: packageJson.version,
      targetVersion: input.targetVersion,
      targetDatabaseMigration: input.targetDatabaseMigration,
      databaseMigration: () => databaseMigrationHead(serverConfig.dbPath),
    });

  const update: ServerSelfUpdate["Service"]["update"] = Effect.fn(
    "cloud.server_self_update.update",
  )(function* (input, reportProgress = () => Effect.void, onHandoffAccepted = () => Effect.void) {
    const policyRefusal = managedUpdateRefusal(
      policy.document,
      capability === "boot-service" ? cliReleaseChannelOf(input.targetVersion.trim()) : undefined,
    );
    if (policyRefusal !== undefined) {
      return yield* failWith(policyRefusal);
    }
    if (capability === "desktop-managed") {
      const unsafeCrossing = input.channel === undefined ? null : crossesTrackUnsafely(input);
      if (unsafeCrossing !== null) return yield* failWith(unsafeCrossing);
      if (desktopAppUpdate.available) {
        return yield* desktopAppUpdate.run(reportProgress, {
          targetVersion: input.targetVersion,
          ...(input.channel === undefined ? {} : { channel: input.channel }),
        });
      }
      return yield* failWith(
        "This server is managed by the Cue desktop app on its machine; update the desktop app to update it.",
      );
    }
    // The target must accept the launcher that will run it, which can be older than this server.
    const launcherProtocol = launcher.protocol;
    if (capability === null || launcherProtocol === undefined) {
      return yield* failWith(
        "Remote updates require the Cue background service. Run `cue service install` on the server machine.",
      );
    }

    const unsafeCrossing = crossesTrackUnsafely(input);
    if (unsafeCrossing !== null) return yield* failWith(unsafeCrossing);
    const targetVersion = input.targetVersion.trim();
    if (!isExactServiceVersion(targetVersion)) {
      return yield* failWith(`'${targetVersion}' is not an exact Cue version.`);
    }
    // The pinned runtime lock serializes preparation. A click can wait for staging, but only
    // one request may hand off to the launcher.
    const stageOnly = input.stageOnly === true;
    if (yield* stageOnly ? Ref.get(installing) : Ref.getAndSet(installing, true)) {
      return yield* failWith("A server update is already in progress.");
    }

    return yield* Effect.gen(function* () {
      yield* reportProgress("downloading");
      const paths = yield* ensurePinnedRuntimeInstalled({
        baseDir: serverConfig.baseDir,
        version: targetVersion,
        fs,
        path,
        runner,
        httpClient,
        platform,
        arch,
        releaseBaseUrl,
        requirePublishedRelease: mirror !== undefined,
        validate: (runtime) =>
          runStagedServicePreflight({
            runner,
            runtime,
            targetVersion,
            databasePath: serverConfig.dbPath,
            launcherProtocol,
          }),
      }).pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            if (error._tag === "PinnedRuntimePreflightBlockedError") {
              return yield* failWith(error.reason, error);
            }
            if (mirror !== undefined && isUnpublishedRelease(error)) {
              return yield* failWith(
                `${mirror.organization}'s update mirror has no Cue ${targetVersion} for this machine.`,
                error,
              );
            }
            // Unpublished Cue beta builds (and legacy -cue.<timestamp> builds) are built on this
            // host; check real build status rather than assuming a 404 means a build is running.
            if (
              /-(?:beta|cue)\.\d+$/.test(targetVersion) &&
              (error.httpStatus === 404 || isUnpublishedRelease(error))
            ) {
              const reason = yield* cueLocalBuildUnavailableReason({
                fs,
                path,
                baseDir: serverConfig.baseDir,
                targetVersion,
              });
              return yield* failWith(reason, error);
            }
            const downloadFailure = [
              error.httpStatus === undefined ? undefined : `HTTP ${error.httpStatus}`,
              error.downloadHost === undefined ? undefined : `from ${error.downloadHost}`,
            ]
              .filter((part) => part !== undefined)
              .join(" ");
            return yield* failWith(
              `Could not prepare Cue ${targetVersion} while ${error.step}${downloadFailure ? ` (${downloadFailure})` : ""}.`,
              error,
            );
          }),
        ),
      );

      if (stageOnly) {
        return { targetVersion, method: "boot-service" as const };
      }
      yield* reportProgress("installing");
      const updateId = yield* Effect.uninterruptible(
        launcher.requestUpdate({ targetVersion, dbPath: serverConfig.dbPath }).pipe(
          Effect.mapError((error) =>
            failWith(
              error._tag === "ServiceLauncherRejectedError"
                ? error.reason
                : "Could not ask the service launcher to activate the prepared update.",
              error,
            ),
          ),
          // The launcher stops this server next; one from before its serving lock holds nothing
          // until the new server starts, so this marker is what an SSH launch waits on.
          Effect.tap(() =>
            DesktopUpdateMarker.publish(
              path.join(serverConfig.baseDir, "runtime", DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE),
            ).pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.ignore({ log: true })),
          ),
          Effect.tap(() => onHandoffAccepted()),
        ),
      );

      yield* Effect.logInfo("Server update prepared; handing off to the service launcher.", {
        updateId,
        targetVersion,
        runtimePath: paths.entryPath,
      });
      return { targetVersion, method: "boot-service" as const, updateId };
    }).pipe(Effect.onError(() => (stageOnly ? Effect.void : Ref.set(installing, false))));
  });

  const channel = cliReleaseChannelOf(packageJson.version);
  if (
    capability === "boot-service" &&
    launcher.protocol !== undefined &&
    serverConfig.devUrl === undefined &&
    channel !== "preview" &&
    managedUpdateRefusal(policy.document, channel) === undefined
  ) {
    let staged: string | undefined;
    // A refused runtime is deleted, so staging it again would download it every hour.
    let refused: string | undefined;
    const stageLatest = Effect.fn("cloud.server_self_update.stage_latest")(function* () {
      if ((yield* readAlwaysOn(secrets)) !== true) return;
      if (yield* Ref.get(installing)) return;
      const targetVersion = yield* mirror === undefined
        ? resolveNewestVersion(channel)
        : resolveMirrorVersion(mirror, channel);
      if (
        !isExactServiceVersion(targetVersion) ||
        targetVersion === refused ||
        compareExactServiceVersions(targetVersion, staged ?? packageJson.version) <= 0
      )
        return;
      yield* update({ targetVersion, stageOnly: true }).pipe(
        Effect.tapError((error) =>
          Effect.sync(() => {
            if (isPreflightBlocked(error.cause)) refused = targetVersion;
          }),
        ),
      );
      staged = targetVersion;
      yield* Effect.logInfo("Server update ready to install.", { targetVersion });
      // A long-running nightly service can see many releases between restarts.
      if (!(yield* Ref.get(installing))) {
        yield* pruneRuntimes({ baseDir: serverConfig.baseDir, managed: true, staged });
      }
    });
    yield* forkParked(
      stageLatest().pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not stage a server update.", { reason: error.message }),
        ),
        Effect.repeat(Schedule.spaced("1 hour")),
        Effect.delay("1 minute"),
      ),
    );
  }

  return ServerSelfUpdate.of({
    update,
    commitDesktopUpdate: Effect.fn("ServerSelfUpdate.commitDesktopUpdate")(
      function (requestId, onHandoffAccepted) {
        return desktopAppUpdate.commit(requestId, onHandoffAccepted);
      },
    ),
  });
});

export const layer = Layer.effect(ServerSelfUpdate, make()).pipe(
  Layer.provide(ProcessRunner.layer),
);

// The update outlives client sockets; progress offers to a closed queue are ignored.
export const updateProgressStream = (
  selfUpdate: ServerSelfUpdate["Service"],
  input: ServerSelfUpdateInput,
) =>
  Stream.callback<ServerSelfUpdateProgressEvent, ServerSelfUpdateError>((queue) => {
    const offer = (event: ServerSelfUpdateProgressEvent) =>
      Queue.offer(queue, event).pipe(Effect.ignore);

    return selfUpdate
      .update(input, (stage) => offer({ type: "progress", stage }))
      .pipe(
        Effect.flatMap((result) => offer({ type: "complete", result })),
        Effect.catchTags({
          ServerSelfUpdateError: (error) => Queue.fail(queue, error).pipe(Effect.ignore),
        }),
        Effect.andThen(Queue.end(queue).pipe(Effect.ignore)),
        Effect.forkDetach,
      );
  });
