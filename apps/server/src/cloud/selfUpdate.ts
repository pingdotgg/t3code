import {
  DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE,
  ServerSelfUpdateError,
  type ServerForkStatus,
  type ServerSelfUpdateCapability,
  type ServerSelfUpdateInput,
  type ServerSelfUpdateProgressEvent,
  type ServerSelfUpdateProgressStage,
  type ServerSelfUpdateResult,
} from "@t3tools/contracts";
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
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/http";

import {
  CLI_RELEASE_BASE_URL_ENV,
  cliReleaseChannelOf,
  crossesReleaseTrack,
} from "@t3tools/shared/cliRelease";
import {
  forkBuildCommitOf,
  forkUpdateTargetCommit,
  isForkBuildVersion,
} from "@t3tools/shared/forkBuild";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import * as DesktopAppUpdate from "../desktopUpdate/DesktopAppUpdate.ts";
import * as DesktopUpdateMarker from "../desktopUpdate/DesktopUpdateMarker.ts";
import * as ForkRuntime from "../fork/ForkRuntime.ts";
import { databaseMigrationHead } from "../persistence/databaseMigrationHead.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { managedUpdateMirror, managedUpdateRefusal } from "../policy/managedUpdates.ts";
import * as ProcessRunner from "../processRunner.ts";
import {
  ensurePinnedRuntimeInstalled,
  isUnpublishedRelease,
  pinnedRuntimePaths,
  prunePinnedRuntimes,
} from "./pinnedRuntime.ts";
import { bootServiceProgramOf, bootServiceUnitPath } from "./bootService.ts";
import { runStagedServicePreflight } from "./servicePreflight.ts";
import * as ServiceLauncherClient from "./serviceLauncherClient.ts";
import {
  decodeServiceUnit,
  isExactServiceVersion,
  type SupportedLauncherProtocol,
} from "./serviceProtocol.ts";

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
    /** The fork this server builds itself from and its newest commit; null on releases. */
    readonly forkStatus: Effect.Effect<ServerForkStatus | null, ServerSelfUpdateError>;
  }
>()("t3/cloud/selfUpdate/ServerSelfUpdate") {}

/**
 * A server starting from the runtime its launcher settled on means runtimes left by earlier
 * updates can go. The boot service says so through its IPC context. The SSH launcher and the
 * install script's `t3` start this home's pinned runtime directly, without one.
 */
export const pruneRuntimesOnStart = Effect.fn("cloud.server_self_update.prune_on_start")(
  function* (input: { readonly baseDir: string; readonly managed: boolean }) {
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
      keep: [packageJson.version],
      references,
    });
    if (removed.length > 0) {
      yield* Effect.logInfo("Removed unused t3 runtimes.", { versions: removed });
    }
    return removed;
  },
);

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
    return `Cannot confirm this database works with t3@${input.targetVersion}. Switch tracks from Settings → About → Update track, which checks it first.`;
  }
  return input.targetDatabaseMigration < databaseMigration
    ? `This database has changes t3@${input.targetVersion} does not support yet; it stays on this release.`
    : null;
}

