// The Tandem live session (docs/internals/26_tandem-turns-redesign.md): its bubble board, what the
// orchestrator may decide, approvals, and where things go on screen.
import * as Schema from "effect/Schema";

import { ThreadId } from "./baseSchemas.ts";

/** Who decides now: the cluster call, the user's subscription, or today's Tandem thread. */
export const TandemSessionPath = Schema.Literals(["call", "fallback", "thread"]);
export type TandemSessionPath = typeof TandemSessionPath.Type;

/** `sleeping` still streams audio, only to hear the user come back; `off` closes the microphone. */
export const TandemListeningState = Schema.Literals(["listening", "sleeping", "off"]);
export type TandemListeningState = typeof TandemListeningState.Type;

/** What makes a step irreversible. */
export const TandemIrreversibleAction = Schema.Literals(["send", "delete", "buy", "change-access"]);
export type TandemIrreversibleAction = typeof TandemIrreversibleAction.Type;

/** A clear, finished instruction approves by itself; otherwise the user says yes to the bubble. */
export const TandemApprovalVia = Schema.Literals(["instruction", "spoken-yes"]);
export type TandemApprovalVia = typeof TandemApprovalVia.Type;

export const TandemApproval = Schema.Struct({
  id: Schema.String,
  bubbleId: Schema.String,
  /** Goes up whenever `action`, `what` or `to` changes. A yes approves the version on screen then. */
  version: Schema.Int,
  action: TandemIrreversibleAction,
  /** Exactly what: the message text, the file, the item and price. */
  what: Schema.String,
  /** To whom or what, such as "Sam Rivera (Slack DM)". */
  to: Schema.String,
  approved: Schema.optionalKey(Schema.Struct({ version: Schema.Int, via: TandemApprovalVia })),
});
export type TandemApproval = typeof TandemApproval.Type;

/** `promoted` bubbles are normal threads now; popped and merged ones leave the board. */
export const TandemBubbleState = Schema.Literals([
  "preparing",
  "waiting",
  "driving",
  "landed",
  "promoted",
]);
export type TandemBubbleState = typeof TandemBubbleState.Type;

export const TandemBubble = Schema.Struct({
  id: Schema.String,
  /** One line, written by the orchestrator. */
  goal: Schema.String,
  /** One or two words for the pill, such as "Checking Stripe". */
  status: Schema.String,
  state: TandemBubbleState,
  /** Null until its thread starts. */
  threadId: Schema.NullOr(ThreadId),
  findings: Schema.Array(Schema.String),
  /** The next step in words, while it prepares or waits for the screen. */
  next: Schema.optionalKey(Schema.String),
  approval: Schema.optionalKey(TandemApproval),
  /** Its ledger task, once it is a long job. */
  taskId: Schema.optionalKey(Schema.String),
  startedAt: Schema.String,
});
export type TandemBubble = typeof TandemBubble.Type;

/** The queue serves corrections first, then approved actions, then the rest in order. */
export const TandemQueueKind = Schema.Literals(["correction", "approved", "other"]);
export type TandemQueueKind = typeof TandemQueueKind.Type;

/** The live session as every client shows it. It never carries the transcript. */
export const TandemBoard = Schema.Struct({
  revision: Schema.Int,
  path: TandemSessionPath,
  listening: TandemListeningState,
  bubbles: Schema.Array(TandemBubble),
  queue: Schema.Array(Schema.Struct({ bubbleId: Schema.String, kind: TandemQueueKind })),
  /** The bubble that holds the screen. */
  driving: Schema.NullOr(Schema.String),
});
export type TandemBoard = typeof TandemBoard.Type;

/** One line of the session log: a bubble that left the board. No transcript. */
export const TandemSessionLogEntry = Schema.Struct({
  at: Schema.String,
  bubbleId: Schema.String,
  threadId: Schema.NullOr(ThreadId),
  goal: Schema.String,
  outcome: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("popped"), why: Schema.String }),
    Schema.Struct({ kind: Schema.Literal("merged"), into: Schema.String }),
    Schema.Struct({ kind: Schema.Literal("promoted") }),
  ]),
});
export type TandemSessionLogEntry = typeof TandemSessionLogEntry.Type;

