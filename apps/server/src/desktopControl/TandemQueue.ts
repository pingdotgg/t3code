/**
 * Whose turn it is on the one screen the live session's bubbles share
 * (docs/internals/26_tandem-turns-redesign.md#control-queue). It holds agents, never the user.
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { TandemQueueKind } from "@t3tools/contracts/tandemSession";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import type * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

export interface Lease {
  readonly id: number;
  readonly threadId: ThreadId;
  /** Completes when the thread was dropped while it held or waited for the screen. */
  readonly dropped: Deferred.Deferred<void>;
}

interface Waiting extends Lease {
  readonly granted: Deferred.Deferred<void>;
}

export interface QueueView {
  readonly driving: ThreadId | null;
  /** In the order they will be served. */
  readonly waiting: ReadonlyArray<{ readonly threadId: ThreadId; readonly kind: TandemQueueKind }>;
}

/** Why a thread's desktop work was called off. */
export type DropReason = "corrected" | "popped" | "stopped";

interface Favour {
  readonly kind: Exclude<TandemQueueKind, "other">;
  /** What a correction leaves the thread as. */
  readonly next?: "approved" | undefined;
}

interface State {
  readonly nextId: number;
  readonly holder: Lease | null;
  readonly waiting: ReadonlyArray<Waiting>;
  readonly kinds: ReadonlyMap<ThreadId, Favour>;
  readonly drops: ReadonlyMap<ThreadId, number>;
  readonly refused: ReadonlyMap<ThreadId, DropReason>;
}

const RANK: Readonly<Record<TandemQueueKind, number>> = { correction: 0, approved: 1, other: 2 };

const kindOf = (state: State, threadId: ThreadId): TandemQueueKind =>
  state.kinds.get(threadId)?.kind ?? "other";

/** Corrections, then approved actions, then the rest, each first come first served. */
const inOrder = (state: State) =>
  state.waiting.toSorted(
    (a, b) => RANK[kindOf(state, a.threadId)] - RANK[kindOf(state, b.threadId)] || a.id - b.id,
  );

const viewOf = (state: State): QueueView => ({
  driving: state.holder?.threadId ?? null,
  waiting: inOrder(state).map(({ threadId }) => ({ threadId, kind: kindOf(state, threadId) })),
});

const sameView = (a: QueueView, b: QueueView) =>
  a.driving === b.driving &&
  a.waiting.length === b.waiting.length &&
  a.waiting.every(
    (one, index) =>
      one.threadId === b.waiting[index]?.threadId && one.kind === b.waiting[index]?.kind,
  );

const without = <K, V>(all: ReadonlyMap<K, V>, key: K): ReadonlyMap<K, V> => {
  if (!all.has(key)) return all;
  const next = new Map(all);
  next.delete(key);
  return next;
};

export class TandemQueue extends Context.Service<
  TandemQueue,
  {
    /**
     * Waits for the screen. Undefined when the thread was dropped while it waited. An interrupt can
     * lose the answer, so whoever has to give the lease back later records it in `keep`.
     */
    readonly acquire: (
      threadId: ThreadId,
      keep?: (lease: Lease) => Effect.Effect<void>,
    ) => Effect.Effect<Lease | undefined>;
    readonly release: (lease: Lease) => Effect.Effect<void>;
    readonly othersWait: Effect.Effect<boolean>;
    /** Puts the thread's next turns ahead; a correction only until it has had one, and `next` from then on. */
    readonly favour: (
      threadId: ThreadId,
      kind: Favour["kind"],
      next?: Favour["next"],
    ) => Effect.Effect<void>;
    readonly unfavour: (threadId: ThreadId) => Effect.Effect<void>;
    /**
     * Calls off what the thread is doing and waiting to do on the screen, and refuses more until
     * `admit`. Returns once the helper was told.
     */
    readonly drop: (threadId: ThreadId, reason: DropReason) => Effect.Effect<void>;
    readonly admit: (threadId: ThreadId) => Effect.Effect<void>;
    readonly refused: (threadId: ThreadId) => Effect.Effect<DropReason | undefined>;
    /** How often the thread was dropped, so a call can tell that it began before the last time. */
    readonly drops: (threadId: ThreadId) => Effect.Effect<number>;
    /** What stops the batch of the thread that holds the screen. */
    readonly onDrop: (stop: Effect.Effect<void>) => Effect.Effect<void>;
    /** What to do whenever the screen is free and nobody waits for it. */
    readonly onFree: (rest: Effect.Effect<void>) => Effect.Effect<void>;
    readonly views: Stream.Stream<QueueView>;
  }
>()("t3/desktopControl/TandemQueue") {}

