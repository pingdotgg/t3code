import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SynchronizedRef from "effect/SynchronizedRef";
import { AsyncResult, Atom } from "effect/reactivity";

import { observeServerTime } from "../clock.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import { connectionProjectionPhase, type PreparedConnection } from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as ConnectionWakeups from "../connection/wakeups.ts";
import { safeErrorLogAttributes } from "../errors/safeLog.ts";
import * as Persistence from "../platform/persistence.ts";
import { runCachePersistence } from "./cachePersistence.ts";
import {
  type EnvironmentRpcInput,
  subscribeDynamicWithInput,
  subscriptionRetryDelay,
} from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";
import * as ShellSnapshotLoader from "./shellSnapshotHttp.ts";
import type { DeferredShellSnapshot } from "./shellPullRequests.ts";
import {
  applyShellStreamEvents,
  type ShellStreamEvent,
  mergeShellSnapshotProjects,
  reuseUnchangedThreadShells,
  sameThreadPullRequests,
} from "./shellReducer.ts";
import { type EnvironmentCatalogState, enabledEnvironmentIds } from "./connections.ts";
import { followStreamInEnvironment } from "./runtime.ts";

interface GlobalShellPerfProbe {
  readonly onShellSynchronized?: (environmentId: string) => void;
}

function notifyShellSynchronized(environmentId: string): void {
  (
    globalThis as { readonly __t3PerfProbe?: GlobalShellPerfProbe }
  ).__t3PerfProbe?.onShellSynchronized?.(environmentId);
}

export type EnvironmentShellStatus = "empty" | "cached" | "synchronizing" | "live";

export interface EnvironmentShellState {
  readonly snapshot: Option.Option<OrchestrationV2ShellSnapshot>;
  readonly status: EnvironmentShellStatus;
  readonly error: Option.Option<string>;
  /**
   * Changes with each authoritative snapshot (not enrichment refreshes); 0 until the first one.
   * Thread families read for an older generation may miss changes from before the latest snapshot,
   * so they are read again.
   */
  readonly generation: number;
  readonly commandHistory?: {
    readonly rewind?: {
      readonly generation: number;
      readonly session: RpcSession | undefined;
      readonly bootstrap: boolean;
    };
    readonly synchronizedSession?: RpcSession;
  };
  /** True while a boot-cursor fast start is still hydrating the full cached shell in the background. */
  readonly cacheHydrating?: boolean;
  /** Sequences of the thread removals applied since the latest authoritative snapshot. */
  readonly removedAt: ReadonlyMap<ThreadId, number>;
}

interface ShellCommandDispatch {
  readonly session: RpcSession;
  readonly history: EnvironmentShellState["commandHistory"];
}

export interface ShellCommandReceipt {
  readonly value: { readonly sequence: number };
  readonly dispatched: ShellCommandDispatch | undefined;
}

export function shellCommandHistoryInvalidated(
  dispatched: ShellCommandDispatch | undefined,
  current: EnvironmentShellState["commandHistory"],
): boolean {
  if (dispatched === undefined || current === undefined) return false;
  const { session, history } = dispatched;
  const rewind = current.rewind;
  return (
    (rewind !== undefined &&
      rewind !== history?.rewind &&
      (!rewind.bootstrap || (rewind.session !== undefined && rewind.session !== session))) ||
    (current.synchronizedSession !== undefined &&
      current.synchronizedSession !== history?.synchronizedSession &&
      current.synchronizedSession !== session)
  );
}

const EMPTY_REMOVALS: ReadonlyMap<ThreadId, number> = new Map();
// Shared by every shell state, so a rebuilt one never reuses a generation another already used.
let lastShellGeneration = 0;

export const EMPTY_SHELL_STATE: EnvironmentShellState = {
  snapshot: Option.none(),
  status: "empty",
  error: Option.none(),
  generation: 0,
  removedAt: EMPTY_REMOVALS,
};

function shellStatusForSnapshot(
  snapshot: Option.Option<OrchestrationV2ShellSnapshot>,
): EnvironmentShellStatus {
  return Option.isSome(snapshot) ? "cached" : "empty";
}

function withoutDeferredPullRequests(value: DeferredShellSnapshot): OrchestrationV2ShellSnapshot {
  if (value.loadPullRequests === undefined) return value;
  const { loadPullRequests: _deferred, ...snapshot } = value;
  return snapshot;
}

const SHELL_SYNCHRONIZATION_ERROR_MESSAGE = msg("Could not synchronize environment data.");

/** @public The shell's sync error in the active language; other messages stay as they are. */
export function shellErrorText(error: string, resolve: M = mFallback): string {
  return error === SHELL_SYNCHRONIZATION_ERROR_MESSAGE ? resolve(error) : error;
}

/**
 * Replay does not refresh the older-settled cut, rows that left the newest window, or
 * projections the server rebuilt, so drift grows with the age of the last server snapshot.
 */
const CACHE_RESUME_MAX_AGE_MILLIS = 12 * 60 * 60 * 1000;

/**
 * Maximum idle wait for a live session's shell subscription to emit `synchronized` before
 * reloading. Bounds stalls where the socket's ping/pong stays alive while `subscribeShell` hangs.
 */
const SHELL_SYNC_COMPLETION_TIMEOUT = "30 seconds";

type ShellOriginIdentity = Omit<
  Persistence.ShellCacheOrigin,
  "snapshotAt" | "knownProjectIdentities"
>;

function originToShellIdentity(origin: Persistence.ShellCacheOrigin): ShellOriginIdentity {
  return {
    serverVersion: origin.serverVersion,
    databaseMigration: origin.databaseMigration,
    omitIdleSubagents: origin.omitIdleSubagents,
    omitOlderSettled: origin.omitOlderSettled,
  };
}

function withKnownProjectIdentities(
  origin: Persistence.ShellCacheOrigin,
  knownProjectIdentities: string | undefined,
): Persistence.ShellCacheOrigin {
  if (knownProjectIdentities === undefined) {
    if (origin.knownProjectIdentities === undefined) return origin;
    const { knownProjectIdentities: _previous, ...rest } = origin;
    return rest;
  }
  return origin.knownProjectIdentities === knownProjectIdentities
    ? origin
    : { ...origin, knownProjectIdentities };
}

type OpeningVerification =
  | { readonly kind: "matched"; readonly identity: ShellOriginIdentity }
  | { readonly kind: "mismatched"; readonly identity: ShellOriginIdentity | null }
  | { readonly kind: "rejected" };

const pollOpeningVerification = (verification: Deferred.Deferred<OpeningVerification>) =>
  Deferred.poll(verification).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeedNone,
        onSome: Effect.asSome,
      }),
    ),
  );

type ShellSubscribeInput = EnvironmentRpcInput<typeof ORCHESTRATION_V2_WS_METHODS.subscribeShell>;

interface ShellSubscription {
  readonly session: RpcSession;
  readonly attemptId: number;
  readonly input?: ShellSubscribeInput;
  /** What a snapshot from this subscription descends from; null when the server did not say. */
  readonly identity: ShellOriginIdentity | null;
  /** Set on pipelined opening sessions until initialConfig validates environmentId and flags. */
  readonly verification?: Deferred.Deferred<OpeningVerification>;
  /** Once an authoritative WS snapshot lands on this attempt, throughSequence must not advance past it. */
  readonly receivedAuthoritativeSnapshot?: boolean;
}

function shellIdentity(
  environment: Pick<ExecutionEnvironmentDescriptor, "serverVersion" | "databaseMigration">,
  flags: { readonly shellThreadFamilies?: boolean; readonly shellOlderSettled?: boolean },
): ShellOriginIdentity {
  const omitIdleSubagents = flags.shellThreadFamilies === true;
  return {
    serverVersion: environment.serverVersion,
    // Migrations rewrite projections without events, so a migrated server reloads.
    databaseMigration: environment.databaseMigration ?? null,
    omitIdleSubagents,
    omitOlderSettled: flags.shellOlderSettled === true && omitIdleSubagents,
  };
}

function sameConnection(left: PreparedConnection, right: PreparedConnection): boolean {
  const keys = Object.keys({ ...left, ...right }) as Array<keyof PreparedConnection>;
  return keys.every((key) => key === "httpAuthorization" || left[key] === right[key]);
}