/** The bubble's `status` while it works, for the pill, which has room for about 15 characters. */
const TandemStatusLabel = Schema.optionalKey(Schema.String);

const TandemIrreversibleStep = Schema.Struct({
  action: TandemIrreversibleAction,
  what: Schema.String,
  to: Schema.String,
});

const TandemClearStep = Schema.Struct({
  ...TandemIrreversibleStep.fields,
  /** The user's own words that asked for it. Words from before Stop, or already acted on, ask for none. */
  words: Schema.optionalKey(Schema.String),
});

/** A bubble starts as soon as both are filled. */
export const TandemIntentSlip = Schema.Struct({
  action: Schema.NullOr(Schema.String),
  target: Schema.NullOr(Schema.String),
  status: TandemStatusLabel,
  /** As on `start`. */
  clear: Schema.optionalKey(TandemClearStep),
});
export type TandemIntentSlip = typeof TandemIntentSlip.Type;

/**
 * What the orchestrator can decide, on the call and on the fallback. A newer decision about the
 * same bubble replaces the older one.
 */
export const TandemAction = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("start"),
    goal: Schema.String,
    status: TandemStatusLabel,
    /** The step that can't be undone which the instruction clearly and completely asked for. */
    clear: Schema.optionalKey(TandemClearStep),
  }),
  /** Reaches the bubble at its next safe step. */
  Schema.Struct({
    kind: Schema.Literal("add"),
    bubbleId: Schema.String,
    text: Schema.String,
    status: TandemStatusLabel,
  }),
  /** Cancels what the bubble is doing and restarts it with the correction. */
  Schema.Struct({
    kind: Schema.Literal("steer"),
    bubbleId: Schema.String,
    text: Schema.String,
    status: TandemStatusLabel,
  }),
  Schema.Struct({ kind: Schema.Literal("merge"), from: Schema.String, into: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("pop"),
    bubbleId: Schema.String,
    why: Schema.optionalKey(Schema.String),
  }),
  /** Makes the bubble a normal thread the user keeps. One way. */
  Schema.Struct({ kind: Schema.Literal("promote"), bubbleId: Schema.String }),
  /** Shows or updates the approval bubble, for when it is unsure the user wants the step. */
  Schema.Struct({
    kind: Schema.Literal("approve"),
    bubbleId: Schema.String,
    ...TandemIrreversibleStep.fields,
  }),
  /** After `approve` in the same decision, a clear instruction for a bubble that already works. */
  Schema.Struct({
    kind: Schema.Literal("approved"),
    bubbleId: Schema.String,
    via: TandemApprovalVia,
    /** The words that asked for it or said yes, which also tell what was on screen at that moment. */
    words: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("reply"),
    text: Schema.String,
    /** Clears the replies and callouts of the subject before. */
    subjectChanged: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({ kind: Schema.Literal("listen"), state: TandemListeningState }),
  Schema.Struct({ kind: Schema.Literal("ignore") }),
  Schema.Struct({ kind: Schema.Literal("keep") }),
]);
export type TandemAction = typeof TandemAction.Type;
export type TandemActionKind = TandemAction["kind"];

/** The words a decision used, so a later rewrite of one of them asks for a new decision. */
export const TandemHeard = Schema.Struct({
  /** The transcript revision it read. */
  rev: Schema.Int,
  /** How many settled words it had. */
  settled: Schema.Int,
  /** It also used words that can still change, so nothing irreversible may rest on it. */
  tentative: Schema.Boolean,
  /**
   * Where in the call's audio the last word it rests on ends, for matching a yes to what was on
   * screen: in "yes, and also check Stripe", the end of the yes.
   */
  audioMs: Schema.Int,
});
export type TandemHeard = typeof TandemHeard.Type;

