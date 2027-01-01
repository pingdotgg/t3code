import type { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import type { VoiceNamingMessage, VoiceNamingRequest } from "@t3tools/contracts/orchestrationV2";
import { isAttachmentOnlyBootstrapPrompt } from "@t3tools/shared/composerContextReferences";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

export class VoiceNaming extends Context.Service<
  VoiceNaming,
  {
    readonly offer: (message: VoiceNamingMessage, session: AuthSessionId) => Effect.Effect<void>;
    readonly exchange: (
      input: VoiceNamingRequest,
      session: AuthSessionId,
    ) => Effect.Effect<boolean>;
    readonly enrich: (input: {
      message: string;
      voiceNaming?: VoiceNamingMessage;
    }) => Effect.Effect<string>;
  }
>()("t3/textGeneration/VoiceNaming") {}

class Key extends Data.Class<VoiceNamingMessage> {}

const key = ({ threadId, messageId }: VoiceNamingMessage) => new Key({ threadId, messageId });

const make = Effect.gen(function* () {
  // The title, its retries and the branch can run in any order. Never persist speech in a command.
  const pending = yield* Cache.make({
    capacity: 128,
    timeToLive: "2 minutes",
    lookup: (_key: VoiceNamingMessage) =>
      Effect.all({
        owner: Deferred.make<AuthSessionId>(),
        requested: Deferred.make<void>(),
        claimed: Deferred.make<void>(),
        transcript: Deferred.make<string>(),
      }),
  });

  const offer = Effect.fn("VoiceNaming.offer")(function* (
    message: VoiceNamingMessage,
    session: AuthSessionId,
  ) {
    const entry = yield* Cache.get(pending, key(message));
    yield* Deferred.succeed(entry.owner, session);
  }, Effect.uninterruptible);

  const exchange = Effect.fn("VoiceNaming.exchange")(function* (
    input: VoiceNamingRequest,
    session: AuthSessionId,
  ) {
    const entry = yield* Cache.getOption(pending, key(input));
    if (Option.isNone(entry)) return false;
    const { owner, requested, claimed, transcript } = entry.value;
    if ((yield* Deferred.await(owner)) !== session || (yield* Deferred.isDone(transcript)))
      return false;
    if (input.transcript !== undefined) {
      return (
        (yield* Deferred.isDone(claimed)) &&
        (yield* Deferred.succeed(transcript, input.transcript.trim()))
      );
    }
    const demand = yield* Deferred.await(requested).pipe(Effect.timeoutOption("15 seconds"));
    if (Option.isNone(demand)) {
      yield* Deferred.succeed(transcript, "");
      return false;
    }
    return !(yield* Deferred.isDone(transcript)) && (yield* Deferred.succeed(claimed, undefined));
  });

  const enrich = Effect.fn("VoiceNaming.enrich")(function* (input: {
    message: string;
    voiceNaming?: VoiceNamingMessage;
  }) {
    if (!input.voiceNaming) return input.message;
    const entry = yield* Cache.getOption(pending, key(input.voiceNaming));
    if (Option.isNone(entry)) return input.message;
    const { requested, transcript } = entry.value;
    yield* Deferred.succeed(requested, undefined);
    const speech = yield* Deferred.await(transcript).pipe(Effect.timeoutOption("15 seconds"));
    if (Option.isNone(speech)) {
      yield* Deferred.succeed(transcript, "");
      return input.message;
    }
    if (!speech.value) return input.message;
    return !input.message || isAttachmentOnlyBootstrapPrompt(input.message)
      ? speech.value
      : `${input.message}\n\n${speech.value}`;
  });

  return VoiceNaming.of({ offer, exchange, enrich });
});

export const layer = Layer.effect(VoiceNaming, make);
