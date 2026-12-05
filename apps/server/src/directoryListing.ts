import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import type { PlatformError } from "effect/PlatformError";
import * as Semaphore from "effect/Semaphore";

// A listing blocked in opendir() (a macOS privacy prompt, a hung mount) pins a libuv thread that
// interruption cannot free. Each lane runs one listing at a time and starts none while that one is
// overdue, so stuck listings hold at most one thread per lane. Project roots have their own lane
// so a stuck folder inside a project does not hide every project's repositories.
const LISTING_DEADLINE_MS = 2_000;

interface Lane {
  readonly slot: Semaphore.Semaphore;
  /** When the listing holding the slot started reading. */
  since: number | undefined;
}
const lanes: Record<"root" | "nested", Lane> = {
  root: { slot: Semaphore.makeUnsafe(1), since: undefined },
  nested: { slot: Semaphore.makeUnsafe(1), since: undefined },
};

interface Listing {
  readonly names: Deferred.Deferred<ReadonlyArray<string>, PlatformError>;
  readonly requestedAt: number;
}
const running = new Map<string, Listing>();

/**
 * The names in `folder`, or a failure once the listing has not answered within its deadline. A
 * folder whose listing is still pending is not listed again until it returns.
 */
export const listDirectory = Effect.fnUntraced(function* (
  folder: string,
  laneName: keyof typeof lanes,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const now = yield* Clock.currentTimeMillis;
  let listing = running.get(folder);
  if (listing === undefined) {
    const lane = lanes[laneName];
    if (lane.since !== undefined && now - lane.since >= LISTING_DEADLINE_MS) {
      return yield* new Cause.TimeoutError();
    }
    const started: Listing = { names: Deferred.makeUnsafe(), requestedAt: now };
    running.set(folder, started);
    yield* Clock.currentTimeMillis.pipe(
      Effect.flatMap((since) => Effect.sync(() => (lane.since = since))),
      Effect.andThen(fileSystem.readDirectory(folder)),
      Effect.ensuring(Effect.sync(() => (lane.since = undefined))),
      lane.slot.withPermit,
      Deferred.into(started.names),
      Effect.ensuring(Effect.sync(() => running.delete(folder))),
      Effect.forkDetach,
    );
    listing = started;
  }
  const remaining = Math.max(0, listing.requestedAt + LISTING_DEADLINE_MS - now);
  return yield* Deferred.await(listing.names).pipe(Effect.timeout(remaining));
});
