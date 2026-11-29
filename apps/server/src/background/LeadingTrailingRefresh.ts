import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";

/**
 * Refreshes observe mutable state, so a request arriving during a read needs a
 * follow-up read, not the result of the old one. Keep at most one trailing
 * request per key and give its result to all callers in that group.
 *
 * The owning scope, rather than an individual caller, owns the worker.
 */
export const make = Effect.fn("LeadingTrailingRefresh.make")(function* <K, A, E>(
  scope: Scope.Scope,
  refresh: (key: K) => Effect.Effect<A, E>,
) {
  type Completion = Deferred.Deferred<A, E>;
  // Missing = idle. Null = running with no trailing request yet.
  const queued = yield* Ref.make(new Map<K, Completion | null>());

  const run = (key: K, first: Completion) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        let current: Completion | null = first;
        while (current !== null) {
          const exit = yield* restore(Effect.suspend(() => refresh(key))).pipe(Effect.exit);
          yield* Deferred.done(current, exit);
          current = yield* Ref.modify(queued, (state) => {
            const trailing = state.get(key) ?? null;
            const next = new Map(state);
            if (trailing === null) next.delete(key);
            else next.set(key, null);
            return [trailing, next] as const;
          });
        }
      }),
    );

  // Admission and worker startup are atomic with respect to caller cancellation.
  const enqueue = Effect.fn("LeadingTrailingRefresh.enqueue")(
    function* (key: K) {
      const requested = yield* Deferred.make<A, E>();
      const trailing = yield* Ref.modify(
        queued,
        (state): readonly [Completion | undefined, Map<K, Completion | null>] => {
          if (!state.has(key)) return [undefined, new Map(state).set(key, null)];
          const next = state.get(key) ?? requested;
          return [next, new Map(state).set(key, next)];
        },
      );
      if (trailing !== undefined) return trailing;
      yield* run(key, requested).pipe(
        Effect.withSpan("LeadingTrailingRefresh.run"),
        Effect.interruptible,
        Effect.forkIn(scope),
      );
      return requested;
    },
    Effect.uninterruptible,
  );

  return {
    enqueue,
    request: (key: K) => enqueue(key).pipe(Effect.flatMap(Deferred.await)),
  };
});
