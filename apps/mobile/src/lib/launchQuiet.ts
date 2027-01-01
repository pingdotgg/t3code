import type { BackgroundActivity } from "@t3tools/client-runtime/rpc";

// Machines connect and their live rows arrive in the second after the first frame.
const LAUNCH_QUIET_MS = 2_000;

/**
 * Resolves a while after `settled`. Leaving the app ends the wait at once, because it may not run
 * much longer. So does a launch that stays in the background, which draws no frame.
 */
export const launchQuiet = (
  settled: Promise<void>,
  appState: BackgroundActivity.AppStateSource,
): Promise<void> =>
  new Promise((resolve) => {
    const end = () => {
      stop();
      resolve();
    };
    const stop = appState.onChange((next) => {
      if (next === "background") end();
    });
    void settled.then(() => setTimeout(end, LAUNCH_QUIET_MS));
    // Every launch can start out in the background, until its first screen attaches.
    setTimeout(() => {
      if (appState.current() === "background") end();
    }, LAUNCH_QUIET_MS);
  });