/** Null for a server whose descriptor does not name its shell flags; only its config does. */
function descriptorShellIdentity(
  descriptor: ExecutionEnvironmentDescriptor | undefined,
): ShellOriginIdentity | null {
  if (descriptor?.capabilities.shellThreadFamilies === undefined) return null;
  return shellIdentity(descriptor, descriptor.capabilities);
}

function sameShellIdentity(left: ShellOriginIdentity, right: ShellOriginIdentity): boolean {
  return (
    left.serverVersion === right.serverVersion &&
    left.databaseMigration === right.databaseMigration &&
    left.omitIdleSubagents === right.omitIdleSubagents &&
    left.omitOlderSettled === right.omitOlderSettled
  );
}

function canResumeFrom(
  origin: Persistence.ShellCacheOrigin | undefined,
  identity: ShellOriginIdentity | null,
  now: number,
): boolean {
  if (origin === undefined || identity === null) return false;
  const age = now - origin.snapshotAt;
  return sameShellIdentity(origin, identity) && age >= 0 && age < CACHE_RESUME_MAX_AGE_MILLIS;
}

type HttpShellOutcome =
  | { readonly kind: "snapshot"; readonly projectIdentities: string | undefined }
  /** The server can replay from the rows the client holds. */
  | { readonly kind: "resumable" }
  | { readonly kind: "failed" };

interface EarlyShellLoad {
  readonly prepared: PreparedConnection;
  readonly identity: ShellOriginIdentity;
  readonly fiber: Fiber.Fiber<HttpShellOutcome>;
  // One subscription uses a load; a later one on the same connection decides again.
  readonly session: Ref.Ref<RpcSession | undefined>;
}

interface LiveShell {
  readonly snapshot: OrchestrationV2ShellSnapshot;
  // Read together with the rows, so a save never pairs them with another snapshot's origin.
  readonly origin: Persistence.ShellCacheOrigin | undefined;
}