const make = Effect.gen(function* () {
  const state = yield* Ref.make<State>({
    nextId: 1,
    holder: null,
    waiting: [],
    kinds: new Map(),
    drops: new Map(),
    refused: new Map(),
  });
  const view = yield* SubscriptionRef.make<QueueView>({ driving: null, waiting: [] });
  const stop = yield* Ref.make<Effect.Effect<void>>(Effect.void);
  const rest = yield* Ref.make<Effect.Effect<void>>(Effect.void);

  /** Gives a free screen to the next in order, and shows who has it now. */
  const settle = Effect.gen(function* () {
    const next = yield* Ref.modify(state, (now): [Waiting | undefined, State] => {
      const first = now.holder === null ? inOrder(now)[0] : undefined;
      return first === undefined
        ? [undefined, now]
        : [first, { ...now, holder: first, waiting: now.waiting.filter((one) => one !== first) }];
    });
    if (next !== undefined) yield* Deferred.succeed(next.granted, undefined);
    const seen = viewOf(yield* Ref.get(state));
    if (!sameView(yield* SubscriptionRef.get(view), seen)) yield* SubscriptionRef.set(view, seen);
  }).pipe(Effect.uninterruptible);

  const afterTurn = (kinds: State["kinds"], threadId: ThreadId): State["kinds"] => {
    const favour = kinds.get(threadId);
    if (favour?.kind !== "correction") return kinds;
    return favour.next === undefined
      ? without(kinds, threadId)
      : new Map(kinds).set(threadId, { kind: favour.next });
  };

  const release = Effect.fn("TandemQueue.release")(function* (lease: Lease) {
    yield* Ref.update(state, (now) =>
      now.holder?.id !== lease.id
        ? { ...now, waiting: now.waiting.filter((one) => one.id !== lease.id) }
        : {
            ...now,
            holder: null,
            kinds: afterTurn(now.kinds, lease.threadId),
          },
    );
    yield* settle;
    if ((yield* Ref.get(state)).holder === null) yield* yield* Ref.get(rest);
  }, Effect.uninterruptible);

  return TandemQueue.of({
    acquire: Effect.fn("TandemQueue.acquire")((threadId, keep) =>
      Effect.uninterruptibleMask(
        Effect.fnUntraced(function* (restore) {
          const granted = yield* Deferred.make<void>();
          const dropped = yield* Deferred.make<void>();
          const lease = yield* Ref.modify(state, (now): [Waiting, State] => {
            const entry: Waiting = { id: now.nextId, threadId, granted, dropped };
            return [entry, { ...now, nextId: now.nextId + 1, waiting: [...now.waiting, entry] }];
          });
          yield* settle;
          const got = yield* restore(
            Effect.raceFirst(
              Deferred.await(granted).pipe(Effect.as(true)),
              Deferred.await(dropped).pipe(Effect.as(false)),
            ),
          ).pipe(Effect.onInterrupt(() => release(lease)));
          if (got) {
            if (keep !== undefined) yield* keep(lease);
            return lease;
          }
          yield* release(lease);
          return undefined;
        }),
      ),
    ),
    release,
    othersWait: Effect.map(Ref.get(state), ({ waiting }) => waiting.length > 0),
    favour: Effect.fn("TandemQueue.favour")(function* (threadId, kind, next) {
      yield* Ref.update(state, (now) => ({
        ...now,
        kinds: new Map(now.kinds).set(threadId, { kind, next }),
      }));
      yield* settle;
    }),
    unfavour: Effect.fn("TandemQueue.unfavour")(function* (threadId) {
      yield* Ref.update(state, (now) => ({ ...now, kinds: without(now.kinds, threadId) }));
      yield* settle;
    }),
    drop: Effect.fn("TandemQueue.drop")(function* (threadId, reason) {
      const { leases, holds } = yield* Ref.modify(state, (now) => [
        {
          leases: [...now.waiting, ...(now.holder === null ? [] : [now.holder])].filter(
            (one) => one.threadId === threadId,
          ),
          holds: now.holder?.threadId === threadId,
        },
        {
          ...now,
          drops: new Map(now.drops).set(threadId, (now.drops.get(threadId) ?? 0) + 1),
          refused: new Map(now.refused).set(threadId, reason),
        },
      ]);
      yield* Effect.forEach(leases, ({ dropped }) => Deferred.succeed(dropped, undefined), {
        discard: true,
      });
      if (holds) yield* yield* Ref.get(stop);
    }),
    admit: Effect.fn("TandemQueue.admit")((threadId) =>
      Ref.update(state, (now) => ({ ...now, refused: without(now.refused, threadId) })),
    ),
    refused: Effect.fn("TandemQueue.refused")((threadId) =>
      Effect.map(Ref.get(state), (now) => now.refused.get(threadId)),
    ),
    drops: Effect.fn("TandemQueue.drops")((threadId) =>
      Effect.map(Ref.get(state), (now) => now.drops.get(threadId) ?? 0),
    ),
    onDrop: Effect.fn("TandemQueue.onDrop")((effect) => Ref.set(stop, effect)),
    onFree: Effect.fn("TandemQueue.onFree")((effect) => Ref.set(rest, effect)),
    views: SubscriptionRef.changes(view),
  });
});

export const layer = Layer.effect(TandemQueue, make);
