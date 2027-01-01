// oxlint-disable effecttsgo/global-timers -- Host turns, not Effect.sleep, are the point.
import * as Effect from "effect/Effect";

/** React Native's own task queue, the one React renders from. Other hosts do not have it. */
interface NativeRuntimeScheduler {
  readonly unstable_NormalPriority: number;
  readonly unstable_LowPriority: number;
  readonly unstable_scheduleCallback: (priority: number, task: () => void) => unknown;
}

// Named apart from the global: Nitro UI's dev bundle is one unwrapped script, where a top-level
// `nativeRuntimeScheduler` becomes that global itself.
const reactNativeScheduler = () =>
  (globalThis as { nativeRuntimeScheduler?: NativeRuntimeScheduler }).nativeRuntimeScheduler;

// React Native runs due timers before any render that waits, for up to five seconds. A yield
// there takes its turn behind the renders instead, and timers still run before it.
const runInHostTurn = (task: () => void): void => {
  const native = reactNativeScheduler();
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
  const native = reactNativeScheduler();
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
  if (performance.now() < sliceEndsAt) queueMicrotask(run);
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
