import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

/** The background index refreshes of new worktrees, shared with the services that read them. */
export class WorktreeIndexRefreshes extends Context.Service<
  WorktreeIndexRefreshes,
  {
    readonly track: (worktreePath: string, refresh: Fiber.Fiber<void>) => Effect.Effect<void>;
    /** The refresh still running for the worktree that is or holds `folder`. */
    readonly pending: (folder: string) => Effect.Effect<Fiber.Fiber<void> | undefined>;
  }
>()("t3/vcs/WorktreeIndexRefreshes") {}

const make = Effect.gen(function* () {
  const path = yield* Path.Path;
  const running = new Map<string, Fiber.Fiber<void>>();
  const track: WorktreeIndexRefreshes["Service"]["track"] = Effect.fn(
    "WorktreeIndexRefreshes.track",
  )((worktreePath, refresh) =>
    Effect.sync(() => {
      const root = path.resolve(worktreePath);
      running.set(root, refresh);
      refresh.addObserver(() => {
        if (running.get(root) === refresh) running.delete(root);
      });
    }),
  );
  const pending: WorktreeIndexRefreshes["Service"]["pending"] = Effect.fn(
    "WorktreeIndexRefreshes.pending",
  )((folder) =>
    Effect.sync(() => {
      let root = path.resolve(folder);
      while (!running.has(root) && path.dirname(root) !== root) root = path.dirname(root);
      return running.get(root);
    }),
  );
  return WorktreeIndexRefreshes.of({ track, pending });
});

export const layer = Layer.effect(WorktreeIndexRefreshes, make);
