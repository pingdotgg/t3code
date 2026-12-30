/** What bubbles made of the user's words, for the pill's thread when it gets those words whole. */
import type { TandemBoard, TandemBubble } from "@t3tools/contracts/tandemSession";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

import { stepText } from "./TandemApprovalRecords.ts";
import type { Transcript } from "./TandemTranscript.ts";

/** Far more bubbles than work on what is being said. */
const KEPT = 50;

interface Act {
  /** How many words the last decision about this bubble had read. */
  readonly words: number;
  /** As the board last had it. */
  readonly bubble: TandemBubble;
}

const line = ({ goal, status, approval }: TandemBubble) =>
  `- ${goal}: ${status}${
    approval?.approved === undefined ? "" : `, approved to ${stepText(approval)}`
  }`;

export const make = Effect.gen(function* () {
  const acts = yield* Ref.make<ReadonlyMap<string, Act>>(new Map());
  /** The first word of each utterance that was being heard as the thread took over. */
  const starts = yield* Ref.make<ReadonlyMap<string, number>>(new Map());

  const seen = (all: ReadonlyMap<string, Act>, { bubbles }: TandemBoard) =>
    new Map(
      [...all].map(([id, act]) => [
        id,
        { ...act, bubble: bubbles.find((bubble) => bubble.id === id) ?? act.bubble },
      ]),
    );

  return {
    /** A decision that had read this many words changed the board. */
    decided: (before: TandemBoard, after: TandemBoard, words: number) =>
      Ref.update(acts, (all) => {
        const next = seen(seen(all, before), after);
        for (const bubble of after.bubbles) {
          if (!before.bubbles.includes(bubble)) next.set(bubble.id, { words, bubble });
        }
        return new Map([...next].slice(-KEPT));
      }),
    /** The thread takes over from here, so it can get any of these utterances whole. */
    begins: ({ words, dropped }: Transcript) =>
      Ref.update(starts, (all) => {
        const next = new Map(all);
        words.forEach(({ source }, index) => {
          if (!next.has(source)) next.set(source, dropped + index);
        });
        return new Map([...next].slice(-KEPT));
      }),
    /** What bubbles did since the first of these utterances began, or are still doing. */
    already: Effect.fnUntraced(function* (ids: ReadonlyArray<string>, board: TandemBoard) {
      const known = yield* Ref.get(starts);
      const from = Math.min(...ids.map((id) => known.get(id) ?? Infinity));
      const lines = [...seen(yield* Ref.get(acts), board).values()]
        .filter(({ words }) => words > from)
        .map(({ bubble }) => line(bubble));
      return lines.length === 0 ? undefined : lines.join("\n");
    }),
  };
});
