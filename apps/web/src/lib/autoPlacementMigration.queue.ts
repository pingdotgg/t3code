import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import type { ThreadHandoffOption } from "@t3tools/contracts/rpc";

import {
  type MigrationThreadShell,
  eligibleMigrationTargets,
  isAvailableForAuto,
  optionLacksProject,
  pickMigrationTarget,
  selectAutoPlacedThreadsToMigrate,
  threadIsBusyForMigration,
  threadMustLeaveItsMachine,
} from "./autoPlacementMigration.logic";

export type MoveOutcome =
  | { readonly kind: "moving"; readonly target: ThreadHandoffOption }
  /** Another tab or client already started this thread's move. */
  | { readonly kind: "already-moving" }
  | { readonly kind: "no-target" }
  | { readonly kind: "failed"; readonly message: string | null }
  /**
   * A turn started or the machine went away while the move was being prepared; it waits.
   * `refused` when the server turned the move down for it, so retries back off. `cloned` when
   * its project was just cloned, so it moves right after.
   */
  | { readonly kind: "deferred"; readonly refused?: true; readonly cloned?: true }
  /** Auto came back on for the machine, or the thread no longer needs to leave it. */
  | { readonly kind: "cancelled" };

type Result<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly message: string | null };

/** Why the server did not start a move: see `ThreadHandoffError.refusal`. */
export type StartRefusal = "busy" | "moving";

export type StartResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly message: string | null;
      readonly refusal?: StartRefusal | undefined;
    };

/**
 * What this client is draining, kept across reloads. Only moves this client began are resumed,
 * so two clients with opposite Manual-only machines never pass a thread back and forth.
 */
export interface DrainState {
  /** Threads queued to leave a machine this client turned Manual only. */
  readonly threads: ReadonlyArray<ScopedThreadRef>;
  /** Machines this client turned Manual only that may still show Auto threads it has not seen. */
  readonly machines: ReadonlyArray<EnvironmentId>;
}

export interface MigrationSummary {
  readonly moving: number;
  readonly waiting: number;
  readonly stranded: number;
  readonly failures: ReadonlyArray<string | null>;
}

export interface AutoPlacementMigrationDeps<Thread extends MigrationThreadShell> {
  readonly threadKey: (ref: ScopedThreadRef) => string;
  readonly threadRef: (thread: Thread) => ScopedThreadRef;
  readonly readThreads: () => ReadonlyArray<Thread>;
  readonly readThread: (ref: ScopedThreadRef) => Thread | null;
  /** The settings as this client has them now, after any change still being saved. */
  readonly readSettings: () => {
    readonly hydrated: boolean;
    readonly loadBalancingEnabled: boolean;
    readonly weights: Readonly<Record<string, number>>;
  };
  /** Saves one machine's weight; false when the save failed and the change was undone. */
  readonly saveWeight: (environmentId: EnvironmentId, weight: number) => Promise<boolean>;
  readonly isConnected: (environmentId: EnvironmentId) => boolean;
  readonly listTargets: (
    ref: ScopedThreadRef,
  ) => Promise<Result<ReadonlyArray<ThreadHandoffOption>>>;
  readonly canRunThread: (thread: Thread, option: ThreadHandoffOption) => boolean;
  readonly canCloneProject: (thread: Thread, option: ThreadHandoffOption) => boolean;
  /** Clones the thread's repository there; rejects with the reason when that fails. */
  readonly cloneProject: (thread: Thread, option: ThreadHandoffOption) => Promise<void>;
  readonly readResources: (environmentIds: ReadonlyArray<EnvironmentId>) => Promise<
    ReadonlyMap<
      EnvironmentId,
      {
        readonly resources: HostResourcesSnapshot | null;
        readonly receivedAt: number;
        readonly alwaysOn?: boolean | undefined;
        readonly workingThreads?: number | undefined;
      }
    >
  >;
  /** Starts T3's thread move as Auto machine selection's, so the thread stays Auto-placed. */
  readonly startMove: (ref: ScopedThreadRef, target: ThreadHandoffOption) => Promise<StartResult>;
  readonly loadDrain: () => DrainState;
  readonly saveDrain: (state: DrainState) => void;
  readonly reportMoving: (ref: ScopedThreadRef, target: ThreadHandoffOption) => void;
  readonly reportStays: (
    ref: ScopedThreadRef,
    outcome: Extract<MoveOutcome, { kind: "no-target" | "failed" }>,
  ) => void;
  readonly reportSummary: (sourceEnvironmentId: EnvironmentId, summary: MigrationSummary) => void;
  readonly now: () => number;
  readonly setTimer: (run: () => void, delayMs: number) => () => void;
}

