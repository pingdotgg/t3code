import type { OutboxModify } from "@t3tools/client-runtime/platform";
import * as Effect from "effect/Effect";

import { readDocumentFileMovedFromCache } from "../platform/documentFile.ts";
import { t3Platform } from "../platform/native.ts";
import { whenLaunchSettled } from "../platform/startupTrace.ts";

/**
 * apps/mobile's documentOutbox: a documents file, so neither the OS purging the cache nor clearing
 * an environment's cache loses what is unsynced.
 */
export function documentOutbox<E>(name: string, toError: (cause: unknown) => E): OutboxModify<E> {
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
            // The outbox reads on every shell status, the first ones during cold launch. The file
            // waits for the first Chats rows; the replay of what it holds waits on this read.
            await whenLaunchSettled();
            stored = (await readDocumentFileMovedFromCache(t3Platform(), name)) ?? null;
          }
          const value = next(stored);
          if (value === null) return;
          await t3Platform().writeDocumentFile(name, value);
          stored = value;
        });
        settled = update.catch(() => undefined);
        return update;
      },
      catch: toError,
    });
}
