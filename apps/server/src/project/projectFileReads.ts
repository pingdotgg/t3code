import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Semaphore from "effect/Semaphore";

type Gate = <A, E>(read: Effect.Effect<A, E>) => Effect.Effect<A, E>;

// An open behind an unanswered macOS privacy prompt holds one of libuv's 4 threads until the OS
// answers. Folder probes, icon lookups and file views share 3, leaving one to the rest of the server.
const threads = Semaphore.makeUnsafe(3);
const projects = KeyedLock.makeUnsafe<string>();

/**
 * Runs one read of a project's files on a shared thread. A started read keeps its thread and
 * `gate` when the caller is interrupted, since the OS call goes on; a queued one is dropped.
 */
export const readProjectFile = <A, E>(
  read: Effect.Effect<A, E>,
  gate: Gate = (effect) => effect,
): Effect.Effect<A, E> =>
  Effect.acquireUseRelease(
    Effect.forkDetach(gate(threads.withPermit(Effect.uninterruptible(read)))),
    Fiber.join,
    (fiber) => Effect.sync(() => fiber.interruptUnsafe()),
  );

/** One read at a time per project, so a blocked project leaves the other threads to the rest. */
export const oncePerProject =
  (workspaceRoot: string): Gate =>
  (read) =>
    projects.withLock(workspaceRoot, read);