export const makeEnvironmentShellState = Effect.fn("EnvironmentShellState.make")(function* () {
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  const cache = yield* Persistence.EnvironmentCacheStore;
  const snapshotLoader = yield* ShellSnapshotLoader.ShellSnapshotLoader;
  const wakeups = yield* Effect.serviceOption(ConnectionWakeups.ConnectionWakeups);
  const environmentId = supervisor.target.environmentId;
  const loadCachedShell = cache.loadShell(environmentId).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not load cached environment shell.").pipe(
        Effect.annotateLogs({
          environmentId,
          ...safeErrorLogAttributes(error),
        }),
        Effect.as(Option.none<Persistence.CachedShellSnapshot>()),
      ),
    ),
  );
  const bootCursor = cache.readBootSyncCursorSync?.(environmentId);
  const hasBootShellCursor =
    bootCursor?.shellSequence !== undefined && bootCursor.origin !== undefined;
  const cached = hasBootShellCursor
    ? Option.none<Persistence.CachedShellSnapshot>()
    : yield* loadCachedShell;
  const cachedOrigin = hasBootShellCursor
    ? withKnownProjectIdentities(
        bootCursor.origin!,
        bootCursor.knownProjectIdentities ?? bootCursor.origin!.knownProjectIdentities,
      )
    : Option.isSome(cached)
      ? cached.value.origin
      : undefined;
  const cachedSnapshot = Option.map(cached, ({ origin: _origin, ...rows }) =>
    withoutDeferredPullRequests(rows),
  );
  const bootShellCursor = yield* Ref.make<{
    readonly sequence: number;
    readonly knownProjectIdentities: string | undefined;
  } | null>(
    hasBootShellCursor
      ? {
          sequence: bootCursor.shellSequence!,
          knownProjectIdentities:
            bootCursor.knownProjectIdentities ?? bootCursor.origin!.knownProjectIdentities,
        }
      : null,
  );
  const cacheHydrationDone = hasBootShellCursor ? yield* Deferred.make<void>() : undefined;
  const state = yield* SubscriptionRef.make<EnvironmentShellState>({
    ...EMPTY_SHELL_STATE,
    snapshot: cachedSnapshot,
    status: shellStatusForSnapshot(cachedSnapshot),
    ...(hasBootShellCursor ? { cacheHydrating: true } : {}),
  });
  const awaitingCompletion = yield* Ref.make(false);
  const activeSubscription = yield* Ref.make<ShellSubscription | null>(null);
  const replaceActiveSubscription = (next: ShellSubscription | null) =>
    Ref.getAndSet(activeSubscription, next).pipe(
      Effect.flatMap((previous) =>
        previous?.verification === undefined || previous.verification === next?.verification
          ? Effect.void
          : Deferred.succeed(previous.verification, { kind: "rejected" }).pipe(Effect.asVoid),
      ),
    );
  // The server snapshot the in-memory rows descend from, directly or through the cache.
  // Only a server snapshot renews it; `snapshot-required` drops it.
  const origin = yield* Ref.make(cachedOrigin);
  const reloadRequests = yield* Queue.unbounded<void>();
  let defectRetries = 0;
  const latestLive = yield* Ref.make<Option.Option<LiveShell>>(Option.none());
  const persistence = yield* Queue.sliding<OrchestrationV2ShellSnapshot>(1);

  const persistenceLock = yield* Semaphore.make(1);
  let lastPersisted: LiveShell | undefined =
    Option.isSome(cachedSnapshot) &&
    Option.isSome(cached) &&
    cached.value.loadPullRequests === undefined
      ? { snapshot: cachedSnapshot.value, origin: cachedOrigin }
      : undefined;
  // Rows still waiting for their deferred pull request links, which must not be saved:
  // the cache would keep them without links until the next server refresh.
  let pendingLinkRows: ReadonlySet<OrchestrationV2ThreadShell> = new Set();
  const persistLatest = Effect.fn("EnvironmentShellState.persistLatest")(function* (
    flush: boolean,
  ) {
    while (true) {
      const latest = yield* Ref.get(latestLive);
      if (Option.isNone(latest) || latest.value === lastPersisted) return;
      const { snapshot, origin } = latest.value;
      if (snapshot.threads.some((thread) => pendingLinkRows.has(thread))) return;
      if (
        lastPersisted !== undefined &&
        origin === lastPersisted.origin &&
        snapshot.snapshotSequence >= lastPersisted.snapshot.snapshotSequence &&
        snapshot.schemaVersion === lastPersisted.snapshot.schemaVersion &&
        snapshot.projects === lastPersisted.snapshot.projects &&
        snapshot.threads === lastPersisted.snapshot.threads &&
        snapshot.archivedThreads === lastPersisted.snapshot.archivedThreads
      ) {
        // Keep the live cursor without rewriting the rows. Remember it here too so a
        // later authoritative reset to a lower sequence still reaches the cache.
        lastPersisted = latest.value;
        return;
      }
      const saved = yield* cache.saveShell(environmentId, snapshot, origin).pipe(
        Effect.as(true),
        Effect.catch((error) =>
          Effect.logWarning("Could not persist environment shell cache.").pipe(
            Effect.annotateLogs({ environmentId, ...safeErrorLogAttributes(error) }),
            Effect.as(false),
          ),
        ),
      );
      if (!saved) return;
      lastPersisted = latest.value;
      if (!flush) return;
    }
  }, persistenceLock.withPermit);
  const persist = () => persistLatest(false);
  const flushLiveShellSnapshot = persistLatest(true);

  // Register before scoped worker fibers so reverse finalizer order interrupts
  // those fibers first and this flush sees a stable latestLiveSnapshot.
  yield* Effect.addFinalizer(() => flushLiveShellSnapshot);

  yield* runCachePersistence(persistence, persist).pipe(Effect.forkScoped);

  // Server items and deferred link fills both read the snapshot and write it back; one at a
  // time, so neither can overwrite what the other wrote in between.
  const snapshotWriteLock = yield* Semaphore.make(1);
  const isCurrentSession = Effect.fnUntraced(function* (session: RpcSession) {
    // Promotion writes `session` before clearing `openingSession`, so reading `openingSession`
    // first ensures promotion between the two reads cannot make both miss the socket.
    if (
      supervisor.openingSession !== undefined &&
      Option.getOrNull(yield* SubscriptionRef.get(supervisor.openingSession)) === session
    ) {
      return true;
    }
    return Option.getOrNull(yield* SubscriptionRef.get(supervisor.session)) === session;
  });

  const stateScope = yield* Effect.scope;
  let syncAttemptId = 0;
  let syncWatchdog:
    | {
        readonly attemptId: number;
        readonly token: object;
        readonly fiber: Fiber.Fiber<void>;
      }
    | undefined;
  const cancelSyncWatchdog = (attemptId?: number) =>
    Effect.suspend(() => {
      const watchdog = syncWatchdog;
      if (watchdog === undefined || (attemptId !== undefined && watchdog.attemptId !== attemptId)) {
        return Effect.void;
      }
      syncWatchdog = undefined;
      return Fiber.interrupt(watchdog.fiber);
    });

  // Every supervisor stage lands in one of these, and each publish wakes every reader of the
  // shell, so a stage that changes nothing here publishes nothing.
  const setDisconnected = snapshotWriteLock
    .withPermit(
      Effect.gen(function* () {
        const active = yield* Ref.get(activeSubscription);
        const activeIsCurrent = active !== null && (yield* isCurrentSession(active.session));
        if (!activeIsCurrent) {
          syncAttemptId += 1;
          yield* replaceActiveSubscription(null);
          yield* cancelSyncWatchdog();
          yield* Ref.set(awaitingCompletion, false);
        }
        yield* SubscriptionRef.updateSome(state, (current) => {
          const status = shellStatusForSnapshot(current.snapshot);
          return current.status === status ? Option.none() : Option.some({ ...current, status });
        });
      }),
    )
    .pipe(Effect.andThen(flushLiveShellSnapshot.pipe(Effect.forkScoped)), Effect.asVoid);
  const synchronizing = (current: EnvironmentShellState): Option.Option<EnvironmentShellState> =>
    current.status === "synchronizing" && Option.isNone(current.error)
      ? Option.none()
      : Option.some({ ...current, status: "synchronizing", error: Option.none() });
  const setSynchronizing = SubscriptionRef.updateSome(state, synchronizing);
  const setStreamErrorState = (error: unknown) =>
    Ref.set(awaitingCompletion, false).pipe(
      Effect.andThen(Effect.logWarning("Could not synchronize the environment shell.")),
      Effect.annotateLogs({
        environmentId,
        ...safeErrorLogAttributes(error),
      }),
      Effect.andThen(
        SubscriptionRef.update(state, (current) => ({
          ...current,
          status: shellStatusForSnapshot(current.snapshot),
          error: Option.some(SHELL_SYNCHRONIZATION_ERROR_MESSAGE),
        })),
      ),
    );
  const setStreamError = (error: unknown) =>
    snapshotWriteLock.withPermit(
      Effect.gen(function* () {
        yield* replaceActiveSubscription(null);
        yield* cancelSyncWatchdog();
        yield* setStreamErrorState(error);
      }),
    );
  const armSyncWatchdog = Effect.fnUntraced(function* (session: RpcSession, attemptId: number) {
    const isCurrentAttempt = Effect.gen(function* () {
      const active = yield* Ref.get(activeSubscription);
      return (
        attemptId === syncAttemptId && active?.session === session && active.attemptId === attemptId
      );
    });
    if (!(yield* isCurrentAttempt)) return;
    if (syncWatchdog !== undefined) {
      if (syncWatchdog.attemptId > attemptId) return;
      yield* cancelSyncWatchdog(syncWatchdog.attemptId);
      if (!(yield* isCurrentAttempt)) return;
      if (syncWatchdog !== undefined && syncWatchdog.attemptId > attemptId) return;
    }
    const token = {};
    const fiber = yield* Effect.gen(function* () {
      yield* Effect.sleep(SHELL_SYNC_COMPLETION_TIMEOUT);
      const timedOut = yield* snapshotWriteLock.withPermit(
        Effect.gen(function* () {
          const [waiting, active, readySession] = yield* Effect.all([
            Ref.get(awaitingCompletion),
            Ref.get(activeSubscription),
            SubscriptionRef.get(supervisor.session),
          ]);
          if (
            !waiting ||
            attemptId !== syncAttemptId ||
            active?.session !== session ||
            active.attemptId !== attemptId ||
            Option.getOrNull(readySession) !== session
          ) {
            if (syncWatchdog?.token === token) syncWatchdog = undefined;
            return false;
          }
          yield* replaceActiveSubscription(null);
          yield* Ref.set(origin, undefined);
          yield* setStreamErrorState(new Error("Environment shell synchronization timed out."));
          return true;
        }),
      );
      if (!timedOut) return;
      yield* Effect.sleep(subscriptionRetryDelay("250 millis", defectRetries++));
      const currentReady = yield* SubscriptionRef.get(supervisor.session);
      if (attemptId === syncAttemptId && Option.getOrNull(currentReady) === session) {
        yield* Queue.offer(reloadRequests, undefined);
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (syncWatchdog?.token === token) syncWatchdog = undefined;
        }),
      ),
      Effect.forkIn(stateScope),
    );
    syncWatchdog = { attemptId, token, fiber };
  });
  const setReady = snapshotWriteLock.withPermit(
    Effect.gen(function* () {
      const [waiting, active] = yield* Effect.all([
        Ref.get(awaitingCompletion),
        Ref.get(activeSubscription),
      ]);
      const activeIsCurrent = active !== null && (yield* isCurrentSession(active.session));
      yield* SubscriptionRef.updateSome(state, (current) => {
        if (current.status === "live") return Option.none();
        if (
          !waiting &&
          activeIsCurrent &&
          Option.isSome(current.snapshot) &&
          current.commandHistory?.synchronizedSession === active.session
        ) {
          return Option.some({ ...current, status: "live", error: Option.none() });
        }
        return synchronizing(current);
      });
      if (waiting && activeIsCurrent && syncWatchdog?.attemptId !== active.attemptId) {
        yield* armSyncWatchdog(active.session, active.attemptId);
      }
    }),
  );

  const applyLocked = Effect.fnUntraced(function* (
    items: ReadonlyArray<OrchestrationV2ShellStreamItem>,
    /** What an authoritative snapshot among the items descends from. */
    identity: ShellOriginIdentity | null,
    /** Set for an HTTP snapshot: the rows that still wait for their pull request links. */
    pendingLinkIds?: ReadonlySet<ThreadId>,
    session?: RpcSession,
    /** Project identities digest returned by an HTTP snapshot. */
    httpProjectIdentities?: string,
    allowThroughSequence = false,
  ) {
    const initial = yield* SubscriptionRef.get(state);
    // No socket has confirmed an HTTP snapshot, so it never makes the shell live.
    const fromHttp = pendingLinkIds !== undefined;
    const disconnected = initial.status === "empty" || initial.status === "cached";
    let waiting = yield* Ref.get(awaitingCompletion);
    let next = initial;
    let receivedAuthoritativeSnapshot = false;
    let snapshotRequired = false;
    let synchronized = false;
    let receivedProjectIdentities: string | undefined = httpProjectIdentities;
    let invalidatedProjectIdentities = false;
    let deltas: Array<ShellStreamEvent> = [];
    const receivedAtMs = yield* Clock.currentTimeMillis;
    const flushDeltas = () => {
      if (deltas.length > 0 && Option.isSome(next.snapshot)) {
        let sequence = next.snapshot.value.snapshotSequence;
        let removedAt: Map<ThreadId, number> | undefined;
        for (const delta of deltas) {
          if (delta.sequence <= sequence) continue;
          switch (delta.kind) {
            case "thread.removed":
              removedAt ??= new Map(next.removedAt);
              removedAt.set(delta.threadId, delta.sequence);
              break;
            case "thread.updated":
              // Replayed catch-up deltas may predate a backward host clock correction.
              if (!waiting) {
                observeServerTime(
                  environmentId,
                  DateTime.toEpochMillis(delta.thread.updatedAt),
                  receivedAtMs,
                );
              }
              break;
            case "project.updated":
            case "project.removed":
              invalidatedProjectIdentities = true;
              receivedProjectIdentities = undefined;
              break;
            default:
              continue;
          }
          sequence = delta.sequence;
        }
        next = {
          ...next,
          removedAt: removedAt ?? next.removedAt,
          snapshot: Option.some(applyShellStreamEvents(next.snapshot.value, deltas)),
          status: waiting ? "synchronizing" : "live",
          error: Option.none(),
        };
      }
      deltas = [];
    };
    for (const item of items) {
      if (item.kind === "snapshot-required") {
        snapshotRequired = true;
        deltas = [];
        break;
      }
      if (item.kind !== "snapshot" && item.kind !== "synchronized") {
        deltas.push(item);
        continue;
      }
      // Snapshots can reset the cursor; completion markers change the sync status.
      flushDeltas();
      if (item.kind === "synchronized") {
        if (Option.isSome(next.snapshot)) {
          const wasWaiting = waiting;
          waiting = false;
          synchronized = true;
          const currentSnapshot = next.snapshot.value;
          const snapshot =
            wasWaiting &&
            allowThroughSequence &&
            !receivedAuthoritativeSnapshot &&
            item.throughSequence !== undefined &&
            item.throughSequence > currentSnapshot.snapshotSequence
              ? { ...currentSnapshot, snapshotSequence: item.throughSequence }
              : currentSnapshot;
          next = {
            ...next,
            snapshot: snapshot === currentSnapshot ? next.snapshot : Option.some(snapshot),
            status: "live",
            error: Option.none(),
            // A cache resume that caught up is as current as a snapshot for generation readers.
            generation: next.generation === 0 ? ++lastShellGeneration : next.generation,
            ...(session !== undefined && session !== next.commandHistory?.synchronizedSession
              ? { commandHistory: { ...next.commandHistory, synchronizedSession: session } }
              : {}),
          };
        } else {
          // A completion marker with no snapshot (e.g. a boot-cursor resume whose cache load
          // returned none) would leave status stuck in synchronizing; reload full snapshot.
          snapshotRequired = true;
        }
        continue;
      }
      const authoritative = item.resolvedRepositoryIdentityRoots === undefined;
      if (!authoritative && Option.isNone(next.snapshot)) {
        // Project-only enrichment snapshots carry empty thread lists; never treat one as a base
        // shell when a boot-cursor resume has no hydrated rows.
        snapshotRequired = true;
        continue;
      }
      if (item.projectIdentities !== undefined) {
        receivedProjectIdentities = item.projectIdentities;
        invalidatedProjectIdentities = false;
      } else if (!authoritative) {
        invalidatedProjectIdentities = true;
        receivedProjectIdentities = undefined;
      }
      const mergedProjects = mergeShellSnapshotProjects(
        Option.getOrNull(next.snapshot),
        item.snapshot,
        item.resolvedRepositoryIdentityRoots === undefined
          ? undefined
          : { resolvedRepositoryIdentityRoots: item.resolvedRepositoryIdentityRoots },
      );
      // Reuse unchanged thread shells on full WS refreshes so UI rows keep object identity.
      const nextSnapshot =
        authoritative && !fromHttp
          ? reuseUnchangedThreadShells(Option.getOrNull(next.snapshot), mergedProjects)
          : mergedProjects;
      if (authoritative) receivedAuthoritativeSnapshot = true;
      const generation = authoritative ? ++lastShellGeneration : next.generation;
      // An early HTTP load may publish before a socket claims it. In that case the
      // synchronization marker identifies the replacement session once it catches up.
      const bootstrap =
        (fromHttp && session === undefined) ||
        ((waiting || fromHttp) && session !== next.commandHistory?.synchronizedSession);
      const previousSequence = Option.getOrUndefined(next.snapshot)?.snapshotSequence;
      // A refresh at the held cursor on the synchronized socket may predate its pending receipts.
      const rewound =
        authoritative &&
        previousSequence !== undefined &&
        (nextSnapshot.snapshotSequence < previousSequence ||
          (bootstrap && nextSnapshot.snapshotSequence === previousSequence));
      next = {
        ...next,
        cacheHydrating: false,
        ...(rewound
          ? {
              commandHistory: {
                ...next.commandHistory,
                rewind: {
                  generation,
                  session,
                  bootstrap,
                },
              },
            }
          : {}),
        snapshot: Option.some(nextSnapshot),
        status:
          fromHttp && disconnected ? "cached" : waiting || fromHttp ? "synchronizing" : "live",
        error: Option.none(),
        generation,
        removedAt: authoritative ? EMPTY_REMOVALS : next.removedAt,
      };
    }
    flushDeltas();
    yield* Ref.set(awaitingCompletion, waiting);
    const previousOrigin = yield* Ref.get(origin);
    let nextOrigin = previousOrigin;
    if (snapshotRequired) {
      // The rows stay on screen but reload before the next resume; the cache keeps the old
      // origin until that reload saves, which costs at most one more refusal.
      yield* replaceActiveSubscription(null);
      nextOrigin = undefined;
      yield* Ref.set(origin, nextOrigin);
      yield* Queue.offer(reloadRequests, undefined);
    } else if (receivedAuthoritativeSnapshot) {
      nextOrigin =
        identity === null
          ? undefined
          : {
              ...identity,
              snapshotAt: yield* Clock.currentTimeMillis,
              ...(receivedProjectIdentities === undefined
                ? {}
                : { knownProjectIdentities: receivedProjectIdentities }),
            };
      yield* Ref.set(origin, nextOrigin);
    } else if (nextOrigin !== undefined) {
      if (receivedProjectIdentities !== undefined) {
        nextOrigin = withKnownProjectIdentities(nextOrigin, receivedProjectIdentities);
      } else if (invalidatedProjectIdentities) {
        nextOrigin = withKnownProjectIdentities(nextOrigin, undefined);
      }
      if (nextOrigin !== previousOrigin) {
        yield* Ref.set(origin, nextOrigin);
      }
    }
    if (next === initial && nextOrigin === previousOrigin) return receivedAuthoritativeSnapshot;
    if (pendingLinkIds !== undefined && Option.isSome(next.snapshot)) {
      pendingLinkRows =
        pendingLinkIds.size === 0
          ? new Set()
          : new Set(next.snapshot.value.threads.filter((thread) => pendingLinkIds.has(thread.id)));
    }
    if (Option.isSome(next.snapshot)) {
      yield* Ref.set(
        latestLive,
        Option.some({ snapshot: next.snapshot.value, origin: nextOrigin }),
      );
    }
    if (
      synchronized &&
      !snapshotRequired &&
      next.status === "live" &&
      Option.isSome(next.snapshot) &&
      Option.isNone(next.error)
    ) {
      yield* Effect.sync(() => {
        notifyShellSynchronized(environmentId);
      });
    }
    if (next !== initial) {
      yield* SubscriptionRef.set(state, next);
    }
    if (
      Option.isSome(next.snapshot) &&
      (next.snapshot !== initial.snapshot || nextOrigin !== previousOrigin)
    ) {
      yield* Queue.offer(persistence, next.snapshot.value);
    }
    return receivedAuthoritativeSnapshot;
  });

  const applyItems = Effect.fn("EnvironmentShellState.applyItems")(function* (
    entries: ReadonlyArray<readonly [ShellSubscribeInput, OrchestrationV2ShellStreamItem]>,
  ) {
    // Buffer opening-session items until initialConfig validates environmentId and shell flags
    // so an unverified or wrong-environment socket cannot publish or cache rows under environmentId.
    const pending = yield* Ref.get(activeSubscription);
    if (
      pending?.verification !== undefined &&
      pending.input !== undefined &&
      entries.some(([input]) => input === pending.input)
    ) {
      yield* Deferred.await(pending.verification);
    }
    // Wait for background boot-cache hydration before applying deltas/synchronized; an
    // authoritative full snapshot supersedes the cache so it can apply without waiting.
    if (
      cacheHydrationDone !== undefined &&
      !entries.some(
        ([, item]) =>
          item.kind === "snapshot" && item.resolvedRepositoryIdentityRoots === undefined,
      )
    ) {
      yield* Deferred.await(cacheHydrationDone);
    }
    yield* snapshotWriteLock.withPermit(
      Effect.gen(function* () {
        // Read under the lock: items buffered across a disconnect, session, or attempt change
        // must not land on the rows the next subscription loaded or mark a disconnected shell live.
        const subscription = yield* Ref.get(activeSubscription);
        if (
          subscription === null ||
          subscription.input === undefined ||
          subscription.attemptId !== syncAttemptId ||
          !(yield* isCurrentSession(subscription.session))
        ) {
          return;
        }
        if (subscription.verification !== undefined) {
          const settled = yield* pollOpeningVerification(subscription.verification);
          if (Option.isNone(settled) || settled.value.kind !== "matched") return;
        }
        const matchedItems = entries.flatMap(([input, item]) =>
          input === subscription.input ? [item] : [],
        );
        if (matchedItems.length === 0) return;
        const receivedAuthoritativeSnapshot = yield* applyLocked(
          matchedItems,
          subscription.identity,
          undefined,
          subscription.session,
          undefined,
          subscription.input.afterSequence !== undefined &&
            subscription.receivedAuthoritativeSnapshot !== true,
        );
        if (receivedAuthoritativeSnapshot) {
          yield* Ref.update(activeSubscription, (active) =>
            active?.attemptId === subscription.attemptId
              ? { ...active, receivedAuthoritativeSnapshot: true }
              : active,
          );
        }
        if (
          !(yield* Ref.get(awaitingCompletion)) ||
          (yield* Ref.get(activeSubscription))?.attemptId !== subscription.attemptId
        ) {
          yield* cancelSyncWatchdog(subscription.attemptId);
        } else {
          yield* armSyncWatchdog(subscription.session, subscription.attemptId);
        }
      }),
    );
  });

  // Each full snapshot supersedes the previous one's fill; links from an older snapshot must
  // not land on rows a newer snapshot reused.

  let activeFill: Fiber.Fiber<void> | undefined;
  const cancelActiveFill = Effect.suspend(() => {
    const fill = activeFill;
    activeFill = undefined;
    return fill === undefined ? Effect.void : Fiber.interrupt(fill);
  });
  const fillDeferredPullRequests = Effect.fnUntraced(function* (
    source: DeferredShellSnapshot,
    applied: OrchestrationV2ShellSnapshot,
  ) {
    yield* cancelActiveFill;
    if (source.loadPullRequests === undefined) return;
    const arrivedRows = new Set(applied.threads);
    const arrivedIds = new Set(source.threads.map((thread) => thread.id));
    pendingLinkRows = new Set(applied.threads.filter((thread) => arrivedIds.has(thread.id)));
    activeFill = yield* source.loadPullRequests.pipe(
      Effect.flatMap((linksByThreadId) =>
        writeFilledLinks(linksByThreadId, arrivedRows, arrivedIds),
      ),
      Effect.forkIn(stateScope),
    );
  });
  const writeFilledLinks = Effect.fnUntraced(
    function* (
      linksByThreadId: ReadonlyMap<ThreadId, ReadonlyArray<ThreadPullRequestLink>>,
      arrivedRows: ReadonlySet<OrchestrationV2ThreadShell>,
      arrivedIds: ReadonlySet<ThreadId>,
    ) {
      const filled = yield* SubscriptionRef.modify(
        state,
        (current): [Option.Option<OrchestrationV2ShellSnapshot>, EnvironmentShellState] => {
          if (Option.isNone(current.snapshot)) return [Option.none(), current];
          const snapshot = current.snapshot.value;
          let changed = false;
          const threads = snapshot.threads.map((thread) => {
            if (!arrivedRows.has(thread) || !arrivedIds.has(thread.id)) return thread;
            const links = linksByThreadId.get(thread.id);
            if (sameThreadPullRequests(thread.pullRequests, links)) return thread;
            changed = true;
            if (links === undefined) {
              const { pullRequests: _previous, ...row } = thread;
              return row;
            }
            return { ...thread, pullRequests: links };
          });
          if (!changed) return [Option.none(), current];
          const next = { ...snapshot, threads };
          return [Option.some(next), { ...current, snapshot: Option.some(next) }];
        },
      );
      pendingLinkRows = new Set();
      const live = yield* Ref.get(latestLive);
      if (Option.isNone(live)) return;
      const latest = Option.isSome(filled) ? filled.value : live.value.snapshot;
      yield* Ref.set(latestLive, Option.some({ snapshot: latest, origin: live.value.origin }));
      yield* Queue.offer(persistence, latest);
    },
    (effect) => snapshotWriteLock.withPermit(effect),
  );
  if (Option.isSome(cached) && Option.isSome(cachedSnapshot)) {
    yield* fillDeferredPullRequests(cached.value, cachedSnapshot.value);
  }
  if (cacheHydrationDone !== undefined) {
    const bootSequence = bootCursor!.shellSequence!;
    const expectedOrigin = bootCursor!.origin!;
    yield* loadCachedShell.pipe(
      Effect.flatMap((loaded) =>
        snapshotWriteLock.withPermit(
          Effect.gen(function* () {
            yield* Ref.set(bootShellCursor, null);
            const current = yield* SubscriptionRef.get(state);
            // A fresh authoritative WS/HTTP snapshot already landed; ignore the older cache.
            if (Option.isSome(current.snapshot)) return;
            const loadedOrigin = Option.isSome(loaded) ? loaded.value.origin : undefined;
            const originMatches =
              loadedOrigin !== undefined &&
              loadedOrigin.serverVersion === expectedOrigin.serverVersion &&
              loadedOrigin.databaseMigration === expectedOrigin.databaseMigration &&
              loadedOrigin.omitIdleSubagents === expectedOrigin.omitIdleSubagents &&
              loadedOrigin.omitOlderSettled === expectedOrigin.omitOlderSettled;
            if (
              Option.isNone(loaded) ||
              loaded.value.snapshotSequence < bootSequence ||
              !originMatches
            ) {
              // Cache missing/corrupt, behind the boot cursor, or from an unverified/different
              // origin; invalidate the optimistic boot-cursor subscription and reload full snapshot.
              yield* replaceActiveSubscription(null);
              yield* Ref.set(origin, undefined);
              yield* SubscriptionRef.update(state, (latest) =>
                latest.cacheHydrating === true ? { ...latest, cacheHydrating: false } : latest,
              );
              yield* Queue.offer(reloadRequests, undefined);
              return;
            }
            const { origin: _loadedOrigin, ...rows } = loaded.value;
            const hydratedSnapshot = withoutDeferredPullRequests(rows);
            if (loadedOrigin !== undefined) {
              const currentOrigin = yield* Ref.get(origin);
              if (currentOrigin === undefined) {
                yield* Ref.set(origin, loadedOrigin);
              }
            }
            if (loaded.value.loadPullRequests === undefined) {
              lastPersisted = {
                snapshot: hydratedSnapshot,
                origin: loadedOrigin ?? (yield* Ref.get(origin)),
              };
            }
            yield* SubscriptionRef.update(state, (latest) =>
              Option.isSome(latest.snapshot)
                ? latest.cacheHydrating === true
                  ? { ...latest, cacheHydrating: false }
                  : latest
                : {
                    ...latest,
                    cacheHydrating: false,
                    snapshot: Option.some(hydratedSnapshot),
                    status: latest.status === "empty" ? "cached" : latest.status,
                  },
            );
            const after = yield* SubscriptionRef.get(state);
            if (Option.isSome(after.snapshot)) {
              yield* fillDeferredPullRequests(rows, after.snapshot.value);
            }
          }),
        ),
      ),
      Effect.ensuring(
        SubscriptionRef.update(state, (latest) =>
          latest.cacheHydrating === true ? { ...latest, cacheHydrating: false } : latest,
        ).pipe(Effect.andThen(Deferred.succeed(cacheHydrationDone, undefined))),
      ),
      Effect.forkIn(stateScope, { startImmediately: true }),
    );
  }

  const applyHttpSnapshot = Effect.fnUntraced(function* (
    loaded: ShellSnapshotLoader.ShellHttpSnapshot,
    identity: ShellOriginIdentity | null,
    session: RpcSession | undefined,
  ) {
    const { projectIdentities, ...deferred } = loaded;
    yield* cancelActiveFill;
    const previous = yield* SubscriptionRef.get(state);
    const snapshot = reuseUnchangedThreadShells(
      Option.getOrNull(previous.snapshot),
      withoutDeferredPullRequests(deferred),
    );
    const pendingLinkIds = new Set(
      deferred.loadPullRequests === undefined ? [] : deferred.threads.map((thread) => thread.id),
    );
    yield* snapshotWriteLock.withPermit(
      applyLocked(
        [{ kind: "snapshot", snapshot }],
        identity,
        pendingLinkIds,
        session,
        projectIdentities,
      ),
    );
    const current = yield* SubscriptionRef.get(state);
    if (Option.isSome(current.snapshot)) {
      yield* fillDeferredPullRequests(deferred, current.snapshot.value);
    }
  }, Effect.uninterruptible);

  /**
   * One request to the HTTP shell route. Held rows that may resume are named, so the server
   * answers that they still can, in a few bytes, or sends the snapshot that replaces them.
   */
  const loadOverHttp = Effect.fn("EnvironmentShellState.loadOverHttp")(function* (
    prepared: PreparedConnection,
    identity: ShellOriginIdentity | null,
    session: Effect.Effect<RpcSession | undefined>,
  ) {
    const held = yield* SubscriptionRef.get(state);
    const resumeFrom =
      Option.isSome(held.snapshot) &&
      canResumeFrom(yield* Ref.get(origin), identity, yield* Clock.currentTimeMillis)
        ? held.snapshot.value.snapshotSequence
        : undefined;
    // HTTP and the socket must agree, or omitted children would return through the socket.
    const answer = yield* snapshotLoader.load(prepared, {
      omitIdleSubagents: identity?.omitIdleSubagents === true,
      omitOlderSettled: identity?.omitOlderSettled === true,
      ...(resumeFrom === undefined ? {} : { resumeFrom }),
    });
    if (Option.isNone(answer)) return { kind: "failed" } satisfies HttpShellOutcome;
    if ("resumable" in answer.value) return { kind: "resumable" } satisfies HttpShellOutcome;
    yield* applyHttpSnapshot(answer.value, identity, yield* session);
    return {
      kind: "snapshot",
      projectIdentities: answer.value.projectIdentities,
    } satisfies HttpShellOutcome;
  });

  // Pipeline subscribeShell on openingSession (skipping a redundant HTTP shell fetch) for direct
  // routes and for relay routes carrying a valid unexpired DPoP token.
  const canPipelineSocket = (prepared: PreparedConnection | null, now: number) =>
    supervisor.openingSession !== undefined &&
    prepared !== null &&
    (prepared.target._tag !== "RelayConnectionTarget" ||
      (prepared.httpAuthorization?._tag === "Dpop" &&
        prepared.httpAuthorization.expiresAtEpochMs > now)) &&
    descriptorShellIdentity(prepared.descriptor) !== null;
  const earlyLoad = yield* SynchronizedRef.make<EarlyShellLoad | null>(null);
  const useEarlyLoad = (prepared: PreparedConnection | null, claim?: RpcSession) =>
    SynchronizedRef.modifyEffect(
      earlyLoad,
      Effect.fnUntraced(function* (current) {
        // A rotated credential replaces the prepared connection of a session that stays up.
        if (current !== null && prepared !== null && sameConnection(current.prepared, prepared)) {
          const claimed = yield* Ref.get(current.session);
          if (claim !== undefined) yield* Ref.set(current.session, claim);
          const next = { ...current, prepared };
          // A claimed load that still runs is handed out again. A second request could
          // answer first, and this one would then replace its rows under a passed cursor.
          const done = current.fiber.pollUnsafe() !== undefined;
          return [claimed !== undefined && done ? null : current, next] as const;
        }
        if (current !== null) yield* Fiber.interrupt(current.fiber);
        const identity = descriptorShellIdentity(prepared?.descriptor);
        const now = yield* Clock.currentTimeMillis;
        if (prepared === null || identity === null || canPipelineSocket(prepared, now)) {
          return [null, null] as const;
        }
        // Items a closed session still has in flight must not land on the rows this loads.
        // Never clear a subscription owned by the live or opening session.
        const activeSub = yield* Ref.get(activeSubscription);
        if (activeSub !== null && !(yield* isCurrentSession(activeSub.session))) {
          yield* replaceActiveSubscription(null);
        }
        const session = yield* Ref.make(claim);
        const fiber = yield* loadOverHttp(prepared, identity, Ref.get(session)).pipe(
          Effect.forkIn(stateScope),
        );
        const next: EarlyShellLoad = { prepared, identity, fiber, session };
        return [next, next] as const;
      }),
    ).pipe(
      // Covers the store too. A cancel that lands during the wait above would otherwise take
      // effect before the store, and the load just started would run on with no record.
      Effect.uninterruptible,
    );
  /**
   * A ready socket can validate a held cursor itself. When it needs a full snapshot, give the
   * already-started HTTP load a short head start before falling back to the socket snapshot.
   */
  const awaitEarlyLoad = Effect.fnUntraced(function* (
    early: EarlyShellLoad,
    identity: ShellOriginIdentity | null,
  ) {
    const resumable =
      Option.isSome((yield* SubscriptionRef.get(state)).snapshot) &&
      canResumeFrom(yield* Ref.get(origin), identity, yield* Clock.currentTimeMillis);
    const answered = early.fiber.pollUnsafe();
    if (answered !== undefined) return answered;
    if (!resumable && identity !== null && sameShellIdentity(early.identity, identity)) {
      const completed = yield* Fiber.await(early.fiber).pipe(Effect.timeoutOption("30 millis"));
      if (Option.isSome(completed)) return completed.value;
    }
    // Returns after an answer that is being applied has finished, so the cursor below is read
    // from rows that no longer change under it.
    yield* Fiber.interrupt(early.fiber);
    return yield* Fiber.await(early.fiber);
  });

  yield* SubscriptionRef.changes(supervisor.prepared).pipe(
    // Reads the connection of this moment: a change handled late must not start a load for a
    // connection that ended, which would also drop the items of the session that replaced it.
    Stream.runForEach(() =>
      SubscriptionRef.get(supervisor.prepared).pipe(
        Effect.flatMap((prepared) => useEarlyLoad(Option.getOrNull(prepared))),
      ),
    ),
    Effect.forkScoped,
  );

  // When the supervisor exposes `leaseVerified`, wait for its wake probe to confirm the live
  // lease before resyncing (or let the replacement session subscribe cleanly on probe failure),
  // avoiding a resubscribe storm onto a dead suspended socket.
  const wakeupResubscriptions: Stream.Stream<void> =
    supervisor.leaseVerified !== undefined
      ? supervisor.leaseVerified.pipe(
          Stream.filterEffect((verifiedSession) =>
            SubscriptionRef.get(supervisor.session).pipe(
              Effect.map((current) => Option.getOrNull(current) === verifiedSession),
            ),
          ),
          Stream.as(undefined),
        )
      : Option.match(wakeups, {
          onNone: () => Stream.never,
          onSome: (service) =>
            service.changes.pipe(
              Stream.filter(ConnectionWakeups.shouldResubscribeAfterWakeup),
              Stream.as(undefined),
            ),
        });
  const resubscriptions = Stream.merge(Stream.fromQueue(reloadRequests), wakeupResubscriptions);

  const verifiedConfigIdentity = new WeakMap<RpcSession, ShellOriginIdentity | null>();

  yield* setSynchronizing;
  yield* Effect.forkScoped(
    subscribeDynamicWithInput(
      ORCHESTRATION_V2_WS_METHODS.subscribeShell,
      Effect.fn("EnvironmentShellState.makeSubscribeInput")(function* (session) {
        const previousSubscription = yield* Ref.get(activeSubscription);
        if (
          previousSubscription !== null &&
          previousSubscription.session !== session &&
          previousSubscription.verification !== undefined
        ) {
          yield* Deferred.succeed(previousSubscription.verification, { kind: "rejected" });
        }
        const currentPrepared = Option.getOrNull(yield* SubscriptionRef.get(supervisor.prepared));
        const descriptorIdentity = descriptorShellIdentity(currentPrepared?.descriptor);
        const heldOrigin = yield* Ref.get(origin);
        const now = yield* Clock.currentTimeMillis;
        // When opensBeforeDescriptor skipped GET /.well-known/t3/environment, use a fresh cached
        // origin as the provisional identity so subscribeShell(afterSequence) still pipelines on
        // openingSession; applyItems buffers everything until initialConfig validates it.
        const provisionalIdentity =
          descriptorIdentity ??
          (heldOrigin !== undefined &&
          now - heldOrigin.snapshotAt >= 0 &&
          now - heldOrigin.snapshotAt < CACHE_RESUME_MAX_AGE_MILLIS
            ? originToShellIdentity(heldOrigin)
            : null);
        let identity: ShellOriginIdentity | null;
        let verification: Deferred.Deferred<OpeningVerification> | undefined;
        let reloadQueued = false;
        const queueMismatchReload = Effect.suspend(() => {
          if (reloadQueued) return Effect.void;
          reloadQueued = true;
          return Ref.set(origin, undefined).pipe(
            Effect.andThen(Queue.offer(reloadRequests, undefined)),
          );
        });
        const readySession = Option.getOrNull(yield* SubscriptionRef.get(supervisor.session));
        if (verifiedConfigIdentity.has(session)) {
          identity = verifiedConfigIdentity.get(session) ?? null;
        } else if (
          provisionalIdentity !== null &&
          supervisor.openingSession !== undefined &&
          readySession !== session
        ) {
          identity = provisionalIdentity;
          verification = yield* Deferred.make<OpeningVerification>();
          const currentVerification = verification;
          const openingSessionRef = supervisor.openingSession;
          const sessionSuperseded = SubscriptionRef.changes(openingSessionRef).pipe(
            Stream.filter((opening) => Option.getOrNull(opening) !== session),
            Stream.filterEffect(() =>
              SubscriptionRef.get(supervisor.session).pipe(
                Effect.map((active) => Option.getOrNull(active) !== session),
              ),
            ),
            Stream.runHead,
            Effect.andThen(Effect.fail(undefined)),
          );
          // Verify live config identity and flags in parallel; applyItems buffers until settled.
          yield* Effect.raceFirst(
            session.initialConfig,
            Effect.raceFirst(session.closed, sessionSuperseded),
          ).pipe(
            Effect.matchEffect({
              onFailure: () =>
                Deferred.succeed(currentVerification, { kind: "rejected" }).pipe(Effect.asVoid),
              onSuccess: (config) => {
                if (config.environment.environmentId !== environmentId) {
                  return Deferred.succeed(currentVerification, { kind: "rejected" }).pipe(
                    Effect.asVoid,
                  );
                }
                const liveIdentity = shellIdentity(config.environment, config);
                verifiedConfigIdentity.set(session, liveIdentity);
                if (sameShellIdentity(provisionalIdentity, liveIdentity)) {
                  return Deferred.succeed(currentVerification, {
                    kind: "matched",
                    identity: liveIdentity,
                  }).pipe(Effect.asVoid);
                }
                return Deferred.succeed(currentVerification, {
                  kind: "mismatched",
                  identity: liveIdentity,
                }).pipe(
                  Effect.andThen(
                    Effect.gen(function* () {
                      const active = yield* Ref.get(activeSubscription);
                      if (
                        active?.session !== session ||
                        active.verification !== currentVerification
                      ) {
                        return;
                      }
                      yield* queueMismatchReload;
                    }),
                  ),
                );
              },
            }),
            Effect.ensuring(
              Deferred.succeed(currentVerification, { kind: "rejected" }).pipe(Effect.asVoid),
            ),
            Effect.forkIn(stateScope),
          );
        } else {
          // A session whose config failed is not validated. It loads nothing over HTTP and
          // stays here until the supervisor withdraws it.
          identity = yield* session.initialConfig.pipe(
            Effect.map((config) => shellIdentity(config.environment, config)),
            Effect.catch(() => Effect.never),
          );
          verifiedConfigIdentity.set(session, identity);
        }
        const early = yield* useEarlyLoad(currentPrepared, session);
        const earlyExit = early === null ? null : yield* awaitEarlyLoad(early, identity);
        if (verification !== undefined) {
          const settled = yield* pollOpeningVerification(verification);
          if (Option.isSome(settled)) {
            if (settled.value.kind === "matched") {
              identity = settled.value.identity;
              verification = undefined;
            } else if (settled.value.kind === "mismatched") {
              identity = settled.value.identity;
              verification = undefined;
              yield* Ref.set(origin, undefined);
            } else if (
              settled.value.kind === "rejected" &&
              Option.getOrNull(yield* SubscriptionRef.get(supervisor.session)) === session
            ) {
              identity = yield* session.initialConfig.pipe(
                Effect.map((config) => shellIdentity(config.environment, config)),
                Effect.orElseSucceed(() => null),
              );
              verifiedConfigIdentity.set(session, identity);
              verification = undefined;
            }
          }
        }
        const { omitIdleSubagents, omitOlderSettled } = identity ?? {
          omitIdleSubagents: false,
          omitOlderSettled: false,
        };
        // Rows the descriptor's flags or build loaded are not kept when the live config differs:
        // their origin then cannot resume, so the load below replaces them.
        let loaded =
          early !== null &&
          earlyExit !== null &&
          identity !== null &&
          sameShellIdentity(early.identity, identity)
            ? Exit.isSuccess(earlyExit)
              ? earlyExit.value
              : ({ kind: "failed" } satisfies HttpShellOutcome)
            : null;
        const attemptId = yield* snapshotWriteLock.withPermit(
          Effect.gen(function* () {
            if (!(yield* isCurrentSession(session))) return null;
            const nextAttemptId = ++syncAttemptId;
            yield* replaceActiveSubscription({
              session,
              attemptId: nextAttemptId,
              identity,
              ...(verification === undefined ? {} : { verification }),
            });
            if (verification !== undefined) {
              const settled = yield* pollOpeningVerification(verification);
              if (Option.isSome(settled) && settled.value.kind === "mismatched") {
                yield* queueMismatchReload;
              }
            }
            yield* Ref.set(awaitingCompletion, true);
            yield* setSynchronizing;
            yield* armSyncWatchdog(session, nextAttemptId);
            return nextAttemptId;
          }),
        );
        const omission = {
          ...(omitIdleSubagents ? { omitIdleSubagents: true as const } : {}),
          ...(omitOlderSettled ? { omitOlderSettled: true as const } : {}),
        };
        if (attemptId === null) {
          return { ...omission, requestCompletionMarker: true as const };
        }

        // Rows from a recent server snapshot with the same omissions and server build resume
        // from their cursor, in memory, from the cache, or from the synchronous boot cursor while
        // the cache hydrates in parallel. Anything else reloads the HTTP snapshot so a valid
        // cursor cannot preserve stale or incomplete data.
        const currentOrigin = yield* Ref.get(origin);
        const activeBootCursor = yield* Ref.get(bootShellCursor);
        const nowForResume = yield* Clock.currentTimeMillis;
        const hasResumableRows =
          Option.isSome((yield* SubscriptionRef.get(state)).snapshot) || activeBootCursor !== null;
        const resumingHeldRows =
          loaded?.kind !== "snapshot" &&
          hasResumableRows &&
          canResumeFrom(currentOrigin, identity, nowForResume);
        if (
          !resumingHeldRows &&
          loaded === null &&
          !canPipelineSocket(currentPrepared, nowForResume)
        ) {
          const prepared = yield* SubscriptionRef.get(supervisor.prepared).pipe(
            Effect.flatMap(
              Option.match({
                onSome: Effect.succeed,
                onNone: () =>
                  SubscriptionRef.changes(supervisor.prepared).pipe(
                    Stream.filter(Option.isSome),
                    Stream.map((value) => value.value),
                    Stream.runHead,
                    Effect.map(Option.getOrThrow),
                  ),
              }),
            ),
          );
          loaded = yield* loadOverHttp(prepared, identity, Effect.succeed(session));
        }

        const current = yield* SubscriptionRef.get(state);
        const resumeSequence = Option.isSome(current.snapshot)
          ? current.snapshot.value.snapshotSequence
          : activeBootCursor?.sequence;
        // No stream item has touched a snapshot just loaded, so its identities still hold; held
        // rows name the identities their origin last tracked.
        const knownProjectIdentities =
          loaded?.kind === "snapshot"
            ? loaded.projectIdentities
            : resumingHeldRows
              ? (currentOrigin?.knownProjectIdentities ?? activeBootCursor?.knownProjectIdentities)
              : undefined;
        const subscribeInput: ShellSubscribeInput =
          resumeSequence === undefined || !(resumingHeldRows || loaded?.kind === "snapshot")
            ? { ...omission, requestCompletionMarker: true as const }
            : {
                afterSequence: resumeSequence,
                // Only rows the client already held may be refused; a cursor from the snapshot just
                // loaded falls back to the socket snapshot, so a refusal cannot loop.
                ...(resumingHeldRows ? { httpSnapshotFallback: true as const } : {}),
                ...(knownProjectIdentities !== undefined ? { knownProjectIdentities } : {}),
                ...omission,
                requestCompletionMarker: true as const,
              };
        yield* Ref.update(activeSubscription, (active) =>
          active?.attemptId === attemptId ? { ...active, input: subscribeInput } : active,
        );
        return subscribeInput;
      }),
      {
        // A defect parks the stream, so resubscribe after a backoff rather than wait for a wakeup.
        onDefect: (cause) =>
          setStreamError(Cause.squash(cause)).pipe(
            Effect.andThen(Effect.sleep(subscriptionRetryDelay("250 millis", defectRetries++))),
            Effect.andThen(Queue.offer(reloadRequests, undefined)),
          ),
        onExpectedFailure: (cause) => setStreamError(Cause.squash(cause)),
        // A clean EOF before `synchronized` (without `snapshot-required` replacing it) would park
        // the shell in `synchronizing` while the socket stays connected.
        onComplete: Effect.fn("EnvironmentShellState.onComplete")(function* (completedSession) {
          yield* Effect.sleep(subscriptionRetryDelay("250 millis", defectRetries));
          const shouldReload = yield* snapshotWriteLock.withPermit(
            Effect.gen(function* () {
              const [waiting, active, readySession] = yield* Effect.all([
                Ref.get(awaitingCompletion),
                Ref.get(activeSubscription),
                SubscriptionRef.get(supervisor.session),
              ]);
              if (
                !waiting ||
                active?.session !== completedSession ||
                active.attemptId !== syncAttemptId ||
                Option.getOrNull(readySession) !== completedSession
              ) {
                return false;
              }
              defectRetries += 1;
              yield* replaceActiveSubscription(null);
              yield* cancelSyncWatchdog(active.attemptId);
              yield* Ref.set(origin, undefined);
              yield* setStreamErrorState(
                new Error("Environment shell subscription ended before synchronizing."),
              );
              return true;
            }),
          );
          if (shouldReload) {
            yield* Queue.offer(reloadRequests, undefined);
          }
        }),
        retryExpectedFailureAfter: "250 millis",
        resubscribe: resubscriptions,
        includeOpeningSession: true,
      },
    ).pipe(
      Stream.runForEachArray((entries) =>
        applyItems(entries).pipe(
          Effect.andThen(
            Effect.sync(() => {
              defectRetries = 0;
            }),
          ),
        ),
      ),
    ),
    { startImmediately: true },
  );
  yield* SubscriptionRef.changes(supervisor.state).pipe(
    Stream.runForEach((connectionState) => {
      switch (connectionProjectionPhase(connectionState)) {
        case "synchronizing":
          return snapshotWriteLock.withPermit(
            Effect.gen(function* () {
              const [waiting, current, active] = yield* Effect.all([
                Ref.get(awaitingCompletion),
                SubscriptionRef.get(state),
                Ref.get(activeSubscription),
              ]);
              if (
                !waiting &&
                active !== null &&
                current.status === "live" &&
                current.commandHistory?.synchronizedSession === active.session
              ) {
                return;
              }
              yield* setSynchronizing;
            }),
          );
        case "disconnected":
          return setDisconnected;
        case "ready":
          return setReady;
      }
    }),
    Effect.forkScoped,
  );

  return state;
});

