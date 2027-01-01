import type * as BackgroundActivity from "../rpc/backgroundActivity.ts";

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

/**
 * Whether the app stayed on screen until `quiet`. iOS can run the timer behind `quiet` in the
 * background, so its end alone does not say that the native views had the time to report.
 */
export const stayedUntilQuiet = (
  quiet: Promise<void>,
  appState: BackgroundActivity.AppStateSource,
): Promise<boolean> =>
  appState.current() === "background"
    ? Promise.resolve(false)
    : new Promise((resolve) => {
        const end = (stayed: boolean) => {
          stop();
          resolve(stayed);
        };
        const stop = appState.onChange((next) => {
          if (next === "background") end(false);
        });
        void quiet.then(() => end(appState.current() !== "background"));
      });