export const make = Effect.fn("cloud.server_self_update.make")(function* () {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const desktopAppUpdate = yield* DesktopAppUpdate.DesktopAppUpdate;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const launcher = yield* ServiceLauncherClient.ServiceLauncherClient;
  const forkRuntime = yield* ForkRuntime.ForkRuntime;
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
  const inFlight = yield* Ref.make(false);

  yield* pruneRuntimesOnStart({ baseDir: serverConfig.baseDir, managed: launcher.managed }).pipe(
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

  /**
   * Read on each use: `t3 fork` on this machine changes it while the server runs. A desktop app
   * updates through its own feed, so its server never follows a fork.
   */
  const forkSource =
    capability === "desktop-managed"
      ? Effect.succeed(Option.none<ForkRuntime.ForkSource>())
      : ForkRuntime.readForkSource(serverConfig.baseDir).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.mapError((error) => failWith(error.reason, error)),
        );

  // Several clients ask at once, and each answer reads the repository over the network.
  const [forkHead, forgetForkHead] = yield* Effect.cachedInvalidateWithTTL(
    Effect.gen(function* () {
      const source = yield* forkSource;
      if (Option.isNone(source)) return undefined;
      const head = yield* forkRuntime
        .resolveHead(source.value)
        .pipe(Effect.option, Effect.map(Option.getOrUndefined));
      return { sourceKey: ForkRuntime.forkSourceKey(source.value), head };
    }),
    "30 seconds",
  );

  const forkStatus: ServerSelfUpdate["Service"]["forkStatus"] = Effect.gen(function* () {
    const source = yield* forkSource;
    if (Option.isNone(source)) return null;
    const sourceKey = ForkRuntime.forkSourceKey(source.value);
    let cached = yield* forkHead;
    // `t3 fork <other repository>` can change the source while this server keeps running.
    if (cached?.sourceKey !== sourceKey) {
      yield* forgetForkHead;
      cached = yield* forkHead;
    }
    const head = cached?.sourceKey === sourceKey ? cached.head : undefined;
    return {
      sourceKey,
      label: ForkRuntime.forkSourceLabel(source.value),
      branch: source.value.branch,
      ...(head === undefined ? {} : { head }),
    };
  });

  /** Builds the fork's `commit` on this machine, ready for the launcher to try. */
  const prepareForkBuild = Effect.fn("cloud.server_self_update.prepare_fork_build")(function* (
    source: ForkRuntime.ForkSource,
    commit: string,
    launcherProtocol: SupportedLauncherProtocol,
  ) {
    const label = ForkRuntime.forkSourceLabel(source);
    if (policy.document?.limits?.updates !== undefined) {
      return yield* failWith(
        `${policy.document.organization} manages updates on this machine, so it cannot follow a fork.`,
      );
    }
    if (forkBuildCommitOf(packageJson.version) === commit) {
      return yield* failWith(`This server already runs that commit of ${label}.`);
    }
    // Only the branch's newest commit: a maintainer picks when to update, not which code runs.
    const head = yield* forkRuntime
      .resolveHead(source)
      .pipe(Effect.mapError((error) => failWith(error.reason, error)));
    if (head !== commit) {
      // The client's commit came from the cached answer, so the next one must be fresh.
      yield* forgetForkHead;
      return yield* failWith(`${label} has a newer commit. Check for updates again.`);
    }
    return yield* forkRuntime
      .prepare({
        source,
        commit,
        newerThan: packageJson.version,
        validate: (build) =>
          runStagedServicePreflight({
            runner,
            runtime: build.paths,
            targetVersion: build.version,
            databasePath: serverConfig.dbPath,
            launcherProtocol,
          }),
      })
      .pipe(Effect.mapError((error) => failWith(error.reason, error)));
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
        return yield* desktopAppUpdate.run(
          reportProgress,
          input.channel === undefined
            ? undefined
            : { channel: input.channel, targetVersion: input.targetVersion },
        );
      }
      return yield* failWith(
        "This server is managed by the T3 Code desktop app on its machine; update the desktop app to update it.",
      );
    }
    // The target must accept the launcher that will run it, which can be older than this server.
    const launcherProtocol = launcher.protocol;
    if (capability === null || launcherProtocol === undefined) {
      return yield* failWith(
        "Remote updates require the T3 Code background service. Run `t3 service install` on the server machine.",
      );
    }

    const fork = yield* forkSource;
    const forkCommit = forkUpdateTargetCommit(input.targetVersion);
    if (Option.isSome(fork) && forkCommit === undefined) {
      // Never a release over a fork: an older client reads this host as an outdated release.
      return yield* failWith(
        `This server follows the fork ${ForkRuntime.forkSourceLabel(fork.value)}. Update it from a T3 Code that knows forks, or run \`t3 update\` on that machine. To follow releases again, run \`t3 fork --reset\` there.`,
      );
    }
    if (Option.isNone(fork) && forkCommit !== undefined) {
      return yield* failWith("This server follows T3 Code releases, not a fork.");
    }
    const unsafeCrossing = forkCommit === undefined ? crossesTrackUnsafely(input) : null;
    if (unsafeCrossing !== null) return yield* failWith(unsafeCrossing);
    const requestedVersion = input.targetVersion.trim();
    // A fork's build can still be in the runtime store after `t3 fork --reset`.
    if (
      forkCommit === undefined &&
      (!isExactServiceVersion(requestedVersion) || isForkBuildVersion(requestedVersion))
    ) {
      return yield* failWith(`'${requestedVersion}' is not an exact t3 version.`);
    }
    if (yield* Ref.getAndSet(inFlight, true)) {
      return yield* failWith("A server update is already in progress.");
    }

    return yield* Effect.gen(function* () {
      yield* reportProgress("downloading");
      const forkBuild =
        Option.isSome(fork) && forkCommit !== undefined
          ? yield* prepareForkBuild(fork.value, forkCommit, launcherProtocol)
          : undefined;
      // A fork build's version is known only once it is built.
      const targetVersion = forkBuild?.version ?? requestedVersion;
      const paths =
        forkBuild?.paths ??
        (yield* ensurePinnedRuntimeInstalled({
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
          Effect.mapError((error) => {
            if (error._tag === "PinnedRuntimePreflightBlockedError") {
              return failWith(error.reason, error);
            }
            if (mirror !== undefined && isUnpublishedRelease(error)) {
              return failWith(
                `${mirror.organization}'s update mirror has no t3@${targetVersion} for this machine.`,
                error,
              );
            }
            const downloadFailure = [
              error.httpStatus === undefined ? undefined : `HTTP ${error.httpStatus}`,
              error.downloadHost === undefined ? undefined : `from ${error.downloadHost}`,
            ]
              .filter((part) => part !== undefined)
              .join(" ");
            return failWith(
              `Could not prepare t3@${targetVersion} while ${error.step}${downloadFailure ? ` (${downloadFailure})` : ""}.`,
              error,
            );
          }),
        ));

      if (input.stageOnly === true) {
        yield* Ref.set(inFlight, false);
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
    }).pipe(Effect.onError(() => Ref.set(inFlight, false)));
  });

  return ServerSelfUpdate.of({
    update,
    forkStatus,
    commitDesktopUpdate: Effect.fn("ServerSelfUpdate.commitDesktopUpdate")(
      function (requestId, onHandoffAccepted) {
        return desktopAppUpdate.commit(requestId, onHandoffAccepted);
      },
    ),
  });
});

export const layer = Layer.effect(ServerSelfUpdate, make()).pipe(
  Layer.provide(
    Layer.unwrap(
      Effect.gen(function* () {
        const { baseDir, logsDir } = yield* ServerConfig.ServerConfig;
        return ForkRuntime.layer({ baseDir, logsDir });
      }),
    ),
  ),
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
