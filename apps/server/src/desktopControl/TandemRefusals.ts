/**
 * Steps that a bubble tried without an approval, until each is approved or asked about
 * (docs/internals/26_tandem-turns-redesign.md, "A refused call asks").
 */
import type { TandemAction, TandemBubble } from "@t3tools/contracts/tandemSession";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as Records from "./TandemApprovalRecords.ts";
import type { StepCall } from "./TandemApprovals.ts";
import * as TandemBoardLogic from "./TandemBoard.ts";
import type { Answer } from "./TandemDecisionSource.ts";
import type { CallWords } from "./TandemReading.ts";

interface Refusal extends Records.Tried {
  readonly bubbleId: string;
  /** How the model reads of it. */
  readonly line: string;
  /** The live call that was told of it, and the version of its words by then. */
  readonly toldTo: Pick<CallWords, "callId" | "rev"> | undefined;
  /** The fallback was asked with it. */
  readonly read: boolean;
}

/** A question that the user said no to. */
interface Declined {
  readonly bubbleId: string;
  readonly record: Records.ApprovalRecord;
}

/** The board repeats a question in every ask, so a long text is cut there. */
const LONGEST = 1500;

/** What a call says, or a key that differs each time it is tried. The rest is whom or what it is for. */
const NOT_ITS_TARGET = new Set([
  "text",
  "message",
  "body",
  "clientRequestId",
  "idempotencyKey",
  "expectedRevision",
]);

const isRecord = Schema.is(Schema.Record(Schema.String, Schema.Unknown));

/**
 * What the user reads about a call. Only from fields that hold plain text, as others can hold a
 * secret; the tools name whom it is for by an id, so the bubble's goal says it.
 */
export const triedOf = (
  { goal }: Pick<TandemBubble, "goal">,
  { action, tool, input }: StepCall,
): Records.Tried => {
  const fields = isRecord(input) ? input : {};
  const texts = (action === "send" ? ["title", "text", "message", "body"] : ["name"]).flatMap(
    (name) => {
      const value = fields[name];
      return typeof value === "string" && /[\p{L}\p{N}]/u.test(value) ? [value.trim()] : [];
    },
  );
  const what = (texts.join("\n\n") || goal).slice(0, LONGEST);
  const target = Object.entries(fields)
    .filter(([name]) => !NOT_ITS_TARGET.has(name))
    .toSorted(([a], [b]) => (a < b ? -1 : 1));
  return {
    call: JSON.stringify([tool, target]),
    step: { action, what, to: action === "delete" ? what : goal },
    texts,
  };
};

export const make = Effect.gen(function* () {
  const open = yield* Ref.make<ReadonlyArray<Refusal>>([]);
  /** Not asked about again until their bubble gets more work. */
  const noTo = yield* Ref.make<ReadonlyArray<Declined>>([]);

  /** Whether the user said no to this call. One no is for one call. */
  const saidNo = (bubbleId: string, tried: Records.Tried) =>
    Ref.modify(noTo, (all) => {
      const no = all.find((one) => one.bubbleId === bubbleId && Records.isAbout(one.record, tried));
      return [
        no !== undefined,
        all.map((one) =>
          one === no
            ? { ...one, record: { ...one.record, tried: { call: tried.call, texts: [] } } }
            : one,
        ),
      ];
    });

  return {
    open: Ref.get(open),
    /** The model hears of it next. A new try of the same call replaces the last. */
    tried: (refusal: Omit<Refusal, "read">) =>
      Ref.update(open, (all) => [
        ...all.filter((one) => one.bubbleId !== refusal.bubbleId || one.call !== refusal.call),
        { ...refusal, read: false },
      ]),
    /** The fallback is asked with these lines. */
    read: (lines: ReadonlyArray<string>) =>
      Ref.update(open, (all) =>
        all.map((one) => (lines.includes(one.line) ? { ...one, read: true } : one)),
      ),
    /** It was let through after all. */
    wentOut: (bubbleId: string, call: string) =>
      Ref.update(open, (all) =>
        all.filter((one) => one.bubbleId !== bubbleId || one.call !== call),
      ),
    declined: (now: TandemBoardLogic.SessionState, approvalId: string) =>
      Ref.update(noTo, (all) => [
        ...all,
        ...[...now.work].flatMap(([bubbleId, { approvals }]) =>
          approvals.flatMap((record) =>
            record.approval.id === approvalId && Records.isAsked(record)
              ? [{ bubbleId, record }]
              : [],
          ),
        ),
      ]),
    stopped: Ref.set(open, []),
    /** The model answered: what it neither approved nor asked about becomes a question here. */
    answered: Effect.fn("TandemRefusals.answered")(function* (
      before: TandemBoardLogic.SessionState,
      now: TandemBoardLogic.SessionState,
      actions: ReadonlyArray<TandemAction>,
      from?: Answer["from"],
    ) {
      const goals = new Map(before.board.bubbles.map(({ id, goal }) => [id, goal]));
      // A correction gives a bubble a new goal, by an action or by the slip.
      const steered = new Set([
        ...actions.flatMap((action) => (action.kind === "steer" ? [action.bubbleId] : [])),
        ...now.board.bubbles.flatMap(({ id, goal }) =>
          goals.has(id) && goals.get(id) !== goal ? [id] : [],
        ),
      ]);
      const worked = new Set([
        ...steered,
        ...actions.flatMap((action) =>
          action.kind === "add" ? [action.bubbleId] : action.kind === "merge" ? [action.into] : [],
        ),
      ]);
      yield* Ref.update(noTo, (all) => all.filter(({ bubbleId }) => !worked.has(bubbleId)));
      let next = now;
      const left: Array<Refusal> = [];
      const unasked: Array<Refusal> = [];
      const all = yield* Ref.get(open);
      for (const one of all) {
        const { bubbleId, step, toldTo } = one;
        const bubble = now.board.bubbles.find(({ id }) => id === bubbleId);
        if (
          bubble === undefined ||
          !TandemBoardLogic.isOwned(bubble) ||
          bubble.status === "Stopped" ||
          // The run that tried it is over, so the next one tries what the user wants now.
          steered.has(bubbleId)
        ) {
          continue;
        }
        const answered =
          from === undefined
            ? one.read
            : toldTo?.callId === from.callId && from.heard.rev >= toldTo.rev;
        const alike = all.filter(
          (other) => other.bubbleId === bubbleId && other.step.action === step.action,
        );
        const isOnly = answered && alike.length === 1;
        const known = TandemBoardLogic.claimed(next, bubbleId, one, isOnly);
        if (known !== undefined) {
          next = known;
          continue;
        }
        if (yield* saidNo(bubbleId, one)) continue;
        const isHeard = TandemBoardLogic.mayDo(now, bubbleId, step.action) === "hearing";
        (answered && !isHeard ? unasked : left).push(one);
      }
      yield* Ref.set(open, left);
      return unasked.reduce(
        (state, one) => TandemBoardLogic.askTried(state, one.bubbleId, one),
        next,
      );
    }),
  };
});
