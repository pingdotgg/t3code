import { Persistence } from "@t3tools/client-runtime/platform";
import type { ScopedThreadRef } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

const lockName = ({ environmentId, threadId }: ScopedThreadRef) =>
  `t3code:saved-thread:${environmentId}:${threadId}`;

/**
 * Tells the tabs of this origin which saved threads are being read. The browser releases a lock
 * with its tab, so a closed tab protects nothing. Plain HTTP LAN tabs lack Web Locks and cannot
 * know what another tab reads, so they remove no page.
 */
export const browserSavedThreadReaders: typeof Persistence.SavedThreadReaders.Service = {
  hold: (ref) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const released = Promise.withResolvers<void>();
        // Not awaited, so opening a thread never waits for the lock.
        void navigator.locks
          ?.request(lockName(ref), { mode: "shared" }, () => released.promise)
          .catch(() => undefined);
        return released;
      }),
      (released) => Effect.sync(() => released.resolve()),
    ).pipe(Effect.asVoid),
  claim: (ref) =>
    Effect.acquireRelease(
      Effect.promise(async () => {
        const released = Promise.withResolvers<void>();
        if (!navigator.locks) return { claimed: false, released };
        const claimed = await new Promise<boolean>((resolve) => {
          navigator.locks
            .request(lockName(ref), { ifAvailable: true }, (lock) => {
              resolve(lock !== null);
              return lock === null ? undefined : released.promise;
            })
            .catch(() => resolve(false));
        });
        return { claimed, released };
      }),
      ({ released }) => Effect.sync(() => released.resolve()),
    ).pipe(Effect.map(({ claimed }) => claimed)),
};
