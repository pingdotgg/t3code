/** What bubbles made of the user's words, for the pill's thread when it gets those words whole. */
import type { TandemAction, TandemBoard, TandemBubble } from "@t3tools/contracts/tandemSession";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

import { stepText } from "./TandemApprovalRecords.ts";
import { bubblesDid } from "./TandemRules.ts";
import type { Transcript } from "./TandemTranscript.ts";

/** Far more bubbles than work on what is being said. */
const KEPT = 50;

interface Act {
  /** How many words the last decision about this bubble had read. */
  readonly words: number;
  /** As the board last had it. */
  readonly bubble: TandemBubble;
  /** What its goal doesn't say. */
  readonly added: ReadonlyArray<string>;
  /** How it left the board before it was finished. */
  readonly left?: string;
  /** It was at work as the user pressed Stop. */
  readonly stopped?: boolean;
}

const line = ({ bubble: { goal, status, approval }, added, left, stopped }: Act) =>
  [
    `- ${goal}: ${left ?? (stopped === true && status === "Stopped" ? "the user stopped it" : status)}`,
    ...added.map((text) => `it also took on "${text}"`),
    ...(approval?.approved === undefined ? [] : [`approved to ${stepText(approval)}`]),
  ].join(", ");

export const make = Effect.gen(function* () {
  const acts = yield* Ref.make<ReadonlyMap<string, Act>>(new Map());
  /** The first word of each utterance, however long ago the transcript let go of it. */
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
    decided: (
      before: TandemBoard,
      after: TandemBoard,
      actions: ReadonlyArray<TandemAction>,
      words: number,
    ) =>
      Ref.update(acts, (all) => {
        const next = seen(seen(all, before), after);
        const changed = after.bubbles.filter((bubble) => !before.bubbles.includes(bubble));
        for (const bubble of changed) {
          next.set(bubble.id, { words, bubble, added: next.get(bubble.id)?.added ?? [] });
        }
        for (const action of actions) {
          if (action.kind !== "add") continue;
          const bubble = after.bubbles.find(({ id }) => id === action.bubbleId);
          if (bubble === undefined) continue;
          const added = [...(next.get(bubble.id)?.added ?? []), action.text];
          next.set(bubble.id, { words, bubble, added });
        }
        for (const bubble of before.bubbles) {
          if (after.bubbles.some(({ id }) => id === bubble.id)) continue;
          const by = actions.find(
            (action) =>
              (action.kind === "pop" && action.bubbleId === bubble.id) ||
              (action.kind === "merge" && action.from === bubble.id),
          );
          const added = next.get(bubble.id)?.added ?? [];
          if (by?.kind === "merge") {
            const into = after.bubbles.find(({ id }) => id === by.into)?.goal;
            next.set(bubble.id, { words, bubble, added, left: `now part of "${into}"` });
          } else if (by === undefined) {
            // Another bubble took its place as the request was still being said.
            next.delete(bubble.id);
          } else if (bubble.state !== "landed") {
            next.set(bubble.id, { words, bubble, added, left: "the user closed it" });
          }
        }
        return new Map([...next].slice(-KEPT));
      }),
    /** The user closed this bubble from a client. */
    closed: ({ bubbles }: TandemBoard, bubbleId: string) =>
      Ref.update(acts, (all) => {
        const act = all.get(bubbleId);
        const bubble = bubbles.find(({ id }) => id === bubbleId);
        if (act === undefined || bubble === undefined) return all;
        const left = bubble.state === "landed" ? {} : { left: "the user closed it" };
        return new Map(all).set(bubbleId, { ...act, bubble, ...left });
      }),
    /** Stop came, with the board as it was before. */
    stopped: (board: TandemBoard) =>
      Ref.update(
        acts,
        (all) =>
          new Map(
            [...seen(all, board)].map(([id, act]) => [
              id,
              act.bubble.state === "landed" ? act : { ...act, stopped: true },
            ]),
          ),
      ),
    /** The thread can get this utterance whole later. */
    heard: (id: string, { words, dropped }: Transcript) =>
      Ref.update(starts, (all) => {
        const first = words.findIndex(({ source }) => source === id);
        if (all.has(id) || first === -1) return all;
        return new Map([...all, [id, dropped + first] as const].slice(-KEPT));
      }),
    /** For the thread: what bubbles did since the first of these utterances began, or still do. */
    already: Effect.fnUntraced(function* (ids: ReadonlyArray<string>, board: TandemBoard) {
      const known = yield* Ref.get(starts);
      const from = Math.min(...ids.map((id) => known.get(id) ?? Infinity));
      const lines = [...seen(yield* Ref.get(acts), board).values()]
        .filter(({ words }) => words > from)
        .map(line);
      return lines.length === 0 ? undefined : bubblesDid(lines.join("\n"));
    }),
  };
});
