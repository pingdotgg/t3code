import { framed } from "alchemy/CapabilityGraph";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Aggregate from "./Aggregate.ts";
import type { Annotations } from "./Annotations.ts";
import type * as Event from "./Event.ts";
import * as Implemented from "./Implemented.ts";
import type * as Key from "./Key.ts";
import type * as DomainStream from "./Stream.ts";
import { memo, type Thunk } from "./Thunk.ts";
import type * as View from "./View.ts";

/**
 * One input a projection's handler receives: an event, the key it was routed
 * to, and where it came from.
 */
export interface Input<Key extends Key.Any, S, E> {
  /** The key this input was routed to. */
  readonly key: Key.RefOf<Key>;
  /** The route named in `keyOf` that brought it here, if any. */
  readonly route: string | undefined;
  /** The aggregate or view instance the event came from (a view key's value for a Schema-keyed view). */
  readonly source: Key.RefOf<View.SourceKey<S>>;
  readonly event: E;
  readonly envelope: Aggregate.Envelope;
  /** For a view source: the view's state after the event. */
  readonly state: View.SourceState<S>;
  /** The input's place in its key's input log, from 1. */
  readonly position: number;
}

/**
 * A projection's handler: one run of a key's inputs, in order. It runs at
 * least once per input, so make its writes idempotent (an upsert keyed by
 * `envelope.stream` and `envelope.seq` is). Resolve your store, and any stream
 * it writes, while building it, in `toLayer`; the handler itself may only need
 * the runtime it runs in (`RuntimeContext`), as a database binding does.
 */
export type Handler<I> = (batch: ReadonlyArray<I>) => Effect.Effect<void, never, RuntimeContext>;

/**
 * One event a projection was given earlier, whose history has since been
 * rewritten: what it was, and what it is now.
 */
export interface Rewritten<Key extends Key.Any, S, E> {
  /** The key the event was routed to. */
  readonly key: Key.RefOf<Key>;
  /** The route named in `keyOf` it took, if any. */
  readonly route: string | undefined;
  /** The aggregate or view instance the event came from. */
  readonly source: Key.RefOf<View.SourceKey<S>>;
  readonly envelope: Aggregate.Envelope;
  /**
   * The event as the projection was given it. `undefined` when the key was
   * not given it on this route before: the rewrite moved it here.
   */
  readonly before: E | undefined;
  /** The event as it is now, or `undefined` when the key is no longer given it. */
  readonly after: E | undefined;
  /** For a view source: the view's state after the event as it is now. */
  readonly state: View.SourceState<S> | undefined;
  /** The input's place in its key's input log, from 1. */
  readonly position: number;
}

/**
 * A projection's `rewrite` handler: a run of events the key was given
 * earlier and that a rewrite has since changed or removed, in order with the
 * key's other inputs. What that means for your store is yours to say:
 * overwrite a row, remove it, adjust a total, or keep it. Like `write`, it
 * runs at least once per input.
 */
export type RewriteHandler<I> = (
  batch: ReadonlyArray<I>,
) => Effect.Effect<void, never, RuntimeContext>;

/**
 * What a projection's Layer builds: its handler alone, or the same handler
 * as `write` beside a `rewrite` handler. A projection given events a rewrite
 * in the model changes needs `rewrite`: the model fails to build without it.
 */
export type Handlers<I, W> =
  | Handler<I>
  | { readonly write: Handler<I>; readonly rewrite?: RewriteHandler<W> };

/**
 * How a projection's Layer tunes it. These are variants: they change how it
 * runs, never what it means.
 */
export interface Options {
  /**
   * Hand the handler up to `size` inputs of one key at once, waiting up to
   * `wait` for a batch to fill. Without it, the handler gets one input at a
   * time, as soon as it arrives.
   */
  readonly batch?: { readonly size: number; readonly wait?: Duration.Input };
  /**
   * Bump it to run the projection again over the whole history, for example
   * after its store was lost or emptied, or once its handler writes a new
   * shape. Clear or migrate your store first if a replayed write would not
   * overwrite the old one. 0 when omitted.
   */
  readonly version?: number;
}

