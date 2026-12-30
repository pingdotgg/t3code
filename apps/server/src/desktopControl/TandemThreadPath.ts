/** The pill's own thread, which takes the user's words while no model can decide on them. */
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

/** The helper sends an utterance again for a few seconds, so older ones are done with. */
const KEPT = 50;

export const make = Effect.gen(function* () {
  const given = yield* Ref.make<ReadonlyArray<string>>([]);
  const retries = yield* Ref.make(false);
  const free = yield* Ref.make<Effect.Effect<boolean>>(Effect.succeed(true));

  return {
    /** Whether the thread was given any version of this utterance, so the rest is for it too. */
    has: (id: string) => Effect.map(Ref.get(given), (ids) => ids.includes(id)),
    give: (id: string) => Ref.update(given, (ids) => [...ids.slice(-KEPT), id]),
    /** It has no turn at work and asks the user nothing, so new words are not about its work. */
    isFree: Effect.flatten(Ref.get(free)),
    joined: (isFree: Effect.Effect<boolean>) => Ref.set(free, isFree),
    /** The pill opened, so the session tries again whatever its model failed on. */
    tryAgain: Ref.set(retries, true),
    /** Whether the pill leaves the thread now. "Yes" or "also add" are for work it still has. */
    leaves: Effect.fnUntraced(function* (recovered: Effect.Effect<boolean>) {
      if (!(yield* Ref.get(retries)) && !(yield* recovered)) return false;
      if (!(yield* yield* Ref.get(free))) return false;
      yield* Ref.set(retries, false);
      return true;
    }),
  };
});
