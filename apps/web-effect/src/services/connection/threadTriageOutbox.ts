import {
  makeThreadTriageOutboxStore,
  ThreadTriageOutboxStorageError,
} from "@t3tools/client-runtime/platform";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

// apps/web's key and format (connection/threadTriageOutboxStore.ts), so settles and snoozes taken
// offline in either app still sync after the switch.
const KEY = "t3code:thread-triage-outbox";

/** In localStorage, so tabs share it and clearing the environment cache keeps unsynced changes. */
export const browserThreadTriageOutboxStore = makeThreadTriageOutboxStore(
  (next) =>
    Effect.try({
      try: () => {
        const value = next(window.localStorage.getItem(KEY));
        if (value !== null) window.localStorage.setItem(KEY, value);
      },
      catch: (cause) => new ThreadTriageOutboxStorageError({ cause }),
    }),
  Stream.callback<void>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const listener = (event: StorageEvent) => {
          if (event.key === KEY || event.key === null) Queue.offerUnsafe(queue, undefined);
        };
        window.addEventListener("storage", listener);
        return listener;
      }),
      (listener) => Effect.sync(() => window.removeEventListener("storage", listener)),
    ).pipe(Effect.asVoid),
  ),
);