function shellStateChanges(environmentId: EnvironmentId) {
  return followStreamInEnvironment(
    environmentId,
    Stream.unwrap(makeEnvironmentShellState().pipe(Effect.map(SubscriptionRef.changes))),
  );
}

export interface EnvironmentShellSummary {
  readonly hasSnapshot: boolean;
  readonly hasSynchronizingShell: boolean;
  readonly firstError: string | null;
}

const EMPTY_ENVIRONMENT_SHELL_SUMMARY: EnvironmentShellSummary = Object.freeze({
  hasSnapshot: false,
  hasSynchronizingShell: false,
  firstError: null,
});

const EMPTY_SERVER_CONFIGS: ReadonlyMap<EnvironmentId, ServerConfig> = new Map();

function shellSummariesEqual(
  left: EnvironmentShellSummary,
  right: EnvironmentShellSummary,
): boolean {
  return (
    left.hasSnapshot === right.hasSnapshot &&
    left.hasSynchronizingShell === right.hasSynchronizingShell &&
    left.firstError === right.firstError
  );
}

function mapsEqual<K, V>(left: ReadonlyMap<K, V>, right: ReadonlyMap<K, V>): boolean {
  if (left.size !== right.size) {
    return false;
  }
  for (const [key, value] of left) {
    if (right.get(key) !== value) {
      return false;
    }
  }
  return true;
}

