import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Semaphore from "effect/Semaphore";

// An open behind an unanswered macOS privacy prompt holds a libuv thread until the OS answers.
// With the limits on folder scans (2) and file views (2), 3 leaves one of the 8 threads `bin.ts`
// starts, and one of the 4 on Windows for icon lookups alone.
const threads = Semaphore.makeUnsafe(3);
const projects = KeyedLock.makeUnsafe<string>();

/**
 * Reads a file for a project's icon, one at a time per project so that a blocked one leaves
 * threads to the others. A started read keeps its thread when the caller is interrupted, since
 * the OS call goes on; a queued one is dropped.
 */
export const readProjectFile = <A, E>(
  project: string,
  read: Effect.Effect<A, E>,
): Effect.Effect<A, E> =>
  Effect.acquireUseRelease(
    Effect.forkDetach(projects.withLock(project, threads.withPermit(Effect.uninterruptible(read)))),
    Fiber.join,
    (fiber) => Effect.sync(() => fiber.interruptUnsafe()),
  );
