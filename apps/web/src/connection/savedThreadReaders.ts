import { Persistence } from "@t3tools/client-runtime/platform";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Effect from "effect/Effect";

type SavedThreadReaders = typeof Persistence.SavedThreadReaders.Service;
type ReaderMessage = { readonly ask: string } | { readonly reading: string };

const KEY = "t3code:saved-thread";
const REPLY_TIMEOUT_MS = 1_000;
const readerName = ({ environmentId, threadId }: ScopedThreadRef) =>
  `${KEY}:${environmentId}:${threadId}`;

/** The browser releases a lock with its tab, so a closed tab protects nothing. */
const lockReaders = (locks: LockManager): SavedThreadReaders => ({
  hold: (ref) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const released = Promise.withResolvers<void>();
        // Not awaited, so opening a thread never waits for the lock.
        void locks
          .request(readerName(ref), { mode: "shared" }, () => released.promise)
          .catch(() => undefined);
        return released;
      }),
      (released) => Effect.sync(() => released.resolve()),
    ).pipe(Effect.asVoid),
  claim: (ref) =>
    Effect.acquireRelease(
      Effect.promise(async () => {
        const released = Promise.withResolvers<void>();
        const claimed = await new Promise<boolean>((resolve) => {
          locks
            .request(readerName(ref), { ifAvailable: true }, (lock) => {
              resolve(lock !== null);
              return lock === null ? undefined : released.promise;
            })
            .catch(() => resolve(false));
        });
        return { claimed, released };
      }),
      ({ released }) => Effect.sync(() => released.resolve()),
    ).pipe(Effect.map(({ claimed }) => claimed)),
});

/**
 * Asks the other tabs and takes silence as no reader. A tab the browser has frozen cannot answer
 * and can lose its saved copy, which it loads again from the connected environment.
 */
const channelReaders = (): SavedThreadReaders => {
  const channel = new BroadcastChannel(KEY);
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel is scoped to the origin
  const post = (message: ReaderMessage) => channel.postMessage(message);
  const listen = (onMessage: (message: ReaderMessage) => void) => {
    const listener = (event: MessageEvent<ReaderMessage>) => onMessage(event.data);
    channel.addEventListener("message", listener);
    return () => channel.removeEventListener("message", listener);
  };
  return {
    hold: (ref) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const name = readerName(ref);
          const stop = listen((message) => {
            if ("ask" in message && message.ask === name) post({ reading: name });
          });
          // Answers a tab that asked just before this one opened the thread.
          post({ reading: name });
          return stop;
        }),
        (stop) => Effect.sync(stop),
      ).pipe(Effect.asVoid),
    claim: (ref) =>
      Effect.promise(
        () =>
          new Promise<boolean>((resolve) => {
            const name = readerName(ref);
            const settle = (claimed: boolean) => {
              stop();
              clearTimeout(timeout);
              resolve(claimed);
            };
            const stop = listen((message) => {
              if ("reading" in message && message.reading === name) settle(false);
            });
            const timeout = setTimeout(() => settle(true), REPLY_TIMEOUT_MS);
            post({ ask: name });
          }),
      ),
  };
};

/**
 * Tells the tabs of this origin which saved threads are being read. Tabs on plain HTTP, such as
 * a LAN address, have no Web Locks.
 */
export const makeBrowserSavedThreadReaders = (
  locks: LockManager | null = navigator.locks ?? null,
): SavedThreadReaders => (locks ? lockReaders(locks) : channelReaders());
