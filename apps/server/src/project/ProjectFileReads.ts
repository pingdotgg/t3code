import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

import * as KeyedLock from "@t3tools/shared/KeyedLock";

// An open behind an unanswered macOS privacy prompt holds one of libuv's 4 threads until the OS answers.
const READ_LANES = 2;

export class ProjectFileReads extends Context.Service<
  ProjectFileReads,
  {
    /** Runs a background read of a project's files: one at a time per project, two in total. */
    readonly limit: <A, E>(workspaceRoot: string, read: Effect.Effect<A, E>) => Effect.Effect<A, E>;
  }
>()("t3/project/ProjectFileReads") {}

const make = Effect.gen(function* () {
  const projects = yield* KeyedLock.make<string>();
  const lanes = yield* Semaphore.make(READ_LANES);

  // The project lock comes first, so a blocked project leaves a lane to the others. A started read
  // keeps its lane when its caller is interrupted, as its thread stays busy; a queued one is dropped.
  const limit: ProjectFileReads["Service"]["limit"] = Effect.fn("ProjectFileReads.limit")(
    <A, E>(workspaceRoot: string, read: Effect.Effect<A, E>) =>
      Effect.acquireUseRelease(
        Effect.forkDetach(
          projects.withLock(workspaceRoot, lanes.withPermit(Effect.uninterruptible(read))),
        ),
        Fiber.join,
        (fiber) => Effect.sync(() => fiber.interruptUnsafe()),
      ),
  );

  return ProjectFileReads.of({ limit });
});

export const layer = Layer.effect(ProjectFileReads, make);
