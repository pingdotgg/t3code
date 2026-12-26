import {
  makeThreadTriageOutboxStore,
  ThreadTriageOutboxStorageError,
} from "@t3tools/client-runtime/platform";
import * as Effect from "effect/Effect";

import { clearWhenEnvironmentRemoved } from "../connection/environmentOwnedData.ts";
import { t3Platform } from "../platform/native.ts";
import { whenLaunchSettled } from "../platform/startupTrace.ts";

const OUTBOX_FILE = "thread-triage-outbox.json";

// This process is the file's only writer, so once read, memory matches the file and the read
// on each shell status change (several per resume) skips the disk.
let stored: string | null | undefined;
// An interrupted update's promise keeps running, so updates queue here rather than on the fiber.
let settled: Promise<void> = Promise.resolve();

/**
 * apps/mobile's mobileThreadTriageOutboxStore: its own file, so clearing an environment's cache
 * keeps unsynced settles and snoozes.
 */
export const nitroThreadTriageOutboxStore = makeThreadTriageOutboxStore((next) =>
  Effect.tryPromise({
    try: () => {
      const update = settled.then(async () => {
        if (stored === undefined) {
          // The outbox reads on every shell status, the first ones during cold launch. The file
          // waits for the first Chats rows; the replay of what it holds waits on this read.
          await whenLaunchSettled();
          stored = (await t3Platform().readCacheFile(OUTBOX_FILE)) ?? null;
        }
        const value = next(stored);
        if (value === null) return;
        await t3Platform().writeCacheFile(OUTBOX_FILE, value);
        stored = value;
      });
      settled = update.catch(() => undefined);
      return update;
    },
    catch: (cause) => new ThreadTriageOutboxStorageError({ cause }),
  }),
);

clearWhenEnvironmentRemoved((environmentId) =>
  Effect.runPromise(nitroThreadTriageOutboxStore.clearEnvironment(environmentId)),
);