export function createEnvironmentShellSummaryAtom(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly shellStateValueAtom: (environmentId: EnvironmentId) => Atom.Atom<EnvironmentShellState>;
  /** `createWorkspaceConnectionAtoms`'s machines that the workspace does not wait for. */
  readonly leftOutEnvironmentIdsAtom: Atom.Atom<ReadonlySet<EnvironmentId>>;
}) {
  let previousSummary = EMPTY_ENVIRONMENT_SHELL_SUMMARY;
  return Atom.make((get) => {
    let hasSnapshot = false;
    let hasSynchronizingShell = false;
    let firstError: string | null = null;

    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      const state = get(input.shellStateValueAtom(environmentId));
      // Each retry leaves the shell synchronizing. A machine the workspace leaves out is not
      // waited for; its cached rows still count.
      if (!get(input.leftOutEnvironmentIdsAtom).has(environmentId)) {
        hasSynchronizingShell ||= state.status === "synchronizing";
        if (firstError === null) {
          firstError = Option.getOrNull(state.error);
        }
      }
      if (Option.isNone(state.snapshot)) {
        continue;
      }
      hasSnapshot = true;
    }

    const next: EnvironmentShellSummary = {
      hasSnapshot,
      hasSynchronizingShell,
      firstError,
    };
    if (shellSummariesEqual(previousSummary, next)) {
      return previousSummary;
    }
    previousSummary = next;
    return previousSummary;
  }).pipe(Atom.withLabel("environment-shell-summary"));
}

