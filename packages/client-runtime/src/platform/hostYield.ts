// oxlint-disable effecttsgo/global-timers -- Host turns, not Effect.sleep, are the point.
import * as Effect from "effect/Effect";
import * as Scheduler from "effect/Scheduler";

import { runIsolated } from "./runEach.ts";

/** React Native's own task queue, the one React renders from. */
interface NativeRuntimeScheduler {
  readonly unstable_NormalPriority: number;
  readonly unstable_LowPriority: number;
  readonly unstable_scheduleCallback: (priority: number, task: () => void) => unknown;
}

// Nitro UI defines a global of the same name without these methods.
const nativeRuntimeScheduler = (): NativeRuntimeScheduler | undefined => {
  const native = (globalThis as { nativeRuntimeScheduler?: Partial<NativeRuntimeScheduler> })
    .nativeRuntimeScheduler;
  return typeof native?.unstable_scheduleCallback === "function"
    ? (native as NativeRuntimeScheduler)
    : undefined;
};

// React Native runs due timers before any render that waits, for up to five seconds. A yield
// there takes its turn behind the renders instead, and timers still run before it.
const runInHostTurn = (task: () => void): void => {
  const native = nativeRuntimeScheduler();
  if (native === undefined) setTimeout(task, 0);
  else native.unstable_scheduleCallback(native.unstable_NormalPriority, () => task());
};

/** The longest `runWhenFibersWait` lets fibers go first. */
const MAX_FIBERS_FIRST_MS = 50;

/**
 * Runs `task` once no fiber is ready to run, such as when all of them wait for native reads, or
 * soon after if they stay busy.
 */
export const runWhenFibersWait = (task: () => void): void => {
  const native = nativeRuntimeScheduler();
  let done = false;
  const run = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    task();
  };
  const timer = setTimeout(run, native === undefined ? 0 : MAX_FIBERS_FIRST_MS);
  native?.unstable_scheduleCallback(native.unstable_LowPriority, run);
};

// Effect's own yield resumes through `setImmediate` where the host defines it and a
// zero-delay timer otherwise. React Native's `setImmediate` is a microtask shim, so
// nothing from the host runs before the fiber resumes. This yields on every host;
// a browser can pass a yield that its timer clamping and throttling do not slow.
export const yieldToHostTimer = Effect.callback<void>((resume) => {
  runInHostTurn(() => resume(Effect.void));
});

/** How long fibers that wake each other keep the thread before the host gets a turn. */
const FIBER_SLICE_MS = 8;
let sliceEndsAt = 0;

/**
 * How long fibers may run ahead of the host in one go. On a slow phone, many connections that
 * come up together need about this long. Fibers earn one millisecond back for each one the host
 * runs.
 */
const FIBER_CREDIT_MS = 400;
/** When fibers have earned back all their credit. Infinity until they may go first. */
let creditFullAt = Infinity;
let waitingFibers: Array<() => void> = [];

const creditLeft = (now: number) => FIBER_CREDIT_MS - Math.max(0, creditFullAt - now);

const runFiberTask = (task: () => void) => {
  const start = performance.now();
  runIsolated(task);
  const end = performance.now();
  creditFullAt = Math.min(
    end + 1.5 * FIBER_CREDIT_MS,
    Math.max(creditFullAt, start) + 2 * (end - start),
  );
};

let creditTimer: ReturnType<typeof setTimeout> | undefined;

const runWaitingFibers = () => {
  clearTimeout(creditTimer);
  if (waitingFibers.length === 0) return;
  creditFullAt = Math.min(creditFullAt, performance.now() + FIBER_CREDIT_MS - FIBER_SLICE_MS);
  let index = 0;
  do runFiberTask(waitingFibers[index++]!);
  while (index < waitingFibers.length && creditLeft(performance.now()) > 0);
  waitingFibers = waitingFibers.slice(index);
  if (waitingFibers.length > 0) askForFiberTurn();
};

function askForFiberTurn() {
  // Renders that wait go first. If more keep coming, fibers go on once half their credit is back.
  runInHostTurn(runWaitingFibers);
  creditTimer = setTimeout(runWaitingFibers, FIBER_CREDIT_MS / 2 - creditLeft(performance.now()));
}

const runFirstOrWait = (task: () => void) => {
  if (waitingFibers.length > 0) waitingFibers.push(task);
  else if (creditLeft(performance.now()) > 0) runFiberTask(task);
  else {
    waitingFibers.push(task);
    askForFiberTurn();
  }
};

/**
 * From now on `scheduleFiberTask` runs fibers at once while they have credit. React keeps its
 * place in the host's queue for as long as one render leads to the next, up to five seconds on a
 * slow phone. Call this once the first frame is on its way, which many connections would delay.
 */
export const letFibersGoFirst = (): void => {
  creditFullAt = 0;
};

/**
 * An `AtomRegistry`'s `scheduleTask` for React Native. Effect's default there is a microtask, so
 * timers, touches and renders wait until every fiber is idle, which takes over a second when
 * many environments connect. Here a slice of microtasks ends in a host turn. A host turn for
 * each task would put every step of a connection behind the renders of its launch.
 */
export const scheduleFiberTask = (task: () => void): (() => void) => {
  let cancelled = false;
  const run = () => {
    if (!cancelled) task();
  };
  if (creditFullAt !== Infinity) {
    // Checked in the microtask, for tasks queued together.
    queueMicrotask(() => {
      if (!cancelled) runFirstOrWait(run);
    });
  } else if (performance.now() < sliceEndsAt) queueMicrotask(run);
  else {
    runInHostTurn(() => {
      sliceEndsAt = performance.now() + FIBER_SLICE_MS;
      run();
    });
  }
  return () => {
    cancelled = true;
  };
};

/** How long fibers that go first may run before the host gets one turn anyway. */
const FIRST_BUDGET_MS = 100;

/**
 * A scheduler for the fibers of the one thing a person waits for while many others start, such as
 * the thread a launch opens. Each step of a subscription is a task, and `scheduleFiberTask` can put
 * each behind a render. These run at once until `end`, or for `limitMs`, and then as the others do.
 */
export const makeFirstFiberScheduler = (limitMs: number) => {
  let until = performance.now() + limitMs;
  let spent = 0;
  const scheduler: Scheduler.Scheduler = new Scheduler.MixedScheduler("async", (task) => {
    if (performance.now() >= until) return scheduleFiberTask(task);
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      // Checked here, for tasks queued together. Every fiber has its own dispatcher, so the budget
      // stays spent until the host's turn.
      if (spent > FIRST_BUDGET_MS) {
        runInHostTurn(() => {
          spent = 0;
          if (!cancelled) task();
        });
        return;
      }
      const start = performance.now();
      task();
      spent += performance.now() - start;
    });
    return () => {
      cancelled = true;
    };
  });
  return {
    scheduler,
    end: () => {
      until = 0;
    },
  };
};
