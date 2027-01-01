import { AppState } from "react-native";

import { quietOrLeft } from "./launchQuiet";

// Machines connect and their live rows arrive in the second after the first frame.
const LAUNCH_QUIET_MS = 2_000;
/** Most machines have answered by the first frame, and their live rows follow it within this. */
const LAUNCH_FRESH_MS = 500;

interface LaunchSettledState {
  readonly settled: Promise<void>;
  isSettled: boolean;
  readonly settle: () => void;
  readonly quiet: Promise<void>;
}

// Kept on globalThis so a Fast Refresh of this module after the splash hid does not leave
// whenLaunchSettled() waiting on a fresh promise that nothing will resolve.
const stateKey: unique symbol = Symbol.for("t3code.mobile.launchSettled");

function createState(): LaunchSettledState {
  let settle: () => void = () => {};
  const settled = new Promise<void>((resolve) => {
    settle = resolve;
  });
  const quiet = settled.then(() => new Promise<void>((end) => setTimeout(end, LAUNCH_QUIET_MS)));
  return { settled, settle, isSettled: false, quiet };
}

const globalState = globalThis as { [stateKey]?: LaunchSettledState };
const state = (globalState[stateKey] ??= createState());

const appState = {
  current: () => AppState.currentState,
  onChange: (listener: (state: string) => void) => {
    const subscription = AppState.addEventListener("change", listener);
    return () => subscription.remove();
  },
};

/**
 * Resolves after the launch splash screen hides and the first frame behind it has drawn. Startup
 * work nothing on the first screen needs (system service probes, network checks) waits for it so
 * it does not compete with the first frame.
 */
export function whenLaunchSettled(): Promise<void> {
  return state.settled;
}

export function launchIsSettled(): boolean {
  return state.isSettled;
}

export function markLaunchSettled(): void {
  state.isSettled = true;
  state.settle();
}

/**
 * Resolves once a launch has had time to connect and show live rows, for work that can wait but
 * must not be lost when the app is left. Call it when the work comes up: on Android an app starts
 * out in the background, until its first screen attaches.
 */
export function whenLaunchQuiet(): Promise<void> {
  return quietOrLeft(state.quiet, appState);
}

/**
 * Resolves once the first live rows had their time on the thread, for what the list shows too but
 * can do without at first. An app that is left sooner, after its first frame, does not wait.
 */
export async function whenLaunchFresh(): Promise<void> {
  await state.settled;
  await quietOrLeft(new Promise((end) => setTimeout(end, LAUNCH_FRESH_MS)), appState);
}

/** The same for work that only matters on screen, which goes on waiting in the background. */
export function whenLaunchQuietOnScreen(): Promise<void> {
  return state.quiet;
}