/** A projection's implementation, as its Layer provides it. @internal */
export interface Implementation<I, W = never> {
  readonly handle: Handler<I>;
  readonly rewrite: RewriteHandler<W> | undefined;
  readonly options: Options;
}

type Sources<From extends ReadonlyArray<View.Source>> = From[number];

/**
 * Structural constraint satisfied by every projection class.
 */
export interface Any extends Context.Key<unknown, unknown> {
  readonly kind: "Projection";
  readonly annotations: Annotations;
  readonly projectionName: string;
  readonly definition: {
    readonly from: ReadonlyArray<View.Source>;
    readonly key: Key.Any;
    readonly keyOf?: { readonly [key: string]: unknown };
    readonly on: ReadonlyArray<Event.Any>;
    readonly writes?: ReadonlyArray<DomainStream.Any>;
  };
  /** The service that reports the projection's progress (`caughtUp`). */
  readonly Progress: Context.Key<unknown, Progress>;
}

/** The input type of a projection class. */
export type InputOf<P extends Any> = Input<
  P["definition"]["key"],
  Sources<P["definition"]["from"]>,
  Aggregate.InstanceOf<P["definition"]["on"][number]>
>;

/** The requirement identifier of a projection class. */
export type Identifier<P extends Any> = P extends Context.Key<infer I, unknown> ? I : never;

/** The requirement identifier of a projection's progress service. */
export type ProgressIdentifier<P extends Any> = P extends Any
  ? P["Progress"] extends Context.Key<infer I, unknown>
    ? I
    : never
  : never;

/**
 * A projection's progress, provided by the hosted model.
 */
export interface Progress {
  /**
   * Whether the history recorded before this projection, or before its
   * current version, has reached it (been accepted into its keys' logs).
   */
  readonly history: Effect.Effect<View.History>;
  /**
   * Wait until the projection has handled every event of a command that it
   * consumes, so a read of your store sees that write. For a projection that
   * reads a view, those are what the view emitted for the command: it waits
   * for the view to apply the command first. Without `events` (a
   * client's receipt carries only `stream` and `version`), the command's
   * events are read from its aggregate.
   */
  readonly caughtUp: (
    receipt: {
      readonly stream: string;
      readonly version: number;
      readonly events?: ReadonlyArray<unknown>;
    },
    options?: { readonly timeout?: Duration.Input },
  ) => Effect.Effect<void, View.ConsistencyTimeout>;
}

/**
 * Type-level identity of a projection in an Effect's requirements.
 */
export interface ProjectionKey<Name extends string> {
  readonly "~alchemy/Domain/Projection": Name;
}

/** Type-level identity of a projection's progress service. */
export interface ProgressKey<Name extends string> {
  readonly "~alchemy/Domain/Projection/Progress": Name;
}

/**
 * The pure definition of a projection: its invariants.
 */
export interface Definition<
  From extends ReadonlyArray<View.Source>,
  Key extends Key.Any,
  On extends ReadonlyArray<Event.Any>,
  Writes extends ReadonlyArray<DomainStream.Any>,
> {
  /** The aggregates and views whose events it consumes. */
  readonly from: From;
  /**
   * What partitions it: an aggregate, whose refs are its keys, or a string
   * Schema, whose values are. Inputs for one key are handled in order, one
   * key at a time; keys run in parallel.
   */
  readonly key: Key;
  /**
   * Which key each input goes to, by event tag or source name. May be omitted
   * for a source keyed by the same aggregate or Schema. Return a ref (an
   * aggregate key) or a value (a Schema key), or an object of named routes to
   * send one event to several keys.
   */
  readonly keyOf?: {
    readonly [K in View.HandlerKey<From>]?: View.Routed<View.KeyFn<Key, View.InputFor<From, K>>>;
  };
  /** The events it consumes. */
  readonly on: On;
  /** The streams it appends to. Each stream has exactly one writer, keyed like it. */
  readonly writes?: Writes;
}

