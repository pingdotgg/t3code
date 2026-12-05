import { useSyncExternalStore } from "react";

/**
 * Whether a launch opens the Welcome screen. It opens once, for an app with no saved
 * environment, and never over a route the launch itself opened (a link or a notification).
 */
export function launchOpensWelcome(input: {
  readonly hasConnections: boolean;
  readonly routeNames: ReadonlyArray<string>;
}): boolean {
  return !input.hasConnections && input.routeNames.length === 1 && input.routeNames[0] === "Home";
}

let decisionPending = true;
const listeners = new Set<() => void>();

/** Whether the launch has yet to decide on Welcome. The splash waits, so Home never shows first. */
export const welcomeLaunchPending = () => decisionPending;

/** The launch decided, and opened Welcome if it had to. */
export function settleWelcomeLaunch() {
  if (!decisionPending) return;
  decisionPending = false;
  for (const listener of listeners) listener();
}

export function useWelcomeLaunchPending(): boolean {
  return useSyncExternalStore((onChange) => {
    listeners.add(onChange);
    return () => {
      listeners.delete(onChange);
    };
  }, welcomeLaunchPending);
}
