import {
  DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL,
  type ServerProvider,
  ServerSettingsError,
} from "@t3tools/contracts";
import { resolveServerBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Fiber from "effect/Fiber";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Semaphore from "effect/Semaphore";

import * as ProviderHost from "./ProviderHost.ts";
import {
  applyUsageLimitsUpdate,
  makeUsageLimits,
  resolveUsageLimitsAfterProbe,
} from "./usageLimits.ts";
import type { ManagedServerProvider } from "./snapshot.ts";

interface ProviderSnapshotState {
  readonly snapshot: ServerProvider;
  readonly enrichmentGeneration: number;
  // null preserves an explicitly cleared plan across probes and enrichment.
  readonly usageAuthLabel: string | null | undefined;
  readonly checked: boolean;
}

function withUsageLimits(
  snapshot: ServerProvider,
  usageLimits: ServerProvider["usageLimits"],
): ServerProvider {
  if (snapshot.usageLimits === usageLimits) {
    return snapshot;
  }
  const { usageLimits: _previous, ...rest } = snapshot;
  return usageLimits ? { ...rest, usageLimits } : rest;
}

// A probe cannot know the latest version, so until enrichment looks it up again, keep the last
// answer for the same installed version. Otherwise known updates blink out on every recheck.
function keepKnownLatestVersion(previous: ServerProvider, probed: ServerProvider): ServerProvider {
  const known = previous.versionAdvisory;
  const currentVersion =
    probed.installedVersion !== undefined ? probed.installedVersion : probed.version;
  return probed.enabled &&
    known?.latestVersion &&
    !probed.versionAdvisory?.latestVersion &&
    known.currentVersion === currentVersion
    ? { ...probed, versionAdvisory: known }
    : probed;
}

const FAILED_CHECK_RECHECK_DELAY = "30 seconds";

/**
 * True inside a `checkProvider` whose failure over a ready provider is discarded for a recheck.
 * A provider that also records check results in its own state must leave that failure out of it.
 */
export const DeferringFailedCheck = Context.Reference<boolean>("t3/provider/DeferringFailedCheck", {
  defaultValue: () => false,
});

type UsageLimitsProbeResult =
  | ServerProvider["usageLimits"]
  | {
      readonly usageLimits: ServerProvider["usageLimits"];
      readonly auth?: {
        readonly email?: string | undefined;
        readonly workspaceId?: string | undefined;
        readonly label?: string | undefined;
      };
    };

function unpackUsageLimitsProbe(result: UsageLimitsProbeResult) {
  if (result !== undefined && "usageLimits" in result) {
    return result;
  }
  return { usageLimits: result, auth: undefined };
}

type UsageProbeUpdate = readonly [
  { readonly accepted: boolean; readonly next: ServerProvider | null },
  ProviderSnapshotState,
];

export const makeManagedServerProvider = Effect.fn("makeManagedServerProvider")(function* <
  Settings,
>(input: {
  readonly resolveMaintenance: ManagedServerProvider["resolveMaintenance"];
  readonly getSettings: Effect.Effect<Settings, ServerSettingsError>;
  readonly streamSettings: Stream.Stream<Settings>;
  readonly haveSettingsChanged: (previous: Settings, next: Settings) => boolean;
  readonly initialSnapshot: (settings: Settings) => Effect.Effect<ServerProvider>;
  readonly checkProvider: Effect.Effect<ServerProvider, ServerSettingsError>;
  readonly checkUsageLimits?: Effect.Effect<UsageLimitsProbeResult>;
  /** While usage reads probeFailed, the interval reruns only `checkUsageLimits`, not the full check. */
  readonly recoverUsageOnInterval?: boolean;
  /**
   * Re-read usage with `checkUsageLimits` on every interval, not only after a failed probe.
   * A failed read after a successful one also runs the full check.
   */
  readonly pollUsageLimits?: boolean;
  readonly invalidateUsageCache?: Effect.Effect<void>;
  readonly enrichSnapshot?: (input: {
    readonly settings: Settings;
    readonly snapshot: ServerProvider;
    readonly getSnapshot: Effect.Effect<ServerProvider>;
    readonly publishSnapshot: (snapshot: ServerProvider) => Effect.Effect<void>;
  }) => Effect.Effect<void>;
  readonly refreshInterval?: Duration.Input;
  readonly refreshOnInterval?: boolean | ((snapshot: ServerProvider) => boolean);
  readonly checkProviderOnSettingsChange?: (previous: Settings, next: Settings) => boolean;
  /** A published check this accepts is retried after 30 seconds instead of the full interval. */
  readonly retryCheckSoon?: (snapshot: ServerProvider) => boolean;
}): Effect.fn.Return<
  ManagedServerProvider,
  ServerSettingsError,
  Scope.Scope | ProviderHost.ProviderHost
> {
  const host = yield* ProviderHost.ProviderHost;
  const refreshSemaphore = yield* Semaphore.make(1);
  const usageRefreshSemaphore = yield* Semaphore.make(1);
  const usageRefreshQueued = yield* Ref.make<symbol | null>(null);
  const lastUsageReadFailed = yield* Ref.make(false);
  const changesPubSub = yield* Effect.acquireRelease(
    PubSub.unbounded<ServerProvider>(),
    PubSub.shutdown,
  );
  const initialSettings = yield* input.getSettings;
  const initialSnapshot = yield* input.initialSnapshot(initialSettings);
  const snapshotStateRef = yield* Ref.make<ProviderSnapshotState>({
    snapshot: initialSnapshot,
    enrichmentGeneration: 0,
    usageAuthLabel: undefined,
    checked: false,
  });
  const settingsRef = yield* Ref.make(initialSettings);
  const recheckPendingRef = yield* Ref.make(false);
  const refreshIntervalChanges = yield* Queue.sliding<void>(1);
  const enrichmentFiberRef = yield* Ref.make<Fiber.Fiber<void, unknown> | null>(null);
  const scope = yield* Effect.scope;

  const publishEnrichedSnapshot = Effect.fn("publishEnrichedSnapshot")(function* (
    generation: number,
    nextSnapshot: ServerProvider,
  ) {
    const snapshotToPublish = yield* Ref.modify(snapshotStateRef, (state) => {
      if (state.enrichmentGeneration !== generation) {
        return [null, state] as const;
      }
      // Enrichment must not revert usage updates newer than its input snapshot.
      const merged = withUsageLimits(
        state.usageAuthLabel === undefined
          ? nextSnapshot
          : {
              ...nextSnapshot,
              auth: { ...nextSnapshot.auth, label: state.usageAuthLabel ?? undefined },
            },
        state.snapshot.usageLimits,
      );
      if (Equal.equals(state.snapshot, merged)) {
        return [null, state] as const;
      }
      return [merged, { ...state, snapshot: merged }] as const;
    });
    if (snapshotToPublish === null) {
      return;
    }
    yield* PubSub.publish(changesPubSub, snapshotToPublish);
  });

  const restartSnapshotEnrichment = Effect.fn("restartSnapshotEnrichment")(function* (
    settings: Settings,
    snapshot: ServerProvider,
    generation: number,
  ) {
    const previousFiber = yield* Ref.getAndSet(enrichmentFiberRef, null);
    if (previousFiber) {
      yield* Fiber.interrupt(previousFiber).pipe(Effect.ignore);
    }

    if (!input.enrichSnapshot || !snapshot.enabled) {
      return;
    }

    const fiber = yield* input
      .enrichSnapshot({
        settings,
        snapshot,
        getSnapshot: Ref.get(snapshotStateRef).pipe(Effect.map((state) => state.snapshot)),
        publishSnapshot: (nextSnapshot) => publishEnrichedSnapshot(generation, nextSnapshot),
      })
      .pipe(Effect.ignoreCause({ log: true }), Effect.forkIn(scope));

    yield* Ref.set(enrichmentFiberRef, fiber);
  });

  const applySnapshotBase = Effect.fn("applySnapshot")(function* (
    nextSettings: Settings,
    options?: { readonly forceRefresh?: boolean; readonly deferFailure?: boolean },
  ) {
    const previousSettings = yield* Ref.get(settingsRef);
    const settingsChanged =
      options?.forceRefresh === true || input.haveSettingsChanged(previousSettings, nextSettings);
    // Nothing watches credential files, so any settings apply rechecks a failed sign-in.
    const { snapshot: currentSnapshot } = yield* Ref.get(snapshotStateRef);
    const forceRefresh =
      options?.forceRefresh === true ||
      (currentSnapshot.enabled && currentSnapshot.auth.status === "unauthenticated");
    if (!forceRefresh && !settingsChanged) {
      yield* Ref.set(settingsRef, nextSettings);
      return yield* Ref.get(snapshotStateRef).pipe(Effect.map((state) => state.snapshot));
    }

    if (
      !forceRefresh &&
      input.checkProviderOnSettingsChange?.(previousSettings, nextSettings) === false
    ) {
      const state = yield* Ref.get(snapshotStateRef);
      const nextGeneration = state.enrichmentGeneration + 1;
      yield* Ref.set(snapshotStateRef, {
        ...state,
        enrichmentGeneration: nextGeneration,
      });
      yield* Ref.set(settingsRef, nextSettings);
      yield* restartSnapshotEnrichment(nextSettings, state.snapshot, nextGeneration);
      return state.snapshot;
    }

    // A probe without usage must not erase a report published while its I/O was in flight.
    const usageBeforeProbe = (yield* Ref.get(snapshotStateRef)).snapshot.usageLimits;
    const probedSnapshot = yield* input.checkProvider.pipe(
      Effect.provideService(DeferringFailedCheck, options?.deferFailure === true),
    );
    if (probedSnapshot.usageLimits !== undefined) {
      yield* Ref.set(
        lastUsageReadFailed,
        probedSnapshot.usageLimits.unavailable?.reason === "probeFailed",
      );
    }
    // One failed periodic check over a ready provider is often transient; recheck before showing it.
    if (
      options?.deferFailure === true &&
      probedSnapshot.status === "error" &&
      probedSnapshot.auth.status !== "unauthenticated"
    ) {
      const { snapshot } = yield* Ref.get(snapshotStateRef);
      if (snapshot.enabled && snapshot.status === "ready") {
        yield* Ref.set(recheckPendingRef, true);
        return snapshot;
      }
    }
    const { snapshot: nextSnapshot, generation: nextGeneration } = yield* Ref.modify(
      snapshotStateRef,
      (state) => {
        const generation = input.enrichSnapshot
          ? state.enrichmentGeneration + 1
          : state.enrichmentGeneration;
        // Failed reads retain limits only for the same account and original workspace.
        const previous = state.snapshot.auth;
        const differs = (a: string | undefined, b: string | undefined) =>
          a !== undefined && b !== undefined && a !== b;
        const switchedAccount =
          differs(probedSnapshot.auth.email?.toLowerCase(), previous.email?.toLowerCase()) ||
          (probedSnapshot.auth.workspaceId !== undefined &&
            probedSnapshot.auth.workspaceId !== previous.workspaceId);
        const usageLimits = switchedAccount
          ? probedSnapshot.usageLimits
          : probedSnapshot.usageLimits === undefined &&
              state.snapshot.usageLimits !== usageBeforeProbe
            ? state.snapshot.usageLimits
            : resolveUsageLimitsAfterProbe({
                published: state.snapshot.usageLimits,
                probed: probedSnapshot.usageLimits,
              });
        const workspaceId =
          usageLimits === probedSnapshot.usageLimits ? undefined : state.snapshot.auth.workspaceId;
        const usageAuthLabel =
          !switchedAccount && usageLimits?.checkedAt === state.snapshot.usageLimits?.checkedAt
            ? state.usageAuthLabel
            : undefined;
        const labeledProbe =
          usageAuthLabel === undefined
            ? probedSnapshot
            : {
                ...probedSnapshot,
                auth: { ...probedSnapshot.auth, label: usageAuthLabel ?? undefined },
              };
        const usageSnapshot = withUsageLimits(
          workspaceId && !probedSnapshot.auth.workspaceId
            ? { ...labeledProbe, auth: { ...labeledProbe.auth, workspaceId } }
            : labeledProbe,
          usageLimits,
        );
        const snapshot = input.enrichSnapshot
          ? keepKnownLatestVersion(state.snapshot, usageSnapshot)
          : usageSnapshot;
        return [
          { snapshot, generation },
          { snapshot, enrichmentGeneration: generation, usageAuthLabel, checked: true },
        ];
      },
    );
    yield* Ref.set(settingsRef, nextSettings);
    if (input.retryCheckSoon !== undefined) {
      const retry = input.retryCheckSoon(nextSnapshot);
      // Wake the interval loop so its next sleep matches this check, wherever the check ran.
      if ((yield* Ref.getAndSet(recheckPendingRef, retry)) !== retry) {
        yield* Queue.offer(refreshIntervalChanges, undefined);
      }
    }
    yield* PubSub.publish(changesPubSub, nextSnapshot);
    yield* restartSnapshotEnrichment(nextSettings, nextSnapshot, nextGeneration);
    return nextSnapshot;
  });
  const applySnapshot = (nextSettings: Settings, options?: { readonly forceRefresh?: boolean }) =>
    refreshSemaphore.withPermits(1)(applySnapshotBase(nextSettings, options));

  // Providers call this on every token-usage tick, usually without changing the snapshot.
  const applyUsageLimits: ManagedServerProvider["applyUsageLimits"] = Effect.fnUntraced(
    function* (update) {
      const snapshotToPublish = yield* Ref.modify(snapshotStateRef, (state) => {
        const complete = update.complete && update.windows.length > 0;
        const usageLimits = complete
          ? makeUsageLimits(update)
          : applyUsageLimitsUpdate({
              previous: state.snapshot.usageLimits,
              update,
              checkedAt: update.checkedAt,
            });
        const { auth } = state.snapshot;
        const label = update.windows.length > 0 ? update.authLabel : undefined;
        const relabel =
          (label !== undefined || (complete && state.usageAuthLabel !== undefined)) &&
          label !== auth.label;
        if (usageLimits === state.snapshot.usageLimits && !relabel) {
          return [null, state] as const;
        }
        const snapshot = withUsageLimits(
          relabel ? { ...state.snapshot, auth: { ...auth, label } } : state.snapshot,
          usageLimits,
        );
        return [
          snapshot,
          {
            ...state,
            snapshot,
            usageAuthLabel: label ?? (complete ? null : state.usageAuthLabel),
          },
        ] as const;
      });
      if (snapshotToPublish !== null) {
        yield* PubSub.publish(changesPubSub, snapshotToPublish);
      }
    },
  );

  const refreshSnapshot = Effect.fn("refreshSnapshot")(function* () {
    const nextSettings = yield* input.getSettings;
    return yield* applySnapshot(nextSettings, { forceRefresh: true });
  });

  const canRefreshUsage = (snapshot: ServerProvider) => {
    if (!snapshot.enabled) return false;
    if (input.checkUsageLimits !== undefined) {
      return snapshot.installed && snapshot.auth.status !== "unauthenticated";
    }
    return (
      snapshot.usageLimits !== undefined &&
      snapshot.usageLimits.unavailable?.reason !== "unsupported"
    );
  };

  const applyUsageLimitsProbe = Effect.fn("ManagedServerProvider.applyUsageLimitsProbe")(function* (
    checkUsageLimits: Effect.Effect<UsageLimitsProbeResult>,
  ) {
    const { snapshot: before } = yield* Ref.get(snapshotStateRef);
    if (!canRefreshUsage(before)) return false;
    const { usageLimits: probed, auth: probedAuth } = unpackUsageLimitsProbe(
      yield* checkUsageLimits,
    );
    if (probed === undefined) return false;
    const failed = probed.unavailable?.reason === "probeFailed";
    const { accepted, next } = yield* Ref.modify(snapshotStateRef, (state): UsageProbeUpdate => {
      const rejected = { accepted: false, next: null };
      if (!state.snapshot.enabled || state.snapshot.auth.status === "unauthenticated") {
        return [rejected, state];
      }
      const differs = (a: string | undefined, b: string | undefined) =>
        a !== undefined && b !== undefined && a !== b;
      const concurrentSwitch =
        differs(state.snapshot.auth.email?.toLowerCase(), before.auth.email?.toLowerCase()) ||
        differs(state.snapshot.auth.workspaceId, before.auth.workspaceId);
      if (concurrentSwitch) return [rejected, state];
      const probedSwitched =
        probedAuth !== undefined &&
        (differs(probedAuth.email?.toLowerCase(), state.snapshot.auth.email?.toLowerCase()) ||
          differs(probedAuth.workspaceId, state.snapshot.auth.workspaceId));
      const usageLimits = probedSwitched
        ? probed
        : resolveUsageLimitsAfterProbe({
            published: state.snapshot.usageLimits,
            probed,
          });
      const baseAuth = state.snapshot.auth;
      let nextAuth = baseAuth;
      if (probedSwitched && probedAuth) {
        const { email: _e, workspaceId: _w, label: _l, ...restAuth } = baseAuth;
        nextAuth = {
          ...restAuth,
          ...(probedAuth.email ? { email: probedAuth.email } : {}),
          ...(probedAuth.workspaceId ? { workspaceId: probedAuth.workspaceId } : {}),
          ...(probedAuth.label ? { label: probedAuth.label } : {}),
        };
      } else if (probedAuth) {
        const email = baseAuth.email ?? probedAuth.email;
        const workspaceId = baseAuth.workspaceId ?? probedAuth.workspaceId;
        const label = probedAuth.label ?? baseAuth.label;
        if (
          email !== baseAuth.email ||
          workspaceId !== baseAuth.workspaceId ||
          label !== baseAuth.label
        ) {
          nextAuth = {
            ...baseAuth,
            ...(email ? { email } : {}),
            ...(workspaceId ? { workspaceId } : {}),
            ...(label ? { label } : {}),
          };
        }
      }
      const snapshot = withUsageLimits(
        nextAuth === baseAuth ? state.snapshot : { ...state.snapshot, auth: nextAuth },
        usageLimits,
      );
      const usageAuthLabel = probedSwitched
        ? undefined
        : (probedAuth?.label ?? state.usageAuthLabel);
      if (Equal.equals(state.snapshot, snapshot) && usageAuthLabel === state.usageAuthLabel) {
        return [{ accepted: true, next: null }, state];
      }
      // Enrichment still running for the previous account must not republish its auth.
      const enrichmentGeneration = state.enrichmentGeneration + (probedSwitched ? 1 : 0);
      return [
        { accepted: true, next: snapshot },
        { ...state, snapshot, usageAuthLabel, enrichmentGeneration },
      ];
    });
    if (next !== null) {
      yield* PubSub.publish(changesPubSub, next);
    }
    // A result dropped for a concurrent account change says nothing about the current account.
    if (!accepted) return false;
    const failedBefore = yield* Ref.getAndSet(lastUsageReadFailed, failed);
    return failed && !failedBefore;
  });

  const refreshUsage = Effect.fn("ManagedServerProvider.refreshUsage")(function* () {
    const { snapshot } = yield* Ref.get(snapshotStateRef);
    if (!canRefreshUsage(snapshot)) return;
    // An in-flight refresh may have read cached usage, so one refresh waits behind it.
    const claim = Symbol();
    const release = Ref.update(usageRefreshQueued, (queued) => (queued === claim ? null : queued));
    const checkUsageLimits = input.checkUsageLimits;
    yield* Effect.uninterruptibleMask((restore) =>
      Ref.modify(usageRefreshQueued, (queued) => [queued !== null, queued ?? claim]).pipe(
        Effect.flatMap((held) =>
          held
            ? Effect.void
            : restore(
                checkUsageLimits
                  ? usageRefreshSemaphore
                      .withPermits(1)(
                        release.pipe(Effect.andThen(applyUsageLimitsProbe(checkUsageLimits))),
                      )
                      .pipe(
                        // Reads that just started failing may mean an expired session, which
                        // only the full check renews, as on the interval.
                        Effect.flatMap((startedFailing) =>
                          startedFailing && input.pollUsageLimits === true
                            ? refreshSemaphore.withPermits(1)(
                                input.getSettings.pipe(
                                  Effect.flatMap((settings) =>
                                    applySnapshotBase(settings, { forceRefresh: true }),
                                  ),
                                  Effect.asVoid,
                                ),
                              )
                            : Effect.void,
                        ),
                      )
                  : refreshSemaphore.withPermits(1)(
                      release.pipe(
                        Effect.andThen(input.invalidateUsageCache ?? Effect.void),
                        Effect.andThen(input.getSettings),
                        Effect.flatMap((settings) =>
                          applySnapshotBase(settings, { forceRefresh: true }),
                        ),
                      ),
                    ),
              ).pipe(Effect.onInterrupt(() => release)),
        ),
      ),
    );
  });

  const needsUsageCheck = (snapshot: ServerProvider) =>
    input.checkUsageLimits !== undefined &&
    snapshot.installed &&
    snapshot.status === "ready" &&
    snapshot.auth.status === "authenticated" &&
    (input.pollUsageLimits === true ||
      (input.recoverUsageOnInterval === true &&
        snapshot.usageLimits?.unavailable?.reason === "probeFailed"));

  const needsProviderRefresh = (snapshot: ServerProvider) =>
    input.refreshOnInterval !== false &&
    (typeof input.refreshOnInterval !== "function" || input.refreshOnInterval(snapshot));

  const refreshOnInterval = Effect.fn("ManagedServerProvider.refreshOnInterval")(function* (
    deferFailure: boolean,
  ) {
    const { snapshot } = yield* Ref.get(snapshotStateRef);
    if (!snapshot.enabled) return;
    if (!needsUsageCheck(snapshot) || !input.checkUsageLimits) {
      if (needsProviderRefresh(snapshot)) {
        yield* applySnapshotBase(yield* input.getSettings, { forceRefresh: true, deferFailure });
      }
      return;
    }
    const startedFailing = yield* applyUsageLimitsProbe(input.checkUsageLimits);
    // A failed read can mean the stored session expired or was revoked, which only the full
    // check can renew or detect. Run it when reads start failing, not on every interval. The
    // recheck a deferred failure scheduled (deferFailure is false then) always runs it.
    if (input.pollUsageLimits === true && (!deferFailure || startedFailing)) {
      yield* applySnapshotBase(yield* input.getSettings, { forceRefresh: true, deferFailure });
    }
  });

  const shouldRefreshOnInterval = Effect.gen(function* () {
    const state = yield* Ref.get(snapshotStateRef);
    // A disabled instance has nothing to probe; a periodic check would only
    // republish a snapshot that differs in checkedAt.
    if (
      !state.snapshot.enabled ||
      (!needsUsageCheck(state.snapshot) && !needsProviderRefresh(state.snapshot))
    ) {
      return false;
    }
    const instanceId = state.snapshot.instanceId;
    const [genericDemand, instanceDemand] = yield* Effect.all([
      host.shouldRunBackgroundWork({ type: "provider-status" }),
      host.shouldRunBackgroundWork({ type: "provider-status", instanceId }),
    ]);
    return genericDemand || instanceDemand;
  });

  const getRefreshInterval =
    input.refreshInterval !== undefined
      ? Effect.succeed(input.refreshInterval)
      : host.settings.get.pipe(
          Effect.map(
            (settings) =>
              resolveServerBackgroundActivitySettings(settings).providerHealthRefreshInterval,
          ),
          Effect.orElseSucceed(() => DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL),
        );

  if (input.refreshInterval === undefined) {
    const serverSettingsChanges = yield* host.settings.subscribe;
    yield* serverSettingsChanges.pipe(
      Stream.map((settings) =>
        Duration.toMillis(
          resolveServerBackgroundActivitySettings(settings).providerHealthRefreshInterval,
        ),
      ),
      Stream.changes,
      Stream.runForEach(() => Queue.offer(refreshIntervalChanges, undefined).pipe(Effect.asVoid)),
      Effect.forkScoped,
    );
  }

  // A failed check must not end this subscription: the next settings change
  // retries, like the periodic and initial checks below.
  yield* Stream.runForEach(input.streamSettings, (nextSettings) =>
    Effect.asVoid(applySnapshot(nextSettings)).pipe(Effect.ignoreCause({ log: true })),
  ).pipe(Effect.forkScoped);

  yield* Effect.forever(
    Effect.all([getRefreshInterval, Ref.get(recheckPendingRef)]).pipe(
      Effect.flatMap(([configuredInterval, recheckPending]) => {
        const refreshInterval =
          recheckPending && Duration.toMillis(Duration.fromInputUnsafe(configuredInterval)) > 0
            ? FAILED_CHECK_RECHECK_DELAY
            : configuredInterval;
        // @effect-diagnostics-next-line raceFirstWithSleepToTimeout:off - races the interval against a settings-change signal, not a timeout
        return Effect.raceFirst(
          Effect.sleep(
            Duration.toMillis(Duration.fromInputUnsafe(refreshInterval)) <= 0
              ? "60 seconds"
              : refreshInterval,
          ).pipe(Effect.as(true)),
          Queue.take(refreshIntervalChanges).pipe(Effect.as(false)),
        ).pipe(
          Effect.flatMap((intervalElapsed) =>
            intervalElapsed && Duration.toMillis(Duration.fromInputUnsafe(refreshInterval)) > 0
              ? shouldRefreshOnInterval.pipe(
                  Effect.flatMap((shouldRefresh) =>
                    shouldRefresh
                      ? Ref.set(recheckPendingRef, false).pipe(
                          Effect.andThen(
                            refreshSemaphore.withPermits(1)(refreshOnInterval(!recheckPending)),
                          ),
                        )
                      : Effect.void,
                  ),
                )
              : Effect.void,
          ),
        );
      }),
      Effect.ignoreCause({ log: true }),
    ),
  ).pipe(Effect.forkScoped);

  // Probes spawn provider CLIs; starting them during server startup slows the first client load.
  yield* (host.awaitServerReady ?? Effect.void).pipe(
    Effect.andThen(
      // Read under the lock, so a settings check in flight cannot be overwritten with older settings.
      refreshSemaphore.withPermits(1)(
        Ref.get(settingsRef).pipe(
          Effect.flatMap((settings) => applySnapshotBase(settings, { forceRefresh: true })),
        ),
      ),
    ),
    Effect.ignoreCause({ log: true }),
    Effect.forkScoped,
  );

  return {
    resolveMaintenance: input.resolveMaintenance,
    getSnapshot: Ref.get(snapshotStateRef).pipe(Effect.map((state) => state.snapshot)),
    isAwaitingFirstCheck: Ref.get(snapshotStateRef).pipe(Effect.map((state) => !state.checked)),
    refresh: input
      .resolveMaintenance({ fresh: true })
      .pipe(Effect.andThen(refreshSnapshot), Effect.tapError(Effect.logError), Effect.orDie),
    applyUsageLimits,
    refreshUsage: refreshUsage(),
    get streamChanges() {
      return Stream.fromPubSub(changesPubSub);
    },
  } satisfies ManagedServerProvider;
});