interface QueueEntry {
  readonly ref: ScopedThreadRef;
  failures: number;
  /** No new attempt before this time; set after a move that did not start. */
  retryAt: number;
  /** What the user already heard about this thread staying, so retries stay quiet. */
  reported: "no-target" | "failed" | null;
}

const RETRY_BASE_MS = 10_000;
const RETRY_MAX_MS = 5 * 60_000;
/** How long a started move may take to show on the thread before the thread counts again. */
const STARTED_MOVE_GRACE_MS = 2 * 60_000;
const DEFERRED_RETRY_MS = 1_000;
/**
 * How long a machine stays connected before this client trusts it has seen its threads: a
 * queued thread still missing then is gone, and a machine turned Manual only has shown its Auto
 * threads. Until then, an Auto thread showing up on that machine joins the drain.
 */
const SHELL_SYNC_GRACE_MS = 30_000;

const retryDelay = (failures: number) =>
  Math.min(RETRY_BASE_MS * 2 ** (failures - 1), RETRY_MAX_MS);

/**
 * Moves Auto threads off machines this client turned Manual only. A thread stays queued, and
 * saved across reloads, until its move starts. Threads this client did not queue stay, so two
 * clients with opposite settings never pass a thread back and forth.
 */
export function createAutoPlacementMigration<Thread extends MigrationThreadShell>(
  deps: AutoPlacementMigrationDeps<Thread>,
) {
  const queue = new Map<string, QueueEntry>();
  const inProgress = new Set<string>();
  /**
   * Moves that started, until the thread shows them: until then the thread still reads as
   * movable, and queueing it again would ask the server for a second move.
   */
  const started = new Map<string, { readonly ref: ScopedThreadRef; readonly at: number }>();
  /** Machines turned Manual only here whose Auto threads this client still picks up. */
  const discovering = new Set<EnvironmentId>();
  /** When each machine this client drains was last seen connecting. */
  const connectedSince = new Map<EnvironmentId, number>();
  let cancelTimer: (() => void) | null = null;
  let timerAt = Number.POSITIVE_INFINITY;

  const enqueueRef = (ref: ScopedThreadRef) => {
    const key = deps.threadKey(ref);
    if (!queue.has(key)) queue.set(key, { ref, failures: 0, retryAt: 0, reported: null });
    return key;
  };
  const enqueue = (thread: Thread) => enqueueRef(deps.threadRef(thread));

  const restored = deps.loadDrain();
  for (const ref of restored.threads) enqueueRef(ref);
  for (const environmentId of restored.machines) discovering.add(environmentId);
  let savedDrain = JSON.stringify(restored);

  const persist = () => {
    const threads = new Map<string, ScopedThreadRef>();
    for (const [key, entry] of queue) threads.set(key, entry.ref);
    for (const [key, move] of started) threads.set(key, move.ref);
    const state: DrainState = { threads: [...threads.values()], machines: [...discovering] };
    const serialized = JSON.stringify(state);
    if (serialized === savedDrain) return;
    savedDrain = serialized;
    deps.saveDrain(state);
  };

  /** Whether the thread still has to leave and can move now, from the latest settings. */
  const stillLeaving = (
    ref: ScopedThreadRef,
  ):
    | { readonly thread: Thread; readonly weights: Readonly<Record<string, number>> }
    | MoveOutcome => {
    const settings = deps.readSettings();
    const thread = deps.readThread(ref);
    if (thread === null || !threadMustLeaveItsMachine(thread, settings.weights)) {
      return { kind: "cancelled" };
    }
    if (
      !settings.loadBalancingEnabled ||
      threadIsBusyForMigration(thread) ||
      !deps.isConnected(ref.environmentId)
    ) {
      return { kind: "deferred" };
    }
    return { thread, weights: settings.weights };
  };

  const moveThread = async (ref: ScopedThreadRef): Promise<MoveOutcome> => {
    const listed = await deps.listTargets(ref);
    if (!listed.ok) return { kind: "failed", message: listed.message };
    const beforeLookup = stillLeaving(ref);
    if ("kind" in beforeLookup) return beforeLookup;
    const candidates = eligibleMigrationTargets(listed.value, {
      sourceEnvironmentId: ref.environmentId,
      weights: beforeLookup.weights,
      isConnected: deps.isConnected,
      canRunThread: (option) => deps.canRunThread(beforeLookup.thread, option),
      canCloneProject: (option) => deps.canCloneProject(beforeLookup.thread, option),
    });
    if (candidates.length === 0) return { kind: "no-target" };
    const resources = await deps.readResources(candidates.map((option) => option.environmentId));

    // Settings may have changed during the lookups: Auto back on for the source, or the chosen
    // machine turned Manual only. Check again right before the move, with nothing awaited between.
    const latest = stillLeaving(ref);
    if ("kind" in latest) return latest;
    const target = pickMigrationTarget(candidates, {
      sourceEnvironmentId: ref.environmentId,
      weights: latest.weights,
      isConnected: deps.isConnected,
      canRunThread: (option) => deps.canRunThread(latest.thread, option),
      canCloneProject: (option) => deps.canCloneProject(latest.thread, option),
      resources,
      now: deps.now(),
    });
    if (target === null) return { kind: "no-target" };
    if (optionLacksProject(target)) {
      // Much can change during a clone, so the next attempt lists and picks the machine anew.
      await deps.cloneProject(latest.thread, target);
      const afterClone = stillLeaving(ref);
      return "kind" in afterClone ? afterClone : { kind: "deferred", cloned: true };
    }
    const result = await deps.startMove(ref, target);
    if (result.ok) return { kind: "moving", target };
    if (result.refusal === "busy") return { kind: "deferred", refused: true };
    if (result.refusal === "moving") return { kind: "already-moving" };
    // An older server gives its reason only in words; the thread may show it by now.
    const after = stillLeaving(ref);
    if ("kind" in after)
      return after.kind === "deferred" ? { kind: "deferred", refused: true } : after;
    return { kind: "failed", message: result.message };
  };

  const attempt = (key: string, entry: QueueEntry, report: boolean): Promise<MoveOutcome> => {
    inProgress.add(key);
    return moveThread(entry.ref)
      .catch((error): MoveOutcome => ({
        kind: "failed",
        message: error instanceof Error ? error.message : null,
      }))
      .then((outcome) => {
        inProgress.delete(key);
        switch (outcome.kind) {
          case "moving":
            queue.delete(key);
            started.set(key, { ref: entry.ref, at: deps.now() });
            if (report) deps.reportMoving(entry.ref, outcome.target);
            break;
          case "already-moving":
            queue.delete(key);
            started.set(key, { ref: entry.ref, at: deps.now() });
            break;
          case "cancelled":
            queue.delete(key);
            break;
          case "deferred":
            // The thread is busy or its machine is away; the next check finds out which. Once
            // the thread shows the turn the server saw, the move goes again when it ends.
            if (outcome.refused === true) {
              entry.failures += 1;
              entry.retryAt = deps.now() + retryDelay(entry.failures);
            } else {
              entry.retryAt = deps.now() + DEFERRED_RETRY_MS;
            }
            break;
          case "no-target":
          case "failed":
            entry.failures += 1;
            entry.retryAt = deps.now() + retryDelay(entry.failures);
            // A failure has a reason to show, also after a warning that no machine could take it.
            if (
              entry.reported === null ||
              (entry.reported === "no-target" && outcome.kind === "failed")
            ) {
              if (report) deps.reportStays(entry.ref, outcome);
              entry.reported = outcome.kind;
            }
            break;
        }
        reconcile();
        return outcome;
      });
  };

  const wakeAt = (at: number) => {
    if (at >= timerAt) return;
    cancelTimer?.();
    timerAt = at;
    cancelTimer = deps.setTimer(
      () => {
        cancelTimer = null;
        timerAt = Number.POSITIVE_INFINITY;
        reconcile();
      },
      Math.max(0, at - deps.now()),
    );
  };

  const pump = () => {
    const settings = deps.readSettings();
    if (!settings.hydrated || !settings.loadBalancingEnabled) return;
    const now = deps.now();
    for (const [key, entry] of queue) {
      if (inProgress.has(key)) continue;
      const thread = deps.readThread(entry.ref);
      if (thread === null) continue;
      // A move the server refused because a turn started goes again once that turn ends.
      if (threadIsBusyForMigration(thread)) {
        entry.retryAt = 0;
        continue;
      }
      if (!deps.isConnected(entry.ref.environmentId)) continue;
      if (now < entry.retryAt) {
        wakeAt(entry.retryAt);
        continue;
      }
      void attempt(key, entry, true);
    }
  };

  /** Whether the machine has been connected long enough for its threads to have shown up. */
  const machineSynced = (environmentId: EnvironmentId, now: number) => {
    const since = connectedSince.get(environmentId);
    if (since === undefined) return false;
    if (now - since >= SHELL_SYNC_GRACE_MS) return true;
    wakeAt(since + SHELL_SYNC_GRACE_MS);
    return false;
  };

  /** Brings the queue in line with the threads and settings, then starts the moves it can. */
  function reconcile() {
    const settings = deps.readSettings();
    if (!settings.hydrated) return;
    const now = deps.now();
    const draining = new Set<EnvironmentId>(discovering);
    for (const entry of queue.values()) draining.add(entry.ref.environmentId);
    for (const environmentId of draining) {
      if (!deps.isConnected(environmentId)) connectedSince.delete(environmentId);
      else if (!connectedSince.has(environmentId)) connectedSince.set(environmentId, now);
    }
    for (const [key, move] of started) {
      const thread = deps.readThread(move.ref);
      if (
        thread === null ||
        !threadMustLeaveItsMachine(thread, settings.weights) ||
        now - move.at > STARTED_MOVE_GRACE_MS
      ) {
        started.delete(key);
      }
    }
    for (const [key, entry] of queue) {
      if (inProgress.has(key)) continue;
      const thread = deps.readThread(entry.ref);
      // After a reload a thread shows up only once its machine sends it.
      if (
        thread === null
          ? machineSynced(entry.ref.environmentId, now)
          : !threadMustLeaveItsMachine(thread, settings.weights)
      ) {
        queue.delete(key);
      }
    }
    for (const environmentId of discovering) {
      if (isAvailableForAuto(settings.weights, environmentId)) {
        discovering.delete(environmentId);
        continue;
      }
      for (const thread of deps.readThreads()) {
        if (
          thread.environmentId === environmentId &&
          threadMustLeaveItsMachine(thread, settings.weights) &&
          !started.has(deps.threadKey(deps.threadRef(thread)))
        ) {
          enqueue(thread);
        }
      }
      if (machineSynced(environmentId, now)) discovering.delete(environmentId);
    }
    persist();
    pump();
  }

  /** Moves the threads Auto put on a machine just turned Manual only, and sums up how it went. */
  const migrateFrom = async (sourceEnvironmentId: EnvironmentId): Promise<void> => {
    if (isAvailableForAuto(deps.readSettings().weights, sourceEnvironmentId)) return;
    // Threads this client cannot see yet, as on a machine that is offline, join once it connects.
    discovering.add(sourceEnvironmentId);
    const { idle, busy } = selectAutoPlacedThreadsToMigrate(
      deps.readThreads(),
      sourceEnvironmentId,
    );
    if (idle.length === 0 && busy.length === 0) {
      reconcile();
      return;
    }
    for (const thread of busy) enqueue(thread);
    const attempts = idle.flatMap((thread) => {
      const key = enqueue(thread);
      const entry = queue.get(key);
      return entry === undefined || inProgress.has(key) ? [] : [attempt(key, entry, false)];
    });
    reconcile();
    const outcomes = await Promise.all(attempts);
    const isMoving = (outcome: MoveOutcome) =>
      outcome.kind === "moving" ||
      outcome.kind === "already-moving" ||
      (outcome.kind === "deferred" && outcome.cloned === true);
    deps.reportSummary(sourceEnvironmentId, {
      moving: outcomes.filter(isMoving).length,
      waiting:
        busy.length +
        outcomes.filter((outcome) => outcome.kind === "deferred" && !isMoving(outcome)).length,
      stranded: outcomes.filter((outcome) => outcome.kind === "no-target").length,
      failures: outcomes.flatMap((outcome) => (outcome.kind === "failed" ? [outcome.message] : [])),
    });
  };

  /**
   * Sets a machine's Auto weight. Turning a machine Manual only moves the threads Auto put there
   * once the change is saved; a failed save moves nothing.
   */
  const setMachineWeight = async (environmentId: EnvironmentId, weight: number) => {
    const wasAvailable = isAvailableForAuto(deps.readSettings().weights, environmentId);
    const saved = await deps.saveWeight(environmentId, weight);
    if (saved && wasAvailable && weight <= 0) {
      await migrateFrom(environmentId);
      return;
    }
    reconcile();
  };

  /**
   * Picks up the threads handed back to Auto on a Manual-only machine once they show the mark,
   * as after turning the machine off.
   */
  const followAutoThreads = (environmentId: EnvironmentId) => {
    if (isAvailableForAuto(deps.readSettings().weights, environmentId)) return;
    discovering.add(environmentId);
    reconcile();
  };

  return {
    reconcile,
    setMachineWeight,
    followAutoThreads,
    /** For tests: the threads still waiting to move. */
    pendingKeys: (): ReadonlyArray<string> => [...queue.keys()],
  };
}
