import { useSyncExternalStore } from "react";

interface LaunchSettledState {
  readonly settled: Promise<void>;
  readonly settle: () => void;
  isSettled: boolean;
}

// Kept on globalThis so a Fast Refresh of this module after the splash hid does not leave
// whenLaunchSettled() waiting on a fresh promise that nothing will resolve.
const stateKey: unique symbol = Symbol.for("t3code.mobile.launchSettled");

function createState(): LaunchSettledState {
  let resolveSettled: () => void = () => {};
  const settled = new Promise<void>((resolve) => {
    resolveSettled = resolve;
  });
  const created: LaunchSettledState = {
    settled,
    isSettled: false,
    settle: () => {
      created.isSettled = true;
      resolveSettled();
    },
  };
  return created;
}

const globalState = globalThis as { [stateKey]?: LaunchSettledState };
const state = (globalState[stateKey] ??= createState());

/**
 * Resolves after the launch splash screen hides and the first frame behind it has drawn. Startup
 * work nothing on the first screen needs (system service probes, network checks) waits for it so
 * it does not compete with the first frame.
 */
export function whenLaunchSettled(): Promise<void> {
  return state.settled;
}

function subscribeLaunchSettled(onChange: () => void): () => void {
  let subscribed = !state.isSettled;
  if (subscribed) void state.settled.then(() => subscribed && onChange());
  return () => {
    subscribed = false;
  };
}

export function isLaunchSettled(): boolean {
  return state.isSettled;
}

export function useLaunchSettled(): boolean {
  return useSyncExternalStore(subscribeLaunchSettled, isLaunchSettled);
}

export function markLaunchSettled(): void {
  state.settle();
}

// A process the system starts in the background draws no screen, so launch never settles there.
const LAUNCH_WORK_WAIT_MS = 3_000;

let markCommitted: () => void = () => {};
const screenCommitted = new Promise<void>((resolve) => {
  markCommitted = resolve;
});

/** The first screen's commit is done in JS. A new task lets React hand it to the UI thread first. */
export function markLaunchScreenCommitted(): void {
  setTimeout(markCommitted, 0);
}

let launchWork: Promise<void> | undefined;

/** Resolves when launch settles, or after a limit in a process that shows no screen. */
export function whenLaunchWorkMayRun(): Promise<void> {
  launchWork ??= Promise.race([
    state.settled,
    new Promise<void>((resolve) => setTimeout(resolve, LAUNCH_WORK_WAIT_MS)),
  ]);
  return launchWork;
}

/**
 * Resolves once JS has nothing left to do for the first frame. The UI thread still mounts and draws
 * it, so work that needs only the JS thread can run at the same time.
 */
export function whenLaunchScreenCommitted(): Promise<void> {
  return Promise.race([screenCommitted, whenLaunchWorkMayRun()]);
}

const LAUNCH_IDLE_LIMIT_MS = 3_000;

/**
 * Resolves in an idle period after launch settles, so the server connection and its rows go first.
 * Each call waits for its own idle period, which keeps the JS thread free between them.
 */
export function whenLaunchIdle(): Promise<void> {
  return whenLaunchWorkMayRun().then(
    () =>
      new Promise((resolve) => {
        if (typeof globalThis.requestIdleCallback === "function") {
          requestIdleCallback(() => resolve(), { timeout: LAUNCH_IDLE_LIMIT_MS });
        } else {
          setTimeout(resolve, 0);
        }
      }),
  );
}
