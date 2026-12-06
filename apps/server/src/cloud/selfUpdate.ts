import {
  DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE,
  DESKTOP_UPDATE_IN_PROGRESS_TTL_MS,
  ServerSelfUpdateError,
  type ServerSelfUpdateCapability,
  type ServerSelfUpdateInput,
  type ServerSelfUpdateProgressEvent,
  type ServerSelfUpdateProgressStage,
  type ServerSelfUpdateResult,
  type ServerUpdateStatus,
} from "@l3tools/contracts";
import * as HostProcess from "@l3tools/shared/HostProcess";
import {
  CLI_RELEASES_PAGE_URL,
  cliSelfUpdateUnsupportedReason,
  desktopUpdateVersionChangedReason,
} from "@l3tools/shared/cliRelease";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/http";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import * as DesktopAppUpdate from "../desktopUpdate/DesktopAppUpdate.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { managedUpdateRefusal } from "../policy/managedUpdates.ts";
import * as ProcessRunner from "../processRunner.ts";
import { bootServiceProgramOf, bootServiceUnitPath } from "./bootService.ts";
import { resolveLatestStableRelease } from "./latestRelease.ts";
import {
  ensurePinnedRuntimeInstalled,
  pinnedRuntimeFailureReason,
  pinnedRuntimePaths,
  prunePinnedRuntimes,
} from "./pinnedRuntime.ts";
import { runStagedServicePreflight } from "./servicePreflight.ts";
import * as ServiceLauncherClient from "./serviceLauncherClient.ts";
import {
  compareExactServiceVersions,
  decodeServiceUnit,
  isExactServiceVersion,
} from "./serviceProtocol.ts";

// Unauthenticated GitHub API calls are rate limited per IP; clients share this answer.
const LATEST_RELEASE_TTL = Duration.minutes(10);
const LATEST_RELEASE_FAILURE_TTL = Duration.minutes(1);
const LATEST_RELEASE_MAX_FAILURE_TTL = Duration.hours(1);

/**
 * Which updater this server offers. A boot service on a platform with published archives installs
 * updates itself; desktop-managed servers ask the desktop app when it can install updates.
 */
export function resolveServerSelfUpdateCapability(input: {
  readonly desktopManaged: boolean;
  readonly launcherManaged: boolean;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
}): ServerSelfUpdateCapability | null {
  if (input.desktopManaged) return "desktop-managed";
  return input.launcherManaged &&
    cliSelfUpdateUnsupportedReason(input.platform, input.arch) === undefined
    ? "boot-service"
    : null;
}

/** Why `capability` cannot install an update from a client, or undefined when it can. */
function serverSelfUpdateUnavailableReason(input: {
  readonly capability: ServerSelfUpdateCapability | null;
  readonly desktopAppUpdate: boolean;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
}): string | undefined {
  if (input.capability === "boot-service") return undefined;
  if (input.capability === "desktop-managed") {
    if (input.desktopAppUpdate) return undefined;
    return input.platform === "linux"
      ? "This server is run by the L3 Code desktop app on its machine. Update the desktop app there to update it."
      : `This server is run by the L3 Code desktop app on its machine, which does not update itself on ${input.platform}. Update it manually from ${CLI_RELEASES_PAGE_URL}.`;
  }
  return (
    cliSelfUpdateUnsupportedReason(input.platform, input.arch) ??
    "Remote updates need the L3 Code background service. Run `l3 service install` on the server machine, or run `l3 update` there."
  );
}

export class ServerSelfUpdate extends Context.Service<
  ServerSelfUpdate,
  {
    readonly status: Effect.Effect<ServerUpdateStatus>;
    readonly update: (
      input: ServerSelfUpdateInput,
      reportProgress?: (
        stage: ServerSelfUpdateProgressStage,
      ) => Effect.Effect<void, ServerSelfUpdateError>,
    ) => Effect.Effect<ServerSelfUpdateResult, ServerSelfUpdateError>;
    /** Installs a prepared desktop app update; success stops this server. */
    readonly commitDesktopUpdate: (
      requestId: string,
    ) => Effect.Effect<never, ServerSelfUpdateError>;
  }
