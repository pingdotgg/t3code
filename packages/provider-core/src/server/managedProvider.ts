import type { ServerProvider } from "@t3tools/contracts/server";
import {
  DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL,
  ServerSettingsError,
} from "@t3tools/contracts/settings";
import { resolveServerBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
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
  usageCredentialKeys,
  usageProbeTime,
} from "./usageLimits.ts";
import type { ManagedServerProvider } from "./snapshot.ts";

interface ProviderSnapshotState {
  // A failed probe may report unknown auth while retaining the previous account’s models.
  readonly retainedAuth?: ServerProvider["auth"] | undefined;
  readonly snapshot: ServerProvider;
  readonly enrichmentGeneration: number;
  // null preserves an explicitly cleared plan across probes and enrichment.
  readonly usageAuthLabel: string | null | undefined;
  readonly checked: boolean;
  // False while an explicit refresh holds publication for its one-shot enrichment.
  readonly published: boolean;
}

function withUsageLimits(
  snapshot: ServerProvider,
  usageLimits: ServerProvider["usageLimits"],
  auth: ServerProvider["auth"],
): ServerProvider {
  if (snapshot.auth === auth && snapshot.usageLimits === usageLimits) return snapshot;
  if (auth !== snapshot.auth) {
    const credential = usageCredentialKeys.get(snapshot.auth);
    if (credential) usageCredentialKeys.set(auth, credential);
  }
  if (usageLimits) return { ...snapshot, auth, usageLimits };
  const { usageLimits: _previous, ...rest } = snapshot;
  return { ...rest, auth };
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

/**
 * Drops an unsupported reading that `auth` may have outgrown, such as an API key replaced by a
 * subscription. Keeping it through a failed read would also stop recovery and streamed windows.
 */
function limitsForSignIn(
  { auth: previous, usageLimits }: ServerProvider,
  auth: ServerProvider["auth"],
) {
  if (usageLimits?.unavailable?.reason !== "unsupported") return usageLimits;
  const signedOut = (value: ServerProvider["auth"]) => value.status === "unauthenticated";
  const changed =
    previous.endpointUnknown ||
    signedOut(previous) !== signedOut(auth) ||
    // A failed check omits the type and endpoint.
    (previous.type !== undefined && auth.type !== undefined && previous.type !== auth.type) ||
    (auth.status === "authenticated" &&
      !auth.endpointUnknown &&
      previous.endpoint !== auth.endpoint);
  return changed ? undefined : usageLimits;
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

export const PreviousModelCatalog = Context.Reference<ServerProvider | undefined>(
  "t3/provider/PreviousModelCatalog",
  { defaultValue: () => undefined },
);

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
  readonly modelCatalogMaxAge?: Duration.Duration;
  readonly refreshOnInterval?: boolean | ((snapshot: ServerProvider) => boolean);
  /** Counts the first interval from the end of the startup check instead of from creation. */
  readonly delayFirstInterval?: boolean;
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
    checked: false,
    published: true,
  });
  const settingsRef = yield* Ref.make(initialSettings);
  const recheckPendingRef = yield* Ref.make(false);
  const refreshIntervalChanges = yield* Queue.sliding<void>(1);
  const firstCheck = yield* Deferred.make<void>();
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
      // Enrichment must not revert usage updates newer than its input snapshot.
      const merged = withUsageLimits(
        nextSnapshot,
        state.snapshot.usageLimits,
        state.usageAuthLabel === undefined
          ? nextSnapshot.auth
          : { ...nextSnapshot.auth, label: state.usageAuthLabel ?? undefined },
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
      readonly pickerOpened?: boolean;
      readonly deferPublish?: boolean;
    },
  ) {
    const previousSettings = yield* Ref.get(settingsRef);
    const settingsChanged =
      options?.forceRefresh === true || input.haveSettingsChanged(previousSettings, nextSettings);
    // Nothing watches credential files, so any settings apply rechecks a failed sign-in.
    const {
      snapshot: currentSnapshot,
      retainedAuth,
      enrichmentGeneration,
    } = yield* Ref.get(snapshotStateRef);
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
    const usageBeforeProbe = (yield* Ref.get(snapshotStateRef)).snapshot.usageLimits;
    const probedSnapshot = yield* input.checkProvider.pipe(
      Effect.provideService(DeferringFailedCheck, options?.deferFailure === true),
      Effect.provideService(
        PreviousModelCatalog,
        retainedAuth
          ? { ...currentSnapshot, auth: retainedAuth }
          : input.modelCatalogMaxAge && currentSnapshot.status === "ready"
            ? currentSnapshot
            : undefined,
      ),
    );
    const latest = yield* Ref.get(snapshotStateRef);
    const differs = (a: string | undefined, b: string | undefined) =>
      a !== undefined && b !== undefined && a !== b;
    const { auth: latestAuth } = latest.snapshot;
    const { auth: probedAuth } = probedSnapshot;
    const switched =
      differs(probedAuth.email?.toLowerCase(), latestAuth.email?.toLowerCase()) ||
      differs(probedAuth.workspaceId, latestAuth.workspaceId);
    // Only a check that read the account reports usage, so what its auth lacks is gone.
    const readAccount = probedSnapshot.usageLimits !== undefined;
    const switchedLogin =
      switched ||
      (readAccount &&
        (probedAuth.type !== latestAuth.type ||
          (!probedAuth.endpointUnknown && probedAuth.endpoint !== latestAuth.endpoint)));
    // A usage read switched accounts during this check, so its result can be the old account's.
    const outdated =
      input.modelCatalogMaxAge !== undefined &&
      latest.enrichmentGeneration !== enrichmentGeneration &&
      (probedSnapshot.modelsRetained || switched);
    // One failed check over a ready provider is often transient; recheck before showing it.
    if (
      outdated ||
      (options?.deferFailure === true &&
        probedSnapshot.modelsRetained !== false &&
        !(probedSnapshot.modelsRetained && switchedLogin) &&
        (probedSnapshot.status === "error" ||
          (options.pickerOpened && probedSnapshot.modelsRetained)) &&
        probedAuth.status !== "unauthenticated" &&
        latest.snapshot.enabled &&
        latest.snapshot.status === "ready")
    ) {
      yield* Ref.set(recheckPendingRef, true);
      yield* Queue.offer(refreshIntervalChanges, undefined);
      // A missing list can still bring new defaults from a successful config read.
      if (probedSnapshot.modelsRetained && !outdated) {
        const retained = { ...latest.snapshot, models: probedSnapshot.models };
        yield* publishEnrichedSnapshot(enrichmentGeneration, retained);
        return retained;
      }
      return latest.snapshot;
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
          const switchedAccount =
            usageCredentialKeys.get(probedSnapshot.auth) !== usageCredentialKeys.get(previous) ||
            differs(probedSnapshot.auth.email?.toLowerCase(), previous.email?.toLowerCase()) ||
            differs(probedSnapshot.auth.workspaceId, previous.workspaceId);
          const usageLimits = switchedAccount
            ? probedSnapshot.usageLimits
            : probedSnapshot.usageLimits === undefined &&
                state.snapshot.usageLimits !== usageBeforeProbe
              ? state.snapshot.usageLimits
              : resolveUsageLimitsAfterProbe({
                  published: limitsForSignIn(state.snapshot, probedSnapshot.auth),
                  probed: probedSnapshot.usageLimits,
                  retainedWorkspace: probedSnapshot.auth.workspaceId ? undefined : state.snapshot,
                });
          const workspaceId =
            switchedAccount ||
            !usageLimits ||
            probedSnapshot.auth.status !== "authenticated" ||
            probedSnapshot.auth.type !== previous.type
              ? undefined
              : state.snapshot.auth.workspaceId;
          const usageAuthLabel =
            !switchedAccount && usageLimits?.checkedAt === state.snapshot.usageLimits?.checkedAt
              ? state.usageAuthLabel
              : undefined;
          let auth = probedSnapshot.auth;
          if (usageAuthLabel !== undefined) auth = { ...auth, label: usageAuthLabel ?? undefined };
          if (workspaceId && !auth.workspaceId) auth = { ...auth, workspaceId };
          const usageSnapshot = withUsageLimits(probedSnapshot, usageLimits, auth);
          const next = input.enrichSnapshot
            ? keepKnownLatestVersion(state.snapshot, usageSnapshot)
            : usageSnapshot;
          const retainedAuth = state.retainedAuth ?? previous;
          const sameLogin = auth.type === retainedAuth.type && auth.email === retainedAuth.email;
          return [
            { snapshot: next, generation: nextGeneration },
            {
              snapshot: next,
              retainedAuth: !next.modelsRetained
                ? undefined
                : auth.status !== "authenticated" && !readAccount
                  ? retainedAuth
                  : sameLogin
                    ? { ...retainedAuth, ...auth }
                    : auth,
              enrichmentGeneration: nextGeneration,
              usageAuthLabel,
              checked: true,
              published: !deferPublish,
            },
          ] as const;
        });
        yield* Ref.set(settingsRef, nextSettings);
        if (input.retryCheckSoon || input.modelCatalogMaxAge) {
          const retry = input.retryCheckSoon?.(snapshot) ?? false;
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
          state.snapshot,
          usageLimits,
          relabel ? { ...auth, label } : auth,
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

  const { modelCatalogMaxAge } = input;
  const refreshModelCatalog = modelCatalogMaxAge
    ? refreshSemaphore.withPermits(1)(
        Effect.gen(function* () {
          const { snapshot } = yield* Ref.get(snapshotStateRef);
          if (!snapshot.enabled || (snapshot.status !== "ready" && !snapshot.modelsRetained))
            return;
          const cutoff = DateTime.subtractDuration(yield* DateTime.now, modelCatalogMaxAge);
          if (snapshot.checkedAt <= DateTime.formatIso(cutoff)) {
            yield* applySnapshotBase(yield* input.getSettings, {
              forceRefresh: true,
              deferFailure: !(yield* Ref.get(recheckPendingRef)),
              pickerOpened: true,
            });
          }
        }),
      )
    : undefined;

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
    if (!canRefreshUsage(before)) return;
    const { usageLimits: probed, auth: probedAuth } = unpackUsageLimitsProbe(
      yield* checkUsageLimits,
    );
    if (probed === undefined) return;
    const next = yield* Ref.modify(snapshotStateRef, (state) => {
      if (!state.snapshot.enabled || state.snapshot.auth.status === "unauthenticated") {
        return [null, state] as const;
      }
      const differs = (a: string | undefined, b: string | undefined) =>
        a !== undefined && b !== undefined && a !== b;
      const concurrentSwitch =
        usageCredentialKeys.get(state.snapshot.auth) !== usageCredentialKeys.get(before.auth) ||
        differs(state.snapshot.auth.email?.toLowerCase(), before.auth.email?.toLowerCase()) ||
        differs(state.snapshot.auth.workspaceId, before.auth.workspaceId);
      if (concurrentSwitch) return [null, state] as const;
      const switchedFrom = (auth: ServerProvider["auth"]) =>
        differs(probedAuth?.email?.toLowerCase(), auth.email?.toLowerCase()) ||
        differs(probedAuth?.workspaceId, auth.workspaceId);
      const probedSwitched =
        switchedFrom(state.snapshot.auth) ||
        (state.retainedAuth !== undefined && switchedFrom(state.retainedAuth));
      const usageLimits = probedSwitched
        ? probed
        : resolveUsageLimitsAfterProbe({
            published: limitsForSignIn(state.snapshot, state.snapshot.auth),
            probed,
            retainedWorkspace: probedAuth?.workspaceId ? undefined : state.snapshot,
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
        probedSwitched && input.modelCatalogMaxAge
          ? {
              ...state.snapshot,
              // Bare custom slugs may have borrowed the old account’s capabilities.
              models: initialSnapshot.models,
              modelsRetained: false,
            }
          : state.snapshot,
        usageLimits,
        nextAuth,
      );
      const usageAuthLabel = probedSwitched
        ? undefined
        : (probedAuth?.label ?? state.usageAuthLabel);
      if (
        Equal.equals(state.snapshot, snapshot) &&
        usageAuthLabel === state.usageAuthLabel &&
        usageProbeTime(state.snapshot) === usageProbeTime(snapshot)
      ) {
        return [null, state] as const;
      }
      // Enrichment still running for the previous account must not republish its auth.
      const enrichmentGeneration = state.enrichmentGeneration + (probedSwitched ? 1 : 0);
      const published = state.published || probedSwitched;
      return [
        published ? snapshot : null,
        {
          ...state,
          snapshot,
          retainedAuth: probedSwitched ? undefined : state.retainedAuth,
          usageAuthLabel,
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
    // A deferred probe leaves a ready snapshot that would normally skip the full check.
    const recheck = modelCatalogMaxAge !== undefined && (yield* Ref.get(recheckPendingRef));
    // A picker or manual refresh may have completed the retry while this timer waited for the lock.
    if (modelCatalogMaxAge && !deferFailure && !recheck) return;
    const usageRead = recheck ? undefined : intervalUsageRead(snapshot);
    if (!usageRead) {
      if (recheck || needsProviderRefresh(snapshot)) {
        yield* applySnapshotBase(yield* input.getSettings, {
          forceRefresh: true,
          deferFailure: deferFailure && !recheck,
        });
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
      (!(modelCatalogMaxAge && (yield* Ref.get(recheckPendingRef))) &&
        !intervalUsageRead(state.snapshot) &&
        !needsProviderRefresh(state.snapshot))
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
                      ? // A catalog retry stays pending until a check has finished.
                        (modelCatalogMaxAge ? Effect.void : Ref.set(recheckPendingRef, false)).pipe(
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
    (loop) => (input.delayFirstInterval ? Effect.andThen(Deferred.await(firstCheck), loop) : loop),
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
    Effect.ensuring(Deferred.succeed(firstCheck, undefined)),
    Effect.forkScoped,
  );

  return {
    resolveMaintenance: input.resolveMaintenance,
    getSnapshot: Ref.get(snapshotStateRef).pipe(Effect.map((state) => state.snapshot)),
    isAwaitingFirstCheck: Ref.get(snapshotStateRef).pipe(Effect.map((state) => !state.checked)),
    refresh: Ref.get(snapshotStateRef).pipe(
      // Resolving can contact the vendor or spawn its CLI, which a disabled instance must not do.
      Effect.flatMap(({ snapshot }) =>
        snapshot.enabled ? input.resolveMaintenance({ fresh: true }) : Effect.void,
      ),
      Effect.andThen(refreshSnapshot),
      Effect.tapError(Effect.logError),
      Effect.orDie,
    ),
    refreshModelCatalog,
    applyUsageLimits,
    refreshUsage: () => refreshUsage(),
    get streamChanges() {
      return Stream.fromPubSub(changesPubSub);
    },
  } satisfies ManagedServerProvider;
});
