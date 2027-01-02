import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { RELAY_CONNECT_BATCH_LIMIT } from "@t3tools/contracts/relay";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

/** Sends one request for several environments. An environment without an answer is left out. */
export type SendConnectBatch<A, E> = (
  environmentIds: ReadonlyArray<EnvironmentId>,
) => Effect.Effect<ReadonlyMap<EnvironmentId, A>, E>;

/**
 * Gathers the connects that start close to each other, such as at a launch, into shared
 * requests. Only connects with the same `key`, so the same credential, share one. A request outlives
 * its callers, because one that gives up must not fail the rest.
 */
export const makeConnectBatcher = <A, E>(options: {
  /** Ends once a request has waited long enough for others to share it. */
  readonly gathered: Effect.Effect<void>;
  readonly scope: Scope.Scope;
}) => {
  type Waiting = Map<EnvironmentId, Deferred.Deferred<A | undefined, E>>;
  const gathering = new Map<string, Set<Waiting>>();

  // Untraced: the request it shares has a span of its own.
  return Effect.fnUntraced(function* (
    key: string,
    environmentId: EnvironmentId,
    send: SendConnectBatch<A, E>,
  ) {
    const answer = Deferred.makeUnsafe<A | undefined, E>();
    const open = gathering.get(key) ?? new Set<Waiting>();
    for (const waiting of open) {
      // Each answer holds a credential that works once, so two callers never share one.
      if (waiting.size >= RELAY_CONNECT_BATCH_LIMIT || waiting.has(environmentId)) continue;
      waiting.set(environmentId, answer);
      return yield* Deferred.await(answer);
    }
    const waiting: Waiting = new Map([[environmentId, answer]]);
    const close = Effect.sync(() => {
      open.delete(waiting);
      if (open.size === 0 && gathering.get(key) === open) gathering.delete(key);
    });
    const worker = options.gathered.pipe(
      Effect.andThen(close),
      Effect.andThen(Effect.suspend(() => send([...waiting.keys()]))),
      Effect.onExit((exit) =>
        Effect.andThen(
          close,
          Effect.sync(() => {
            for (const [id, deferred] of waiting) {
              Deferred.doneUnsafe(
                deferred,
                Effect.map(exit, (answers) => answers.get(id)),
              );
            }
          }),
        ),
      ),
      Effect.forkIn(options.scope),
    );
    // In one step, as an interrupt in between would leave a batch for others to join that is never sent.
    yield* Effect.uninterruptible(
      Effect.suspend(() => {
        gathering.set(key, open.add(waiting));
        return worker;
      }),
    );
    return yield* Deferred.await(answer);
  });
};
