import { AppState } from "react-native";

import { launchQuiet } from "./launchQuiet";

interface LaunchSettledState {
  readonly settled: Promise<void>;
  readonly settle: () => void;
  quiet?: Promise<void>;
}

// Kept on globalThis so a Fast Refresh of this module after the splash hid does not leave
// whenLaunchSettled() waiting on a fresh promise that nothing will resolve.
const stateKey: unique symbol = Symbol.for("t3code.mobile.launchSettled");

function createState(): LaunchSettledState {
  let settle: () => void = () => {};
  const settled = new Promise<void>((resolve) => {
    settle = resolve;
  });
  return { settled, settle };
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

export function markLaunchSettled(): void {
  state.settle();
}

/** Resolves once a launch has had time to connect and show live rows, for work nobody waits for. */
export function whenLaunchQuiet(): Promise<void> {
  return (state.quiet ??= launchQuiet(state.settled, {
    current: () => AppState.currentState,
    onChange: (listener) => {
      const subscription = AppState.addEventListener("change", listener);
      return () => subscription.remove();
    },
  }));
}
