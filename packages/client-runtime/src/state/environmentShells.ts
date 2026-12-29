import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import {
  isListedThreadLineage,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as RcMap from "effect/RcMap";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SynchronizedRef from "effect/SynchronizedRef";

import { observeServerTime } from "../clock.ts";
import { connectionProjectionPhase, type PreparedConnection } from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as ConnectionWakeups from "../connection/wakeups.ts";
import { safeErrorLogAttributes } from "../errors/safeLog.ts";
import * as Persistence from "../platform/persistence.ts";
import { runCachePersistence } from "./cachePersistence.ts";
import { arrayElementsEqual } from "./entities.ts";
import * as EnvironmentThreads from "./environmentThreads.ts";
import * as ForegroundLoads from "./foregroundLoads.ts";
import {
  type EnvironmentRpcInput,
  subscribeDynamicWithInput,
  subscriptionRetryDelay,
} from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";
import * as ShellSnapshotLoader from "./shellSnapshotHttp.ts";
import type { DeferredShellSnapshot } from "./shellPullRequests.ts";
import {
  applyShellStreamEventsWithStatus,
  type ShellStreamEvent,
  mergeShellSnapshotProjects,
  reuseUnchangedThreadShells,
  sameThreadPullRequests,
} from "./shellReducer.ts";
import { followStreamInEnvironment } from "./runtime.ts";

export type EnvironmentShellStatus = "empty" | "cached" | "synchronizing" | "live";

export interface EnvironmentShellState {
  readonly snapshot: Option.Option<OrchestrationV2ShellSnapshot>;
  readonly status: EnvironmentShellStatus;
  readonly error: Option.Option<ShellSyncError>;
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
  /** Sequences of the thread removals applied since the latest authoritative snapshot. */
  readonly removedAt: ReadonlyMap<ThreadId, number>;
}

/** The event sequence an environment's shell has applied through; undefined before its snapshot. */
export const shellSnapshotSequence = (state: EnvironmentShellState): number | undefined =>
  Option.getOrUndefined(state.snapshot)?.snapshotSequence;

export interface ShellCommandDispatch {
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

// The atom starts at EMPTY_SHELL_STATE itself; any state after the cache read is a new object.
export function isEnvironmentShellPending(state: EnvironmentShellState): boolean {
  return state === EMPTY_SHELL_STATE || state.status === "synchronizing";
}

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

/** The shell stream failed; the rows it already holds stay on screen. */
export class ShellSyncError extends Schema.TaggedError<ShellSyncError>()("ShellSyncError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return SHELL_SYNCHRONIZATION_ERROR_MESSAGE;
  }
}

/** @public The shell's sync error in the active language. */
export function shellErrorText(_error: ShellSyncError, resolve: M = mSource): string {
  return resolve(SHELL_SYNCHRONIZATION_ERROR_MESSAGE);
}

/**
 * Replay does not refresh the older-settled cut, rows that left the newest window, or
 * projections the server rebuilt, so held rows drift from the server's. They stay usable while
 * that happens: once this old, or after a server update, they are renewed in the background.
 */
const RENEW_AFTER_MILLIS = 8 * 60 * 60 * 1000;
// A large list on a slow link takes longer than a load the user waits for may.
const RENEWAL_TIMEOUT_MS = 180_000;
const FIRST_RENEWAL_RETRY_MILLIS = 2 * 60 * 1000;
const LONGEST_RENEWAL_RETRY_MILLIS = 60 * 60 * 1000;
// A phone's timers can stand still while it sleeps, so the clock is read again this often.
const RENEWAL_CHECK_MILLIS = 15 * 60 * 1000;

/**
 * Maximum idle wait for a live session's shell subscription to emit `synchronized` before
 * reloading. Bounds stalls where the socket's ping/pong stays alive while `subscribeShell` hangs.
 */
const SHELL_SYNC_COMPLETION_TIMEOUT = "30 seconds";

type ShellOriginIdentity = Omit<Persistence.ShellCacheOrigin, "snapshotAt">;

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

/** What every full load leaves out; a renewal must ask for the same rows as the first load. */
function requestedOmissions(identity: ShellOriginIdentity | null) {
  return {
    omitIdleSubagents: identity?.omitIdleSubagents === true,
    omitOlderSettled: identity?.omitOlderSettled === true,
  };
}

/**
 * Whether replay can continue the held rows. A server expects a resumed client to hold every row
 * its snapshot would have had, so rows loaded with an omission the server no longer makes cannot
 * continue. Rows from another build or a migrated database can: they are due for renewal.
 */
function canResumeFrom(
  origin: Persistence.ShellCacheOrigin | undefined,
  identity: ShellOriginIdentity | null,
  now: number,
): boolean {
  return (
    origin !== undefined &&
    identity !== null &&
    origin.snapshotAt <= now &&
    (identity.omitIdleSubagents || !origin.omitIdleSubagents) &&
    (identity.omitOlderSettled || !origin.omitOlderSettled)
  );
}

function shellDeltaId(delta: Exclude<ShellStreamEvent, { readonly kind: "cursor" }>): string {
  switch (delta.kind) {
    case "project.updated":
      return delta.project.id;
    case "project.removed":
      return delta.projectId;
    case "thread.updated":
      return delta.thread.id;
    case "thread.patched":
    case "thread.removed":
      return delta.threadId;
  }
}

/** Rows that a renewal's snapshot left out. They stay on screen and leave the saved copy. */
interface LeftOutShells {
  readonly threads: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>;
  readonly olderSettled: OrchestrationV2ShellSnapshot["olderSettled"];
}

/** Whether a server's snapshot can leave the row out although the thread still exists. */
function mayBeLeftOut(thread: OrchestrationV2ThreadShell): boolean {
  return thread.settledOverride === "settled" || !isListedThreadLineage(thread.lineage);
}

/**
 * Repairs the held rows with a snapshot loaded beside them. Held rows keep their place, and rows
 * the socket sent since the load began win. A row the server may have left out stays: dropping it
 * would also drop what expanded subagents and older pages show with it.
 */
function renewShellRows(
  held: OrchestrationV2ShellSnapshot,
  loaded: OrchestrationV2ShellSnapshot,
  changed: ReadonlySet<string>,
  options: { readonly keepPendingLinks: boolean },
): { readonly snapshot: OrchestrationV2ShellSnapshot; readonly leftOut: LeftOutShells } {
  const fresh = mergeShellSnapshotProjects(held, reuseUnchangedThreadShells(held, loaded, options));
  const leftOut = new Map<ThreadId, OrchestrationV2ThreadShell>();
  const renewRows = <Row extends { readonly id: string }>(
    heldRows: ReadonlyArray<Row>,
    freshRows: ReadonlyArray<Row>,
    keepsMissing: (row: Row) => boolean,
  ): ReadonlyArray<Row> => {
    const freshById = new Map(freshRows.map((row) => [row.id, row]));
    const heldIds = new Set(heldRows.map((row) => row.id));
    const rows = heldRows.flatMap((row) => {
      if (changed.has(row.id)) return [row];
      const freshRow = freshById.get(row.id);
      return freshRow !== undefined ? [freshRow] : keepsMissing(row) ? [row] : [];
    });
    const added = freshRows.filter((row) => !heldIds.has(row.id) && !changed.has(row.id));
    const renewed = [...rows, ...added];
    return arrayElementsEqual(renewed, heldRows) ? heldRows : renewed;
  };
  return {
    snapshot: {
      ...held,
      projects: renewRows(held.projects, fresh.projects, () => false),
      threads: renewRows(held.threads, fresh.threads, (thread) => {
        if (!mayBeLeftOut(thread)) return false;
        leftOut.set(thread.id, thread);
        return true;
      }),
    },
    leftOut: { threads: leftOut, olderSettled: fresh.olderSettled },
  };
}

/** What a client that loaded the renewal's snapshot and followed it since would hold. */
function withoutLeftOutShells(
  snapshot: OrchestrationV2ShellSnapshot,
  leftOut: LeftOutShells | undefined,
): OrchestrationV2ShellSnapshot {
  if (leftOut === undefined) return snapshot;
  const { olderSettled: _cut, ...rest } = snapshot;
  const cut = leftOut.olderSettled === undefined ? {} : { olderSettled: leftOut.olderSettled };
  if (leftOut.threads.size === 0) return { ...rest, ...cut };
  const byId = new Map(snapshot.threads.map((thread) => [thread.id, thread]));
  // A row that changed since is a new object, which that client would have received.
  const kept = new Set(
    snapshot.threads.flatMap((thread) =>
      leftOut.threads.get(thread.id) === thread ? [] : [thread.id],
    ),
  );
  // The set grows while it is read, so every ancestor of a kept child stays too.
  for (const id of kept) {
    const lineage = byId.get(id)?.lineage;
    if (lineage === undefined) continue;
    for (const ancestor of [lineage.parentThreadId, lineage.rootThreadId]) {
      if (ancestor !== null && byId.has(ancestor)) kept.add(ancestor);
    }
  }
  return {
    ...rest,
    ...cut,
    threads: snapshot.threads.filter((thread) => kept.has(thread.id)),
  };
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
  const loads = yield* ForegroundLoads.ForegroundLoads;
  const threads = yield* EnvironmentThreads.EnvironmentThreads;
  const wakeups = yield* Effect.serviceOption(ConnectionWakeups.ConnectionWakeups);
  const registry = yield* Effect.serviceOption(EnvironmentRegistry.EnvironmentRegistry);
  const environmentId = supervisor.target.environmentId;
  const inRegistry = Option.match(registry, {
    onNone: () => Effect.succeed(true),
    onSome: (service) =>
      SubscriptionRef.get(service.entries).pipe(Effect.map((map) => map.has(environmentId))),
  });
  // Only a removal counts: an environment the registry never listed still saves its cache.
  const isEnvironmentRegistered = (yield* inRegistry) ? inRegistry : Effect.succeed(true);
  const cached = yield* cache.loadShell(environmentId).pipe(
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
  const cachedOrigin = Option.isSome(cached) ? cached.value.origin : undefined;
  const cachedSnapshot = Option.map(cached, ({ origin: _origin, ...rows }) =>
    withoutDeferredPullRequests(rows),
  );
  const state = yield* SubscriptionRef.make<EnvironmentShellState>({
    ...EMPTY_SHELL_STATE,
    snapshot: cachedSnapshot,
    status: shellStatusForSnapshot(cachedSnapshot),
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
  // The projects and threads the socket sent while a renewal loads; those rows are the newer ones.
  let changedDuringRenewal: Set<string> | undefined;
  // For a renewal the socket subscribes again without showing a sync: from the repaired rows, or
  // for a whole snapshot when HTTP cannot supply one.
  let quietResubscribe: "resume" | "snapshot" | undefined;
  let failedRenewalLoads = 0;
  let quietAttemptId: number | undefined;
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
  let leftOut: LeftOutShells | undefined;
  const persistLatest = Effect.fn("EnvironmentShellState.persistLatest")(function* (
    flush: boolean,
  ) {
    while (true) {
      if (!(yield* isEnvironmentRegistered)) return;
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
      const rows = withoutLeftOutShells(snapshot, leftOut);
      const saved = yield* cache.saveShell(environmentId, rows, origin).pipe(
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
          error: Option.some(new ShellSyncError({ cause: error })),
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
    allowThroughSequence = false,
  ) {
    const initial = yield* SubscriptionRef.get(state);
    // No socket has confirmed an HTTP snapshot, so it never makes the shell live.
    const fromHttp = pendingLinkIds !== undefined;
    const disconnected = initial.status === "empty" || initial.status === "cached";
    let waiting = yield* Ref.get(awaitingCompletion);
    const quiet =
      quietAttemptId !== undefined && quietAttemptId === syncAttemptId && initial.status === "live";
    let next = initial;
    let receivedAuthoritativeSnapshot = false;
    let snapshotRequired = false;
    let deltas: Array<ShellStreamEvent> = [];
    const deletedThreads = new Map<ThreadId, number>();
    const receivedAtMs = yield* Clock.currentTimeMillis;
    const flushDeltas = () => {
      if (deltas.length > 0 && Option.isSome(next.snapshot)) {
        const applied = applyShellStreamEventsWithStatus(next.snapshot.value, deltas);
        if (applied.missingPatchTarget) {
          snapshotRequired = true;
          deltas = [];
          return;
        }
        const appliedSequence = applied.snapshot.snapshotSequence;
        let sequence = next.snapshot.value.snapshotSequence;
        let removedAt: Map<ThreadId, number> | undefined;
        for (const delta of deltas) {
          if (delta.sequence <= sequence || delta.sequence > appliedSequence) continue;
          if (changedDuringRenewal !== undefined && delta.kind !== "cursor") {
            changedDuringRenewal.add(shellDeltaId(delta));
          }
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
            case "thread.patched":
              if (!waiting && delta.patch.updatedAt !== undefined) {
                observeServerTime(
                  environmentId,
                  DateTime.toEpochMillis(delta.patch.updatedAt),
                  receivedAtMs,
                );
              }
              break;
            case "cursor":
            case "project.updated":
            case "project.removed":
              break;
            default:
              continue;
          }
          sequence = delta.sequence;
        }
        next = {
          ...next,
          removedAt: removedAt ?? next.removedAt,
          snapshot: Option.some(applied.snapshot),
          status: waiting && !quiet ? "synchronizing" : "live",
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
        // Noted before the deltas apply: the full list that replaces dropped ones names no deletes.
        if (
          item.kind === "thread.removed" &&
          item.deleted &&
          item.sequence > (Option.getOrUndefined(next.snapshot)?.snapshotSequence ?? 0)
        ) {
          deletedThreads.set(item.threadId, item.sequence);
        }
        deltas.push(item);
        continue;
      }
      // Snapshots can reset the cursor; completion markers change the sync status.
      flushDeltas();
      if (snapshotRequired) {
        break;
      }
      if (item.kind === "synchronized") {
        if (Option.isSome(next.snapshot)) {
          const wasWaiting = waiting;
          waiting = false;
          const currentSnapshot = next.snapshot.value;
          const caughtUp =
            wasWaiting &&
            allowThroughSequence &&
            !receivedAuthoritativeSnapshot &&
            item.throughSequence !== undefined &&
            item.throughSequence > currentSnapshot.snapshotSequence
              ? { ...currentSnapshot, snapshotSequence: item.throughSequence }
              : currentSnapshot;
          // The server accepted the cursor, so later events extend it under the server's own id.
          const snapshot =
            item.eventLogId === undefined || item.eventLogId === caughtUp.eventLogId
              ? caughtUp
              : { ...caughtUp, eventLogId: item.eventLogId };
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
          // A completion marker with no snapshot would leave status stuck in synchronizing.
          snapshotRequired = true;
        }
        continue;
      }
      const authoritative = item.resolvedRepositoryIdentityRoots === undefined;
      const previousSnapshot = Option.getOrNull(next.snapshot);
      // The HTTP path already reused rows. A socket snapshot reuses only settled rows, so the
      // rows it sends replace any still waiting on an HTTP link fill.
      const nextSnapshot = mergeShellSnapshotProjects(
        previousSnapshot,
        authoritative && !fromHttp
          ? reuseUnchangedThreadShells(
              previousSnapshot === null || pendingLinkRows.size === 0
                ? previousSnapshot
                : {
                    ...previousSnapshot,
                    threads: previousSnapshot.threads.filter(
                      (thread) => !pendingLinkRows.has(thread),
                    ),
                  },
              item.snapshot,
              { keepPendingLinks: false },
            )
          : item.snapshot,
        item.resolvedRepositoryIdentityRoots === undefined
          ? undefined
          : { resolvedRepositoryIdentityRoots: item.resolvedRepositoryIdentityRoots },
      );
      if (authoritative) {
        receivedAuthoritativeSnapshot = true;
        leftOut = undefined;
      }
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
          fromHttp && disconnected
            ? "cached"
            : (waiting && !quiet) || fromHttp
              ? "synchronizing"
              : "live",
        error: Option.none(),
        generation,
        removedAt: authoritative ? EMPTY_REMOVALS : next.removedAt,
      };
    }
    flushDeltas();
    yield* Ref.set(awaitingCompletion, waiting);
    let nextOrigin = yield* Ref.get(origin);
    if (snapshotRequired) {
      // The rows stay on screen but reload before the next resume; the cache keeps the old
      // origin until that reload saves, which costs at most one more refusal.
      yield* replaceActiveSubscription(null);
      nextOrigin = undefined;
      yield* Ref.set(origin, nextOrigin);
      yield* Queue.offer(reloadRequests, undefined);
    } else if (receivedAuthoritativeSnapshot) {
      nextOrigin =
        identity === null ? undefined : { ...identity, snapshotAt: yield* Clock.currentTimeMillis };
      yield* Ref.set(origin, nextOrigin);
    }
    if (deletedThreads.size > 0) {
      yield* Effect.forEach(
        deletedThreads,
        ([threadId, sequence]) => threads.forget({ environmentId, threadId }, sequence),
        { discard: true },
      ).pipe(Effect.forkIn(stateScope));
    }
    if (next === initial) return receivedAuthoritativeSnapshot;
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
    yield* SubscriptionRef.set(state, next);
    if (next.snapshot !== initial.snapshot && Option.isSome(next.snapshot)) {
      yield* Queue.offer(persistence, next.snapshot.value);
    }
    return receivedAuthoritativeSnapshot;
  });

  /**
   * Repairs the held rows with a new server snapshot while the list stays live. The server patches
   * rows against the version this socket last sent, so the caller subscribes again afterwards: from
   * the held cursor it sends whole rows, and nothing between the two versions is missed.
   */
  const repairLocked = Effect.fnUntraced(function* (
    loaded: OrchestrationV2ShellSnapshot,
    identity: ShellOriginIdentity,
    changed: ReadonlySet<string>,
    options: { readonly keepPendingLinks: boolean },
  ) {
    const current = yield* SubscriptionRef.get(state);
    // The connection was lost, or the server restarted, maybe with a restored backup, before its
    // old socket was found dead.
    if (
      current.status !== "live" ||
      Option.isNone(current.snapshot) ||
      loaded.eventLogId !== current.snapshot.value.eventLogId
    ) {
      return undefined;
    }
    const renewed = renewShellRows(current.snapshot.value, loaded, changed, options);
    leftOut = renewed.leftOut;
    // Without an input, what the old subscription still sends is dropped. A patch against
    // the version it sent before would move the cursor past what the new one repeats.
    yield* Ref.update(activeSubscription, (active) => {
      if (active === null) return active;
      const { input: _input, ...rest } = active;
      return rest;
    });
    const nextOrigin = { ...identity, snapshotAt: yield* Clock.currentTimeMillis };
    yield* Ref.set(origin, nextOrigin);
    yield* Ref.set(latestLive, Option.some({ snapshot: renewed.snapshot, origin: nextOrigin }));
    yield* SubscriptionRef.set(state, { ...current, snapshot: Option.some(renewed.snapshot) });
    yield* Queue.offer(persistence, renewed.snapshot);
    return renewed.snapshot;
  });
  const resumeQuietly = Effect.suspend(() => {
    quietResubscribe = "resume";
    return Queue.offer(reloadRequests, undefined);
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
        const { identity } = subscription;
        if (
          identity !== null &&
          subscription.attemptId === quietAttemptId &&
          subscription.input.afterSequence === undefined &&
          subscription.receivedAuthoritativeSnapshot !== true
        ) {
          const loaded = matchedItems.find(
            (item) =>
              item.kind === "snapshot" && item.resolvedRepositoryIdentityRoots === undefined,
          );
          if (
            loaded?.kind === "snapshot" &&
            (yield* repairLocked(loaded.snapshot, identity, new Set(), {
              keepPendingLinks: false,
            })) !== undefined
          ) {
            yield* resumeQuietly;
            return;
          }
        }
        const receivedAuthoritativeSnapshot = yield* applyLocked(
          matchedItems,
          subscription.identity,
          undefined,
          subscription.session,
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

  const applyHttpSnapshot = Effect.fnUntraced(function* (
    loaded: ShellSnapshotLoader.ShellHttpSnapshot,
    identity: ShellOriginIdentity | null,
    session: RpcSession | undefined,
  ) {
    const { projectIdentities: _identities, ...deferred } = loaded;
    yield* cancelActiveFill;
    const previous = yield* SubscriptionRef.get(state);
    const snapshot = reuseUnchangedThreadShells(
      Option.getOrNull(previous.snapshot),
      withoutDeferredPullRequests(deferred),
    );
    const pendingLinkIds = new Set(
      deferred.loadPullRequests === undefined ? [] : deferred.threads.map((thread) => thread.id),
    );
    const committed = yield* snapshotWriteLock.withPermit(
      applyLocked([{ kind: "snapshot", snapshot }], identity, pendingLinkIds, session).pipe(
        Effect.andThen(SubscriptionRef.get(state)),
      ),
    );
    if (Option.isSome(committed.snapshot)) {
      yield* fillDeferredPullRequests(deferred, committed.snapshot.value);
    }
  }, Effect.uninterruptible);

  /** Loads a snapshot in the background and repairs the held rows with it. */
  const renew = Effect.fn("EnvironmentShellState.renew")(
    function* () {
      const prepared = Option.getOrNull(yield* SubscriptionRef.get(supervisor.prepared));
      const identity = (yield* Ref.get(activeSubscription))?.identity ?? null;
      const heldOrigin = yield* Ref.get(origin);
      if (prepared === null || identity === null) return;
      const changed = new Set<string>();
      changedDuringRenewal = changed;
      const answer = yield* snapshotLoader.load(prepared, {
        ...requestedOmissions(identity),
        timeoutMs: RENEWAL_TIMEOUT_MS,
      });
      if (Option.isNone(answer)) {
        // One failure may be a bad moment. A proxy that blocks /api but passes /ws fails each time,
        // and a list sent over the socket holds back what the user does meanwhile.
        failedRenewalLoads += 1;
        if (failedRenewalLoads < 2) return;
        quietResubscribe = "snapshot";
        yield* Queue.offer(reloadRequests, undefined);
        return;
      }
      failedRenewalLoads = 0;
      if ("resumable" in answer.value) return;
      const { projectIdentities: _identities, ...loaded } = answer.value;
      yield* snapshotWriteLock
        .withPermit(
          Effect.gen(function* () {
            // A full reload replaced the rows meanwhile.
            if ((yield* Ref.get(origin)) !== heldOrigin) return undefined;
            return yield* repairLocked(withoutDeferredPullRequests(loaded), identity, changed, {
              keepPendingLinks: true,
            });
          }),
        )
        .pipe(
          Effect.flatMap((snapshot) =>
            snapshot === undefined
              ? Effect.void
              : fillDeferredPullRequests(
                  { ...loaded, threads: loaded.threads.filter((row) => !changed.has(row.id)) },
                  snapshot,
                ).pipe(Effect.andThen(resumeQuietly)),
          ),
          Effect.uninterruptible,
        );
    },
    Effect.ensuring(
      Effect.sync(() => {
        changedDuringRenewal = undefined;
      }),
    ),
  );
  // Every try can cost a whole list, so one that does not finish holds the next one back, twice as
  // long each time. Reconnecting does not clear this; opening the app does.
  let renewalRetry = { notBefore: 0, waitMillis: FIRST_RENEWAL_RETRY_MILLIS };
  const resetRenewalRetry = Effect.sync(() => {
    renewalRetry = { notBefore: 0, waitMillis: FIRST_RENEWAL_RETRY_MILLIS };
  });
  const tryRenewal = Effect.suspend(() => {
    const started = renewalRetry;
    return renew().pipe(
      Effect.ensuring(
        Effect.map(Clock.currentTimeMillis, (now) => {
          // The app was opened while this try was still being cancelled.
          if (renewalRetry !== started) return;
          renewalRetry = {
            notBefore: now + started.waitMillis,
            waitMillis: Math.min(2 * started.waitMillis, LONGEST_RENEWAL_RETRY_MILLIS),
          };
        }),
      ),
    );
  });
  /** Milliseconds until the held rows are due; undefined when the server cannot renew them. */
  const renewalDelay = Effect.gen(function* () {
    const heldOrigin = yield* Ref.get(origin);
    const identity = (yield* Ref.get(activeSubscription))?.identity ?? null;
    if (heldOrigin === undefined || identity === null) return undefined;
    return sameShellIdentity(heldOrigin, identity)
      ? Math.max(0, heldOrigin.snapshotAt + RENEW_AFTER_MILLIS - (yield* Clock.currentTimeMillis))
      : 0;
  });
  const keepRenewed = Effect.gen(function* () {
    for (;;) {
      const dueIn = yield* renewalDelay;
      if (dueIn === undefined) return;
      if (dueIn > 0) yield* resetRenewalRetry;
      const delay = Math.max(dueIn, renewalRetry.notBefore - (yield* Clock.currentTimeMillis));
      if (delay > 0) yield* Effect.sleep(Math.min(delay, RENEWAL_CHECK_MILLIS));
      else yield* loads.whenCalm(tryRenewal);
    }
  });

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
    const resumable =
      Option.isSome(held.snapshot) &&
      canResumeFrom(yield* Ref.get(origin), identity, yield* Clock.currentTimeMillis)
        ? held.snapshot.value
        : undefined;
    // HTTP and the socket must agree, or omitted children would return through the socket.
    const answer = yield* snapshotLoader.load(prepared, {
      ...requestedOmissions(identity),
      ...(resumable === undefined ? {} : { resumeFrom: resumable.snapshotSequence }),
      ...(resumable?.eventLogId === undefined ? {} : { eventLogId: resumable.eventLogId }),
    });
    if (Option.isNone(answer)) return { kind: "failed" } satisfies HttpShellOutcome;
    if ("resumable" in answer.value) return { kind: "resumable" } satisfies HttpShellOutcome;
    yield* applyHttpSnapshot(answer.value, identity, yield* session);
    return {
      kind: "snapshot",
      projectIdentities: answer.value.projectIdentities,
    } satisfies HttpShellOutcome;
  });

  // A server whose descriptor names its shell flags is asked for the shell as soon as the
  // connection is prepared, while the socket opens and the config downloads. When the supervisor
  // exposes an opening socket on a direct route, the socket pipelines the shell subscription
  // directly alongside initial config instead of racing a second HTTP snapshot on the same host.
  const canPipelineDirectSocket = (prepared: PreparedConnection | null) =>
    supervisor.openingSession !== undefined &&
    prepared !== null &&
    prepared.target._tag !== "RelayConnectionTarget" &&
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
        if (prepared === null || identity === null || canPipelineDirectSocket(prepared)) {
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

  const resubscriptions = Stream.merge(
    Stream.fromQueue(reloadRequests),
    Option.match(wakeups, {
      onNone: () => Stream.never,
      onSome: (service) =>
        service.changes.pipe(Stream.filter(ConnectionWakeups.shouldResubscribeAfterWakeup)),
    }),
  );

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
          descriptorIdentity !== null &&
          supervisor.openingSession !== undefined &&
          readySession !== session
        ) {
          identity = descriptorIdentity;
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
                if (sameShellIdentity(descriptorIdentity, liveIdentity)) {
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
          identity = yield* session.initialConfig.pipe(
            Effect.map((config) => shellIdentity(config.environment, config)),
            Effect.orElseSucceed(() => null),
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
        let renewsOverSocket = false;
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
            const isLive = (yield* SubscriptionRef.get(state)).status === "live";
            quietAttemptId = quietResubscribe !== undefined && isLive ? nextAttemptId : undefined;
            renewsOverSocket = quietResubscribe === "snapshot" && isLive;
            quietResubscribe = undefined;
            if (quietAttemptId === undefined) yield* setSynchronizing;
            yield* armSyncWatchdog(session, nextAttemptId);
            return nextAttemptId;
          }),
        );
        const omission = {
          ...(omitIdleSubagents ? { omitIdleSubagents: true as const } : {}),
          ...(omitOlderSettled ? { omitOlderSettled: true as const } : {}),
          compactShell: true as const,
          compactIds: true as const,
          acceptShellDeltas: true as const,
        };
        if (attemptId === null) {
          return { ...omission, requestCompletionMarker: true as const };
        }

        // Held rows resume from their cursor, in memory or from the cache, unless they lack rows
        // the server expects a resumed client to hold; those reload the HTTP snapshot. A
        // `resumable` answer is checked again too: the live config can differ from the descriptor.
        const resumingHeldRows =
          !renewsOverSocket &&
          loaded?.kind !== "snapshot" &&
          Option.isSome((yield* SubscriptionRef.get(state)).snapshot) &&
          canResumeFrom(yield* Ref.get(origin), identity, yield* Clock.currentTimeMillis);
        const loadsOverSocket = renewsOverSocket || canPipelineDirectSocket(currentPrepared);
        if (!resumingHeldRows && loaded === null && !loadsOverSocket) {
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
        const subscribeInput: ShellSubscribeInput =
          Option.isNone(current.snapshot) || !(resumingHeldRows || loaded?.kind === "snapshot")
            ? { ...omission, requestCompletionMarker: true as const }
            : {
                afterSequence: current.snapshot.value.snapshotSequence,
                ...(current.snapshot.value.eventLogId === undefined
                  ? {}
                  : { eventLogId: current.snapshot.value.eventLogId }),
                // Only rows the client already held may be refused; a cursor from the snapshot just
                // loaded falls back to the socket snapshot, so a refusal cannot loop. A client that
                // would load over this socket anyway gets the snapshot without asking again.
                ...(resumingHeldRows && !loadsOverSocket
                  ? { httpSnapshotFallback: true as const }
                  : {}),
                // No stream item has touched the snapshot just loaded, so its identities still hold.
                ...(loaded?.kind === "snapshot" && loaded.projectIdentities !== undefined
                  ? { knownProjectIdentities: loaded.projectIdentities }
                  : {}),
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
  );
  // A machine that is off tries to connect again and again. Its list loads once something answers.
  yield* Effect.addFinalizer(() => loads.report("list", environmentId, false));
  yield* Stream.zipLatestWith(
    SubscriptionRef.changes(state),
    SubscriptionRef.changes(supervisor.prepared),
    ({ status }, prepared) => status === "synchronizing" && Option.isSome(prepared),
  ).pipe(
    Stream.changes,
    Stream.runForEach((loading) => loads.report("list", environmentId, loading)),
    Effect.forkScoped,
  );
  const isLive = SubscriptionRef.get(state).pipe(Effect.map(({ status }) => status === "live"));
  // Leaving "live" stops a renewal. Coming back or opening the app starts over with what is due then.
  yield* Stream.merge(
    SubscriptionRef.changes(state).pipe(
      Stream.map((current) => current.status === "live"),
      Stream.changes,
    ),
    loads.openings.pipe(Stream.mapEffect(() => Effect.andThen(resetRenewalRetry, isLive))),
  ).pipe(
    Stream.switchMap((live) => (live ? Stream.fromEffectDrain(keepRenewed) : Stream.empty)),
    Stream.runDrain,
    Effect.forkScoped,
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

/**
 * Every environment's shell, synced once per environment and shared by everyone reading it.
 * The sync starts with the first reader and stops an idle TTL after the last one leaves, and it
 * restarts when the environment is registered again.
 */
export class EnvironmentShells extends Context.Service<
  EnvironmentShells,
  {
    /** The environment's shell state, then each change, for as long as the stream runs. */
    readonly changes: (environmentId: EnvironmentId) => Stream.Stream<EnvironmentShellState>;
  }
>()("@t3tools/client-runtime/state/environmentShells") {}

// A reader that leaves and returns within this time keeps the sync instead of reloading it.
const IDLE_TIME_TO_LIVE = "30 seconds";

const make = Effect.gen(function* () {
  const states = yield* RcMap.make({
    lookup: Effect.fn("EnvironmentShells.sync")(function* (environmentId: EnvironmentId) {
      const state = yield* SubscriptionRef.make(EMPTY_SHELL_STATE);
      yield* followStreamInEnvironment(
        environmentId,
        Stream.unwrap(makeEnvironmentShellState().pipe(Effect.map(SubscriptionRef.changes))),
        { onRemoved: Stream.make(EMPTY_SHELL_STATE) },
      ).pipe(
        Stream.runForEach((next) => SubscriptionRef.set(state, next)),
        Effect.forkScoped,
      );
      return state;
    }),
    idleTimeToLive: IDLE_TIME_TO_LIVE,
  });
  return EnvironmentShells.of({
    changes: (environmentId) =>
      Stream.unwrap(Effect.map(RcMap.get(states, environmentId), SubscriptionRef.changes)),
  });
});

export const layer = Layer.effect(EnvironmentShells, make);
