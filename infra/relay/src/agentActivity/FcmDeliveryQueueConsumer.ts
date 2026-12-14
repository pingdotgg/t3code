import type * as Cloudflare from "@alchemy.run/cloudflare";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as FcmDeliveries from "./FcmDeliveries.ts";

type Message = Cloudflare.Queues.Message<unknown>;

const decodeJob = Schema.decodeUnknownOption(FcmDeliveries.FcmDeliveryJob);

export const processMessage = Effect.fn("relay.fcm_delivery_queue.process_message")(function* (
  message: Message,
) {
  const deliveries = yield* FcmDeliveries.FcmDeliveries;
  yield* deliveries.process(message.body).pipe(
    Effect.matchEffect({
      // The enclosing operation owns the span for this inline handler.
      onFailure: Effect.fnUntraced(function* (error) {
        // Cloudflare keeps the first ack/retry decision; decide before Alchemy acknowledges the batch.
        message.retry();
        yield* Effect.logWarning("FCM queue delivery failed; retrying message", {
          messageId: message.id,
          errorTag: error._tag,
        });
      }),
      onSuccess: () => Effect.sync(() => message.ack()),
    }),
  );
});

// Processing re-reads the device's current card and thread state, so an older job for the same
// device and thread would only resend what the newest one sends. Skipping it saves its queries.
// Newest means the latest thread state; enqueue order can differ when publishes race.
function newestPerDeviceThread(messages: ReadonlyArray<Message>) {
  const newest = new Map<
    string,
    { readonly message: Message; readonly updatedAt: string; readonly queuedAt: number }
  >();
  const superseded = new Set<Message>();
  for (const message of messages) {
    const job = decodeJob(message.body);
    if (Option.isNone(job)) continue;
    const { userId, deviceId, token, state, replay, queuedAt } = job.value;
    const key = JSON.stringify([
      userId,
      deviceId,
      token,
      state ? [state.environmentId, state.threadId] : replay === true,
    ]);
    const updatedAt = state?.updatedAt ?? "";
    const previous = newest.get(key);
    if (
      previous &&
      (previous.updatedAt > updatedAt ||
        (previous.updatedAt === updatedAt && previous.queuedAt > queuedAt))
    ) {
      superseded.add(message);
      continue;
    }
    if (previous) superseded.add(previous.message);
    newest.set(key, { message, updatedAt, queuedAt });
  }
  return {
    pending: messages.filter((message) => !superseded.has(message)),
    superseded: [...superseded],
  };
}

const deviceKey = (message: Message) =>
  Option.match(decodeJob(message.body), {
    onNone: () => "",
    onSome: (job) => JSON.stringify([job.userId, job.deviceId]),
  });

export const processBatch = Effect.fn("relay.fcm_delivery_queue.process_batch")(function* (
  stream: Stream.Stream<Message>,
) {
  const { pending, superseded } = newestPerDeviceThread(yield* Stream.runCollect(stream));
  yield* Effect.annotateCurrentSpan({ "relay.fcm.superseded_jobs": superseded.length });
  yield* Effect.sync(() => {
    for (const message of superseded) message.ack();
  });
  // One device's jobs run in order so its card updates land in sequence.
  yield* Effect.forEach(
    Object.values(Arr.groupBy(pending, deviceKey)),
    (group) => Effect.forEach(group, processMessage, { discard: true }),
    { concurrency: 10, discard: true },
  );
});
