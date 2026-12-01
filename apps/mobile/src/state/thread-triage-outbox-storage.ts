import {
  makeThreadTriageOutboxStore,
  ThreadTriageOutboxStorageError,
} from "@t3tools/client-runtime/platform";
import * as Effect from "effect/Effect";

import { writeFileAtomically } from "../lib/atomic-file";

async function outboxFile() {
  const { File, Paths } = await import("expo-file-system");
  return new File(Paths.document, "thread-triage-outbox.json");
}

// This process is the file's only writer, so once read, memory matches the file and the read
// on each shell status change (several per resume) skips the disk.
let stored: string | null | undefined;

/** A file outside the client cache, so clearing cached data keeps unsynced settles and snoozes. */
export const mobileThreadTriageOutboxStore = makeThreadTriageOutboxStore((next) =>
  Effect.tryPromise({
    try: async () => {
      if (stored === undefined) {
        const file = await outboxFile();
        stored = file.exists ? await file.text() : null;
      }
      const value = next(stored);
      if (value === null) return;
      await writeFileAtomically(await outboxFile(), value);
      stored = value;
    },
    catch: (cause) => new ThreadTriageOutboxStorageError({ cause }),
  }),
);
