/** The pill's own thread, which takes the user's words while no model can decide on them. */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

/** The helper sends an utterance again for a few seconds, so older ones are done with. */
const KEPT = 50;

/** The pill's thread, as only the pill knows it. */
export interface PillThread {
  /** It has no turn at work and asks the user nothing, so new words are not about its work. */
  readonly isFree: Effect.Effect<boolean>;
  readonly id: Effect.Effect<ThreadId | undefined>;
}

/** What was last said between the user and the thread. */
export interface Handled {
  readonly request: string;
  readonly answer?: string;
  /** Some of it was said before the TruSphere account changed, so the next call is not told. */
  readonly otherAccount?: boolean;
}

export const make = Effect.gen(function* () {
  const given = yield* Ref.make<ReadonlyArray<string>>([]);
  const retries = yield* Ref.make(false);
  const pill = yield* Ref.make<PillThread>({
    isFree: Effect.succeed(true),
    id: Effect.undefined,
  });
  const requests = yield* Ref.make<ReadonlyArray<string>>([]);
  /** What the session has not been told of it, and what of that a question holds. */
  const last = yield* Ref.make<Handled | undefined>(undefined);
  const shown = yield* Ref.make<Handled | undefined>(undefined);

  return {
    /** Whether the thread was given any version of this utterance, so the rest is for it too. */
    has: (id: string) => Effect.map(Ref.get(given), (ids) => ids.includes(id)),
    give: (id: string) => Ref.update(given, (ids) => [...ids.slice(-KEPT), id]),
    isFree: Effect.flatMap(Ref.get(pill), ({ isFree }) => isFree),
    joined: (thread: PillThread) => Ref.set(pill, thread),
    /** The user's whole request went to the thread, which the helper can send more than once. */
    asked: Effect.fnUntraced(function* ({
      id,
      text: request,
      otherAccount,
    }: {
      readonly id: string;
      readonly text: string;
      readonly otherAccount?: boolean | undefined;
    }) {
      const key = `${id}\n${request}`;
      const again = yield* Ref.modify(requests, (all) =>
        all.includes(key) ? [true, all] : [false, [...all.slice(-KEPT), key]],
      );
      if (!again) yield* Ref.set(last, { request, ...(otherAccount ? { otherAccount } : {}) });
    }),
    /** Some thread told the user this. */
    answered: Effect.fnUntraced(function* (threadId: ThreadId, answer: string) {
      if ((yield* (yield* Ref.get(pill)).id) !== threadId) return;
      yield* Ref.update(last, (now) => now && { ...now, answer });
    }),
    accountChanged: Ref.update(last, (now) => now && { ...now, otherAccount: true }),
    /** For the session's next question, until a decision has read it. */
    handled: Effect.tap(Ref.get(last), (now) => Ref.set(shown, now)),
    handledRead: Effect.flatMap(Ref.get(shown), (read) =>
      Ref.update(last, (now) => (now === read ? undefined : now)),
    ),
    /** The pill opened, so the session tries again whatever its model failed on. */
    tryAgain: Ref.set(retries, true),
    /** Whether the pill leaves the thread now. "Yes" or "also add" are for work it still has. */
    leaves: Effect.fnUntraced(function* (recovered: Effect.Effect<boolean>) {
      if (!(yield* Ref.get(retries)) && !(yield* recovered)) return false;
      if (!(yield* (yield* Ref.get(pill)).isFree)) return false;
      yield* Ref.set(retries, false);
      return true;
    }),
  };
});