>()("l3/cloud/selfUpdate/ServerSelfUpdate") {}

/**
 * A server starting from the runtime its launcher settled on means runtimes left by earlier
 * updates can go. The boot service says so through its IPC context. The SSH launcher and the
 * install script's `l3` start this home's pinned runtime directly, without one.
 */
export const pruneRuntimesOnStart = Effect.fn("cloud.server_self_update.prune_on_start")(
  function* (input: { readonly baseDir: string; readonly managed: boolean }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const executablePath = yield* HostProcess.ExecutablePath;
    const { entryPath } = pinnedRuntimePaths(path, input.baseDir, packageJson.version, platform);
    // The executable path is resolved, so it names the real path of a symlinked L3 home.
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
    // The unit may name it through another spelling of a symlinked L3 home.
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
      yield* Effect.logInfo("Removed unused l3 runtimes.", { versions: removed });
    }
    return removed;
  },
);

const encodeUpdateMarker = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Struct({ startedAt: Schema.Number, expiresAt: Schema.Number })),
);

/**
 * Makes SSH launches wait for the server that replaces this one instead of starting their own;
 * `l3 __ssh-helper update-remaining` reads it.
 */
const publishUpdateMarker = Effect.fn("cloud.server_self_update.publish_marker")(function* (
  markerFile: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const startedAt = yield* Clock.currentTimeMillis;
  // Renamed into place: a launch must never read a half-written marker.
  const temporary = `${markerFile}.tmp`;
  yield* fs.writeFileString(
    temporary,
    yield* encodeUpdateMarker({
      startedAt,
      expiresAt: startedAt + DESKTOP_UPDATE_IN_PROGRESS_TTL_MS,
    }),
  );
  yield* fs.rename(temporary, markerFile);
});