/**
 * Consumes events into a store you own: a database, a search index, a
 * warehouse, or a `Domain.Stream`. Inputs are routed to keys and handled in
 * order per key, at least once, and batched if its Layer says so. A projection
 * never sends commands: replaying it must never act on the world again.
 *
 * The declaration holds what it means (sources, partitioning, events, the
 * streams it writes). Its Layer holds how it runs: the handler, and options
 * such as batching.
 *
 * ### Writing to a database
 * **Example:** A ledger table, one row per movement
 * ```typescript
 * import * as Domain from "@alchemy.run/domain";
 * import * as Effect from "effect/Effect";
 * import { Account } from "./Account.ts";
 * import { MoneyDeposited } from "./DepositMoney.ts";
 * import { LedgerStore } from "./LedgerStore.ts";
 *
 * export class Ledger extends Domain.Projection("Ledger", {
 *   from: [Account],
 *   key: Account,
 *   on: [MoneyDeposited],
 * }) {}
 *
 * export const LedgerLive = Ledger.toLayer(
 *   Effect.gen(function* () {
 *     const store = yield* LedgerStore;
 *     return Effect.fn(function* (batch) {
 *       yield* store.upsert(
 *         batch.map(({ key, event, envelope }) => ({
 *           id: `${envelope.stream}:${envelope.seq}`,
 *           account: key.id,
 *           amount: event.amount,
 *         })),
 *       );
 *     });
 *   }),
 *   { batch: { size: 500, wait: "2 seconds" } },
 * );
 * ```
 *
 * ### Following a rewrite
 * A `Domain.Rewrite` changes events a projection may already have written.
 * Return `write` and `rewrite` from the Layer: `write` is the handler, and
 * `rewrite` is given each such event as it was and as it is now, in order
 * with the key's other inputs.
 *
 * **Example:** Overwrite or remove the row
 * ```typescript
 * export const DirectoryLive = Directory.toLayer(
 *   Effect.gen(function* () {
 *     const store = yield* DirectoryStore;
 *     return {
 *       write: Effect.fn(function* (batch) {
 *         yield* store.put(batch.map(({ key, event }) => ({ id: key.id, name: event.name })));
 *       }),
 *       rewrite: Effect.fn(function* (batch) {
 *         for (const { key, after } of batch) {
 *           if (after === undefined) yield* store.remove(key.id);
 *           else yield* store.put([{ id: key.id, name: after.name }]);
 *         }
 *       }),
 *     };
 *   }),
 * );
 * ```
 *
 * ### Reading your own write
 * **Example:** Wait for the projection before querying the store
 * ```typescript
 * const receipt = yield* accounts.send(new DepositMoney({ accountId, amount: 100 }));
 * yield* Ledger.caughtUp(receipt);
 * ```
 *
 * ### Annotating projections
 * The last argument is its annotations: data for what is built on the
 * model, read back as `X.annotations`. Add your own keys by augmenting
 * `Domain.Annotations`.
 *
 * Nothing a client calls shows it; it is for the people and the tools that
 * read the model, as `X.annotations`.
 *
 * **Example:** A description
 * ```typescript
 * export class Ledger extends Domain.Projection(
 *   "Ledger",
 *   { from: [Account], key: Account, on: [MoneyDeposited, MoneyWithdrawn] },
 *   { description: "Every money movement on an account, oldest first." },
 * ) {}
 * ```
 *
 * @primitive
 */
export const make = <
  const Name extends string,
  const From extends ReadonlyArray<View.Source>,
  Key extends Key.Any,
  const On extends ReadonlyArray<Event.Any>,
  const Writes extends ReadonlyArray<DomainStream.Any> = readonly [],
