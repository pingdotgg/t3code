import type { DraftHandoff, DraftHandoffPreview } from "@t3tools/contracts";
import { truncate } from "@t3tools/shared/String";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FiberHandle from "effect/FiberHandle";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

export class DraftHandoffs extends Context.Service<
  DraftHandoffs,
  {
    readonly publish: (draft: DraftHandoff) => Effect.Effect<string>;
    readonly previews: Stream.Stream<DraftHandoffPreview | null>;
    readonly take: (input: {
      readonly id: string;
      readonly discard: boolean;
    }) => Effect.Effect<DraftHandoff | null>;
  }
>()("t3/draftHandoffs") {}

const make = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const current = yield* SubscriptionRef.make<{ id: string; draft: DraftHandoff } | null>(null);
  const expiry = yield* FiberHandle.make();

  // A late withdrawal or a click on a stale preview must never consume the next edit.
  const take: DraftHandoffs["Service"]["take"] = Effect.fn("DraftHandoffs.take")(function* ({
    id,
    discard,
  }) {
    return yield* SubscriptionRef.modifySome(current, (offer) =>
      offer?.id === id ? [discard ? null : offer.draft, Option.some(null)] : [null, Option.none()],
    );
  });

  const publish = Effect.fn("DraftHandoffs.publish")(function* (draft: DraftHandoff) {
    const id = yield* random.uuidV4();
    yield* SubscriptionRef.updateEffect(current, () =>
      FiberHandle.run(expiry, Effect.delay(take({ id, discard: true }), "10 minutes")).pipe(
        Effect.as({ id, draft }),
      ),
    ).pipe(Effect.uninterruptible);
    return id;
  });

  const previews = SubscriptionRef.changes(current).pipe(
    Stream.map((offer) =>
      offer === null
        ? null
        : {
            id: offer.id,
            projectId: offer.draft.projectId,
            preview: truncate(offer.draft.text, 140),
            instanceId: offer.draft.modelSelection.instanceId,
            model: offer.draft.modelSelection.model,
          },
    ),
  );
  return DraftHandoffs.of({ publish, previews, take });
});

export const layer = Layer.effect(DraftHandoffs, make);
