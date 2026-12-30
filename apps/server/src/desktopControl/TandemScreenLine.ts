/** One line about the screen, such as which app is in front, and the utterance it was read for. */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

interface ScreenLine {
  readonly summary: string;
  readonly utterance: string | undefined;
  readonly at: number;
}

export const make = Effect.gen(function* () {
  const line = yield* Ref.make<ScreenLine | undefined>(undefined);
  return {
    summary: Effect.map(Ref.get(line), (now) => now?.summary),
    /** Whether it says something new. */
    read: Effect.fnUntraced(function* (summary: string, utterance?: string) {
      const at = yield* Clock.currentTimeMillis;
      return (yield* Ref.getAndSet(line, { summary, utterance, at }))?.summary !== summary;
    }),
    /** The line as read for this utterance. Nothing waits for a read that is still to come. */
    readFor: Effect.fnUntraced(function* (utterance: string) {
      const now = yield* Ref.get(line);
      if (now?.utterance !== utterance) return undefined;
      const age = (yield* Clock.currentTimeMillis) - now.at;
      return { summary: now.summary, secondsAgo: Math.round(age / 1000) };
    }),
  };
});
