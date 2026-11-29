import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Path from "effect/Path";

import * as WorkspaceLocks from "./WorkspaceLocks.ts";

it.effect("waits for an active tracked-folder registration before removing its ancestor", () =>
  Effect.gen(function* () {
    const locks = WorkspaceLocks.make(yield* Path.Path);
    const entered = yield* Deferred.make<void>();
    const registration = yield* locks
      .withLock(
        {
          kind: "registration",
          root: undefined,
          tracked: [{ workspaceRoot: "/alias/inner", canonicalRoot: "/work/outer/inner" }],
        },
        Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
      )
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(entered);

    const remove = locks.withLock(
      { kind: "removal", root: { workspaceRoot: "/work/outer", canonicalRoot: "/work/outer" } },
      Effect.succeed("removed"),
    );
    const cancelled = yield* remove.pipe(Effect.forkChild({ startImmediately: true }));
    assert.isUndefined(cancelled.pollUnsafe());
    yield* Fiber.interrupt(cancelled);
    const waiting = yield* remove.pipe(Effect.forkChild({ startImmediately: true }));
    assert.isUndefined(waiting.pollUnsafe());

    yield* Fiber.interrupt(registration);
    assert.equal(yield* Fiber.join(waiting), "removed");
  }).pipe(Effect.provide(Path.layer)),
);