export const TandemDecision = Schema.Struct({
  id: Schema.String,
  heard: TandemHeard,
  actions: Schema.Array(TandemAction),
  slip: Schema.optionalKey(TandemIntentSlip),
});
export type TandemDecision = typeof TandemDecision.Type;

/** A rectangle in global points, as the `tandem_*` window and element tools report them. */
export const TandemRect = Schema.Struct({
  x: Schema.Number,
  y: Schema.Number,
  width: Schema.Number,
  height: Schema.Number,
});
export type TandemRect = typeof TandemRect.Type;

/** What a card sits beside. The helper keeps it there as the target moves. */
export const TandemAnchor = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("element"),
    elementId: Schema.String,
    windowId: Schema.Int,
    /** Where it was when anchored, for when the element can no longer be read. */
    rect: TandemRect,
  }),
  /** `rect` is the spot inside the window, when one was found by sight. */
  Schema.Struct({
    kind: Schema.Literal("window"),
    windowId: Schema.Int,
    rect: Schema.optionalKey(TandemRect),
  }),
  /** Nothing on screen matches: near the cursor, covering nothing the user is working on. */
  Schema.Struct({ kind: Schema.Literal("cursor") }),
]);
export type TandemAnchor = typeof TandemAnchor.Type;

export const TandemCardKind = Schema.Literals([
  "status",
  "answer",
  "approval",
  "notice",
  "transcript",
  "board",
]);
export type TandemCardKind = typeof TandemCardKind.Type;

/** Anything the session puts on screen. Sending an id again updates that card in place. */
export const TandemCard = Schema.Struct({
  id: Schema.String,
  kind: TandemCardKind,
  bubbleId: Schema.optionalKey(Schema.String),
  text: Schema.String,
  anchor: TandemAnchor,
  approval: Schema.optionalKey(TandemApproval),
});
export type TandemCard = typeof TandemCard.Type;

/** What became of a card's target. The session decides what the bubble does about it. */
export const TandemTargetState = Schema.Literals([
  "visible",
  "covered",
  "scrolled-away",
  "closed",
  "crashed",
]);
export type TandemTargetState = typeof TandemTargetState.Type;

/** Server to helper, on its request lane. `cancel-act` must be read while an `act` runs. */
export const TandemSessionHelperOp = Schema.Union([
  Schema.Struct({ op: Schema.Literal("card"), card: TandemCard }),
  Schema.Struct({ op: Schema.Literal("card-clear"), cardId: Schema.String }),
  Schema.Struct({ op: Schema.Literal("cancel-act"), reason: Schema.String }),
]);
export type TandemSessionHelperOp = typeof TandemSessionHelperOp.Type;

/** Helper to server. `at` is the helper's monotonic clock in ms. */
/**
 * A spoken reply with this turn is over: played out, cut off, or it could not play. Without a turn,
 * the user talked while the player had no reply, as the next can still be on its way there.
 */
export const TandemReplyOver = Schema.Struct({
  event: Schema.Literal("reply-over"),
  turn: Schema.optionalKey(Schema.Int),
  /** What cut it off: Stop, or the user talking, typing or closing the pill. */
  cut: Schema.optionalKey(Schema.Literals(["stop", "user"])),
});
export type TandemReplyOver = typeof TandemReplyOver.Type;

export const TandemSessionHelperEvent = Schema.Union([
  /** A card, or a new version of an approval, is on screen. */
  Schema.Struct({
    event: Schema.Literal("card-shown"),
    cardId: Schema.String,
    approvalVersion: Schema.optionalKey(Schema.Int),
    at: Schema.Number,
  }),
  Schema.Struct({
    event: Schema.Literal("card-target"),
    cardId: Schema.String,
    state: TandemTargetState,
    app: Schema.optionalKey(Schema.String),
    at: Schema.Number,
  }),
]);
export type TandemSessionHelperEvent = typeof TandemSessionHelperEvent.Type;
