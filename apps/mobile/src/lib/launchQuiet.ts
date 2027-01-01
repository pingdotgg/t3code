import type { BackgroundActivity } from "@t3tools/client-runtime/rpc";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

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

/** `source` once `quiet` succeeds. Until then it reads as not loaded, and nothing starts it. */
export const afterQuiet = <A, E>(
  quiet: Atom.Atom<AsyncResult.AsyncResult<void>>,
  source: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
): Atom.Atom<AsyncResult.AsyncResult<A, E>> =>
  Atom.make((get) =>
    AsyncResult.isSuccess(get(quiet)) ? get(source) : AsyncResult.initial<A, E>(),
  );
