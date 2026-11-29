import { compareSlackTs, NonNegativeInt, SlackTs } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as KeyValueStore from "effect/persistence/KeyValueStore";

import * as ServerConfig from "../config.ts";
import type { SlackStreamCursor } from "./SlackGateway.ts";

const SEEN_LIMIT = 5_000;
const DISMISSED_LIMIT = 2_000;
const DISMISSAL_AGE_MS = Duration.toMillis(Duration.days(30));

const Seen = Schema.fromJsonString(Schema.Record(Schema.String, SlackTs));
const Dismissed = Schema.fromJsonString(Schema.Record(Schema.String, NonNegativeInt));
const Cursor = Schema.fromJsonString(
  Schema.Struct({
    lastEventId: Schema.optionalKey(Schema.String),
    lastFrameAt: NonNegativeInt,
  }),
);
type StreamCursor = typeof Cursor.Type;

function getEntry<A>(record: Readonly<Record<string, A>> | undefined, key: string): A | undefined {
  return record !== undefined && Object.hasOwn(record, key) ? record[key] : undefined;
}

function removeEntry<A>(record: Readonly<Record<string, A>> | undefined, key: string) {
  if (record === undefined || !Object.hasOwn(record, key)) return undefined;
  const { [key]: _removed, ...remaining } = record;
  return remaining;
}

type Op<V> =
  | { readonly _tag: "Put"; readonly value: V }
  | { readonly _tag: "Raise"; readonly value: V }
  | { readonly _tag: "Remove" };

const put = <V>(value: V): Op<V> => ({ _tag: "Put", value });
const raise = <V>(value: V): Op<V> => ({ _tag: "Raise", value });
const remove: Op<never> = { _tag: "Remove" };

const applyToRecord =
  <V>(greater: (current: V, incoming: V) => V) =>
  (current: Readonly<Record<string, V>> | undefined, key: string, op: Op<V>) => {
    switch (op._tag) {
      case "Put":
        return { ...current, [key]: op.value };
      case "Remove":
        return removeEntry(current, key) ?? current;
      case "Raise": {
        const existing = getEntry(current, key);
        const next = existing === undefined ? op.value : greater(existing, op.value);
        return next === existing ? current : { ...current, [key]: next };
      }
    }
  };

export class SlackLocalState extends Context.Service<
  SlackLocalState,
  {
    readonly seenTs: (conversationKey: string) => Effect.Effect<SlackTs | undefined>;
    readonly markSeen: (conversationKey: string, ts: SlackTs) => Effect.Effect<void>;
    readonly clearSeen: (conversationKey: string) => Effect.Effect<void>;
    readonly isDismissed: (messageKey: string) => Effect.Effect<boolean>;
    readonly dismiss: (messageKey: string) => Effect.Effect<void>;
    readonly undismiss: (messageKey: string) => Effect.Effect<void>;
    readonly streamCursor: Effect.Effect<SlackStreamCursor | undefined>;
    readonly saveStreamCursor: (cursor: SlackStreamCursor) => Effect.Effect<void>;
  }
>()("t3/slack/SlackLocalState") {}

