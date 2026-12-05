import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import type { PlatformError } from "effect/PlatformError";
import * as Semaphore from "effect/Semaphore";

// A listing blocked in opendir() (a macOS privacy prompt, a hung mount) pins a libuv thread that
// interruption cannot free. A read keeps its slot until the kernel answers, so stuck listings hold
// at most two of the pool's four threads; once both slots are overdue, new listings are refused.
const LISTING_DEADLINE_MS = 2_000;
const LISTING_SLOTS = 2;
const slots = Semaphore.makeUnsafe(LISTING_SLOTS);
/** When each read holding a slot started. */
const reading = new Set<{ readonly since: number }>();

interface Listing {
  readonly names: Deferred.Deferred<ReadonlyArray<string>, PlatformError>;
  readonly requestedAt: number;
}
const running = new Map<string, Listing>();

/**
 * The names in `folder`, or a failure once the listing has not answered within its deadline. A
 * folder whose listing is still pending is not listed again until it returns.
 */
export const listDirectory = Effect.fnUntraced(function* (folder: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const now = yield* Clock.currentTimeMillis;
  let listing = running.get(folder);
  if (listing === undefined) {
    const overdue = [...reading].filter((read) => now - read.since >= LISTING_DEADLINE_MS);
    if (overdue.length >= LISTING_SLOTS) return yield* new Cause.TimeoutError();
    const started: Listing = { names: Deferred.makeUnsafe(), requestedAt: now };
    running.set(folder, started);
    yield* Effect.acquireUseRelease(
      Clock.currentTimeMillis.pipe(
        Effect.map((since) => ({ since })),
        Effect.tap((read) => Effect.sync(() => reading.add(read))),
      ),
      () => fileSystem.readDirectory(folder),
      (read) => Effect.sync(() => reading.delete(read)),
    ).pipe(
      slots.withPermit,
      Deferred.into(started.names),
      Effect.ensuring(Effect.sync(() => running.delete(folder))),
      Effect.forkDetach,
    );
    listing = started;
  }
  const remaining = Math.max(0, listing.requestedAt + LISTING_DEADLINE_MS - now);
  return yield* Deferred.await(listing.names).pipe(Effect.timeout(remaining));
});
