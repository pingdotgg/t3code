/**
 * What the user was saying as they pressed Stop. The helper doesn't end an utterance there, and
 * recognition can rewrite it, so nobody can cut the text: whoever reads it is told of the Stop.
 */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

import { type Cut, split, wordKey } from "./TandemTranscript.ts";

/** The helper sends an utterance again for a few seconds, so older ones are done with. */
const KEPT = 50;

const keysOf = (text: string | undefined) => split(text ?? "").map(wordKey);
/** How many words `text` has after `start`, or undefined when it begins in another way. */
const wordsAfter = (start: string | undefined, text: string | undefined) => {
  const [first, all] = [keysOf(start), keysOf(text)];
  return first.every((word, index) => word === all[index]) ? all.length - first.length : undefined;
};
const keep = (all: ReadonlyMap<string, string>, id: string, text: string) =>
  new Map([...[...all].filter(([one]) => one !== id).slice(-KEPT), [id, text]]);

export const make = Effect.gen(function* () {
  const at = yield* Ref.make(-Infinity);
  /** By utterance, as last heard. */
  const said = yield* Ref.make<ReadonlyMap<string, string>>(new Map());
  /** The same as Stop came, with what recognition still made of the words before it. */
  const before = yield* Ref.make<ReadonlyMap<string, string>>(new Map());

  return {
    /** When Stop came last. No word said and no approval given before it counts. */
    at: Ref.get(at),
    pressed: Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      yield* Ref.set(at, now);
      yield* Ref.set(before, yield* Ref.get(said));
      return now;
    }),
    /** Whether an utterance has words now that it did not have before Stop. */
    heard: Effect.fnUntraced(function* (
      { id, text, draft }: { readonly id: string; readonly text: string; readonly draft?: boolean },
      late: boolean,
    ) {
      const known = (yield* Ref.get(said)).get(id);
      const stopped = (yield* Ref.get(before)).get(id);
      // Drafts come after the words they are of, and can be shorter: they only ever add some.
      const all = draft === true && wordsAfter(known, text) === undefined ? (known ?? text) : text;
      yield* Ref.update(said, (now) => keep(now, id, all));
      if (late) yield* Ref.update(before, (now) => keep(now, id, all));
      return !late && wordsAfter(text, stopped) === undefined;
    }),
    /** The utterances that go on after Stop. */
    cuts: Effect.gen(function* () {
      const now = yield* Ref.get(said);
      const cuts = new Map<string, Cut>();
      for (const [id, text] of yield* Ref.get(before)) {
        if (wordsAfter(now.get(id), text) !== undefined) continue;
        cuts.set(id, { before: text, since: wordsAfter(text, now.get(id)) ?? 0 });
      }
      return cuts;
    }),
  };
});
