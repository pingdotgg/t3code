import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";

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
  type Pending = { readonly current: Completion; readonly trailing: Completion | null };
  // Missing key = idle. Null state = owning scope closed.
  const queued = yield* Ref.make<Map<K, Pending> | null>(new Map());

  // A fork into a closed scope may never start its body. Complete all admitted
  // requests independently of the worker, including that startup race.
  yield* Scope.addFinalizer(
    scope,
    Effect.gen(function* () {
      const pending = yield* Ref.getAndSet(queued, null);
      if (pending === null) return;
      for (const { current, trailing } of pending.values()) {
        yield* Deferred.interrupt(current);
        if (trailing !== null) yield* Deferred.interrupt(trailing);
      }
    }),
  );

  const run = (key: K, first: Completion) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        let current: Completion | null = first;
        while (current !== null) {
          const exit = yield* restore(Effect.suspend(() => refresh(key))).pipe(Effect.exit);
          yield* Deferred.done(current, exit);
          current = yield* Ref.modify(queued, (state) => {
            if (state === null) return [null, null] as const;
            const trailing = state.get(key)?.trailing ?? null;
            const next = new Map(state);
            if (trailing === null) next.delete(key);
            else next.set(key, { current: trailing, trailing: null });
            return [trailing, next] as const;
          });
        }
      }),
    );

  // Admission and worker startup are atomic with respect to caller cancellation.
  const enqueue = Effect.fn("LeadingTrailingRefresh.enqueue")(function* (key: K) {
    const requested = yield* Deferred.make<A, E>();
    const trailing = yield* Ref.modify(
      queued,
      (state): readonly [Completion | null | undefined, Map<K, Pending> | null] => {
        if (state === null) return [null, null];
        const pending = state.get(key);
        if (pending === undefined) {
          return [undefined, new Map(state).set(key, { current: requested, trailing: null })];
        }
        const next = pending.trailing ?? requested;
        return [next, new Map(state).set(key, { current: pending.current, trailing: next })];
      },
    );
    if (trailing === null) {
      yield* Deferred.interrupt(requested);
      return requested;
    }
    if (trailing !== undefined) return trailing;
    yield* run(key, requested).pipe(
      Effect.withSpan("LeadingTrailingRefresh.run"),
      Effect.interruptible,
      Effect.forkIn(scope),
    );
    return requested;
  }, Effect.uninterruptible);

  return {
    enqueue,
    request: (key: K) => enqueue(key).pipe(Effect.flatMap(Deferred.await)),
  };
});
