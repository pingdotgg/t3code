import {
  ServerSelfUpdateError,
  type DesktopUpdateState,
  type DesktopUpdateStatusReport,
  type ServerSelfUpdateProgressStage,
  type ServerSelfUpdateResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as RestartGuard from "../dispatchPair/RestartGuard.ts";
import * as LaunchFence from "../launchFence/LaunchFence.ts";
import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";

const DESKTOP_UPDATE_TIMEOUT = Duration.minutes(20);
const DESKTOP_INSTALL_TIMEOUT = Duration.minutes(2);

export const makeEnforcedUpdateCheck = Effect.gen(function* () {
  const fence = yield* LaunchFence.LaunchFence;
  if (!fence.enforced) return;
  const guard = Option.getOrUndefined(yield* Effect.serviceOption(RestartGuard.RestartGuard));
  const requireClosedFence = LaunchFence.requireValidClosedFence.pipe(
    Effect.provideService(LaunchFence.LaunchFence, fence),
    Effect.mapError(
      (error) =>
        new ServerSelfUpdateError({
          reason: error.message,
          ...(error.hold === undefined
            ? { cause: { state: error.cause } }
            : { launchFence: error.hold }),
        }),
    ),
  );

  return Effect.gen(function* () {
    const hold = yield* requireClosedFence;
    const work = yield* guard?.protectedWork ?? Effect.undefined;
    if (work === undefined || work.unreadable) {
      return yield* new ServerSelfUpdateError({
        reason: "The server's protected work could not be read.",
        launchFence: hold,
      });
    }
    if (!RestartGuard.isQuiet(work)) {
      const counts = [
        `working threads ${work.workingThreads}`,
        `running parts ${work.runningParts}`,
        `queued runs ${work.queuedRuns}`,
        `owed wakes ${work.owedWakes}`,
        `due scheduled tasks ${work.scheduledTasksDue}`,
        `pull request watches ${work.pullRequestWatches}`,
        `held runs ${work.heldRuns}`,
      ].join(", ");
      return yield* new ServerSelfUpdateError({
        reason: `This server still owes protected work (${counts}).`,
        launchFence: hold,
      });
    }
    yield* requireClosedFence;
  });
});

function desktopUpdateProgressStage(
  state: DesktopUpdateState,
): ServerSelfUpdateProgressStage | null {
  switch (state.status) {
    case "checking":
    case "available":
    case "downloading":
      return "downloading";
    case "downloaded":
      return "installing";
    default:
      return null;
  }
}

export class DesktopAppUpdate extends Context.Service<
  DesktopAppUpdate,
  {
    readonly available: boolean;
    readonly run: (
      reportProgress: (
        stage: ServerSelfUpdateProgressStage,
      ) => Effect.Effect<void, ServerSelfUpdateError>,
      trackSwitch?: DesktopTelemetryReceiver.DesktopTrackSwitch,
      options?: { readonly stageOnly: true },
    ) => Effect.Effect<ServerSelfUpdateResult, ServerSelfUpdateError>;
    /** Success stops the server; returns only on installation failure or timeout. */
    readonly commit: (
      requestId: string,
      onHandoffAccepted?: () => Effect.Effect<void>,
    ) => Effect.Effect<never, ServerSelfUpdateError>;
  }
>()("t3/desktopUpdate/DesktopAppUpdate") {}

export const make = Effect.fn("desktopUpdate.desktopAppUpdate.make")(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const random = yield* SecureRandom.SecureRandom;
  const receiver = yield* DesktopTelemetryReceiver.DesktopTelemetryReceiver;
  const checkEnforcedUpdate = yield* makeEnforcedUpdateCheck;
  const inFlight = yield* Ref.make(false);

  const available = config.mode === "desktop" && config.desktopTelemetryControlFd !== undefined;
  const failWith = (reason: string, cause?: unknown) =>
    cause === undefined
      ? new ServerSelfUpdateError({ reason })
      : new ServerSelfUpdateError({ reason, cause });

  const consumeReports = Effect.fn("DesktopAppUpdate.consumeReports")(function* (
    requestId: string,
    changes: Stream.Stream<DesktopUpdateStatusReport>,
    reportProgress: (
      stage: ServerSelfUpdateProgressStage,
    ) => Effect.Effect<void, ServerSelfUpdateError>,
    trackSwitch: boolean,
  ) {
    const lastStage = yield* Ref.make<ServerSelfUpdateProgressStage | null>(null);
    const emitStage = (
      stage: ServerSelfUpdateProgressStage | null,
    ): Effect.Effect<void, ServerSelfUpdateError> =>
      stage === null
        ? Effect.void
        : Ref.get(lastStage).pipe(
            Effect.flatMap((previous) =>
              previous === stage
                ? Effect.void
                : Ref.set(lastStage, stage).pipe(Effect.andThen(reportProgress(stage))),
            ),
          );

    const terminal = yield* changes.pipe(
      Stream.filter((report) => report.requestId === requestId),
      Stream.mapEffect(
        (report): Effect.Effect<Option.Option<DesktopUpdateStatusReport>, ServerSelfUpdateError> =>
          report.outcome === undefined
            ? emitStage(desktopUpdateProgressStage(report.state)).pipe(
                Effect.as(Option.none<DesktopUpdateStatusReport>()),
              )
            : Effect.succeedSome(report),
      ),
      Stream.filterMap(
        Option.match({
          onNone: () => Result.failVoid,
          onSome: Result.succeed,
        }),
      ),
      Stream.runHead,
    );
    if (Option.isNone(terminal)) {
      return yield* failWith("The desktop app stopped reporting its update.");
    }

    const report = terminal.value;
    if (report.outcome === "ready-to-install") {
      yield* emitStage("installing");
      const targetVersion =
        report.state.downloadedVersion ??
        report.state.availableVersion ??
        report.state.currentVersion;
      yield* Effect.logInfo("Desktop app update prepared for install.", {
        targetVersion,
      });
      yield* Ref.set(inFlight, false);
      return {
        targetVersion,
        method: "desktop-app" as const,
        desktopUpdateToken: report.preparedRequestId ?? requestId,
      };
    }
    if (report.outcome === "up-to-date") {
      // A switch's host already on the newest build of its track only saved the track.
      if (trackSwitch) {
        yield* Ref.set(inFlight, false);
        return { targetVersion: report.state.currentVersion, method: "desktop-app" as const };
      }
      return yield* failWith(
        `The RuCode desktop app on this machine is already up to date on ${report.state.currentVersion}.`,
      );
    }
    const reason = report.reason ?? report.state.message ?? "The desktop app update failed.";
    const mismatch = report.state.trackMismatch;
    if (mismatch !== undefined && reason === report.state.message) {
      return yield* new ServerSelfUpdateError({
        reason,
        trackMismatch: {
          buildChannel: mismatch.buildChannel,
          savedChannel: report.state.channel,
        },
      });
    }
    return yield* failWith(reason);
  });

  const run: DesktopAppUpdate["Service"]["run"] = Effect.fn("desktopUpdate.desktopAppUpdate.run")(
    function* (reportProgress, trackSwitch, options) {
      if (!available) {
        return yield* failWith(
          "This server was not started by the RuCode desktop app, so it cannot drive a desktop update.",
        );
      }
      if (yield* Ref.getAndSet(inFlight, true)) {
        return yield* failWith("A desktop app update is already in progress.");
      }

      return yield* Effect.scoped(
        Effect.gen(function* () {
          const requestId = yield* random
            .uuidV4()
            .pipe(
              Effect.mapError((error) =>
                failWith("Could not generate a desktop update request id.", error),
              ),
            );
          // Subscribe before requesting to catch fast reports.
          const { changes } = yield* receiver.desktopUpdates;
          if (options?.stageOnly !== true && checkEnforcedUpdate !== undefined) {
            yield* checkEnforcedUpdate;
          }
          yield* receiver
            .requestDesktopUpdate(requestId, trackSwitch)
            .pipe(
              Effect.mapError((error) =>
                failWith("Could not reach the RuCode desktop app on this machine.", error),
              ),
            );
          return yield* consumeReports(
            requestId,
            changes,
            reportProgress,
            trackSwitch !== undefined,
          ).pipe(
            Effect.onInterrupt(() => receiver.cancelDesktopUpdate(requestId).pipe(Effect.ignore)),
          );
        }),
      ).pipe(
        Effect.timeout(DESKTOP_UPDATE_TIMEOUT),
        Effect.catchTags({
          TimeoutError: () => failWith("The desktop app did not finish the update in time."),
        }),
        Effect.onError(() => Ref.set(inFlight, false)),
      );
    },
  );

  const commit: DesktopAppUpdate["Service"]["commit"] = Effect.fn(
    "desktopUpdate.desktopAppUpdate.commit",
  )(function* (requestId, onHandoffAccepted = () => Effect.void) {
    if (!available) {
      return yield* failWith("This server cannot commit a desktop app update.");
    }
    const terminal = yield* Effect.scoped(
      Effect.gen(function* () {
        const { latest, changes } = yield* receiver.desktopUpdates;
        const reports = Option.match(latest, {
          onNone: () => changes,
          onSome: (report) => Stream.concat(Stream.make(report), changes),
        });
        if (checkEnforcedUpdate !== undefined) yield* checkEnforcedUpdate;
        yield* Effect.uninterruptible(
          receiver.commitDesktopUpdate(requestId).pipe(
            Effect.mapError((error) => failWith("Could not reach the RuCode desktop app.", error)),
            Effect.tap(() => onHandoffAccepted()),
          ),
        );
        return yield* reports.pipe(
          Stream.filter((report) => report.requestId === requestId && report.outcome === "failed"),
          Stream.runHead,
          Effect.timeout(DESKTOP_INSTALL_TIMEOUT),
          Effect.catchTags({
            TimeoutError: () =>
              failWith("The desktop app did not report an install result in time."),
          }),
        );
      }),
    );
    if (Option.isNone(terminal)) {
      return yield* failWith("The desktop app stopped reporting the install.");
    }
    return yield* failWith(
      terminal.value.reason ??
        terminal.value.state.message ??
        "The desktop app failed to install the update.",
    );
  });

  return DesktopAppUpdate.of({ available, run, commit });
});

export const layer = Layer.effect(DesktopAppUpdate, make());
