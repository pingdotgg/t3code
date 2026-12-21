import type * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as FcmDeliveries from "./FcmDeliveries.ts";

type Message = Cloudflare.Queues.Message<unknown>;

interface Delivery {
  readonly message: Message;
  readonly job: FcmDeliveries.FcmDeliveryJob;
}

const decodeJob = Schema.decodeUnknownOption(FcmDeliveries.FcmDeliveryJob);

// Publishes can race, so the newest job carries the latest thread state, not the latest enqueue.
const byStateThenQueueTime = Order.combine(
  Order.mapInput(Order.String, (delivery: Delivery) => delivery.job.state?.updatedAt ?? ""),
  Order.mapInput(Order.Number, (delivery: Delivery) => delivery.job.queuedAt),
);

// Card refreshes and replays carry no state, so each collapses to one job per device. A removed
// thread carries none either, but keeps its own job while it has an answer to report.
const threadOf = ({ job }: Delivery) => ({
  userId: job.userId,
  deviceId: job.deviceId,
  token: job.token,
  environmentId: (job.state ?? job.answered)?.environmentId ?? null,
  threadId: (job.state ?? job.answered)?.threadId ?? null,
  hasState: job.state !== null,
  replay: job.replay === true,
});

// Processing re-reads the device's current card and thread state, so an older job for the same
// device and thread would only resend what the newest one sends. The newest job takes the first
// one's place, so a replay queued between them cannot record the transition before it alerts.
// Only the job that ended a wait knows it, so the newest one takes that over.
function newestPerThread(deliveries: ReadonlyArray<Delivery>) {
  const newest = MutableHashMap.empty<ReturnType<typeof threadOf>, Delivery>();
  for (const delivery of deliveries) {
    MutableHashMap.modifyAt(newest, threadOf(delivery), (current) => {
      if (Option.isNone(current)) return Option.some(delivery);
      const [kept, dropped] = Order.isGreaterThan(byStateThenQueueTime)(current.value, delivery)
        ? [current.value, delivery]
        : [delivery, current.value];
      const answered = kept.job.answered ?? dropped.job.answered;
      return Option.some(answered ? { ...kept, job: { ...kept.job, answered } } : kept);
    });
  }
  return deliveries.flatMap((delivery) => {
    const thread = threadOf(delivery);
    const kept = MutableHashMap.get(newest, thread);
    MutableHashMap.remove(newest, thread);
    return Option.toArray(kept);
  });
}

const processDelivery = Effect.fn("relay.fcm_delivery_queue.process_message")(function* ({
  message,
  job,
}: Delivery) {
  const deliveries = yield* FcmDeliveries.FcmDeliveries;
  yield* deliveries.process(job).pipe(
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

export const processBatch = Effect.fn("relay.fcm_delivery_queue.process_batch")(function* (
  stream: Stream.Stream<Message>,
) {
  const messages = yield* Stream.runCollect(stream);
  const deliveries: Array<Delivery> = [];
  for (const message of messages) {
    const job = decodeJob(message.body);
    if (Option.isSome(job)) {
      deliveries.push({ message, job: job.value });
      continue;
    }
    message.retry();
    yield* Effect.logWarning("FCM queue message is not a delivery job; retrying message", {
      messageId: message.id,
    });
  }

  const kept = newestPerThread(deliveries);
  const keptMessages = new Set(kept.map((delivery) => delivery.message));
  const superseded = deliveries.filter((delivery) => !keptMessages.has(delivery.message));
  yield* Effect.annotateCurrentSpan({ "relay.fcm.superseded_jobs": superseded.length });
  for (const delivery of superseded) delivery.message.ack();

  const byDevice = MutableHashMap.empty<{ userId: string; deviceId: string }, Array<Delivery>>();
  for (const delivery of kept) {
    const device = { userId: delivery.job.userId, deviceId: delivery.job.deviceId };
    MutableHashMap.modifyAt(byDevice, device, (group) =>
      Option.some([...Option.getOrElse(group, () => []), delivery]),
    );
  }
  // One device's jobs run in order so its card updates land in sequence.
  yield* Effect.forEach(
    MutableHashMap.values(byDevice),
    (group) => Effect.forEach(group, processDelivery, { discard: true }),
    { concurrency: 10, discard: true },
  );
});
