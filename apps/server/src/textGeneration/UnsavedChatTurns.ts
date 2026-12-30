import { TextGenerationError } from "@t3tools/contracts/git";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";

export const unsavedChatError = (detail: string) => (cause?: unknown) =>
  new TextGenerationError({
    operation: "unsavedChat",
    detail,
    ...(cause === undefined ? {} : { cause }),
  });

/** Runs an agent's turns one at a time and pairs each with the answer that ends it. */
export const makeUnsavedChatTurns = Effect.fn("makeUnsavedChatTurns")(function* (agent: {
  readonly start: (text: string) => Effect.Effect<void, TextGenerationError>;
  readonly interrupt: Effect.Effect<void>;
}) {
  const turn = yield* Ref.make<Deferred.Deferred<string, TextGenerationError> | undefined>(
    undefined,
  );
  const stopped = yield* Deferred.make<never, TextGenerationError>();
  const oneTurn = yield* Semaphore.make(1);

  const ask = Effect.fn("UnsavedChat.ask")((text: string) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const answer = yield* Deferred.make<string, TextGenerationError>();
        const settled = Effect.raceFirst(Deferred.await(answer), Deferred.await(stopped));
        yield* Ref.set(turn, answer);
        yield* agent.start(text);
        return yield* restore(settled).pipe(
          // The next turn may start only once this one's end arrived, or it would take that end
          // for its own.
          Effect.onInterrupt(() =>
            agent.interrupt.pipe(
              Effect.andThen(Effect.exit(settled)),
              Effect.timeoutOption("3 seconds"),
              Effect.flatMap((ended) =>
                ended._tag === "Some"
                  ? Effect.void
                  : Deferred.fail(stopped, unsavedChatError("The model did not stop.")()),
              ),
              Effect.asVoid,
            ),
          ),
        );
      }),
    ).pipe(oneTurn.withPermits(1)),
  );

  return {
    ask,
    /** The turn at work ended with this. */
    ended: (answer: Effect.Effect<string, TextGenerationError>) =>
      Ref.getAndSet(turn, undefined).pipe(
        Effect.flatMap((waiting) =>
          waiting === undefined ? Effect.void : Deferred.complete(waiting, answer),
        ),
        Effect.asVoid,
      ),
    /** The agent is gone, so every turn fails. */
    stopped: (error: TextGenerationError) => Effect.asVoid(Deferred.fail(stopped, error)),
  };
});
