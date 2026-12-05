import * as Scope from "effect/Scope";
import * as Effect from "effect/Effect";
import * as TxQueue from "effect/TxQueue";
import * as TxRef from "effect/TxRef";

export interface KeyedCoalescingWorker<K, V, R = never> {
  readonly enqueue: (key: K, value: V) => Effect.Effect<void>;
  readonly drainKey: (key: K) => Effect.Effect<void>;
  /**
   * Waits for the key's in-flight batch, then processes its pending value, including anything
   * enqueued meanwhile, in the caller's fiber, ignoring failures as the worker does. Unlike
   * `drainKey`, it never waits for other keys' queued batches.
   */
  readonly flushKey: (key: K) => Effect.Effect<void, never, R>;
}

interface KeyedCoalescingWorkerState<K, V> {
  readonly latestByKey: Map<K, V>;
  readonly queuedKeys: Set<K>;
  readonly activeKeys: Set<K>;
  /** Queue entries whose batch `flushKey` already took; the dispatcher drops them. */
  readonly staleEntries: Map<K, number>;
}

type FlushClaim<V> =
  | { readonly _tag: "Active" }
  | { readonly _tag: "Idle" }
  | { readonly _tag: "Claimed"; readonly value: V };

export const makeKeyedCoalescingWorker = Effect.fn(
  "KeyedCoalescingWorker.makeKeyedCoalescingWorker",
)(function* <K, V, E, R>(options: {
  readonly merge: (current: V, next: V) => V;
  readonly process: (key: K, value: V) => Effect.Effect<void, E, R>;
}): Effect.fn.Return<KeyedCoalescingWorker<K, V, R>, never, Scope.Scope | R> {
  const queue = yield* Effect.acquireRelease(TxQueue.unbounded<K>(), TxQueue.shutdown);
  const stateRef = yield* TxRef.make<KeyedCoalescingWorkerState<K, V>>({
    latestByKey: new Map(),
    queuedKeys: new Set(),
    activeKeys: new Set(),
    staleEntries: new Map(),
  });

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

  const runBatch = (key: K, value: V) =>
    Effect.suspend(() => options.process(key, value)).pipe(
      Effect.ignoreCause,
      Effect.ensuring(completeKey(key)),
    );

  yield* TxQueue.take(queue).pipe(
    Effect.flatMap((key) =>
      TxRef.modify(stateRef, (state) => {
        // A key's stale entries are older than its live one, so they are reached first.
        const stale = state.staleEntries.get(key) ?? 0;
        if (stale > 0) {
          const staleEntries = new Map(state.staleEntries);
          if (stale === 1) staleEntries.delete(key);
          else staleEntries.set(key, stale - 1);
          return [null, { ...state, staleEntries }] as const;
        }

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
    Effect.flatMap((item) => (item === null ? Effect.void : runBatch(item.key, item.value))),
    Effect.forever,
    Effect.forkScoped,
  );

  const enqueue: KeyedCoalescingWorker<K, V, R>["enqueue"] = (key, value) =>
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
      Effect.tx,
      Effect.asVoid,
    );

  const drainKey: KeyedCoalescingWorker<K, V, R>["drainKey"] = (key) =>
    TxRef.get(stateRef).pipe(
      Effect.tap((state) =>
        state.latestByKey.has(key) || state.queuedKeys.has(key) || state.activeKeys.has(key)
          ? Effect.txRetry
          : Effect.void,
      ),
      Effect.asVoid,
      Effect.tx,
    );

  const awaitInactive = (key: K) =>
    TxRef.get(stateRef).pipe(
      Effect.tap((state) => (state.activeKeys.has(key) ? Effect.txRetry : Effect.void)),
      Effect.tx,
    );

  // A claimed key gives up its queue entry, so output after the flush queues behind other keys.
  const claimPending = (key: K) =>
    TxRef.modify(stateRef, (state): [FlushClaim<V>, KeyedCoalescingWorkerState<K, V>] => {
      if (state.activeKeys.has(key)) return [{ _tag: "Active" }, state];
      const value = state.latestByKey.get(key);
      if (value === undefined) return [{ _tag: "Idle" }, state];
      const latestByKey = new Map(state.latestByKey);
      latestByKey.delete(key);
      const activeKeys = new Set(state.activeKeys);
      activeKeys.add(key);
      const queuedKeys = new Set(state.queuedKeys);
      const staleEntries = new Map(state.staleEntries);
      if (queuedKeys.delete(key)) staleEntries.set(key, (staleEntries.get(key) ?? 0) + 1);
      return [
        { _tag: "Claimed", value },
        { latestByKey, queuedKeys, activeKeys, staleEntries },
      ];
    }).pipe(Effect.tx);

  // Only the wait is interruptible: a claimed value is always processed and its key released,
  // as it would be had the worker taken it.
  const flushKey: KeyedCoalescingWorker<K, V, R>["flushKey"] = (key) =>
    Effect.uninterruptibleMask((restore) => {
      const flush: Effect.Effect<void, never, R> = restore(awaitInactive(key)).pipe(
        Effect.andThen(claimPending(key)),
        Effect.flatMap((claim) => {
          if (claim._tag === "Active") return flush;
          if (claim._tag === "Idle") return Effect.void;
          return runBatch(key, claim.value);
        }),
      );
      return flush;
    });

  return { enqueue, drainKey, flushKey } satisfies KeyedCoalescingWorker<K, V, R>;
});
