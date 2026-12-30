/**
 * Whether a reply of the session is still worth saying: the model can be asked twice about the same
 * words, and a bubble can begin to speak while it thinks.
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

/** What a question held of the news, and of what others told the user. */
export interface Knows {
  readonly news: number;
  readonly said: number;
}

/** Beside a call the fallback answers other words than the call does, and both are to be heard. */
export type Answers = "main" | "beside";

interface Spoken {
  readonly count: number;
  readonly threadId: ThreadId | undefined;
  readonly text: string;
}

export const make = Effect.gen(function* () {
  const news = yield* Ref.make(0);
  /** The last thing a thread said aloud, from the moment it began. */
  const spoken = yield* Ref.make<Spoken>({
    count: 0,
    threadId: undefined,
    text: "",
  });
  /** How many of those the model was told of. */
  const known = yield* Ref.make(0);
  /**
   * What the last reply of each answered: the words up to here, or beside a call this many typed
   * messages, as those move while the user speaks. And the news by then.
   */
  const answered = yield* Ref.make<
    ReadonlyMap<Answers, { readonly words: number; readonly news: number }>
  >(new Map());
  const last = yield* Ref.make<{ readonly text: string; readonly at: number } | undefined>(
    undefined,
  );

  return {
    /** The model gets news, which it may have something to say about. */
    newsCame: Ref.update(news, (count) => count + 1),
    /** The words from here on changed. */
    rewritten: (from: number) =>
      Ref.update(
        answered,
        (all) =>
          new Map([...all].filter(([answers, { words }]) => answers === "beside" || words <= from)),
      ),
    telling: (threadId: ThreadId, text: string) =>
      Ref.update(spoken, ({ count }) => ({ count: count + 1, threadId, text })),
    /** The model hears of all that was said, with the next news or as a line of the talk. */
    reported: Effect.flatMap(Ref.get(spoken), ({ count }) => Ref.set(known, count)),
    knows: Effect.all({ news: Ref.get(news), said: Ref.get(known) }),
    /** What the model replied last, if that was after `since`. */
    lastSince: (since: number) =>
      Effect.map(Ref.get(last), (one) =>
        one !== undefined && one.at > since ? one.text : undefined,
      ),
    /** Whether to say a reply that read this far (as in `answered`), or else what was being said instead. */
    judge: Effect.fnUntraced(function* (
      text: string,
      words: number,
      knew: Knows,
      answers: Answers,
    ) {
      const before = (yield* Ref.get(answered)).get(answers);
      if (before !== undefined && words <= before.words && knew.news <= before.news) {
        return "repeats";
      }
      const other = yield* Ref.get(spoken);
      if (other.count > knew.said) return other;
      yield* Ref.update(answered, (all) => new Map(all).set(answers, { words, news: knew.news }));
      yield* Ref.set(last, { text, at: yield* Clock.currentTimeMillis });
      return "says";
    }),
  };
});
