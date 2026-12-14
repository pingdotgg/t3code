import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { makeWorkspaceWriters, tryReserveWorkspaceUpdate } from "../workspace/workspaceLease.ts";

it.effect(
  "holds the writer through provider completion and keeps sibling worktrees independent",
  () =>
    Effect.gen(function* () {
      const fs = FileSystem.makeNoop({
        realPath: (candidate) => Effect.succeed(candidate.replace("/alias/", "/repo/")),
      });
      const path = yield* Path.Path;
      const write = makeWorkspaceWriters(fs, path);
      const order: string[] = [];
      const finish = yield* write("/repo/tree", "first", false, (writer) =>
        Effect.sync(() => writer.transfer()),
      );
      expect(tryReserveWorkspaceUpdate(path, "/repo/tree")).toBeUndefined();
      expect(tryReserveWorkspaceUpdate(path, "/repo")).toBeUndefined();
      const next = yield* write("/alias/tree/src", "second", false, () =>
        Effect.sync(() => order.push("second")),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* write("/repo/tree-2", "other", false, () => Effect.sync(() => order.push("other")));
      const blocked = yield* write("/repo/tree", "helper", true, (writer) =>
        Effect.succeed(writer.blocked),
      );
      expect(blocked).toBe(true);
      expect(order).toEqual(["other"]);
      const cancelled = yield* write("/repo/tree", "cancelled", false, () =>
        Effect.sync(() => order.push("cancelled")),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Fiber.interrupt(cancelled);
      finish();
      yield* Fiber.join(next);
      const releaseUpdate = tryReserveWorkspaceUpdate(path, "/repo/tree");
      expect(releaseUpdate).toBeDefined();
      const waiting = yield* write("/alias/tree", "after-deploy", false, () =>
        Effect.sync(() => order.push("after-deploy")),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      expect(order).toEqual(["other", "second"]);
      releaseUpdate?.();
      yield* Fiber.join(waiting);
      expect(order).toEqual(["other", "second", "after-deploy"]);
      yield* write("/repo/tree", "failed", false, () => Effect.fail("startup failed")).pipe(
        Effect.flip,
      );
      expect(
        yield* write("/repo/tree", "retry", true, (writer) => Effect.succeed(writer.blocked)),
      ).toBe(false);
    }).pipe(Effect.provide(Path.layer)),
);
