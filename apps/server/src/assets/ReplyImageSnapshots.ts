import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import { forkParked } from "../serverActivation.ts";
import { snapshotReplyImages } from "./AssetAccess.ts";

/**
 * Keeps the images each finished reply embeds, so the reply outlives the files. It reads
 * committed events, so no file is read or written inside the transaction that records a reply.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    // Earlier replies were copied when they were recorded.
    const afterSequence = yield* eventSink.latestSequence().pipe(Effect.orDie);
    yield* forkParked(
      eventSink.stream({ afterSequence, eventType: "turn-item.updated" }).pipe(
        Stream.runForEach(({ event }) =>
          event.type === "turn-item.updated" &&
          event.payload.type === "assistant_message" &&
          !event.payload.streaming
            ? snapshotReplyImages({ threadId: event.payload.threadId, text: event.payload.text })
            : Effect.void,
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("Stopped keeping copies of reply images.", { cause }),
        ),
      ),
    );
  }),
);
