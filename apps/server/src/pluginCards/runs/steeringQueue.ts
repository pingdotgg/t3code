import {
  PluginCardError,
  PluginRunMessage,
  type PluginRunMessageRef,
  type PluginRunSendInput,
  type PluginRunSendResult,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

const SETTLED_KEPT_PER_RUN = 20;
const SETTLED_MAX_AGE_MS = Duration.toMillis(Duration.days(7));
const RETIREMENT_DETAIL =
  "Terminal steering was retired. Open the pair's sessions to message them.";

const SteeringState = Schema.Struct({
  v: Schema.Literal(1),
  messages: Schema.Array(PluginRunMessage),
});
const decodeSteeringState = Schema.decodeUnknownOption(Schema.fromJsonString(SteeringState));

export interface SteeringQueue {
  readonly send: (input: PluginRunSendInput) => Effect.Effect<PluginRunSendResult, PluginCardError>;
  readonly cancel: (ref: PluginRunMessageRef) => Effect.Effect<void, PluginCardError>;
  readonly retry: (ref: PluginRunMessageRef) => Effect.Effect<PluginRunSendResult, PluginCardError>;
  readonly messagesFor: (slug: string) => Effect.Effect<ReadonlyArray<PluginRunMessage>>;
  readonly changes: Stream.Stream<void>;
}

const isSettled = (message: PluginRunMessage) =>
  message.status === "delivered" || message.status === "failed" || message.status === "cancelled";

const needsSettlement = (message: PluginRunMessage) =>
  message.status === "queued" || message.status === "sending" || message.status === "unconfirmed";

const retain = (messages: ReadonlyArray<PluginRunMessage>) => {
  const settledSeen = new Map<string, number>();
  const kept: Array<PluginRunMessage> = [];
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (isSettled(message)) {
      const seen = settledSeen.get(message.slug) ?? 0;
      if (seen >= SETTLED_KEPT_PER_RUN) continue;
      settledSeen.set(message.slug, seen + 1);
    }
    kept.push(message);
  }
  return kept.reverse();
};

export const makeSteeringQueue = Effect.fn("SteeringQueue.make")(function* (options: {
  readonly statePath: string;
  readonly initiativesRoot: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
  const loadedAt = yield* DateTime.now;
  const stored = yield* fs.readFileString(options.statePath).pipe(
    Effect.map(decodeSteeringState),
    Effect.orElseSucceed(() => Option.none()),
  );
  const cutoff = DateTime.toEpochMillis(loadedAt) - SETTLED_MAX_AGE_MS;
  let messages: ReadonlyArray<PluginRunMessage> = retain(
    (Option.isSome(stored) ? stored.value.messages : []).filter(
      (message) => !isSettled(message) || Date.parse(message.updatedAt) >= cutoff,
    ),
  );

  const persist = (next: ReadonlyArray<PluginRunMessage>) =>
    writeFileStringAtomically({
      filePath: options.statePath,
      contents: JSON.stringify({ v: 1, messages: next }),
    }).pipe(
      Effect.provideContext(services),
      Effect.mapError(
        (cause) => new PluginCardError({ reason: "unavailable", detail: cause.message, cause }),
      ),
    );

  // Apply the history limit before migration so every pending message gets a retirement status.
  if (messages.some(needsSettlement)) {
    const updatedAt = DateTime.formatIso(loadedAt);
    messages = messages.map((message) =>
      needsSettlement(message)
        ? { ...message, status: "failed", reason: "refused", detail: RETIREMENT_DETAIL, updatedAt }
        : message,
    );
    yield* persist(messages).pipe(
      Effect.catch((error) =>
        Effect.logWarning("SteeringQueue could not save retired messages", error),
      ),
    );
  }

  const lock = yield* Semaphore.make(1);
  const signals = yield* PubSub.unbounded<void>();
  const unavailable = new PluginCardError({ reason: "steering-unavailable" });

  const send = Effect.fn("SteeringQueue.send")(function* (_input: PluginRunSendInput) {
    return yield* unavailable;
  });

  const retry = Effect.fn("SteeringQueue.retry")(function* (_ref: PluginRunMessageRef) {
    return yield* unavailable;
  });

  const cancel = Effect.fn("SteeringQueue.cancel")(function* ({
    slug,
    messageId,
  }: PluginRunMessageRef) {
    yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const match = (message: PluginRunMessage) =>
          message.id === messageId && message.slug === slug;
        const message = messages.find(match);
        if (message === undefined)
          return yield* new PluginCardError({ reason: "message-not-found" });
        if (
          message.status !== "queued" &&
          message.status !== "failed" &&
          message.status !== "stuck"
        ) {
          return yield* new PluginCardError({ reason: "message-not-cancellable" });
        }
        const updatedAt = yield* nowIso;
        const next = retain(
          messages.map((current) =>
            match(current) ? { ...current, status: "cancelled", updatedAt } : current,
          ),
        );
        yield* persist(next);
        messages = next;
        yield* PubSub.publish(signals, undefined);
      }).pipe(Effect.uninterruptible),
    );
  });

  return {
    send,
    cancel,
    retry,
    messagesFor: (slug) => Effect.sync(() => messages.filter((message) => message.slug === slug)),
    changes: Stream.fromPubSub(signals),
  } satisfies SteeringQueue;
});
