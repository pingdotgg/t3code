import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import type {
  DesktopTelemetryRequestDesktopUpdate,
  DesktopUpdateRemoteOutcome,
} from "@t3tools/contracts/resourceTelemetry";
import * as Duration from "effect/Duration";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import { desktopUpdateChannelOf } from "@t3tools/shared/cliRelease";
import { compareSemverVersions } from "@t3tools/shared/semver";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopTelemetryPublisher from "../telemetry/DesktopTelemetryPublisher.ts";
import * as DesktopUpdates from "./DesktopUpdates.ts";
import {
  MAX_REMOTE_UPDATE_CHECKS,
  nextRemoteDesktopUpdateStep,
  offersNotAppliedVersion,
  normalizeRemoteUpdateReason,
  type RemoteDesktopUpdateAttempts,
} from "./remoteUpdateFlow.ts";

const { logInfo, logError } = DesktopObservability.makeComponentLogger("desktop-remote-updates");

const ACTION_RETRY_DELAY = Duration.millis(250);
const PREPARED_UPDATE_TTL = Duration.minutes(5);

interface PreparedUpdate {
  readonly requestId: string;
  readonly channel: DesktopTelemetryRequestDesktopUpdate["channel"];
  readonly targetVersion: DesktopTelemetryRequestDesktopUpdate["targetVersion"];
  readonly downloadedVersion: string;
  readonly automatic: boolean;
  readonly status: "prepared" | "committing" | "failed";
  readonly failureReason?: string;
  readonly expiresAt: number;
}

type CommitClaim =
  | { readonly _tag: "invalid" }
  | { readonly _tag: "failed"; readonly prepared: PreparedUpdate }
  | { readonly _tag: "committing" }
  | { readonly _tag: "claimed"; readonly prepared: PreparedUpdate };