export const make = Effect.gen(function* () {
  const backing = yield* KeyValueStore.KeyValueStore;
  const writes = yield* Semaphore.make(1);

  const makeDocument = Effect.fn("SlackLocalState.makeDocument")(function* <A, V>(
    key: string,
    schema: Schema.ConstraintCodec<A, string>,
    options: {
      readonly apply: (current: A | undefined, entry: string, op: Op<V>) => A | undefined;
      readonly greater: (current: V, incoming: V) => V;
      readonly pendingLimit: number;
      readonly trim?: (value: A) => Effect.Effect<A>;
    },
  ) {
    const { apply, greater, pendingLimit, trim = Effect.succeed } = options;
    type Pending = Map<string, Op<V>>;
    const state = yield* Ref.make<
      { readonly value: A | undefined; readonly pending?: Pending } | undefined
    >(undefined);
    const decode = Schema.decodeEffect(schema);
    const encode = Schema.encodeEffect(schema);
    const readPersisted = Effect.suspend(() => backing.get(key)).pipe(
      Effect.flatMap((raw) =>
        raw === undefined
          ? Effect.undefined
          : decode(raw).pipe(
              Effect.flatMap(trim),
              Effect.catchTags({
                SchemaError: () =>
                  Effect.logWarning("Discarding invalid Slack local state", { key }).pipe(
                    Effect.as(undefined),
                  ),
              }),
            ),
      ),
      Effect.map((value) => ({ value })),
      Effect.catch(() =>
        Effect.logWarning("Failed to read Slack local state", { key }).pipe(Effect.as(undefined)),
      ),
    );
    const read = Effect.gen(function* () {
      const loaded = yield* Ref.get(state);
      if (loaded !== undefined) return loaded.value;
      return yield* writes.withPermits(1)(
        Effect.gen(function* () {
          const current = yield* Ref.get(state);
          if (current !== undefined) return current.value;
          const persisted = (yield* readPersisted) ?? { value: undefined, pending: new Map() };
          yield* Ref.set(state, persisted);
          return persisted.value;
        }),
      );
    });
    // Folds the op into the one pending entry for its key, so the overlay holds one op per key.
    const queue = (pending: Pending, entry: string, op: Op<V>) => {
      const earlier = pending.get(entry);
      pending.delete(entry);
      if (op._tag !== "Raise" || earlier === undefined) pending.set(entry, op);
      else if (earlier._tag === "Remove") pending.set(entry, put(op.value));
      else pending.set(entry, { ...earlier, value: greater(earlier.value, op.value) });
      if (pending.size > pendingLimit) {
        const oldest = pending.keys().next();
        if (!oldest.done) pending.delete(oldest.value);
      }
    };
    const update = Effect.fn("SlackLocalState.updateDocument")(
      function* (entry: string, op: Op<V>) {
        const known = yield* Ref.get(state);
        const unwritten = known?.pending;
        const persisted =
          known !== undefined && unwritten === undefined ? known : yield* readPersisted;
        if (persisted === undefined) {
          const pending = unwritten ?? new Map();
          queue(pending, entry, op);
          const next = apply(known?.value, entry, op);
          const value = next === undefined ? undefined : yield* trim(next);
          yield* Ref.set(state, { value, pending });
          return;
        }
        const replayed = [...(unwritten ?? [])].reduce(
          (value, [earlierKey, earlier]) => apply(value, earlierKey, earlier),
          persisted.value,
        );
        const next = apply(replayed, entry, op);
        const hasUnwritten = unwritten !== undefined && unwritten.size > 0;
        if (next === undefined || (next === replayed && !hasUnwritten)) {
          if (unwritten !== undefined) yield* Ref.set(state, { value: next });
          return;
        }
        const value = yield* trim(next);
        yield* Ref.set(state, { value });
        yield* encode(value).pipe(
          Effect.flatMap((raw) => backing.set(key, raw)),
          Effect.catch(() => Effect.logWarning("Failed to write Slack local state", { key })),
        );
      },
      Effect.uninterruptible,
      writes.withPermits(1),
    );
    return { read, update };
  });

  const newerTs = (current: SlackTs, incoming: SlackTs) =>
    compareSlackTs(incoming, current) > 0 ? incoming : current;
  const seen = yield* makeDocument("seen", Seen, {
    apply: applyToRecord(newerTs),
    greater: newerTs,
    pendingLimit: SEEN_LIMIT,
    trim: (values) =>
      Effect.sync(() => {
        const entries = Object.entries(values);
        return entries.length <= SEEN_LIMIT
          ? values
          : Object.fromEntries(
              entries.sort(([, a], [, b]) => compareSlackTs(b, a)).slice(0, SEEN_LIMIT),
            );
      }),
  });
  const dismissed = yield* makeDocument("dismissed", Dismissed, {
    apply: applyToRecord(Math.max),
    greater: Math.max,
    pendingLimit: DISMISSED_LIMIT,
    trim: (values) =>
      Clock.currentTimeMillis.pipe(
        Effect.map((now) => {
          const active = Object.entries(values).filter(([, at]) => at > now - DISMISSAL_AGE_MS);
          return Object.fromEntries(
            active.length <= DISMISSED_LIMIT
              ? active
              : active.sort(([, a], [, b]) => b - a).slice(0, DISMISSED_LIMIT),
          );
        }),
      ),
  });
  const cursor = yield* makeDocument<StreamCursor, StreamCursor>("cursor", Cursor, {
    apply: (current, _entry, op) => (op._tag === "Remove" ? current : op.value),
    greater: (_current, incoming) => incoming,
    pendingLimit: 1,
  });

  return SlackLocalState.of({
    seenTs: Effect.fn("SlackLocalState.seenTs")(function* (key) {
      return getEntry(yield* seen.read, key);
    }),
    markSeen: Effect.fn("SlackLocalState.markSeen")(function* (key, ts) {
      yield* seen.update(key, raise(ts));
    }),
    clearSeen: Effect.fn("SlackLocalState.clearSeen")(function* (key) {
      yield* seen.update(key, remove);
    }),
    isDismissed: Effect.fn("SlackLocalState.isDismissed")(function* (key) {
      const at = getEntry(yield* dismissed.read, key);
      return at !== undefined && at > (yield* Clock.currentTimeMillis) - DISMISSAL_AGE_MS;
    }),
    dismiss: Effect.fn("SlackLocalState.dismiss")(function* (key) {
      const now = yield* Clock.currentTimeMillis;
      yield* dismissed.update(key, put(now));
    }),
    undismiss: Effect.fn("SlackLocalState.undismiss")(function* (key) {
      yield* dismissed.update(key, remove);
    }),
    streamCursor: Effect.gen(function* () {
      const saved = yield* cursor.read;
      return saved && { lastEventId: saved.lastEventId, lastFrameAt: saved.lastFrameAt };
    }).pipe(Effect.withSpan("SlackLocalState.streamCursor")),
    saveStreamCursor: Effect.fn("SlackLocalState.saveStreamCursor")(function* ({
      lastEventId,
      lastFrameAt,
    }) {
      yield* cursor.update(
        "cursor",
        put(lastEventId === undefined ? { lastFrameAt } : { lastEventId, lastFrameAt }),
      );
    }),
  });
});

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = path.join(config.stateDir, "slack");
    const backing = KeyValueStore.layerFileSystem(directory).pipe(
      Layer.tap(() =>
        fs.readDirectory(directory).pipe(Effect.andThen(fs.access(directory, { writable: true }))),
      ),
      Layer.catch(() =>
        Layer.effectDiscard(
          Effect.logWarning("Slack state directory unavailable; using memory store"),
        ).pipe(Layer.provideMerge(KeyValueStore.layerMemory)),
      ),
    );
    return Layer.effect(SlackLocalState, make).pipe(Layer.provide(backing));
  }),
);
