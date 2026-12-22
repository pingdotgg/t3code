import {
  DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL,
  type ServerProvider,
  ServerSettingsError,
} from "@t3tools/contracts";
import { resolveServerBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Semaphore from "effect/Semaphore";
import * as Tracer from "effect/Tracer";

import * as ProviderHost from "./ProviderHost.ts";
import {
  applyUsageLimitsUpdate,
  makeUsageLimits,
  resolveUsageLimitsAfterProbe,
  usageProbeTime,
} from "./usageLimits.ts";
import type { ManagedServerProvider } from "./snapshot.ts";

interface ProviderSnapshotState {
  readonly snapshot: ServerProvider;
  readonly enrichmentGeneration: number;
  // null preserves an explicitly cleared plan across probes and enrichment.
  readonly usageAuthLabel: string | null | undefined;
  // Distinguishes a confirmed no-workspace sign-in (`workspaceId: null`) from an unknown one.
  readonly workspaceConfirmedNone: boolean;
  // Incremented whenever a check or usage probe commits a confirmed workspace reading.
  readonly workspaceReadingRevision: number;
  readonly checked: boolean;
  // False while an explicit refresh holds publication for its one-shot enrichment.
  readonly published: boolean;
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
    probed.installed &&
    known?.latestVersion &&
    !probed.versionAdvisory?.latestVersion &&
    known.currentVersion === currentVersion
    ? { ...probed, versionAdvisory: known }
    : probed;
}

const FAILED_CHECK_RECHECK_DELAY = "30 seconds";
// Bounds `provider.refresh` so a stalled or long-lived enrichment cannot wedge callers indefinitely.
const ENRICHMENT_REFRESH_TIMEOUT = Duration.seconds(25);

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
        /** Null confirms the account has no workspace; an omitted id is unknown. */
        readonly workspaceId?: string | null | undefined;
        readonly label?: string | undefined;
      };
    };

/** As in a usage probe, a null `workspaceId` confirms there is none. */
type ProviderCheckResult = Omit<ServerProvider, "auth"> & {
  readonly auth: Omit<ServerProvider["auth"], "workspaceId"> & {
    readonly workspaceId?: string | null | undefined;
  };
};

function workspaceIdentity(
  workspaceId: string | undefined,
  confirmedNone: boolean,
): string | null | undefined {
  return workspaceId ?? (confirmedNone ? null : undefined);
}

function identityDiffers(a: string | null | undefined, b: string | null | undefined): boolean {
  return a !== undefined && b !== undefined && a !== b;
}

function unpackProviderCheck(checked: ProviderCheckResult) {
  const { workspaceId, ...auth } = checked.auth;
  const probedSnapshot: ServerProvider = {
    ...checked,
    auth: workspaceId ? { ...auth, workspaceId } : auth,
  };
  return { probedSnapshot, confirmedNoWorkspace: workspaceId === null };
}

function unpackUsageLimitsProbe(result: UsageLimitsProbeResult) {
  if (result !== undefined && "usageLimits" in result) {
    return result;
  }
  return { usageLimits: result, auth: undefined };
}

