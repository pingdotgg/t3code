import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

/**
 * A new worktree is handed out while its first index refresh still hashes the checkout. Status and
 * the first checkpoint would hash the same files again, so they wait for that refresh instead.
 * Shared because worktrees are created by one Git driver and captured by another.
 */
export const WorktreeIndexRefreshes = Context.Reference<{
  /** Runs `refresh` as the one readers of `worktreePath` wait for, until it ends in any way. */
  readonly track: <A, E, R>(
    worktreePath: string,
    refresh: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  /** Waits for the tracked refresh of the worktree holding `cwd`. Hold no process permit meanwhile. */
  readonly settled: (cwd: string) => Effect.Effect<void>;
}>("t3/vcs/WorktreeIndexRefreshes", {
  defaultValue: () => ({ track: (_, refresh) => refresh, settled: () => Effect.void }),
});

export const layer = Layer.effect(
  WorktreeIndexRefreshes,
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const running = new Map<string, Deferred.Deferred<void>>();
    // Untraced: the refresh and its readers have their own spans, and status polls call `settled`.
    return {
      track: Effect.fnUntraced(function* <A, E, R>(
        worktreePath: string,
        refresh: Effect.Effect<A, E, R>,
      ) {
        const root = path.resolve(worktreePath);
        return yield* Effect.acquireUseRelease(
          Effect.sync(() => {
            const done = Deferred.makeUnsafe<void>();
            running.set(root, done);
            return done;
          }),
          () => refresh,
          (done) =>
            Effect.suspend(() => {
              if (running.get(root) === done) running.delete(root);
              return Deferred.succeed(done, undefined);
            }),
        );
      }),
      settled: Effect.fnUntraced(function* (cwd: string) {
        if (running.size === 0) return;
        let folder = path.resolve(cwd);
        while (!running.has(folder) && folder !== path.dirname(folder)) {
          folder = path.dirname(folder);
        }
        const done = running.get(folder);
        if (done !== undefined) yield* Deferred.await(done);
      }),
    };
  }),
);
