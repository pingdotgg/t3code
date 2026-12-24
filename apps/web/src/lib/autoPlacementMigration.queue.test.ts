import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import type { ThreadHandoffOption } from "@t3tools/contracts/rpc";
import { describe, expect, it } from "vite-plus/test";

import type { MigrationThreadShell } from "./autoPlacementMigration.logic";
import {
  type AutoPlacementMigrationDeps,
  createAutoPlacementMigration,
  type DrainState,
  type StartResult,
} from "./autoPlacementMigration.queue";

const SOURCE = EnvironmentId.make("env-source");
const TARGET = EnvironmentId.make("env-target");
const OTHER = EnvironmentId.make("env-other");
const THREAD = ThreadId.make("thread-1");
const KEY = `${SOURCE}:${THREAD}`;

function deferred<A>() {
  let resolve!: (value: A) => void;
  const promise = new Promise<A>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** Lets the fakes' promise chains run out; every fake here settles on microtasks. */
async function flush() {
  for (let step = 0; step < 50; step += 1) await Promise.resolve();
}

function idleRuntime() {
  return { status: "idle", activeRunId: null } as unknown as MigrationThreadShell["runtime"];
}

function runningRuntime() {
  return { status: "running", activeRunId: "run-1" } as unknown as MigrationThreadShell["runtime"];
}

function option(environmentId: EnvironmentId): ThreadHandoffOption {
  return { environmentId, label: environmentId, projectId: null, reason: null };
}

/** A world of one Auto thread on SOURCE, with fakes the test can steer. */
function harness(
  options: {
    readonly weights?: Record<string, number>;
    readonly targets?: ReadonlyArray<ThreadHandoffOption>;
    /** What this browser saved before the page (re)loaded. */
    readonly drain?: DrainState;
  } = {},
) {
  const state = {
    weights: { ...options.weights } as Record<string, number>,
    hydrated: true,
    thread: {
      environmentId: SOURCE,
      id: THREAD,
      autoPlaced: true,
      archivedAt: null,
      deletedAt: null,
      handoff: null,
      runtime: idleRuntime(),
      pendingBackgroundTasks: [],
    } as MigrationThreadShell,
    connected: new Set<EnvironmentId>([SOURCE, TARGET, OTHER]),
    now: 1_000_000,
    saveResult: true as boolean,
    targets: options.targets ?? [option(TARGET)],
    canRun: (_option: ThreadHandoffOption) => true,
    clone: async (): Promise<void> => {},
    resourcesGate: null as Promise<void> | null,
    resourcesRead: deferred<void>(),
    startResults: [] as Array<StartResult>,
    /** Runs while the server handles a start, as a turn beginning then would. */
    onStart: null as (() => void) | null,
    /** The thread shell has reached this client. */
    visible: true,
    drain: options.drain ?? ({ threads: [], machines: [] } as DrainState),
  };
  const starts: Array<{ ref: ScopedThreadRef; target: EnvironmentId }> = [];
  const summaries: Array<{ moving: number; waiting: number; stranded: number }> = [];
  const stays: Array<{ ref: ScopedThreadRef; kind: string }> = [];
  const timers: Array<{ run: () => void; at: number }> = [];
  const deps: AutoPlacementMigrationDeps<MigrationThreadShell> = {
    threadKey: (ref) => `${ref.environmentId}:${ref.threadId}`,
    threadRef: (thread) => ({ environmentId: thread.environmentId, threadId: thread.id }),
    readThreads: () => (state.visible ? [state.thread] : []),
    readThread: (ref) =>
      state.visible &&
      ref.environmentId === state.thread.environmentId &&
      ref.threadId === state.thread.id
        ? state.thread
        : null,
    readSettings: () => ({
      hydrated: state.hydrated,
      loadBalancingEnabled: true,
      weights: state.weights,
    }),
    saveWeight: async (environmentId, weight) => {
      const previous = state.weights[environmentId];
      // Applied at once, like the real optimistic settings update.
      state.weights = { ...state.weights, [environmentId]: weight };
      await flush();
      if (!state.saveResult) {
        state.weights = { ...state.weights, [environmentId]: previous ?? 50 };
      }
      return state.saveResult;
    },
    isConnected: (environmentId) => state.connected.has(environmentId),
    listTargets: async () => ({ ok: true, value: state.targets }),
    canRunThread: (_thread, candidate) => state.canRun(candidate),
    canCloneProject: () => true,
    cloneProject: () => state.clone(),
    readResources: async (environmentIds) => {
      state.resourcesRead.resolve();
      if (state.resourcesGate !== null) await state.resourcesGate;
      return new Map(
        environmentIds.map((environmentId) => [
          environmentId,
          {
            resources: {
              sampledAt: state.now,
              cpuUtilization: 0.1,
              cpuCount: 8,
              availableMemoryBytes: 8,
              totalMemoryBytes: 16,
            } satisfies HostResourcesSnapshot,
            receivedAt: state.now,
          },
        ]),
      );
    },
    startMove: async (ref, target) => {
      starts.push({ ref, target: target.environmentId });
      state.onStart?.();
      return state.startResults.shift() ?? { ok: true };
    },
    loadDrain: () => state.drain,
    saveDrain: (drain) => {
      state.drain = drain;
    },
    reportMoving: () => {},
    reportStays: (ref, outcome) => stays.push({ ref, kind: outcome.kind }),
    reportSummary: (_source, summary) => summaries.push(summary),
    now: () => state.now,
    setTimer: (run, delayMs) => {
      const timer = { run, at: state.now + delayMs };
      timers.push(timer);
      return () => {
        const index = timers.indexOf(timer);
        if (index >= 0) timers.splice(index, 1);
      };
    },
  };
  const migration = createAutoPlacementMigration(deps);
  const advance = (ms: number) => {
    state.now += ms;
    for (const timer of timers.filter((candidate) => candidate.at <= state.now)) {
      timers.splice(timers.indexOf(timer), 1);
      timer.run();
    }
  };
  /** A new page on the same browser: the saved drain comes back, the queue in memory does not. */
  const reload = () => createAutoPlacementMigration(deps);
  return { state, starts, summaries, stays, migration, advance, reload };
}

describe("turning Auto off for a machine", () => {
  it("moves its Auto threads once the change is saved", async () => {
    const { starts, summaries, migration } = harness();
    await migration.setMachineWeight(SOURCE, 0);
    expect(starts).toEqual([{ ref: { environmentId: SOURCE, threadId: THREAD }, target: TARGET }]);
    expect(summaries).toEqual([expect.objectContaining({ moving: 1 })]);
    expect(migration.pendingKeys()).toEqual([]);
  });

  it("moves nothing when the save fails", async () => {
    const { state, starts, migration } = harness();
    state.saveResult = false;
    const saving = migration.setMachineWeight(SOURCE, 0);
    // Thread updates while the save is in flight see the unsaved Manual only, and wait.
    migration.reconcile();
    await saving;
    migration.reconcile();
    await flush();
    expect(starts).toEqual([]);
    expect(migration.pendingKeys()).toEqual([]);
  });

  it("drops the move when Auto comes back on during the target lookup", async () => {
    const { state, starts, migration } = harness();
    const gate = deferred<void>();
    state.resourcesGate = gate.promise;
    const turningOff = migration.setMachineWeight(SOURCE, 0);
    await state.resourcesRead.promise;
    // The user turns the switch back on while host resources are read.
    state.weights = { ...state.weights, [SOURCE]: 50 };
    gate.resolve();
    await turningOff;
    expect(starts).toEqual([]);
    expect(migration.pendingKeys()).toEqual([]);
  });

  it("does not move to a machine turned Manual only during the lookup", async () => {
    const { state, starts, migration } = harness();
    const gate = deferred<void>();
    state.resourcesGate = gate.promise;
    const turningOff = migration.setMachineWeight(SOURCE, 0);
    await state.resourcesRead.promise;
    state.weights = { ...state.weights, [TARGET]: 0 };
    gate.resolve();
    await turningOff;
    expect(starts).toEqual([]);
    // No machine is left, so the thread waits to retry.
    expect(migration.pendingKeys()).toEqual([KEY]);
  });

  it("skips machines without the thread's provider", async () => {
    const { state, starts, migration } = harness({ targets: [option(TARGET), option(OTHER)] });
    state.canRun = (candidate) => candidate.environmentId === OTHER;
    await migration.setMachineWeight(SOURCE, 0);
    expect(starts.map((start) => start.target)).toEqual([OTHER]);
  });
});

describe("threads waiting to move", () => {
  it("moves a running thread once its turn ends", async () => {
    const { state, starts, summaries, migration } = harness();
    state.thread = { ...state.thread, runtime: runningRuntime() };
    await migration.setMachineWeight(SOURCE, 0);
    expect(starts).toEqual([]);
    expect(summaries).toEqual([expect.objectContaining({ waiting: 1 })]);
    state.thread = { ...state.thread, runtime: idleRuntime() };
    migration.reconcile();
    await flush();
    expect(starts.map((start) => start.target)).toEqual([TARGET]);
    expect(migration.pendingKeys()).toEqual([]);
  });

  it("keeps a thread queued when the server refuses because a turn started, and retries when idle", async () => {
    const { state, starts, summaries, stays, migration } = harness();
    state.startResults.push({
      ok: false,
      message: "The thread is running a turn. Stop it, then move it.",
      refusal: "busy",
    });
    await migration.setMachineWeight(SOURCE, 0);
    expect(starts).toHaveLength(1);
    expect(migration.pendingKeys()).toEqual([KEY]);
    // It waits for the turn, which is no failure: nothing says the thread stays.
    expect(stays).toEqual([]);
    expect(summaries).toEqual([expect.objectContaining({ waiting: 1, failures: [] })]);

    // The turn that made the server refuse is running.
    state.thread = { ...state.thread, runtime: runningRuntime() };
    migration.reconcile();
    await flush();
    expect(starts).toHaveLength(1);

    // It ends: the move goes again at once, without waiting out a backoff.
    state.thread = { ...state.thread, runtime: idleRuntime() };
    migration.reconcile();
    await flush();
    expect(starts).toHaveLength(2);
    expect(migration.pendingKeys()).toEqual([]);
  });

  it("waits out a disconnect and retries a failed move after a backoff", async () => {
    const { state, starts, migration, advance } = harness();
    state.startResults.push({ ok: false, message: "Not answering right now." });
    await migration.setMachineWeight(SOURCE, 0);
    expect(migration.pendingKeys()).toEqual([KEY]);

    state.connected.delete(SOURCE);
    advance(60_000);
    await flush();
    expect(starts).toHaveLength(1);

    state.connected.add(SOURCE);
    migration.reconcile();
    await flush();
    expect(starts).toHaveLength(2);
    expect(migration.pendingKeys()).toEqual([]);
  });

  it("picks up waiting threads after a reload", async () => {
    const { state, starts, migration, reload } = harness();
    state.thread = { ...state.thread, runtime: runningRuntime() };
    await migration.setMachineWeight(SOURCE, 0);
    expect(state.drain.threads).toEqual([{ environmentId: SOURCE, threadId: THREAD }]);

    // A new page: settings load later, and the thread shell arrives after them.
    state.hydrated = false;
    state.visible = false;
    const reloaded = reload();
    reloaded.reconcile();
    expect(reloaded.pendingKeys()).toEqual([KEY]);
    state.hydrated = true;
    reloaded.reconcile();
    await flush();
    expect(reloaded.pendingKeys()).toEqual([KEY]);

    state.visible = true;
    state.thread = { ...state.thread, runtime: idleRuntime() };
    reloaded.reconcile();
    await flush();
    expect(starts.map((start) => start.target)).toEqual([TARGET]);
    expect(reloaded.pendingKeys()).toEqual([]);
  });

  it("forgets a saved thread its machine never shows again", async () => {
    const { state, starts, advance, reload } = harness({
      weights: { [SOURCE]: 0 },
      drain: { threads: [{ environmentId: SOURCE, threadId: THREAD }], machines: [] },
    });
    state.visible = false;
    const reloaded = reload();
    reloaded.reconcile();
    advance(10_000);
    expect(reloaded.pendingKeys()).toEqual([KEY]);
    advance(30_000);
    await flush();
    expect(reloaded.pendingKeys()).toEqual([]);
    expect(state.drain).toEqual({ threads: [], machines: [] });
    expect(starts).toEqual([]);
  });

  it("forgets a waiting thread when Auto comes back on for its machine", async () => {
    const { state, starts, migration } = harness();
    state.thread = { ...state.thread, runtime: runningRuntime() };
    await migration.setMachineWeight(SOURCE, 0);
    expect(migration.pendingKeys()).toEqual([KEY]);
    await migration.setMachineWeight(SOURCE, 50);
    state.thread = { ...state.thread, runtime: idleRuntime() };
    migration.reconcile();
    await flush();
    expect(starts).toEqual([]);
    expect(migration.pendingKeys()).toEqual([]);
    expect(state.drain).toEqual({ threads: [], machines: [] });
  });
});

describe("moves this client did not start", () => {
  it("leaves Auto threads on a Manual-only machine this client never drained", async () => {
    // Another device's settings, or this one's from before: SOURCE is Manual only, but nobody
    // turned it off here, so the thread may have been moved there on purpose.
    const { starts, migration } = harness({ weights: { [SOURCE]: 0 } });
    migration.reconcile();
    await flush();
    expect(starts).toEqual([]);
    expect(migration.pendingKeys()).toEqual([]);
  });

  it("moves a thread handed back to Auto on a Manual-only machine once it shows the mark", async () => {
    const { state, starts, migration } = harness({ weights: { [SOURCE]: 0 } });
    state.thread = { ...state.thread, autoPlaced: false };
    migration.followAutoThreads(SOURCE);
    await flush();
    expect(starts).toEqual([]);

    state.thread = { ...state.thread, autoPlaced: true };
    migration.reconcile();
    await flush();
    expect(starts.map((start) => start.target)).toEqual([TARGET]);
  });

  it("does not pass a thread back and forth between two clients with opposite settings", async () => {
    // Client A turns SOURCE off and moves the thread to TARGET.
    const a = harness({ targets: [option(TARGET)] });
    await a.migration.setMachineWeight(SOURCE, 0);
    expect(a.starts.map((start) => start.target)).toEqual([TARGET]);

    // The thread lands on TARGET. Client B has TARGET Manual only and SOURCE in Auto, but it
    // never turned TARGET off, so it leaves the thread there.
    const b = harness({ weights: { [TARGET]: 0 }, targets: [option(SOURCE)] });
    b.state.thread = { ...b.state.thread, environmentId: TARGET };
    b.migration.reconcile();
    await flush();
    expect(b.starts).toEqual([]);
    expect(b.migration.pendingKeys()).toEqual([]);
  });

  it("picks up an Auto thread its machine shows soon after it was turned Manual only", async () => {
    // The machine was offline when it was turned off, so its threads were not known yet.
    const { state, starts, migration, advance } = harness();
    state.visible = false;
    state.connected.delete(SOURCE);
    await migration.setMachineWeight(SOURCE, 0);
    expect(state.drain.machines).toEqual([SOURCE]);

    state.connected.add(SOURCE);
    migration.reconcile();
    state.visible = true;
    advance(5_000);
    migration.reconcile();
    await flush();
    expect(starts.map((start) => start.target)).toEqual([TARGET]);
    state.thread = {
      ...state.thread,
      handoff: { state: "departing" } as MigrationThreadShell["handoff"],
    };

    // Once the machine has been connected a while, the drain stops looking for threads.
    advance(30_000);
    await flush();
    expect(state.drain).toEqual({ threads: [], machines: [] });
  });

  it("treats a move already under way, as from another tab, as moving", async () => {
    const { state, starts, summaries, stays, migration } = harness();
    state.startResults.push({
      ok: false,
      message: "This thread's move is already departing.",
      refusal: "moving",
    });
    await migration.setMachineWeight(SOURCE, 0);
    expect(starts).toHaveLength(1);
    expect(stays).toEqual([]);
    expect(summaries).toEqual([expect.objectContaining({ moving: 1, failures: [] })]);
    expect(migration.pendingKeys()).toEqual([]);
    // The shell still reads as movable until it shows the move; that asks for no second one.
    migration.reconcile();
    await flush();
    expect(starts).toHaveLength(1);
  });

  it("reads an older server's refusal from the thread when it shows a turn", async () => {
    const { state, starts, stays, migration } = harness();
    state.startResults.push({ ok: false, message: "The thread is running a turn." });
    // The turn shows on the thread by the time the refusal comes back.
    state.onStart = () => {
      state.thread = { ...state.thread, runtime: runningRuntime() };
    };
    await migration.setMachineWeight(SOURCE, 0);
    expect(starts).toHaveLength(1);
    expect(stays).toEqual([]);
    expect(migration.pendingKeys()).toEqual([KEY]);
  });
});

describe("a machine without the project", () => {
  const missing = { ...option(TARGET), reason: "No project.", projectSelectionRequired: true };

  it("gets it cloned, then the thread moves by what holds after the clone", async () => {
    const { state, starts, summaries, migration, advance } = harness({ targets: [missing] });
    const cloned = deferred<void>();
    state.clone = () => cloned.promise;
    const turnedOff = migration.setMachineWeight(SOURCE, 0);
    await flush();
    expect(starts).toEqual([]);
    // Meanwhile the machine cloned to went away, and another one has the project.
    state.connected.delete(TARGET);
    state.targets = [option(TARGET), option(OTHER)];
    cloned.resolve();
    await turnedOff;
    expect(summaries).toMatchObject([{ moving: 1, waiting: 0 }]);
    advance(1_000);
    await flush();
    expect(starts.map((start) => start.target)).toEqual([OTHER]);
  });

  it("does not get the thread when the clone fails, and the user sees why", async () => {
    const { state, starts, stays, migration, advance } = harness({ targets: [] });
    await migration.setMachineWeight(SOURCE, 0);
    advance(10_000);
    await flush();
    state.targets = [missing];
    state.clone = () => Promise.reject(new Error("Permission denied"));
    for (let retry = 0; retry < 3; retry += 1) {
      advance(5 * 60_000);
      await flush();
    }
    expect(starts).toEqual([]);
    // The warning that no machine could take it came with the summary; the failure shows once.
    expect(stays.map((stay) => stay.kind)).toEqual(["failed"]);
  });
});
