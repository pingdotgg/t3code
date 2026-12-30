/** One line about the screen, such as which app is in front, and the utterance it was read for. */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

interface ScreenLine {
  readonly summary: string;
  readonly utterance: string | undefined;
  readonly at: number;
  /** How often the TruSphere account had changed when it was seen. */
  readonly account: number;
}

export const make = Effect.gen(function* () {
  const line = yield* Ref.make<ScreenLine | undefined>(undefined);
  return {
    summary: Effect.map(Ref.get(line), (now) => now?.summary),
    /** Nothing when it was seen under another account. */
    summaryUnder: (account: number) =>
      Effect.map(Ref.get(line), (now) => (now?.account === account ? now.summary : undefined)),
    /** Whether it says something new to this account's call. */
    read: Effect.fnUntraced(function* (summary: string, account: number, utterance?: string) {
      const at = yield* Clock.currentTimeMillis;
      const before = yield* Ref.getAndSet(line, { summary, utterance, at, account });
      return before?.summary !== summary || before.account !== account;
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