export const listen = Effect.fn("DesktopRemoteUpdates.listen")(function* (
  hasActiveRecording: Effect.Effect<boolean>,
) {
  const updates = yield* DesktopUpdates.DesktopUpdates;
  const backends = yield* DesktopBackendPool.DesktopBackendPool;
  const publisher = yield* DesktopTelemetryPublisher.DesktopTelemetryPublisher;
  const activeRequestIdRef = yield* Ref.make(Option.none<string>());
  const requestControlRef = yield* Ref.make<{
    readonly active: Option.Option<{
      readonly requestId: string;
      readonly signal: Deferred.Deferred<void>;
    }>;
    readonly cancelledBeforeStart: ReadonlyArray<string>;
  }>({ active: Option.none(), cancelledBeforeStart: [] });
  const preparedUpdateRef = yield* Ref.make(Option.none<PreparedUpdate>());

  const publishReport = (
    state: DesktopUpdateState,
    terminal?: {
      readonly outcome: DesktopUpdateRemoteOutcome;
      readonly reason?: string;
      readonly preparedRequestId?: string;
    },
    explicitRequestId?: string,
  ): Effect.Effect<void> => {
    const reason = normalizeRemoteUpdateReason(terminal?.reason);
    return Ref.get(activeRequestIdRef).pipe(
      Effect.flatMap((requestId) =>
        publisher.publishUpdateReport({
          version: 1,
          type: "desktopUpdateStatus",
          ...(explicitRequestId !== undefined
            ? { requestId: explicitRequestId }
            : Option.isSome(requestId)
              ? { requestId: requestId.value }
              : {}),
          ...(terminal === undefined ? {} : { outcome: terminal.outcome }),
          ...(terminal?.preparedRequestId === undefined
            ? {}
            : { preparedRequestId: terminal.preparedRequestId }),
          ...(reason ? { reason } : {}),
          state,
        }),
      ),
    );
  };

  // Check before the relay hold and again at commit in case desktop work started meanwhile.
  const refuseAutomaticInstall = Effect.fn("DesktopRemoteUpdates.refuseAutomaticInstall")(
    function* (state: DesktopUpdateState, requestId: string) {
      const running = yield* Effect.filter(yield* backends.list, (instance) =>
        instance.snapshot.pipe(Effect.map((snapshot) => snapshot.desiredRunning)),
      );
      let reason: string;
      if (yield* hasActiveRecording) {
        reason = "A browser recording is running.";
      } else if (running.length > 1) {
        reason = "Other backends are running, so this update waits to be installed by hand.";
      } else if (
        state.downloadedVersion !== null &&
        (yield* updates.hasFailedInstall(state.downloadedVersion))
      ) {
        reason = "This update failed to install. Retry it manually.";
      } else {
        return false;
      }
      yield* publishReport(state, { outcome: "failed", reason }, requestId);
      return true;
    },
  );

  const recordPreparedFailure = (requestId: string, reason: string) =>
    Ref.modify(preparedUpdateRef, (prepared) => {
      if (
        Option.isNone(prepared) ||
        prepared.value.requestId !== requestId ||
        prepared.value.status === "failed"
      ) {
        return [false, prepared] as const;
      }
      return [
        true,
        Option.some({ ...prepared.value, status: "failed" as const, failureReason: reason }),
      ] as const;
    });

  const clearActiveRequest = (requestId: string) =>
    Ref.update(activeRequestIdRef, (active) =>
      Option.isSome(active) && active.value === requestId ? Option.none() : active,
    );

  yield* Effect.scoped(
    Effect.gen(function* () {
      const { latest, changes } = yield* updates.subscribe;
      yield* publishReport(latest);
      yield* Stream.runForEach(changes, (state) =>
        Effect.gen(function* () {
          yield* publishReport(state);
          const prepared = yield* Ref.get(preparedUpdateRef);
          if (
            Option.isSome(prepared) &&
            prepared.value.status === "committing" &&
            state.errorContext === "install"
          ) {
            const reason = state.message ?? "The desktop app failed to install the update.";
            if (yield* recordPreparedFailure(prepared.value.requestId, reason)) {
              yield* publishReport(state, { outcome: "failed", reason }, prepared.value.requestId);
            }
          }
        }),
      );
    }),
  ).pipe(Effect.forkScoped);

  const handleRequest = (request: DesktopTelemetryRequestDesktopUpdate): Effect.Effect<void> =>
    Effect.scoped(
      Effect.gen(function* () {
        const cancellation = yield* Deferred.make<void>();
        const shouldStart = yield* Ref.modify(requestControlRef, (control) => {
          if (control.cancelledBeforeStart.includes(request.requestId)) {
            return [
              false,
              {
                ...control,
                cancelledBeforeStart: control.cancelledBeforeStart.filter(
                  (requestId) => requestId !== request.requestId,
                ),
              },
            ] as const;
          }
          return [
            true,
            {
              ...control,
              active: Option.some({ requestId: request.requestId, signal: cancellation }),
            },
          ] as const;
        });
        if (!shouldStart) return;

        const now = yield* Clock.currentTimeMillis;
        // One snapshot decides both clearing and reuse, so a replacement download landing between
        // two reads cannot report a stale preparation as busy.
        const state = yield* updates.getState;
        const prepared = yield* Ref.modify(preparedUpdateRef, (current) =>
          Option.isSome(current) &&
          current.value.status === "prepared" &&
          (current.value.expiresAt <= now ||
            // Someone asking for an update takes over from an automatic install that is still deciding.
            (current.value.automatic && request.automatic !== true) ||
            current.value.downloadedVersion !== state.downloadedVersion)
            ? ([Option.none<typeof current.value>(), Option.none()] as const)
            : ([current, current] as const),
        );
        if (Option.isSome(prepared) && prepared.value.status !== "failed") {
          if (
            prepared.value.status === "prepared" &&
            prepared.value.channel === request.channel &&
            prepared.value.targetVersion === request.targetVersion &&
            state.downloadedVersion === prepared.value.downloadedVersion
          ) {
            if (request.automatic && (yield* refuseAutomaticInstall(state, request.requestId))) {
              return;
            }
            yield* publishReport(
              state,
              { outcome: "ready-to-install", preparedRequestId: prepared.value.requestId },
              request.requestId,
            );
            return;
          }
          yield* publishReport(
            state,
            {
              outcome: "failed",
              reason: "A prepared desktop update is already in progress.",
            },
            request.requestId,
          );
          return;
        }
        yield* Ref.set(activeRequestIdRef, Option.some(request.requestId));
        yield* logInfo("remote update requested", {
          requestId: request.requestId,
          channel: request.channel,
        });
        // A switch saves its track first, so the step machine never sees the old track's offer.
        // The saved track is the user's intent and stays even if this request fails: a track saved
        // toward Stable never offers an older build outside a guarded switch.
        if (request.channel !== undefined) {
          // A reinstall restarts every backend, but the requesting server checked only its own
          // database. A WSL backend keeps its own, so cross tracks only where all can be checked.
          const current = yield* updates.getState;
          if (
            desktopUpdateChannelOf(current.currentVersion) !== request.channel &&
            (yield* backends.list).length > 1
          ) {
            yield* publishReport(
              current,
              {
                outcome: "failed",
                reason:
                  "This desktop app also runs WSL backends, whose databases a remote switch cannot check. Switch it on that machine.",
              },
              request.requestId,
            );
            return;
          }
          const switched = yield* Effect.raceFirst(
            updates.setChannel(request.channel, { minimumVersion: request.targetVersion }).pipe(
              Effect.as(true),
              Effect.catch((error) =>
                updates.getState.pipe(
                  Effect.flatMap((state) =>
                    publishReport(
                      state,
                      { outcome: "failed", reason: error.message },
                      request.requestId,
                    ),
                  ),
                  Effect.as(false),
                ),
              ),
            ),
            Deferred.await(cancellation).pipe(Effect.as(false)),
          );
          if (!switched) return;
          // A host already running the target only needed its track saved; installing a newer
          // build here would restart it without the dialog having said so.
          const state = yield* updates.getState;
          if (request.targetVersion === state.currentVersion) {
            yield* publishReport(state, { outcome: "up-to-date" }, request.requestId);
            return;
          }
        }
        const { latest, changes } = yield* updates.subscribe;
        const disabledReason = Option.getOrNull(yield* updates.disabledReason);
        let attempts: RemoteDesktopUpdateAttempts = { checks: 0, downloads: 0 };
        // Feed refreshes that left an offer behind the target.
        let staleAnswers = 0;
        // State events can precede reservation release; re-enqueue refused actions so they retry after release.
        const retries = yield* Queue.unbounded<void>();
        const retryLater = () =>
          Effect.sleep(ACTION_RETRY_DELAY).pipe(
            Effect.andThen(Queue.offer(retries, undefined)),
            Effect.asVoid,
            Effect.forkScoped,
          );

        // A host leaving its build's track may need an older build, down to the checked release;
        // the updater offers nothing below it.
        const crossing = (state: DesktopUpdateState) =>
          request.channel !== undefined &&
          request.targetVersion !== undefined &&
          desktopUpdateChannelOf(state.currentVersion) !== request.channel;
        const behindTarget = (version: string | null) => {
          const target = request.targetVersion;
          if (target === undefined || version === null) return false;
          // A stable client can update a nightly host without switching tracks. As in
          // the fleet planner, compare only the core version across tracks.
          return desktopUpdateChannelOf(version) === desktopUpdateChannelOf(target)
            ? compareSemverVersions(version, target) < 0
            : compareSemverVersions(version.replace(/[-+].*$/, ""), target.replace(/[-+].*$/, "")) <
                0;
        };
        const offerBehindTarget = (state: DesktopUpdateState) =>
          behindTarget(state.downloadedVersion ?? state.availableVersion);
        const step = Effect.fn("DesktopRemoteUpdates.step")(function* (
          state: DesktopUpdateState,
        ): Effect.fn.Return<boolean, never, Scope.Scope> {
          let next = nextRemoteDesktopUpdateStep(state, attempts, disabledReason);
          const stale =
            (next.action === "download" || next.action === "install") && offerBehindTarget(state);
          // A retry can run during a feed check, or before the download releases its reservation.
          if ((stale || next.action === "install") && (yield* updates.isActionActive)) {
            yield* retryLater();
            return false;
          }
          if (stale) {
            // A failed check also leaves the old offer in place, so one repeat proves nothing.
            // A download refreshes the feed itself. A check before it could use up the only good answer.
            next =
              staleAnswers < MAX_REMOTE_UPDATE_CHECKS
                ? { action: state.downloadedVersion === null ? "download" : "check" }
                : {
                    action: "done",
                    outcome: "failed",
                    reason: `The desktop app found no build of ${request.targetVersion}.`,
                  };
          }
          // Only the pollers may download without being asked: they know whether this machine is
          // always on and the network unmetered.
          if (request.automatic && next.action !== "install" && next.action !== "done") {
            next = {
              action: "done",
              outcome: "failed",
              reason: "The desktop app has no downloaded update ready to install.",
            };
          }
          switch (next.action) {
            case "wait":
              return false;
            case "check":
              attempts = { ...attempts, checks: attempts.checks + 1 };
              yield* updates.check("remote-update", { allowDowngrade: crossing(state) }).pipe(
                Effect.flatMap((result) => {
                  // A feed still offering the failed version emits no state change to step on.
                  if (result.checked) {
                    const behind = offerBehindTarget(result.state);
                    if (behind) staleAnswers += 1;
                    return behind || offersNotAppliedVersion(result.state)
                      ? Queue.offer(retries, undefined).pipe(Effect.asVoid)
                      : Effect.void;
                  }
                  attempts = { ...attempts, checks: attempts.checks - 1 };
                  return retryLater();
                }),
                Effect.forkScoped,
              );
              return false;
            case "download":
              attempts = { ...attempts, downloads: attempts.downloads + 1 };
              yield* updates
                .downloadAccepted((version) => !behindTarget(version))
                .pipe(
                  Effect.flatMap((result) => {
                    const behind = result.accepted && offerBehindTarget(result.state);
                    if (result.accepted && !behind) return Effect.void;
                    // Nothing was transferred.
                    attempts = { ...attempts, downloads: attempts.downloads - 1 };
                    if (behind) {
                      staleAnswers += 1;
                      return Queue.offer(retries, undefined).pipe(Effect.asVoid);
                    }
                    return retryLater();
                  }),
                  // Reserve the updater before a second queued step can run.
                  Effect.forkScoped({ startImmediately: true }),
                );
              return false;
            case "install": {
              if (state.downloadedVersion === null) {
                yield* publishReport(
                  state,
                  {
                    outcome: "failed",
                    reason: "The desktop app lost the downloaded update.",
                  },
                  request.requestId,
                );
                return true;
              }
              if (request.automatic && (yield* refuseAutomaticInstall(state, request.requestId))) {
                return true;
              }
              const downloadedVersion = state.downloadedVersion;
              const expiresAt =
                (yield* Clock.currentTimeMillis) + Duration.toMillis(PREPARED_UPDATE_TTL);
              // Check cancellation inside Ref.modify so a cancel completing before raceFirst
              // subscribes or before this write cannot leave a stale prepared entry.
              const prepared = yield* Ref.modify(preparedUpdateRef, (current) =>
                Deferred.isDoneUnsafe(cancellation)
                  ? ([false, current] as const)
                  : ([
                      true,
                      Option.some({
                        requestId: request.requestId,
                        channel: request.channel,
                        targetVersion: request.targetVersion,
                        downloadedVersion,
                        automatic: request.automatic === true,
                        status: "prepared" as const,
                        expiresAt,
                      }),
                    ] as const),
              );
              if (!prepared) return true;
              yield* publishReport(state, { outcome: "ready-to-install" }, request.requestId);
              yield* logInfo("remote update prepared", { requestId: request.requestId });
              return true;
            }
            case "done": {
              // A switch that leaves the host on its old track, or below its checked release, did
              // not reach it; a track-only host already at the release is done.
              const done =
                request.targetVersion !== undefined &&
                next.outcome === "up-to-date" &&
                (crossing(state) || behindTarget(state.currentVersion))
                  ? {
                      outcome: "failed" as const,
                      reason: `The desktop app found no build of ${request.targetVersion}.`,
                    }
                  : next;
              yield* publishReport(
                state,
                {
                  outcome: done.outcome,
                  ...(done.reason === undefined ? {} : { reason: done.reason }),
                },
                request.requestId,
              );
              yield* logInfo("remote update finished", {
                requestId: request.requestId,
                outcome: done.outcome,
                reason: done.reason ?? null,
              });
              return true;
            }
          }
        });

        yield* Effect.raceFirst(
          Effect.gen(function* () {
            if (yield* step(latest)) return;
            yield* Stream.merge(changes, Stream.fromQueue(retries)).pipe(
              Stream.mapEffect(() => updates.getState.pipe(Effect.flatMap(step))),
              Stream.takeUntil((done) => done),
              Stream.runDrain,
            );
          }),
          Deferred.await(cancellation),
        );
      }),
    ).pipe(
      Effect.ensuring(
        Effect.all(
          [
            clearActiveRequest(request.requestId),
            Ref.update(requestControlRef, (control) => ({
              ...control,
              active:
                Option.isSome(control.active) &&
                control.active.value.requestId === request.requestId
                  ? Option.none()
                  : control.active,
            })),
          ],
          { discard: true },
        ),
      ),
      Effect.catchCause((cause) =>
        logError("remote update request failed unexpectedly", {
          requestId: request.requestId,
          cause: String(cause),
        }),
      ),
    );

  yield* Stream.runForEach(publisher.updateRequests, handleRequest).pipe(Effect.forkScoped);

  yield* Stream.runForEach(publisher.updateCancellations, (cancellation) =>
    Effect.gen(function* () {
      const activeSignal = yield* Ref.modify(requestControlRef, (control) => {
        if (
          Option.isSome(control.active) &&
          control.active.value.requestId === cancellation.requestId
        ) {
          return [Option.some(control.active.value.signal), control] as const;
        }
        return [
          Option.none<Deferred.Deferred<void>>(),
          {
            ...control,
            cancelledBeforeStart: [
              ...control.cancelledBeforeStart.filter(
                (requestId) => requestId !== cancellation.requestId,
              ),
              cancellation.requestId,
            ],
          },
        ] as const;
      });
      if (Option.isSome(activeSignal)) {
        yield* Deferred.succeed(activeSignal.value, undefined);
      }
      const matchedPrepared = yield* Ref.modify(preparedUpdateRef, (prepared) => {
        if (Option.isNone(prepared) || prepared.value.requestId !== cancellation.requestId) {
          return [false, prepared] as const;
        }
        return [true, prepared.value.status === "prepared" ? Option.none() : prepared] as const;
      });
      if (matchedPrepared) {
        yield* Ref.update(requestControlRef, (control) => {
          return {
            ...control,
            cancelledBeforeStart: control.cancelledBeforeStart.filter(
              (requestId) => requestId !== cancellation.requestId,
            ),
          };
        });
      }
    }),
  ).pipe(Effect.forkScoped);

  yield* Stream.runForEach(publisher.updateCommits, (commit) =>
    Effect.gen(function* () {
      const current = yield* updates.getState;
      if (commit.automatic && (yield* refuseAutomaticInstall(current, commit.requestId))) return;
      const now = yield* Clock.currentTimeMillis;
      const claim = yield* Ref.modify(
        preparedUpdateRef,
        (prepared): readonly [CommitClaim, Option.Option<PreparedUpdate>] => {
          if (
            Option.isNone(prepared) ||
            prepared.value.requestId !== commit.requestId ||
            (prepared.value.status === "prepared" && prepared.value.expiresAt <= now)
          ) {
            return [{ _tag: "invalid" as const }, prepared] as const;
          }
          if (prepared.value.status === "failed") {
            return [{ _tag: "failed" as const, prepared: prepared.value }, prepared] as const;
          }
          if (prepared.value.status === "committing") {
            return [{ _tag: "committing" as const }, prepared] as const;
          }
          return [
            { _tag: "claimed" as const, prepared: prepared.value },
            Option.some({ ...prepared.value, status: "committing" as const }),
          ] as const;
        },
      );
      if (claim._tag === "invalid") {
        yield* publishReport(
          yield* updates.getState,
          {
            outcome: "failed",
            reason: "This desktop update is no longer prepared.",
          },
          commit.requestId,
        );
        return;
      }
      if (claim._tag === "failed") {
        yield* publishReport(
          current,
          {
            outcome: "failed",
            reason: claim.prepared.failureReason ?? "The desktop app failed to install the update.",
          },
          commit.requestId,
        );
        return;
      }
      if (claim._tag === "committing") {
        return;
      }
      yield* Ref.set(activeRequestIdRef, Option.some(commit.requestId));
      if (current.downloadedVersion !== claim.prepared.downloadedVersion) {
        const reason = "This desktop update is no longer prepared.";
        if (yield* recordPreparedFailure(commit.requestId, reason)) {
          yield* publishReport(current, { outcome: "failed", reason }, commit.requestId);
        }
        return;
      }
      const result = yield* updates.installPrepared(
        claim.prepared.downloadedVersion,
        commit.automatic,
      );
      if (
        !result.accepted &&
        result.state.downloadedVersion === claim.prepared.downloadedVersion &&
        (yield* updates.isInstallActive)
      ) {
        // Join the existing install; reconnect and target-version checks prove its handoff.
        yield* logInfo("remote update commit joining an in-progress install", {
          requestId: commit.requestId,
        });
        return;
      }
      if (!result.accepted || result.failed) {
        const reason = result.state.message ?? "The desktop app could not start the install.";
        if (yield* recordPreparedFailure(commit.requestId, reason)) {
          yield* publishReport(result.state, { outcome: "failed", reason }, commit.requestId);
        }
        return;
      }
      // Installation kills this backend; only transport loss followed by the target version proves handoff.
    }).pipe(
      Effect.ensuring(clearActiveRequest(commit.requestId)),
      Effect.catchCause((cause) =>
        logError("remote update commit failed unexpectedly", {
          requestId: commit.requestId,
          cause: String(cause),
        }),
      ),
    ),
  ).pipe(Effect.forkScoped);
});