export const makeManagedServerProvider = Effect.fn("makeManagedServerProvider")(function* <
  Settings,
>(input: {
  readonly resolveMaintenance: ManagedServerProvider["resolveMaintenance"];
  readonly getSettings: Effect.Effect<Settings, ServerSettingsError>;
  readonly streamSettings: Stream.Stream<Settings>;
  readonly haveSettingsChanged: (previous: Settings, next: Settings) => boolean;
  readonly initialSnapshot: (settings: Settings) => Effect.Effect<ServerProvider>;
  readonly checkProvider: Effect.Effect<ProviderCheckResult, ServerSettingsError>;
  readonly checkUsageLimits?: Effect.Effect<UsageLimitsProbeResult>;
  /** While usage reads probeFailed, the interval reruns only `checkUsageLimits`, not the full check. */
  readonly recoverUsageOnInterval?: boolean;
  /** Rereads shown usage windows on the interval; an undefined result keeps the current reading. */
  readonly refreshUsageOnInterval?: Effect.Effect<UsageLimitsProbeResult>;
  readonly invalidateUsageCache?: Effect.Effect<void>;
  readonly enrichSnapshot?: (input: {
    readonly settings: Settings;
    readonly snapshot: ServerProvider;
    readonly getSnapshot: Effect.Effect<ServerProvider>;
    readonly publishSnapshot: (snapshot: ServerProvider) => Effect.Effect<void>;
    /**
     * Releases explicit `refresh` callers waiting for this enrichment pass without exiting the
     * fiber. Use when `enrichSnapshot` also keeps a long-lived stream open after initial work.
     */
    readonly signalEnriched: Effect.Effect<void>;
  }) => Effect.Effect<void>;
  /**
   * Set true when `enrichSnapshot` performs bounded one-shot work (such as version-advisory
   * lookup) that explicit `refresh` callers should wait for before publishing.
   */
  readonly awaitEnrichmentOnRefresh?: boolean;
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
    workspaceConfirmedNone: false,
    workspaceReadingRevision: 0,
    checked: false,
    published: true,
  });
  const settingsRef = yield* Ref.make(initialSettings);
  const recheckPendingRef = yield* Ref.make(false);
  const refreshIntervalChanges = yield* Queue.sliding<void>(1);
  const enrichmentFiberRef = yield* Ref.make<Fiber.Fiber<void, unknown> | null>(null);
  const enrichmentBarrierRef = yield* Ref.make<{
    readonly generation: number;
    readonly done: Deferred.Deferred<void>;
  } | null>(null);
  const scope = yield* Effect.scope;
  const awaitEnrichmentOnRefresh =
    input.enrichSnapshot !== undefined && input.awaitEnrichmentOnRefresh === true;

  const publishPendingSnapshot = (generation: number) =>
    Ref.modify(snapshotStateRef, (state) =>
      state.enrichmentGeneration === generation && !state.published
        ? ([state.snapshot, { ...state, published: true }] as const)
        : ([null, state] as const),
    ).pipe(
      Effect.flatMap((snapshot) =>
        snapshot === null ? Effect.void : PubSub.publish(changesPubSub, snapshot),
      ),
    );

  const publishEnrichedSnapshot = Effect.fn("publishEnrichedSnapshot")(function* (
    generation: number,
    nextSnapshot: ServerProvider,
  ) {
    const snapshotToPublish = yield* Ref.modify(snapshotStateRef, (state) => {
      if (state.enrichmentGeneration !== generation) {
        return [null, state] as const;
      }
      // Enrichment must not revert usage updates or identity discovered after its input snapshot.
      const email =
        nextSnapshot.auth.email ??
        (nextSnapshot.auth.status === "authenticated" ? state.snapshot.auth.email : undefined);
      const workspaceId =
        nextSnapshot.auth.workspaceId ??
        (nextSnapshot.auth.status === "authenticated"
          ? state.snapshot.auth.workspaceId
          : undefined);
      const label =
        state.usageAuthLabel === undefined
          ? nextSnapshot.auth.label
          : (state.usageAuthLabel ?? undefined);
      const authChanged =
        email !== nextSnapshot.auth.email ||
        workspaceId !== nextSnapshot.auth.workspaceId ||
        label !== nextSnapshot.auth.label;
      const merged = withUsageLimits(
        authChanged
          ? (() => {
              const { email: _e, workspaceId: _w, label: _l, ...restAuth } = nextSnapshot.auth;
              return {
                ...nextSnapshot,
                auth: {
                  ...restAuth,
                  ...(email ? { email } : {}),
                  ...(workspaceId ? { workspaceId } : {}),
                  ...(label ? { label } : {}),
                },
              };
            })()
          : nextSnapshot,
        state.snapshot.usageLimits,
      );
      if (state.published && Equal.equals(state.snapshot, merged)) {
        return [null, state] as const;
      }
      return [merged, { ...state, snapshot: merged, published: true }] as const;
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
    const barrier =
      input.enrichSnapshot && snapshot.enabled
        ? { generation, done: yield* Deferred.make<void>() }
        : null;
    yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        // Publish the replacement barrier before interrupting the previous fiber so callers waiting
        // on the old barrier observe the new one instead of a transient null gap. Complete the
        // replaced barrier ourselves too in case the previous fiber is interrupted before its
        // `onExit` handler ever runs.
        const previousBarrier = yield* Ref.getAndSet(enrichmentBarrierRef, barrier);
        const releasePrevious =
          previousBarrier === null
            ? Effect.void
            : Deferred.succeed(previousBarrier.done, undefined).pipe(Effect.asVoid);
        const previousFiber = yield* Ref.getAndSet(enrichmentFiberRef, null);
        if (previousFiber) {
          yield* restore(Fiber.interrupt(previousFiber).pipe(Effect.ignore)).pipe(
            Effect.ensuring(releasePrevious),
          );
        } else {
          yield* releasePrevious;
        }

        if (!input.enrichSnapshot || !snapshot.enabled || barrier === null) {
          return;
        }

        const signalEnriched = publishPendingSnapshot(generation).pipe(
          Effect.ensuring(Deferred.succeed(barrier.done, undefined)),
          Effect.asVoid,
        );

        const fiber = yield* Effect.interruptible(
          input.enrichSnapshot({
            settings,
            snapshot,
            getSnapshot: Ref.get(snapshotStateRef).pipe(Effect.map((state) => state.snapshot)),
            publishSnapshot: (nextSnapshot) => publishEnrichedSnapshot(generation, nextSnapshot),
            signalEnriched,
          }),
        ).pipe(
          Effect.onExit((exit) =>
            (Exit.hasInterrupts(exit) ? Effect.void : publishPendingSnapshot(generation)).pipe(
              Effect.ensuring(Deferred.succeed(barrier.done, undefined)),
            ),
          ),
          Effect.ignoreCause({ log: true }),
          Effect.forkIn(scope),
        );

        yield* Ref.set(enrichmentFiberRef, fiber);
      }).pipe(
        Effect.onInterrupt(() =>
          publishPendingSnapshot(generation).pipe(
            Effect.ensuring(
              barrier === null
                ? Effect.void
                : Ref.update(enrichmentBarrierRef, (current) =>
                    current === barrier ? null : current,
                  ).pipe(Effect.andThen(Deferred.succeed(barrier.done, undefined)), Effect.asVoid),
            ),
          ),
        ),
      ),
    );
  });

  const applySnapshotBase = Effect.fn("applySnapshot")(function* (
    nextSettings: Settings,
    options?: {
      readonly forceRefresh?: boolean;
      readonly deferFailure?: boolean;
      readonly deferPublish?: boolean;
    },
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
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const { snapshot, generation } = yield* Ref.modify(snapshotStateRef, (state) => {
            const nextGeneration = state.enrichmentGeneration + 1;
            return [
              { snapshot: state.snapshot, generation: nextGeneration },
              { ...state, enrichmentGeneration: nextGeneration },
            ] as const;
          });
          yield* Ref.set(settingsRef, nextSettings);
          yield* restore(restartSnapshotEnrichment(nextSettings, snapshot, generation)).pipe(
            Effect.onInterrupt(() => publishPendingSnapshot(generation)),
          );
          return snapshot;
        }),
      );
    }

    // A probe without usage must not erase a report published while its I/O was in flight.
    const {
      snapshot: beforeProbe,
      workspaceConfirmedNone: beforeProbeConfirmedNone,
      workspaceReadingRevision: startWorkspaceRevision,
    } = yield* Ref.get(snapshotStateRef);
    const usageBeforeProbe = beforeProbe.usageLimits;
    const startEmail = beforeProbe.auth.email?.toLowerCase();
    const startWorkspace = workspaceIdentity(
      beforeProbe.auth.workspaceId,
      beforeProbeConfirmedNone,
    );
    const { probedSnapshot, confirmedNoWorkspace } = unpackProviderCheck(
      yield* input.checkProvider.pipe(
        Effect.provideService(DeferringFailedCheck, options?.deferFailure === true),
      ),
    );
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
    const deferPublish =
      options?.deferPublish === true &&
      input.enrichSnapshot !== undefined &&
      probedSnapshot.enabled;
    const nextSnapshot = yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const { snapshot, generation } = yield* Ref.modify(snapshotStateRef, (state) => {
          const nextGeneration = input.enrichSnapshot
            ? state.enrichmentGeneration + 1
            : state.enrichmentGeneration;
          // Failed reads retain limits only for the same account and original workspace.
          const previous = state.snapshot.auth;
          const previousWorkspace = workspaceIdentity(
            previous.workspaceId,
            state.workspaceConfirmedNone,
          );
          const incomingWorkspace = confirmedNoWorkspace ? null : probedSnapshot.auth.workspaceId;
          const concurrentWorkspaceCommit =
            state.workspaceReadingRevision !== startWorkspaceRevision;
          const concurrentAccountChange =
            identityDiffers(previous.email?.toLowerCase(), startEmail) ||
            previousWorkspace !== startWorkspace ||
            concurrentWorkspaceCommit;
          const concurrentSignedInChange =
            identityDiffers(previous.email?.toLowerCase(), startEmail) ||
            (previous.workspaceId !== undefined &&
              (previousWorkspace !== startWorkspace || concurrentWorkspaceCommit));
          // A usage refresh can commit a newer account or workspace while a full check is in flight.
          const staleAuthenticatedProbe =
            concurrentAccountChange &&
            probedSnapshot.enabled &&
            probedSnapshot.auth.status === "authenticated" &&
            probedSnapshot.auth.type === previous.type &&
            (identityDiffers(
              probedSnapshot.auth.email?.toLowerCase(),
              previous.email?.toLowerCase(),
            ) ||
              incomingWorkspace !== previousWorkspace);
          const staleSignedOutProbe =
            concurrentSignedInChange &&
            probedSnapshot.enabled &&
            probedSnapshot.installed &&
            previous.status === "authenticated" &&
            probedSnapshot.auth.status === "unauthenticated";
          const staleUnknownAuthProbe =
            concurrentSignedInChange &&
            probedSnapshot.enabled &&
            probedSnapshot.installed &&
            previous.status === "authenticated" &&
            probedSnapshot.auth.status === "unknown";
          if (staleAuthenticatedProbe || staleSignedOutProbe || staleUnknownAuthProbe) {
            const base = staleSignedOutProbe
              ? {
                  ...state.snapshot,
                  installed: probedSnapshot.installed,
                  version: probedSnapshot.version ?? state.snapshot.version,
                  ...(probedSnapshot.installedVersion !== undefined
                    ? { installedVersion: probedSnapshot.installedVersion }
                    : {}),
                }
              : staleUnknownAuthProbe
                ? { ...probedSnapshot, auth: previous }
                : (() => {
                    const {
                      email: _e,
                      workspaceId: _w,
                      label: _l,
                      ...restAuth
                    } = probedSnapshot.auth;
                    return {
                      ...probedSnapshot,
                      auth: {
                        ...restAuth,
                        ...(previous.email ? { email: previous.email } : {}),
                        ...(previous.workspaceId ? { workspaceId: previous.workspaceId } : {}),
                        ...(previous.label ? { label: previous.label } : {}),
                      },
                    };
                  })();
            const usageSnapshot = withUsageLimits(base, state.snapshot.usageLimits);
            const next = input.enrichSnapshot
              ? keepKnownLatestVersion(state.snapshot, usageSnapshot)
              : usageSnapshot;
            return [
              { snapshot: next, generation: nextGeneration },
              {
                snapshot: next,
                enrichmentGeneration: nextGeneration,
                usageAuthLabel: state.usageAuthLabel,
                workspaceConfirmedNone: state.workspaceConfirmedNone,
                workspaceReadingRevision: state.workspaceReadingRevision,
                checked: true,
                published: !deferPublish,
              },
            ] as const;
          }
          const switchedAccount =
            identityDiffers(
              probedSnapshot.auth.email?.toLowerCase(),
              previous.email?.toLowerCase(),
            ) || identityDiffers(incomingWorkspace, previousWorkspace);
          const usageLimits = switchedAccount
            ? probedSnapshot.usageLimits
            : probedSnapshot.usageLimits === undefined &&
                state.snapshot.usageLimits !== usageBeforeProbe
              ? state.snapshot.usageLimits
              : resolveUsageLimitsAfterProbe({
                  published: state.snapshot.usageLimits,
                  probed: probedSnapshot.usageLimits,
                  retainedWorkspace: incomingWorkspace !== undefined ? undefined : state.snapshot,
                });
          const workspaceId =
            switchedAccount ||
            confirmedNoWorkspace ||
            !usageLimits ||
            probedSnapshot.auth.status !== "authenticated" ||
            probedSnapshot.auth.type !== previous.type
              ? undefined
              : state.snapshot.auth.workspaceId;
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
          const next = input.enrichSnapshot
            ? keepKnownLatestVersion(state.snapshot, usageSnapshot)
            : usageSnapshot;
          const workspaceConfirmedNone =
            next.auth.workspaceId !== undefined
              ? false
              : confirmedNoWorkspace
                ? true
                : !switchedAccount &&
                    usageLimits !== undefined &&
                    probedSnapshot.auth.status === "authenticated" &&
                    probedSnapshot.auth.type === previous.type
                  ? state.workspaceConfirmedNone
                  : false;
          const workspaceReadingRevision =
            incomingWorkspace !== undefined
              ? state.workspaceReadingRevision + 1
              : state.workspaceReadingRevision;
          return [
            { snapshot: next, generation: nextGeneration },
            {
              snapshot: next,
              enrichmentGeneration: nextGeneration,
              usageAuthLabel,
              workspaceConfirmedNone,
              workspaceReadingRevision,
              checked: true,
              published: !deferPublish,
            },
          ] as const;
        });
        yield* Ref.set(settingsRef, nextSettings);
        if (input.retryCheckSoon !== undefined) {
          const retry = input.retryCheckSoon(snapshot);
          // Wake the interval loop so its next sleep matches this check, wherever the check ran.
          if ((yield* Ref.getAndSet(recheckPendingRef, retry)) !== retry) {
            yield* Queue.offer(refreshIntervalChanges, undefined);
          }
        }
        if (!deferPublish) {
          yield* PubSub.publish(changesPubSub, snapshot);
        }
        yield* restore(restartSnapshotEnrichment(nextSettings, snapshot, generation)).pipe(
          Effect.onInterrupt(() => publishPendingSnapshot(generation)),
        );
        return snapshot;
      }),
    );
    return nextSnapshot;
  });
  const applySnapshot = (
    nextSettings: Settings,
    options?: { readonly forceRefresh?: boolean; readonly deferPublish?: boolean },
  ) => refreshSemaphore.withPermits(1)(applySnapshotBase(nextSettings, options));

  // Providers call this on every token-usage tick, usually without changing the snapshot.
  const applyUsageLimits: ManagedServerProvider["applyUsageLimits"] = Effect.fnUntraced(
    function* (update) {
      const snapshotToPublish = yield* Ref.modify(snapshotStateRef, (state) => {
        const complete = update.complete && update.windows.length > 0;
        const previous = state.snapshot.usageLimits;
        const usageLimits = update.needsUsageAccess
          ? previous?.needsUsageAccess
            ? previous
            : { checkedAt: update.checkedAt, windows: [], needsUsageAccess: true as const }
          : complete
            ? makeUsageLimits(update)
            : applyUsageLimitsUpdate({ previous, update, checkedAt: update.checkedAt });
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
          state.published ? snapshot : null,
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

  const awaitEnrichment = Effect.fn("ManagedServerProvider.awaitEnrichment")(function* () {
    while (true) {
      const barrier = yield* Ref.get(enrichmentBarrierRef);
      if (barrier === null) return;
      const completed = yield* Deferred.await(barrier.done).pipe(
        Effect.timeoutOption(ENRICHMENT_REFRESH_TIMEOUT),
      );
      const current = yield* Ref.get(enrichmentBarrierRef);
      if (Option.isNone(completed)) {
        // Only publish if this exact generation is still active; if a newer refresh already
        // replaced it, wait on the replacement with its own deadline instead of flushing its probe.
        if (current !== barrier) continue;
        yield* publishPendingSnapshot(barrier.generation);
        return;
      }
      if (current === barrier) return;
    }
  });

  const refreshSnapshot = Effect.fn("refreshSnapshot")(function* () {
    const nextSettings = yield* input.getSettings;
    const probed = yield* applySnapshot(nextSettings, {
      forceRefresh: true,
      deferPublish: awaitEnrichmentOnRefresh,
    });
    if (!awaitEnrichmentOnRefresh) {
      return probed;
    }
    yield* awaitEnrichment();
    return yield* Ref.get(snapshotStateRef).pipe(Effect.map((state) => state.snapshot));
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
    const {
      snapshot: before,
      workspaceConfirmedNone: beforeConfirmedNone,
      workspaceReadingRevision: beforeWorkspaceRevision,
    } = yield* Ref.get(snapshotStateRef);
    if (!canRefreshUsage(before)) return;
    const { usageLimits: probed, auth: probedAuth } = unpackUsageLimitsProbe(
      yield* checkUsageLimits,
    );
    if (probed === undefined) return;
    const next = yield* Ref.modify(snapshotStateRef, (state) => {
      if (!state.snapshot.enabled || state.snapshot.auth.status === "unauthenticated") {
        return [null, state] as const;
      }
      const beforeWorkspace = workspaceIdentity(before.auth.workspaceId, beforeConfirmedNone);
      const currentWorkspace = workspaceIdentity(
        state.snapshot.auth.workspaceId,
        state.workspaceConfirmedNone,
      );
      const incomingWorkspace = probedAuth?.workspaceId;
      const concurrentSwitch =
        identityDiffers(
          state.snapshot.auth.email?.toLowerCase(),
          before.auth.email?.toLowerCase(),
        ) || identityDiffers(state.snapshot.auth.workspaceId, before.auth.workspaceId);
      // A check can also set, clear, or reconfirm the workspace mid-probe; an older reading must not undo it.
      const staleWorkspace =
        (currentWorkspace !== beforeWorkspace ||
          state.workspaceReadingRevision !== beforeWorkspaceRevision) &&
        currentWorkspace !== incomingWorkspace;
      if (concurrentSwitch || staleWorkspace) return [null, state] as const;
      const probedWorkspaceId = probedAuth?.workspaceId ?? undefined;
      const probedSwitched =
        probedAuth !== undefined &&
        (identityDiffers(
          probedAuth.email?.toLowerCase(),
          state.snapshot.auth.email?.toLowerCase(),
        ) ||
          identityDiffers(probedWorkspaceId, state.snapshot.auth.workspaceId));
      const workspaceCleared =
        probedAuth?.workspaceId === null && state.snapshot.auth.workspaceId !== undefined;
      const workspaceGained = probedWorkspaceId !== undefined && state.workspaceConfirmedNone;
      const identityChanged = probedSwitched || workspaceCleared || workspaceGained;
      const usageLimits = identityChanged
        ? probed
        : resolveUsageLimitsAfterProbe({
            published: state.snapshot.usageLimits,
            probed,
            retainedWorkspace: incomingWorkspace !== undefined ? undefined : state.snapshot,
          });
      const baseAuth = state.snapshot.auth;
      let nextAuth = baseAuth;
      if (probedSwitched && probedAuth) {
        const { email: _e, workspaceId: _w, label: _l, ...restAuth } = baseAuth;
        nextAuth = {
          ...restAuth,
          ...(probedAuth.email ? { email: probedAuth.email } : {}),
          ...(probedWorkspaceId ? { workspaceId: probedWorkspaceId } : {}),
          ...(probedAuth.label ? { label: probedAuth.label } : {}),
        };
      } else if (probedAuth) {
        const email = baseAuth.email ?? probedAuth.email;
        const workspaceId = workspaceCleared
          ? undefined
          : (baseAuth.workspaceId ?? probedWorkspaceId);
        const label = probedAuth.label ?? (workspaceGained ? undefined : baseAuth.label);
        if (
          email !== baseAuth.email ||
          workspaceId !== baseAuth.workspaceId ||
          label !== baseAuth.label
        ) {
          const { workspaceId: _w, label: _l, ...restAuth } = baseAuth;
          nextAuth = {
            ...restAuth,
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
        : (probedAuth?.label ?? (workspaceGained ? undefined : state.usageAuthLabel));
      const workspaceConfirmedNone =
        nextAuth.workspaceId !== undefined
          ? false
          : probedAuth?.workspaceId === null
            ? true
            : probedSwitched
              ? false
              : state.workspaceConfirmedNone;
      const workspaceReadingRevision =
        incomingWorkspace !== undefined
          ? state.workspaceReadingRevision + 1
          : state.workspaceReadingRevision;
      if (
        Equal.equals(state.snapshot, snapshot) &&
        usageAuthLabel === state.usageAuthLabel &&
        workspaceConfirmedNone === state.workspaceConfirmedNone &&
        usageProbeTime(state.snapshot) === usageProbeTime(snapshot)
      ) {
        return workspaceReadingRevision === state.workspaceReadingRevision
          ? ([null, state] as const)
          : ([null, { ...state, workspaceReadingRevision }] as const);
      }
      // Enrichment still running for the previous account must not republish its auth.
      const enrichmentGeneration = state.enrichmentGeneration + (identityChanged ? 1 : 0);
      const published = state.published || identityChanged;
      return [
        published ? snapshot : null,
        {
          ...state,
          snapshot,
          usageAuthLabel,
          workspaceConfirmedNone,
          workspaceReadingRevision,
          enrichmentGeneration,
          published,
        },
      ] as const;
    });
    if (next !== null) {
      yield* PubSub.publish(changesPubSub, next);
    }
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
                  ? usageRefreshSemaphore.withPermits(1)(
                      release.pipe(Effect.andThen(applyUsageLimitsProbe(checkUsageLimits))),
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

  const intervalUsageRead = (snapshot: ServerProvider) => {
    if (!snapshot.installed || snapshot.status !== "ready") return undefined;
    if (snapshot.auth.status !== "authenticated") return undefined;
    if (input.recoverUsageOnInterval && snapshot.usageLimits?.unavailable?.reason === "probeFailed")
      return input.checkUsageLimits;
    return snapshot.usageLimits?.windows.length ? input.refreshUsageOnInterval : undefined;
  };

  const needsProviderRefresh = (snapshot: ServerProvider) =>
    input.refreshOnInterval !== false &&
    (typeof input.refreshOnInterval !== "function" || input.refreshOnInterval(snapshot));

  const refreshOnInterval = Effect.fn("ManagedServerProvider.refreshOnInterval")(function* (
    deferFailure: boolean,
  ) {
    const { snapshot } = yield* Ref.get(snapshotStateRef);
    if (!snapshot.enabled) return;
    const usageRead = intervalUsageRead(snapshot);
    if (!usageRead) {
      if (needsProviderRefresh(snapshot)) {
        yield* applySnapshotBase(yield* input.getSettings, { forceRefresh: true, deferFailure });
      }
      return;
    }
    yield* usageRefreshSemaphore.withPermits(1)(applyUsageLimitsProbe(usageRead));
  });

  const shouldRefreshOnInterval = Effect.gen(function* () {
    const state = yield* Ref.get(snapshotStateRef);
    // A disabled instance has nothing to probe; a periodic check would only
    // republish a snapshot that differs in checkedAt.
    if (
      !state.snapshot.enabled ||
      (!intervalUsageRead(state.snapshot) && !needsProviderRefresh(state.snapshot))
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
        // oxlint-disable-next-line effecttsgo/race-first-with-sleep-to-timeout -- races the interval against a settings-change signal, not a timeout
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
  ).pipe(
    // Runs for the provider's lifetime; under this span every check would join one endless trace.
    Effect.updateContext(Context.omit(Tracer.ParentSpan)<never>),
    Effect.forkScoped,
  );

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
    refreshUsage: () => refreshUsage(),
    get streamChanges() {
      return Stream.fromPubSub(changesPubSub);
    },
  } satisfies ManagedServerProvider;
});