>(
  name: Name,
  definition: Thunk<Definition<From, Key, On, Writes>>,
  annotations: Annotations = {},
): ProjectionClass<Name, From, Key, On, Writes> => {
  const given = memo(definition);
  type I = Input<Key, Sources<From>, Aggregate.InstanceOf<On[number]>>;
  type W = Rewritten<Key, Sources<From>, Aggregate.InstanceOf<On[number]>>;
  const Tag = Context.Service<ProjectionKey<Name>, Implementation<I, W>>()(
    `alchemy/Domain/Projection/${name}`,
  );
  const Progress = Context.Service<ProgressKey<Name>, Progress>()(
    `alchemy/Domain/Projection/${name}/Progress`,
  );
  return class extends Tag {
    static readonly kind = "Projection" as const;
    static readonly annotations: Annotations = annotations;
    static readonly projectionName: Name = name;
    static get definition() {
      return given();
    }
    static readonly Progress = Progress;
    static caughtUp(
      receipt: Parameters<Progress["caughtUp"]>[0],
      options?: Parameters<Progress["caughtUp"]>[1],
    ) {
      return Effect.gen(function* () {
        const progress = yield* Progress;
        return yield* progress.caughtUp(receipt, options);
      });
    }
    static toLayer<E, R>(build: Effect.Effect<Handlers<I, W>, E, R>, options: Options = {}) {
      return Implemented.at(
        "Projection",
        name,
        Layer.effect(
          Tag,
          // Built as a term of its own: what the projection binds is recorded under it.
          Effect.map(
            framed("Projection", name, { hosted: false })(build),
            (built): Implementation<I, W> =>
              typeof built === "function"
                ? { handle: built, rewrite: undefined, options }
                : { handle: built.write, rewrite: built.rewrite, options },
          ),
        ),
      );
    }
  } as unknown as ProjectionClass<Name, From, Key, On, Writes>;
};

/**
 * The class type returned by {@link make}.
 */
export interface ProjectionClass<
  Name extends string,
  From extends ReadonlyArray<View.Source>,
  Key extends Key.Any,
  On extends ReadonlyArray<Event.Any>,
  Writes extends ReadonlyArray<DomainStream.Any>,
> extends Context.ServiceClass<
  ProjectionKey<Name>,
  string,
  Implementation<
    Input<Key, Sources<From>, Aggregate.InstanceOf<On[number]>>,
    Rewritten<Key, Sources<From>, Aggregate.InstanceOf<On[number]>>
  >
> {
  readonly kind: "Projection";
  readonly annotations: Annotations;
  readonly projectionName: Name;
  readonly definition: Definition<From, Key, On, Writes>;
  readonly Progress: Context.Service<ProgressKey<Name>, Progress>;
  /**
   * Wait until this projection has handled every event of a command that it
   * consumes. Provided by the hosted model.
   */
  caughtUp(
    receipt: Parameters<Progress["caughtUp"]>[0],
    options?: Parameters<Progress["caughtUp"]>[1],
  ): Effect.Effect<void, View.ConsistencyTimeout, ProgressKey<Name>>;
  /**
   * Implement the projection. The construction Effect runs once, resolving
   * your store and the streams it writes; the handler requires nothing.
   * `options` tune how it runs, such as batching.
   */
  toLayer<E, R>(
    build: Effect.Effect<
      Handlers<
        Input<Key, Sources<From>, Aggregate.InstanceOf<On[number]>>,
        Rewritten<Key, Sources<From>, Aggregate.InstanceOf<On[number]>>
      >,
      E,
      R
    >,
    options?: Options,
  ): Layer.Layer<ProjectionKey<Name>, E, R>;
}

/** @internal */
export const batchMillis = (options: Options) =>
  options.batch
    ? {
        size: Math.max(1, options.batch.size),
        waitMillis: options.batch.wait
          ? Duration.toMillis(Duration.fromInputUnsafe(options.batch.wait))
          : 0,
      }
    : undefined;
