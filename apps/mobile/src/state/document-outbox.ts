import type { OutboxModify } from "@t3tools/client-runtime/platform";
import * as Effect from "effect/Effect";

import { writeFileAtomically } from "../lib/atomic-file";

/** A documents file outside the client cache, so clearing cached data keeps what is unsynced. */
export function documentOutbox<E>(name: string, toError: (cause: unknown) => E): OutboxModify<E> {
  const outboxFile = async () => {
    const { File, Paths } = await import("expo-file-system");
    return new File(Paths.document, name);
  };
  // This process is the file's only writer, so once read, memory matches the file and the read
  // on each shell status change (several per resume) skips the disk.
  let stored: string | null | undefined;
  // An interrupted update's promise keeps running, so updates queue here rather than on the fiber.
  let settled: Promise<void> = Promise.resolve();
  return (next) =>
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
      catch: toError,
    });
}
