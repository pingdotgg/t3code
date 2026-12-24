import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  makeWorkspaceTurnTracker,
  tryReserveWorkspaceUpdate,
} from "../workspace/workspaceLease.ts";

it.effect(
  "allows concurrent turns in the same folder while coordinating with workspace updates",
  () =>
    Effect.gen(function* () {
      const fs = FileSystem.makeNoop({
        realPath: (candidate) => Effect.succeed(candidate.replace("/alias/", "/repo/")),
      });
      const path = yield* Path.Path;
      const track = makeWorkspaceTurnTracker(fs, path);
      const order: string[] = [];

      // Parent and child (or sibling threads) run concurrently without blocking each other.
      const finishParent = yield* track("/repo/tree", (transfer) => Effect.sync(() => transfer()));
      const finishChild = yield* track("/alias/tree/src", (transfer) =>
        Effect.sync(() => {
          order.push("child");
          return transfer();
        }),
      );
      expect(order).toEqual(["child"]);

      // Post-deploy updates skip the folder while any overlapping turn is still active.
      expect(tryReserveWorkspaceUpdate(path, "/repo/tree")).toBeUndefined();
      expect(tryReserveWorkspaceUpdate(path, "/repo")).toBeUndefined();
      finishParent();
      expect(tryReserveWorkspaceUpdate(path, "/repo/tree")).toBeUndefined();
      finishChild();

      // Once all turns end, a workspace update can run; new turns wait briefly until it finishes.
      const releaseUpdate = tryReserveWorkspaceUpdate(path, "/repo/tree");
      expect(releaseUpdate).toBeDefined();
      expect(tryReserveWorkspaceUpdate(path, "/repo/tree")).toBeUndefined();

      const waiting = yield* track("/alias/tree/src", () =>
        Effect.sync(() => order.push("after-deploy")),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      const cancelled = yield* track("/repo/tree", () =>
        Effect.sync(() => order.push("cancelled")),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Fiber.interrupt(cancelled);
      expect(order).toEqual(["child"]);

      releaseUpdate?.();
      yield* Fiber.join(waiting);
      expect(order).toEqual(["child", "after-deploy"]);

      // A failed startup before transfer does not leak the active turn.
      yield* track("/repo/tree", () => Effect.fail("startup failed")).pipe(Effect.flip);
      const afterFailure = tryReserveWorkspaceUpdate(path, "/repo/tree");
      expect(afterFailure).toBeDefined();
      afterFailure?.();
    }).pipe(Effect.provide(Path.layer)),
);