export const make = Effect.fn("cloud.server_self_update.make")(function* () {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const launcher = yield* ServiceLauncherClient.ServiceLauncherClient;
  const desktopAppUpdate = yield* DesktopAppUpdate.DesktopAppUpdate;
  const runner = yield* ProcessRunner.ProcessRunner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const httpClient = yield* HttpClient.HttpClient;
  const inFlight = yield* Ref.make(false);

  yield* pruneRuntimesOnStart({ baseDir: serverConfig.baseDir, managed: launcher.managed }).pipe(
    Effect.forkScoped,
  );

  const capability = resolveServerSelfUpdateCapability({
    desktopManaged: serverConfig.mode === "desktop",
    launcherManaged: launcher.managed,
    platform,
    arch,
  });
  const unavailableReason = serverSelfUpdateUnavailableReason({
    capability,
    desktopAppUpdate: desktopAppUpdate.available,
    platform,
    arch,
  });
  const failWith = (reason: string, cause?: unknown) =>
    cause === undefined
      ? new ServerSelfUpdateError({ reason })
      : new ServerSelfUpdateError({ reason, cause });

  const latestRelease = yield* Cache.makeWith(
    (_: void) =>
      resolveLatestStableRelease().pipe(Effect.provideService(HttpClient.HttpClient, httpClient)),
    {
      capacity: 1,
      // A failed check backs off briefly, or as long as GitHub asks within an hour.
      timeToLive: (exit) => {
        if (Exit.isSuccess(exit)) return LATEST_RELEASE_TTL;
        const retryAfter = Option.getOrUndefined(Exit.findErrorOption(exit))?.retryAfterMillis;
        return Duration.clamp(Duration.millis(retryAfter ?? 0), {
          minimum: LATEST_RELEASE_FAILURE_TTL,
          maximum: LATEST_RELEASE_MAX_FAILURE_TTL,
        });
      },
    },
  );

  const status: ServerSelfUpdate["Service"]["status"] = Effect.gen(function* () {
    const currentVersion = packageJson.version;
    const updaterReason = managedUpdateRefusal(policy.document) ?? unavailableReason;
    const latest = yield* Cache.get(latestRelease, undefined).pipe(Effect.result);
    const latestVersion = latest._tag === "Success" ? (latest.success ?? null) : null;
    return {
      currentVersion,
      latestVersion,
      updateAvailable:
        latestVersion !== null && compareExactServiceVersions(latestVersion, currentVersion) > 0,
      updater:
        capability === "desktop-managed"
          ? "desktop-managed"
          : updaterReason === undefined
            ? "boot-service"
            : "unsupported",
      ...(updaterReason === undefined ? {} : { updaterReason }),
      ...(latest._tag === "Failure" ? { checkError: latest.failure.reason } : {}),
    } satisfies ServerUpdateStatus;
  }).pipe(Effect.withSpan("ServerSelfUpdate.status"));

  const update: ServerSelfUpdate["Service"]["update"] = Effect.fn(
    "cloud.server_self_update.update",
  )(function* (input, reportProgress = () => Effect.void) {
    const policyRefusal = managedUpdateRefusal(policy.document);
    if (policyRefusal !== undefined) return yield* failWith(policyRefusal);
    // The desktop app prepares whatever its own feed offers; only the confirmed version may commit.
    if (capability === "desktop-managed" && unavailableReason === undefined) {
      const prepared = yield* desktopAppUpdate.run(reportProgress);
      if (
        prepared.desktopUpdateToken !== undefined &&
        prepared.targetVersion !== input.targetVersion.trim()
      ) {
        return yield* failWith(
          desktopUpdateVersionChangedReason(input.targetVersion.trim(), prepared.targetVersion),
        );
      }
      return prepared;
    }
    // The target must accept the launcher that will run it, which can be older than this server.
    const launcherProtocol = launcher.protocol;
    if (unavailableReason !== undefined || launcherProtocol === undefined) {
      return yield* failWith(
        unavailableReason ?? "The background service launcher is not reachable.",
      );
    }
    const targetVersion = input.targetVersion.trim();
    if (!isExactServiceVersion(targetVersion)) {
      return yield* failWith(`'${targetVersion}' is not an exact l3 version.`);
    }
    if (compareExactServiceVersions(targetVersion, packageJson.version) <= 0) {
      return yield* failWith(
        `l3@${targetVersion} is not newer than the running ${packageJson.version}; L3 Code never downgrades.`,
      );
    }
    // Only the stable release this server offers installs; a client cannot name another one.
    const offered = yield* Cache.get(latestRelease, undefined).pipe(
      Effect.mapError((error) => failWith(error.reason, error)),
    );
    if (offered !== targetVersion) {
      return yield* failWith(
        offered === undefined
          ? `l3@${targetVersion} is not a published L3 Code release.`
          : `l3@${targetVersion} is not the current L3 Code release (${offered}). Check for updates and confirm again.`,
      );
    }
    if (yield* Ref.getAndSet(inFlight, true)) {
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
        requireProvenance: true,
        validate: (runtime) =>
          runStagedServicePreflight({
            runner,
            runtime,
            targetVersion,
            databasePath: serverConfig.dbPath,
            launcherProtocol,
          }),
      }).pipe(
        Effect.mapError((error) =>
          error._tag === "PinnedRuntimePreflightBlockedError"
            ? failWith(error.reason, error)
            : failWith(pinnedRuntimeFailureReason(error, targetVersion), error),
        ),
      );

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
            publishUpdateMarker(
              path.join(serverConfig.baseDir, "runtime", DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE),
            ).pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.ignore({ log: true })),
          ),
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
    status,
    update,
    commitDesktopUpdate: Effect.fn("ServerSelfUpdate.commitDesktopUpdate")(function (requestId) {
      return desktopAppUpdate.commit(requestId);
    }),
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
