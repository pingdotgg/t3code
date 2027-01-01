import type { BackgroundActivity } from "@t3tools/client-runtime/rpc";

/**
 * Resolves when `quiet` does, or as soon as the app is in the background: it may not run much
 * longer, and Android stops the timer behind `quiet` there.
 */
export const quietOrLeft = (
  quiet: Promise<void>,
  appState: BackgroundActivity.AppStateSource,
): Promise<void> =>
  appState.current() === "background"
    ? Promise.resolve()
    : new Promise((resolve) => {
        const end = () => {
          stop();
          resolve();
        };
        const stop = appState.onChange((next) => {
          if (next === "background") end();
        });
        void quiet.then(end);
      });
