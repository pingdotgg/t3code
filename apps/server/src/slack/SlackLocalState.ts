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

function getEntry<A>(record: Readonly<Record<string, A>> | undefined, key: string): A | undefined {
  return record !== undefined && Object.hasOwn(record, key) ? record[key] : undefined;
}

function removeEntry<A>(record: Readonly<Record<string, A>> | undefined, key: string) {
  if (record === undefined || !Object.hasOwn(record, key)) return undefined;
  const { [key]: _removed, ...remaining } = record;
  return remaining;
}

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

  const makeDocument = Effect.fn("SlackLocalState.makeDocument")(function* <A>(
    key: string,
    schema: Schema.ConstraintCodec<A, string>,
    trim: (value: A) => Effect.Effect<A> = Effect.succeed,
  ) {
    type Change = (current: A | undefined) => A | undefined;
    const state = yield* Ref.make<
      { readonly value: A | undefined; readonly unreadable?: ReadonlyArray<Change> } | undefined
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
          const persisted = (yield* readPersisted) ?? { value: undefined, unreadable: [] };
          yield* Ref.set(state, persisted);
          return persisted.value;
        }),
      );
    });
    const update = Effect.fn("SlackLocalState.updateDocument")(
      function* (change: Change) {
        const known = yield* Ref.get(state);
        const unwritten = known?.unreadable;
        const persisted =
          known !== undefined && unwritten === undefined ? known : yield* readPersisted;
        if (persisted === undefined) {
          const next = change(known?.value);
          if (next === undefined) return;
          const value = yield* trim(next);
          yield* Ref.set(state, { value, unreadable: [...(unwritten ?? []), change] });
          return;
        }
        const current = (unwritten ?? []).reduce(
          (value, earlier) => earlier(value) ?? value,
          persisted.value,
        );
        const next = change(current) ?? current;
        if (next === undefined || (next === current && !unwritten?.length)) return;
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

  const seen = yield* makeDocument("seen", Seen, (values) =>
    Effect.sync(() => {
      const entries = Object.entries(values);
      return entries.length <= SEEN_LIMIT
        ? values
        : Object.fromEntries(
            entries.sort(([, a], [, b]) => compareSlackTs(b, a)).slice(0, SEEN_LIMIT),
          );
    }),
  );
  const dismissed = yield* makeDocument("dismissed", Dismissed, (values) =>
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
  );
  const cursor = yield* makeDocument("cursor", Cursor);

  return SlackLocalState.of({
    seenTs: Effect.fn("SlackLocalState.seenTs")(function* (key) {
      return getEntry(yield* seen.read, key);
    }),
    markSeen: Effect.fn("SlackLocalState.markSeen")(function* (key, ts) {
      yield* seen.update((values) => {
        const previous = getEntry(values, key);
        return previous !== undefined && compareSlackTs(ts, previous) <= 0
          ? values
          : { ...values, [key]: ts };
      });
    }),
    clearSeen: Effect.fn("SlackLocalState.clearSeen")(function* (key) {
      yield* seen.update((values) => removeEntry(values, key));
    }),
    isDismissed: Effect.fn("SlackLocalState.isDismissed")(function* (key) {
      const at = getEntry(yield* dismissed.read, key);
      return at !== undefined && at > (yield* Clock.currentTimeMillis) - DISMISSAL_AGE_MS;
    }),
    dismiss: Effect.fn("SlackLocalState.dismiss")(function* (key) {
      const now = yield* Clock.currentTimeMillis;
      yield* dismissed.update((values) => ({ ...values, [key]: now }));
    }),
    undismiss: Effect.fn("SlackLocalState.undismiss")(function* (key) {
      yield* dismissed.update((values) => removeEntry(values, key));
    }),
    streamCursor: Effect.gen(function* () {
      const saved = yield* cursor.read;
      return saved && { lastEventId: saved.lastEventId, lastFrameAt: saved.lastFrameAt };
    }).pipe(Effect.withSpan("SlackLocalState.streamCursor")),
    saveStreamCursor: Effect.fn("SlackLocalState.saveStreamCursor")(function* ({
      lastEventId,
      lastFrameAt,
    }) {
      yield* cursor.update(() =>
        lastEventId === undefined ? { lastFrameAt } : { lastEventId, lastFrameAt },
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
