import * as Scope from "effect/Scope";
import * as Effect from "effect/Effect";
import * as TxQueue from "effect/TxQueue";
import * as TxRef from "effect/TxRef";

export interface KeyedCoalescingWorker<K, V> {
  readonly enqueue: (key: K, value: V) => Effect.Effect<void>;
  readonly drainKey: (key: K) => Effect.Effect<void>;
}

interface KeyedCoalescingWorkerState<K, V> {
  readonly latestByKey: Map<K, V>;
  readonly queuedKeys: Set<K>;
  readonly activeKeys: Set<K>;
}

export const makeKeyedCoalescingWorker = Effect.fn(
  "KeyedCoalescingWorker.makeKeyedCoalescingWorker",
)(function* <K, V, E, R>(options: {
  readonly merge: (current: V, next: V) => V;
  readonly process: (key: K, value: V) => Effect.Effect<void, E, R>;
}): Effect.fn.Return<KeyedCoalescingWorker<K, V>, never, Scope.Scope | R> {
  const stateRef = yield* TxRef.make<KeyedCoalescingWorkerState<K, V>>({
    latestByKey: new Map(),
    queuedKeys: new Set(),
    activeKeys: new Set(),
  });
  const close = (queue: TxQueue.TxQueue<K>, keepActive: boolean) =>
    TxQueue.shutdown(queue).pipe(
      Effect.andThen(
        TxRef.update(stateRef, (state) => ({
          latestByKey: new Map<K, V>(),
          queuedKeys: new Set<K>(),
          activeKeys: keepActive ? state.activeKeys : new Set<K>(),
        })),
      ),
      Effect.tx,
    );
  // Also runs when the scope is already closed and the worker fiber can never start.
  const queue = yield* Effect.acquireRelease(TxQueue.unbounded<K>(), (queue) => close(queue, true));

  const completeKey = (key: K): Effect.Effect<void> =>
    TxRef.modify(stateRef, (state) => {
      const activeKeys = new Set(state.activeKeys);
      activeKeys.delete(key);

      if (state.latestByKey.has(key) && !state.queuedKeys.has(key)) {
        const queuedKeys = new Set(state.queuedKeys);
        queuedKeys.add(key);
        return [true, { ...state, activeKeys, queuedKeys }] as const;
      }

      return [false, { ...state, activeKeys }] as const;
    }).pipe(
      Effect.flatMap((shouldRequeue) => (shouldRequeue ? TxQueue.offer(queue, key) : Effect.void)),
      Effect.tx,
      Effect.asVoid,
    );

  yield* TxQueue.take(queue).pipe(
    Effect.flatMap((key) =>
      TxRef.modify(stateRef, (state) => {
        const queuedKeys = new Set(state.queuedKeys);
        queuedKeys.delete(key);

        const value = state.latestByKey.get(key);
        if (value === undefined) {
          return [null, { ...state, queuedKeys }] as const;
        }

        const latestByKey = new Map(state.latestByKey);
        latestByKey.delete(key);
        const activeKeys = new Set(state.activeKeys);
        activeKeys.add(key);

        return [
          { key, value } as const,
          { ...state, latestByKey, queuedKeys, activeKeys },
        ] as const;
      }).pipe(Effect.tx),
    ),
    Effect.flatMap((item) =>
      item === null
        ? Effect.void
        : Effect.suspend(() => options.process(item.key, item.value)).pipe(
            Effect.ignoreCause,
            Effect.ensuring(completeKey(item.key)),
          ),
    ),
    Effect.forever,
    // Runs after in-flight work has finished, so dropping every claimed key is safe.
    Effect.ensuring(close(queue, false)),
    Effect.forkScoped,
  );

  const recordPending = (key: K, value: V) =>
    TxRef.modify(stateRef, (state) => {
      const latestByKey = new Map(state.latestByKey);
      const existing = latestByKey.get(key);
      latestByKey.set(key, existing === undefined ? value : options.merge(existing, value));

      if (state.queuedKeys.has(key) || state.activeKeys.has(key)) {
        return [false, { ...state, latestByKey }] as const;
      }

      const queuedKeys = new Set(state.queuedKeys);
      queuedKeys.add(key);
      return [true, { ...state, latestByKey, queuedKeys }] as const;
    }).pipe(
      Effect.flatMap((shouldOffer) => (shouldOffer ? TxQueue.offer(queue, key) : Effect.void)),
    );

  const enqueue: KeyedCoalescingWorker<K, V>["enqueue"] = (key, value) =>
    TxQueue.isShutdown(queue).pipe(
      Effect.flatMap((closed) => (closed ? Effect.void : recordPending(key, value))),
      Effect.tx,
      Effect.asVoid,
    );

  const drainKey: KeyedCoalescingWorker<K, V>["drainKey"] = (key) =>
    TxRef.get(stateRef).pipe(
      Effect.tap((state) =>
        state.latestByKey.has(key) || state.queuedKeys.has(key) || state.activeKeys.has(key)
          ? Effect.txRetry
          : Effect.void,
      ),
      Effect.asVoid,
      Effect.tx,
    );

  return { enqueue, drainKey } satisfies KeyedCoalescingWorker<K, V>;
});