export function createEnvironmentServerConfigsAtom(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly serverConfigValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>;
}) {
  let previousServerConfigs = EMPTY_SERVER_CONFIGS;
  return Atom.make((get) => {
    const next = new Map<EnvironmentId, ServerConfig>();
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      const config = get(input.serverConfigValueAtom(environmentId));
      if (config !== null) {
        next.set(environmentId, config);
      }
    }
    if (mapsEqual(previousServerConfigs, next)) {
      return previousServerConfigs;
    }
    previousServerConfigs = next;
    return previousServerConfigs;
  }).pipe(Atom.withLabel("environment-server-configs"));
}

/**
 * Every shell push replaces the state, so views that gate on load progress read these
 * primitives instead and stay put while threads stream.
 */
function createEnvironmentShellProgressAtoms(
  stateValueAtom: (environmentId: EnvironmentId) => Atom.Atom<EnvironmentShellState>,
) {
  return {
    statusAtom: Atom.family((environmentId: EnvironmentId) =>
      Atom.make((get) => get(stateValueAtom(environmentId)).status).pipe(
        Atom.withLabel(`environment-shell-status:${environmentId}`),
      ),
    ),
    hasSnapshotAtom: Atom.family((environmentId: EnvironmentId) =>
      Atom.make((get) => Option.isSome(get(stateValueAtom(environmentId)).snapshot)).pipe(
        Atom.withLabel(`environment-shell-has-snapshot:${environmentId}`),
      ),
    ),
  };
}

