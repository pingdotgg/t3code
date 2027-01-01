import {
  makeThreadRequestOutboxStore,
  ThreadRequestOutboxStorageError,
} from "@t3tools/client-runtime/platform";
import * as Effect from "effect/Effect";

import { clearWhenEnvironmentRemoved } from "../connection/environmentOwnedData.ts";
import { readDocumentFileMovedFromCache } from "../platform/documentFile.ts";
import { t3Platform } from "../platform/native.ts";
import { whenLaunchSettled } from "../platform/startupTrace.ts";

const OUTBOX_FILE = "thread-request-outbox.json";

let stored: string | null | undefined;
let settled: Promise<void> = Promise.resolve();

/**
 * apps/mobile's mobileThreadRequestOutboxStore: a documents file, so neither the OS purging the
 * cache nor clearing an environment's cache loses unsynced modal responses.
 */
export const nitroThreadRequestOutboxStore = makeThreadRequestOutboxStore((next) =>
  Effect.tryPromise({
    try: () => {
      const update = settled.then(async () => {
        if (stored === undefined) {
          await whenLaunchSettled();
          stored = (await readDocumentFileMovedFromCache(t3Platform(), OUTBOX_FILE)) ?? null;
        }
        const value = next(stored);
        if (value === null) return;
        await t3Platform().writeDocumentFile(OUTBOX_FILE, value);
        stored = value;
      });
      settled = update.catch(() => undefined);
      return update;
    },
    catch: (cause) => new ThreadRequestOutboxStorageError({ cause }),
  }),
);

clearWhenEnvironmentRemoved((environmentId) =>
  Effect.runPromise(nitroThreadRequestOutboxStore.clearEnvironment(environmentId)),
);
