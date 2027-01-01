import {
  makeThreadRequestOutboxStore,
  ThreadRequestOutboxStorageError,
} from "@t3tools/client-runtime/platform";
import * as Effect from "effect/Effect";

import { writeFileAtomically } from "../lib/atomic-file";

async function outboxFile() {
  const { File, Paths } = await import("expo-file-system");
  return new File(Paths.document, "thread-request-outbox.json");
}

let stored: string | null | undefined;
let settled: Promise<void> = Promise.resolve();

/** A documents file outside the client cache, so clearing cached data keeps unsynced responses. */
export const mobileThreadRequestOutboxStore = makeThreadRequestOutboxStore((next) =>
  Effect.tryPromise({
    try: () => {
      const update = settled.then(async () => {
        if (stored === undefined) {
          const file = await outboxFile();
          stored = file.exists ? await file.text() : null;
        }
        const value = next(stored);
        if (value === null) return;
        await writeFileAtomically(await outboxFile(), value);
        stored = value;
      });
      settled = update.catch(() => undefined);
      return update;
    },
    catch: (cause) => new ThreadRequestOutboxStorageError({ cause }),
  }),
);
