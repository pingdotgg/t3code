import { ProviderDriverKind, ProviderThreadId, RunId, ThreadId } from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";

type PromptOffer = NonNullable<ProviderAdapter.ProviderAdapterV2TurnInput["onPromptOffer"]>;

export const offerNotRecorded = new ProviderAdapter.ProviderAdapterTurnStartError({
  driver: ProviderDriverKind.make("test"),
  threadId: ThreadId.make("thread:offer-not-recorded"),
  providerThreadId: ProviderThreadId.make("provider-thread:offer-not-recorded"),
  runId: RunId.make("run:offer-not-recorded"),
  cause: "offer not recorded",
  refusedBeforePrompt: true,
});

/** What `tryPromptOffer` returns for an adapter that offers every prompt before sending it. */
export const PROMPT_OFFERED_FIRST = {
  refusedStart: "failed",
  sentByRefusedStart: 0,
  sentAtEachOffer: [0],
  sent: 1,
};

/** Starts one turn whose offer cannot be recorded, then one whose offer can. */
export const tryPromptOffer = Effect.fn("PromptOffer.tryPromptOffer")(function* <E, R>(options: {
  readonly startTurn: (onPromptOffer: PromptOffer) => Effect.Effect<unknown, E, R>;
  readonly sentPrompts: () => number;
}) {
  const refusedStart = yield* options
    .startTurn(Effect.fail(offerNotRecorded))
    .pipe(Effect.match({ onFailure: () => "failed", onSuccess: () => "started" }));
  const sentByRefusedStart = options.sentPrompts();
  const sentAtEachOffer: Array<number> = [];
  yield* options.startTurn(Effect.sync(() => void sentAtEachOffer.push(options.sentPrompts())));
  return { refusedStart, sentByRefusedStart, sentAtEachOffer, sent: options.sentPrompts() };
});