export function createEnvironmentShellAtoms<R, E>(
  runtime: Atom.AtomRuntime<
    | EnvironmentRegistry.EnvironmentRegistry
    | Persistence.EnvironmentCacheStore
    | ShellSnapshotLoader.ShellSnapshotLoader
    | R,
    E
  >,
) {
  const stateAtom = Atom.family((environmentId: EnvironmentId) =>
    runtime.atom(shellStateChanges(environmentId), {
      initialValue: EMPTY_SHELL_STATE,
    }),
  );

  const stateValueAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      AsyncResult.getOrElse(get(stateAtom(environmentId)), () => EMPTY_SHELL_STATE),
    ).pipe(Atom.withLabel(`environment-shell-state-value:${environmentId}`)),
  );

  const { statusAtom, hasSnapshotAtom } = createEnvironmentShellProgressAtoms(stateValueAtom);

  return {
    stateAtom,
    stateValueAtom,
    commandHistoryAtom: Atom.family((id: EnvironmentId) =>
      Atom.make((get) => get(stateValueAtom(id)).commandHistory),
    ),
    statusAtom,
    hasSnapshotAtom,
  };
}

export * from "./models.ts";
export * from "./shellCommands.ts";
export * from "./shellReducer.ts";
export * from "./shellPullRequests.ts";
export * as ShellSnapshotLoader from "./shellSnapshotHttp.ts";
export * from "./snapshots.ts";
export * from "./steadyShells.ts";
