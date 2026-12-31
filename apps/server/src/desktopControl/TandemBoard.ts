import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  TandemAction,
  TandemApprovalVia,
  TandemIrreversibleAction,
  TandemBoard,
  TandemBubble,
  TandemDecision,
  TandemIntentSlip,
  TandemListeningState,
  TandemQueueKind,
  TandemSessionLogEntry,
  TandemSessionPath,
} from "@t3tools/contracts/tandemSession";

import * as Records from "./TandemApprovalRecords.ts";
import { correctionText } from "./TandemRules.ts";
import type * as TandemTranscript from "./TandemTranscript.ts";

/** Words for a bubble that its thread has not been sent yet. */
interface Pending {
  readonly decisionId: string;
  readonly kind: "add" | "steer";
  readonly text: string;
  /** It tells of an approval. */
  readonly approved?: true;
}

/** What the session knows about a bubble that clients do not need. */
interface BubbleWork {
  /** It has run a step, so ending it is worth a line in the session log. */
  readonly stepped: boolean;
  /** Sent once its thread exists. */
  readonly pending: ReadonlyArray<Pending>;
  /** Decisions whose additions its thread has already been sent. */
  readonly delivered: ReadonlyArray<string>;
  readonly approvals: ReadonlyArray<Records.ApprovalRecord>;
  /** Promoted before its thread existed. */
  readonly promote?: boolean;
}

export interface SessionState {
  readonly board: TandemBoard;
  readonly work: ReadonlyMap<string, BubbleWork>;
  /** Bubbles whose work went to another one. */
  readonly merged: ReadonlySet<string>;
  readonly nextBubble: number;
  readonly nextApproval: number;
  /** The steps that were taken, whichever bubble took them. */
  readonly done: ReadonlyArray<Records.Taken>;
  /** The steps the user said no to. */
  readonly noes: ReadonlyArray<Records.No>;
  /** The request being said now, and the bubble it started. */
  readonly slip: { readonly slip: TandemIntentSlip; readonly bubbleId: string | null } | null;
  /** The answers that approved a step which waited: they approve nothing else. */
  readonly answers: ReadonlyArray<{
    readonly via: TandemApprovalVia;
    readonly decisionId: string;
    /** Where its words begin and end, and what tells them from others. */
    readonly from: number;
    readonly words: number;
    readonly by: ReadonlyArray<string>;
    /** Nobody could say what it meant for this step, so for that one it can be given again. */
    readonly freeFor?: string;
  }>;
}

/** What the session has to do in the world after the board changed. */
export type SessionEffect =
  | {
      readonly kind: "launch";
      readonly bubbleId: string;
      readonly goal: string;
      /** What it may do that can't be undone, in words for it. */
      readonly approved?: string;
    }
  | {
      readonly kind: "send";
      readonly threadId: ThreadId;
      readonly text: string;
      /** Cancels the running turn first. */
      readonly restart: boolean;
      /** The bubble's new goal, where this replaces it. */
      readonly goal?: string;
      /** It tells of an approval, so the bubble's next turns come sooner. */
      readonly approved?: true;
    }
  /** Interrupts and archives the bubble's thread. */
  | { readonly kind: "end"; readonly bubbleId: string; readonly threadId: ThreadId }
  | { readonly kind: "promote"; readonly threadId: ThreadId }
  | { readonly kind: "log"; readonly entry: TandemSessionLogEntry }
  | { readonly kind: "reply"; readonly text: string; readonly subjectChanged: boolean }
  | { readonly kind: "listen"; readonly state: TandemListeningState };

export interface Applied {
  readonly state: SessionState;
  readonly effects: ReadonlyArray<SessionEffect>;
}

export interface ApplyContext {
  readonly now: string;
  /** Earlier decisions that read words which have changed since. */
  readonly rewritten: ReadonlySet<string>;
  /** An instruction rests on words up to here, which can still change; left out, they can't. */
  readonly unsettled?: number;
  /** An instruction's sentence, where it goes on after what the decision could rely on. */
  readonly goesOn?: (
    ground: TandemTranscript.Ground,
  ) => { readonly ends: number; readonly read: number } | undefined;
  /** Some of that was rewritten since, so an instruction in it was none. */
  readonly stale?: boolean;
  /**
   * What an approval rests on, given the words it quotes and when its step was done. Without it the
   * approval can only be from before Stop or for what was already done.
   */
  readonly ground: (
    quote: string | undefined,
    uses: ReadonlyArray<Records.Use>,
  ) => TandemTranscript.Ground | undefined;
  /** What more is known of a yes, which counts once the sentence it is in has ended. */
  readonly yes?: (ground: TandemTranscript.Ground) => Omit<Records.Grounds, "said">;
  /** From the call, whose approval of a step that already waited is asked about. */
  readonly confirms?: boolean;
  /** The steps that waited for an answer before this decision. */
  readonly waiting?: ReadonlySet<string>;
  /** When a step of each kind was last known to wait, in any bubble. */
  readonly waitedAt?: ReadonlyMap<TandemIrreversibleAction, number>;
  /** It decided on all words up to here, so a yes still waiting counts only if it is given again. */
  readonly readTo?: number | undefined;
  /** A bubble dropped with its question is a no to what they said up to here. */
  readonly saidBefore?: number | undefined;
  /** When the oldest word was said that a quote can be of. */
  readonly heardFrom?: number | undefined;
  /** The calls that were refused and that nobody was asked about yet. */
  readonly refused?: ReadonlyArray<Records.Tried & { readonly bubbleId: string }>;
}

/** What an instruction rests on. One that `answers` a step which waited is a yes to it. */
const instructed = (
  { unsettled, goesOn, stale, confirms, yes }: ApplyContext,
  ground: TandemTranscript.Ground,
  answers: boolean,
): Records.Grounds => {
  const open = goesOn?.(ground);
  return {
    ...ground,
    unsettled: unsettled ?? open?.read,
    read: open?.read,
    ends: open?.ends,
    stale,
    confirms,
    asYes: answers ? yes?.(ground) : undefined,
  };
};

const NO_APPROVALS: ReadonlyArray<Records.ApprovalRecord> = [];
const NO_WORK: BubbleWork = {
  stepped: false,
  pending: [],
  delivered: [],
  approvals: NO_APPROVALS,
};

export const emptyState = (path: TandemSessionPath): SessionState => ({
  board: { revision: 0, path, listening: "listening", bubbles: [], queue: [], driving: null },
  work: new Map(),
  merged: new Set(),
  nextBubble: 1,
  nextApproval: 1,
  done: [],
  noes: [],
  slip: null,
  answers: [],
});

const bubbleOf = (state: SessionState, id: string) =>
  state.board.bubbles.find((bubble) => bubble.id === id);

export const bubbleOfThread = (state: SessionState, threadId: string) =>
  state.board.bubbles.find((bubble) => bubble.threadId === threadId);

/** A promoted bubble is a normal thread the board only points at, so the session never ends it. */
export const isOwned = (bubble: TandemBubble) => bubble.state !== "promoted";

/** The bubble waits for the user's yes. */
export const asksUser = ({ approval }: TandemBubble) =>
  approval !== undefined && approval.approved === undefined;

const withBoard = (state: SessionState, change: Partial<TandemBoard>): SessionState => ({
  ...state,
  board: { ...state.board, ...change, revision: state.board.revision + 1 },
});

export const withListening = (state: SessionState, listening: TandemListeningState): SessionState =>
  state.board.listening === listening ? state : withBoard(state, { listening });

const withBubble = (
  state: SessionState,
  id: string,
  change: Partial<TandemBubble>,
  work: Partial<BubbleWork> = {},
): SessionState => ({
  ...withBoard(state, {
    bubbles: state.board.bubbles.map((bubble) =>
      bubble.id === id ? { ...bubble, ...change } : bubble,
    ),
  }),
  work: new Map(state.work).set(id, { ...(state.work.get(id) ?? NO_WORK), ...work }),
});

const withoutBubble = (state: SessionState, id: string): SessionState => {
  const work = new Map(state.work);
  work.delete(id);
  return {
    ...withBoard(state, {
      bubbles: state.board.bubbles.filter((bubble) => bubble.id !== id),
      queue: state.board.queue.filter((entry) => entry.bubbleId !== id),
      driving: state.board.driving === id ? null : state.board.driving,
    }),
    work,
  };
};

const withApprovals = (
  state: SessionState,
  id: string,
  approvals: ReadonlyArray<Records.ApprovalRecord>,
): SessionState => {
  if (approvals === (state.work.get(id) ?? NO_WORK).approvals) return state;
  const shown = Records.onBoard(approvals);
  const next = withBubble(state, id, {}, { approvals });
  return {
    ...next,
    board: {
      ...next.board,
      bubbles: next.board.bubbles.map((bubble) => {
        if (bubble.id !== id) return bubble;
        const { approval: _, ...rest } = bubble;
        return shown === undefined ? rest : { ...rest, approval: shown };
      }),
    },
  };
};

export const promoteOnceLaunched = (state: SessionState, bubbleId: string): SessionState =>
  bubbleOf(state, bubbleId) === undefined
    ? state
    : withBubble(state, bubbleId, {}, { promote: true });

const start = (state: SessionState, goal: string, label: string | undefined, now: string) => {
  const id = `b${state.nextBubble}`;
  const bubble: TandemBubble = {
    id,
    goal,
    status: label?.trim() || "Working",
    state: "preparing",
    threadId: null,
    findings: [],
    startedAt: now,
  };
  return {
    id,
    state: {
      ...withBoard(state, { bubbles: [...state.board.bubbles, bubble] }),
      work: new Map(state.work).set(id, NO_WORK),
      nextBubble: state.nextBubble + 1,
    },
    effects: [{ kind: "launch", bubbleId: id, goal }] as ReadonlyArray<SessionEffect>,
  };
};

const end = (
  state: SessionState,
  bubble: TandemBubble,
  outcome: TandemSessionLogEntry["outcome"],
  now: string,
): Applied => {
  const quiet =
    outcome.kind === "popped" &&
    bubble.state !== "landed" &&
    state.work.get(bubble.id)?.stepped !== true;
  return {
    state: withoutBubble(state, bubble.id),
    effects: [
      ...(bubble.threadId === null || !isOwned(bubble)
        ? []
        : [{ kind: "end" as const, bubbleId: bubble.id, threadId: bubble.threadId }]),
      ...(quiet
        ? []
        : [
            {
              kind: "log" as const,
              entry: {
                at: now,
                bubbleId: bubble.id,
                threadId: bubble.threadId,
                goal: bubble.goal,
                outcome,
              },
            },
          ]),
    ],
  };
};

/** Sends to the bubble's thread now, or once it has one. */
const deliver = (
  before: SessionState,
  bubble: TandemBubble,
  message: Pending,
  replaces: ReadonlySet<string>,
  label?: string,
): Applied => {
  const steer = message.kind === "steer";
  // What was approved was part of the work this replaces.
  const state = steer ? withApprovals(before, bubble.id, NO_APPROVALS) : before;
  const work = state.work.get(bubble.id) ?? NO_WORK;
  // An addition leaves the work what it was; a correction, or going back to finished work, does not.
  const unnamed = steer || bubble.state === "landed" ? "Working" : bubble.status;
  const active: Partial<TandemBubble> = isOwned(bubble)
    ? { state: "preparing", status: label?.trim() || unnamed }
    : {};
  if (bubble.threadId === null) {
    const kept = work.pending.filter(
      (earlier) =>
        !replaces.has(earlier.decisionId) &&
        !(steer && (earlier.kind === "steer" || earlier.approved === true)),
    );
    return {
      state: withBubble(state, bubble.id, active, { pending: [...kept, message] }),
      effects: [],
    };
  }
  const corrects = !steer && work.delivered.some((id) => replaces.has(id));
  return {
    state: withBubble(state, bubble.id, active, {
      delivered: [...work.delivered.filter((id) => !replaces.has(id)), message.decisionId],
    }),
    effects: [
      {
        kind: "send",
        threadId: bubble.threadId,
        text: steer
          ? correctionText(message.text, bubble.findings)
          : corrects
            ? `[This corrects the last addition] ${message.text}`
            : message.text,
        restart: steer,
        ...(message.approved === true ? { approved: true as const } : {}),
        ...(steer && isOwned(bubble) ? { goal: message.text } : {}),
      },
    ],
  };
};

const merge = (
  state: SessionState,
  from: TandemBubble,
  into: TandemBubble,
  decisionId: string,
  now: string,
): Applied => {
  const { pending } = state.work.get(from.id) ?? NO_WORK;
  // What was used was for the work it finished; the rest goes along.
  const { approvals } =
    (from.state === "landed" ? withoutUsed(state, from.id) : state).work.get(from.id) ?? NO_WORK;
  const text = [
    `[You now also carry the work of another bubble] ${from.goal}`,
    ...(from.findings.length === 0 ? [] : [`[It found]\n${from.findings.join("\n")}`]),
    ...pending.flatMap(({ approved, text }) => (approved === true ? [] : text)),
    ...Records.approvedTexts(approvals),
  ].join("\n\n");
  const kept = into.state === "landed" ? withoutUsed(state, into.id) : state;
  const { approvals: own } = kept.work.get(into.id) ?? NO_WORK;
  const found = withBubble(kept, into.id, {
    findings: [...into.findings, ...from.findings.filter((one) => !into.findings.includes(one))],
  });
  const shared = withApprovals(
    found,
    into.id,
    approvals.length === 0
      ? own
      : [
          ...own,
          ...Records.unasked(approvals).map((record) => ({
            ...record,
            approval: { ...record.approval, bubbleId: into.id },
          })),
        ],
  );
  const ended = end(shared, from, { kind: "merged", into: into.id }, now);
  const told = deliver(
    { ...ended.state, merged: new Set(state.merged).add(from.id) },
    bubbleOf(ended.state, into.id) ?? into,
    { decisionId, kind: "add", text },
    new Set(),
  );
  return {
    state:
      told.state.slip?.bubbleId === from.id
        ? { ...told.state, slip: { ...told.state.slip, bubbleId: into.id } }
        : told.state,
    effects: [...ended.effects, ...told.effects],
  };
};

const withoutUsed = (state: SessionState, bubbleId: string) => {
  const { approvals } = state.work.get(bubbleId) ?? NO_WORK;
  const open = approvals.filter(({ approval }) => approval.approved === undefined);
  return open.length === approvals.length ? state : withApprovals(state, bubbleId, open);
};

const withNoes = (state: SessionState, noes: SessionState["noes"]): SessionState =>
  noes.length === 0 ? state : { ...state, noes: [...state.noes, ...noes].slice(-50) };

/** The user said no to a step they were asked about. One that is approved already stays. */
export const declined = (state: SessionState, approvalId: string, at: number): SessionState => {
  for (const [bubbleId, { approvals }] of state.work) {
    const left = approvals.filter(
      ({ approval, held }) =>
        approval.id !== approvalId ||
        approval.approved !== undefined ||
        (held !== undefined && !Records.isAnswer(held)),
    );
    if (left.length !== approvals.length) {
      const gone = approvals.filter((one) => !left.includes(one));
      return withNoes(withApprovals(state, bubbleId, left), Records.noTo(gone, at));
    }
  }
  return state;
};

const using = (
  state: SessionState,
  bubbleId: string,
  use: (now: Records.Used) => Records.Used | undefined,
): SessionState => {
  const next = use({ records: (state.work.get(bubbleId) ?? NO_WORK).approvals, done: state.done });
  return next ? { ...withApprovals(state, bubbleId, next.records), done: next.done } : state;
};

/** The bubble took the steps it was approved for: those of one kind, or whatever is left. */
export const did = (
  state: SessionState,
  id: string,
  at: number,
  action?: TandemIrreversibleAction,
) => using(state, id, (now) => Records.take(now, id, at, action));

/** This call went out, so a question that is still open about it would do it twice. */
export const wentOut = (state: SessionState, id: string, call: string): SessionState => {
  const { approvals } = state.work.get(id) ?? NO_WORK;
  const left = approvals.filter((one) => !Records.isAsked(one) || one.tried?.call !== call);
  return left.length === approvals.length ? state : withApprovals(state, id, left);
};

/** The last step of this kind that the bubble took failed. */
export const undone = (state: SessionState, id: string, action: TandemIrreversibleAction) =>
  using(state, id, (now) => Records.untake(now, id, action));

const askFor = (
  state: SessionState,
  bubbleId: string,
  step: Records.Step,
  beside?: Records.Beside,
): SessionState => ({
  ...withApprovals(
    state,
    bubbleId,
    Records.ask(
      state.work.get(bubbleId)?.approvals ?? NO_APPROVALS,
      bubbleId,
      step,
      `a${state.nextApproval}`,
      beside,
    ),
  ),
  nextApproval: state.nextApproval + 1,
});

/** The question or the approval that a refused call has by now. It is that call's from here on. */
export const claimed = (
  state: SessionState,
  bubbleId: string,
  tried: Records.Tried,
  /** The model read of it, and of no other of its kind that this bubble tried. */
  isOnly: boolean,
): SessionState | undefined => {
  const { approvals } = state.work.get(bubbleId) ?? NO_WORK;
  const standing = approvals.filter((one) =>
    Records.isPending(one)
      ? Records.isAsked(one)
      : Records.standing([one], tried.step.action, -Infinity, (step) =>
          Records.usesOf(state, step, bubbleId),
        ) === "approved",
  );
  // The model may describe a message in its own words, and one with one can only be the same.
  const free = standing.filter(
    (one) => one.tried === undefined && one.approval.action === tried.step.action,
  );
  const own =
    standing.find((one) => Records.isAbout(one, tried)) ??
    (isOnly && free.length === 1 ? free[0] : undefined);
  if (own === undefined) return undefined;
  if (own.tried !== undefined) return state;
  return withApprovals(
    state,
    bubbleId,
    approvals.map((one) =>
      one === own ? { ...one, tried: { call: tried.call, texts: [] } } : one,
    ),
  );
};

/** Asks about a call that was refused. */
export const askTried = (
  state: SessionState,
  bubbleId: string,
  tried: Records.Tried,
): SessionState => ({
  ...withApprovals(
    state,
    bubbleId,
    Records.askTried(
      state.work.get(bubbleId)?.approvals ?? NO_APPROVALS,
      bubbleId,
      tried,
      `a${state.nextApproval}`,
    ),
  ),
  nextApproval: state.nextApproval + 1,
});

const approve = (
  state: SessionState,
  bubbleId: string,
  via: TandemApprovalVia,
  grounds: Records.Grounds,
  step?: Records.Step,
) => {
  const { records, told } = Records.approve(
    state.work.get(bubbleId)?.approvals ?? NO_APPROVALS,
    via,
    grounds,
    step,
  );
  return { state: withApprovals(state, bubbleId, records), told };
};

/** An approval reaches the bubble as a message, which also starts a finished one again. */
const tellApproved = (
  state: SessionState,
  bubbleId: string,
  told: string | undefined,
  decisionId: string,
): Applied => {
  const bubble = bubbleOf(state, bubbleId);
  if (bubble === undefined || told === undefined) return { state, effects: [] };
  return deliver(state, bubble, { decisionId, kind: "add", text: told, approved: true }, new Set());
};

/** Whether it has this approval already. Once it did the step, new words approve it once more. */
const has = (
  state: SessionState,
  bubbleId: string,
  step: Records.Step,
  ground: TandemTranscript.Ground | undefined,
  exactly: boolean,
) => {
  const approvals = state.work.get(bubbleId)?.approvals ?? NO_APPROVALS;
  const last = Records.lastApproved(approvals, step.action, exactly ? step : undefined);
  const isUnused = last && Records.isUnspent(last, Records.usesOf(state, last.approval, bubbleId));
  if (!isUnused) return false;
  return last.done == null || ground === undefined || ground.said <= last.done;
};

/** What an approval rests on, and whether that is only what they said before their no to the step. */
const groundFor = (
  state: SessionState,
  step: Records.Step,
  words: string | undefined,
  context: ApplyContext,
) => {
  const uses = Records.usesOf(state, step);
  // Once everything from before it is forgotten, a no that only asks has nothing left to ask about.
  const noes = Records.noesTo(state.noes, step).filter(
    ({ at, asks }) => !asks || at >= (context.heardFrom ?? 0),
  );
  const sure = noes.filter(({ asks }) => !asks);
  const before = context.ground(words, uses);
  const since = sure.length === 0 ? before : context.ground(words, [...uses, ...sure]);
  // Without a quote they may have asked for it anew, which is theirs to confirm.
  const saidNo = since === undefined && before?.from !== undefined;
  const ground =
    since === undefined || noes.length === sure.length
      ? since
      : context.ground(words, [...uses, ...noes]);
  return { ground, saidNo };
};

const refusedOf = ({ refused = [] }: ApplyContext, bubbleId: string) =>
  refused.filter((one) => one.bubbleId === bubbleId);

/** A clear instruction approves its own step. The same one is read in several answers. */
const askedClearly = (
  applied: Applied,
  bubbleId: string,
  step: TandemIntentSlip["clear"],
  decisionId: string,
  context: ApplyContext,
): Applied => {
  if (step === undefined) return applied;
  const { ground, saidNo } = groundFor(applied.state, step, step.words, context);
  if (saidNo) return applied;
  if (has(applied.state, bubbleId, step, ground, false)) return applied;
  const heard = withApprovals(
    applied.state,
    bubbleId,
    Records.withoutReplaced(applied.state.work.get(bubbleId)?.approvals ?? NO_APPROVALS, step),
  );
  const isAnswered = (heard.work.get(bubbleId)?.approvals ?? NO_APPROVALS).some(
    ({ approval, held }) => approval.action === step.action && Records.isAnswer(held),
  );
  if (isAnswered) return applied;
  const asked = askFor(heard, bubbleId, step, {
    others: [],
    adds: false,
    refused: refusedOf(context, bubbleId),
    given: true,
  });
  if (ground === undefined) return { state: asked, effects: applied.effects };
  const { state, told } = instruct(asked, bubbleId, step, ground, decisionId, context);
  if (told === undefined) return { state, effects: applied.effects };
  const starts = (effect: SessionEffect) =>
    effect.kind === "launch" && effect.bubbleId === bubbleId ? effect : undefined;
  if (applied.effects.some(starts)) {
    return {
      state,
      effects: applied.effects.map((effect) => {
        const launch = starts(effect);
        return launch === undefined ? effect : { ...launch, approved: told };
      }),
    };
  }
  const sent = tellApproved(state, bubbleId, told, decisionId);
  return { state: sent.state, effects: [...applied.effects, ...sent.effects] };
};

const NONE_WAITING: ReadonlySet<string> = new Set();

/**
 * Whether an earlier decision used these words as an answer. A spoken yes uses up everything said
 * before its end; besides that, only the utterance an answer was in counts.
 */
const isUsed = (
  { answers }: SessionState,
  via: TandemApprovalVia,
  ground: TandemTranscript.Ground,
  decisionId: string,
  approvalId: string | undefined,
) =>
  answers.some(
    (one) =>
      one.decisionId !== decisionId &&
      (approvalId === undefined || one.freeFor !== approvalId) &&
      ground.words <= one.words &&
      ((via === "spoken-yes" && one.via === "spoken-yes") ||
        // The last of them is the quote's text.
        one.by.slice(0, -1).some((source) => ground.by?.slice(0, -1).includes(source))),
  );

/** Whether an earlier decision used some of these very words as an answer, to whichever step. */
const isQuoteUsed = (
  { answers }: SessionState,
  { from = Infinity, words }: TandemTranscript.Ground,
  decisionId: string,
  approvalId: string | undefined,
) =>
  answers.some(
    (one) =>
      one.decisionId !== decisionId &&
      (approvalId === undefined || one.freeFor !== approvalId) &&
      Math.max(from, one.from) < Math.min(words, one.words),
  );

const withAnswer = (
  before: SessionState,
  now: SessionState,
  via: TandemApprovalVia,
  { words, from = words, by = [] }: TandemTranscript.Ground,
  decisionId: string,
): SessionState =>
  now === before
    ? before
    : { ...now, answers: [...now.answers, { via, decisionId, from, words, by }] };

/** An instruction for a step, which is an answer when such a step waited already. */
const instruct = (
  state: SessionState,
  bubbleId: string,
  step: Records.Step,
  ground: TandemTranscript.Ground,
  decisionId: string,
  context: ApplyContext,
) => {
  const approvals = state.work.get(bubbleId)?.approvals ?? NO_APPROVALS;
  // The call can also replace a waiting step by one of a new bubble, in one decision or in two.
  const anyBubble = context.confirms === true;
  const answers =
    Records.answersOne(approvals, bubbleId, step, context.waiting ?? NONE_WAITING, anyBubble) ||
    (anyBubble && (context.waitedAt?.get(step.action) ?? -Infinity) >= ground.said);
  const id = Records.pendingFor(approvals, step)?.approval.id;
  // "Yes, and text Kim the notes" still asks for Kim's, but its "yes" alone doesn't.
  const used =
    isQuoteUsed(state, ground, decisionId, id) ||
    (answers && isUsed(state, "instruction", ground, decisionId, id));
  if (used) return { state, told: undefined };
  const grounds = instructed(context, ground, answers);
  const given = approve(state, bubbleId, "instruction", grounds, step);
  return answers
    ? {
        ...given,
        state: withAnswer(state, given.state, "instruction", ground, decisionId),
      }
    : given;
};

const applyAction = (
  state: SessionState,
  action: TandemAction,
  decisionId: string,
  context: ApplyContext,
  turn: Records.Turn,
  /** The questions that were on the board before this answer. */
  shown: ReadonlySet<string>,
): Applied => {
  const unchanged: Applied = { state, effects: [] };
  switch (action.kind) {
    case "start": {
      const goal = action.goal.trim();
      if (goal === "") return unchanged;
      const started = start(state, goal, action.status, context.now);
      return askedClearly(started, started.id, action.clear, decisionId, context);
    }
    case "add":
    case "steer": {
      const bubble = bubbleOf(state, action.bubbleId);
      if (bubble === undefined) return unchanged;
      const goal = action.kind === "steer" && isOwned(bubble) ? action.text : bubble.goal;
      // What was approved was for the work it finished.
      const kept = bubble.state === "landed" ? withoutUsed(state, bubble.id) : state;
      return deliver(
        withBubble(kept, bubble.id, { goal }),
        { ...bubble, goal },
        { decisionId, kind: action.kind, text: action.text },
        context.rewritten,
        action.status,
      );
    }
    case "merge": {
      const from = bubbleOf(state, action.from);
      const into = bubbleOf(state, action.into);
      return from === undefined || into === undefined || from.id === into.id
        ? unchanged
        : merge(state, from, into, decisionId, context.now);
    }
    case "pop": {
      const bubble = bubbleOf(state, action.bubbleId);
      return bubble === undefined
        ? unchanged
        : end(
            state,
            bubble,
            {
              kind: "popped",
              why:
                action.why ??
                (bubble.state === "landed"
                  ? "Finished, and the subject moved on."
                  : "The user's words changed."),
            },
            context.now,
          );
    }
    case "promote": {
      const bubble = bubbleOf(state, action.bubbleId);
      if (bubble === undefined || !isOwned(bubble)) return unchanged;
      return bubble.threadId === null
        ? { state: promoteOnceLaunched(state, bubble.id), effects: [] }
        : { state, effects: [{ kind: "promote", threadId: bubble.threadId }] };
    }
    case "reply":
      return {
        state,
        effects: [
          { kind: "reply", text: action.text, subjectChanged: action.subjectChanged === true },
        ],
      };
    case "listen":
      // Off stays off until the user presses something; words from before can still be decided on.
      if (state.board.listening === "off" || state.board.listening === action.state) {
        return unchanged;
      }
      return {
        state: withListening(state, action.state),
        effects: [{ kind: "listen", state: action.state }],
      };
    case "approve": {
      const bubble = bubbleOf(state, action.bubbleId);
      if (bubble === undefined) return unchanged;
      const { instruction } = turn;
      const { ground, saidNo } =
        instruction === undefined
          ? { ground: undefined, saidNo: false }
          : groundFor(state, action, instruction.words, context);
      if (saidNo) return unchanged;
      return bubble.state !== "landed" && has(state, bubble.id, action, ground, true)
        ? unchanged
        : {
            state: withoutUnused(
              state,
              askFor(state, bubble.id, action, {
                ...(turn.beside ?? { others: [], adds: false }),
                refused: refusedOf(context, bubble.id),
                given: ground !== undefined,
              }),
            ),
            effects: [],
          };
    }
    case "approved": {
      const bubble = bubbleOf(state, action.bubbleId);
      if (bubble === undefined) return unchanged;
      const approvals = state.work.get(bubble.id)?.approvals ?? NO_APPROVALS;
      if (action.via === "instruction") {
        const step = turn.step ?? approvals.findLast(Records.isPending)?.approval;
        const ground = step && groundFor(state, step, action.words, context).ground;
        // No words for it that are new enough, so the question stays.
        if (step === undefined || ground === undefined) return unchanged;
        const given = instruct(state, bubble.id, step, ground, decisionId, context);
        return tellApproved(given.state, bubble.id, given.told, decisionId);
      }
      const open = Records.asking(approvals);
      // The next question only comes up once this one is answered.
      if (open === undefined || !shown.has(open.approval.id)) return unchanged;
      const ground = context.ground(action.words, Records.usesOf(state, open.approval));
      if (ground === undefined) return unchanged;
      if (isUsed(state, action.via, ground, decisionId, open.approval.id)) return unchanged;
      const yes = context.yes?.(ground);
      if (yes?.isEarly?.(open.approval.id) === true) return unchanged;
      const given = approve(state, bubble.id, action.via, {
        ...ground,
        ...yes,
        confirms: context.confirms,
      });
      return tellApproved(
        withAnswer(state, given.state, action.via, ground, decisionId),
        bubble.id,
        given.told,
        decisionId,
      );
    }
    case "ignore":
    case "keep":
      return unchanged;
  }
};

const same = (a: string | null, b: string | null) =>
  (a ?? "").trim().toLowerCase() === (b ?? "").trim().toLowerCase();

/** The slip starts, updates or ends the bubble of the request being said, with no other action. */
const applySlip = (
  state: SessionState,
  slip: TandemIntentSlip,
  decisionId: string,
  context: ApplyContext,
): Applied => {
  const before = state.slip;
  if (
    before !== null &&
    same(before.slip.action, slip.action) &&
    same(before.slip.target, slip.target)
  ) {
    const unchanged: Applied = { state, effects: [] };
    return before.bubbleId === null || bubbleOf(state, before.bubbleId) === undefined
      ? unchanged
      : askedClearly(unchanged, before.bubbleId, slip.clear, decisionId, context);
  }
  const action = slip.action?.trim() ?? "";
  const target = slip.target?.trim() ?? "";
  const said = (now: string, then: string | null) => now !== "" && same(now, then);
  // With neither part left, this is another request, and the bubble of the last one carries on.
  const current =
    before !== null &&
    before.bubbleId !== null &&
    (said(action, before.slip.action) || said(target, before.slip.target))
      ? bubbleOf(state, before.bubbleId)
      : undefined;
  // Nothing left of the request: it was finished, and its bubble carries on.
  if (action === "" && target === "") return { state: { ...state, slip: null }, effects: [] };
  if (action === "" || target === "") {
    const popped =
      current === undefined
        ? { state, effects: [] }
        : end(
            state,
            current,
            { kind: "popped", why: "The request changed as it was said." },
            context.now,
          );
    return { ...popped, state: { ...popped.state, slip: { slip, bubbleId: null } } };
  }
  const goal = `${action} ${target}`;
  if (current !== undefined && state.work.get(current.id)?.stepped === true) {
    const renamed = withBubble(state, current.id, { goal });
    const steered = deliver(
      renamed,
      { ...current, goal },
      { decisionId, kind: "steer", text: goal },
      context.rewritten,
      slip.status,
    );
    return askedClearly(
      { ...steered, state: { ...steered.state, slip: { slip, bubbleId: current.id } } },
      current.id,
      slip.clear,
      decisionId,
      context,
    );
  }
  const cleared: Applied =
    current === undefined
      ? { state, effects: [] }
      : end(state, current, { kind: "popped", why: "Replaced as it was said." }, context.now);
  const started = start(cleared.state, goal, slip.status, context.now);
  return askedClearly(
    {
      state: { ...started.state, slip: { slip, bubbleId: started.id } },
      effects: [...cleared.effects, ...started.effects],
    },
    started.id,
    slip.clear,
    decisionId,
    context,
  );
};

/** The questions that went with a bubble got a no. Beside other work it can be a correction or a move. */
const withDropped = (
  before: SessionState,
  now: SessionState,
  { actions }: TandemDecision,
  popped: ReadonlySet<string>,
  { saidBefore }: ApplyContext,
): SessionState => {
  if (saidBefore === undefined) return now;
  const isWork = ({ kind }: TandemAction) =>
    kind === "start" || kind === "add" || kind === "steer" || kind === "merge";
  const instead =
    actions.some(isWork) || now.nextBubble !== before.nextBubble
      ? [...now.work].flatMap(([id, { approvals }]) => {
          const old = new Set(before.work.get(id)?.approvals.map(({ approval }) => approval.id));
          return approvals.filter(({ approval }) => !old.has(approval.id));
        })
      : undefined;
  const gone = [...popped].filter((id) => bubbleOf(now, id) === undefined);
  return withNoes(
    now,
    gone.flatMap((id) =>
      Records.noTo(before.work.get(id)?.approvals ?? NO_APPROVALS, saidBefore, instead),
    ),
  );
};

/** Applies one decision to the board. Pure: the caller carries out the effects, in order. */
export const applyDecision = (
  state: SessionState,
  decision: TandemDecision,
  given: ApplyContext,
): Applied => {
  const context: ApplyContext = {
    ...given,
    waiting: new Set(
      [...state.work.values()].flatMap(({ approvals }) => Records.waiting(approvals)),
    ),
  };
  let next = context.readTo === undefined ? state : yesTakenBack(state, context.readTo);
  const effects: Array<SessionEffect> = [];
  let started: string | undefined;
  // A yes comes last, so a change in the same breath is one more version and not another question.
  const isYes = ({ kind }: TandemAction) => kind === "approved";
  const of = (...kinds: ReadonlyArray<TandemAction["kind"]>) =>
    new Set(
      decision.actions.flatMap((action) =>
        "bubbleId" in action && kinds.includes(action.kind) ? [action.bubbleId] : [],
      ),
    );
  const popped = of("pop");
  const steps = of("approve", "approved");
  // Closing a bubble and approving its step contradict each other, so the step is the user's to confirm.
  const counts = (action: TandemAction) =>
    !(action.kind === "pop" && steps.has(action.bubbleId)) &&
    !(action.kind === "approved" && popped.has(action.bubbleId));
  const actions = [
    ...decision.actions.filter((action) => !isYes(action)),
    ...decision.actions.filter(isYes),
  ].filter(counts);
  const shown = new Set(
    state.board.bubbles.flatMap((bubble) =>
      bubble.approval !== undefined && asksUser(bubble) ? [bubble.approval.id] : [],
    ),
  );
  const turnOf = Records.turnsIn(decision.actions.filter(counts));
  for (const action of actions) {
    const newest = `b${next.nextBubble}`;
    const applied = applyAction(next, action, decision.id, context, turnOf(action), shown);
    if (applied.state.nextBubble !== next.nextBubble) started = newest;
    next = applied.state;
    effects.push(...applied.effects);
  }
  const dropped = withDropped(state, next, decision, popped, context);
  if (decision.slip === undefined) return { state: dropped, effects };
  // Any other action already says what the new words ask for, so the slip starts nothing.
  if (decision.actions.some(({ kind }) => kind !== "keep" && kind !== "pop")) {
    return {
      state:
        started === undefined
          ? dropped
          : { ...dropped, slip: { slip: decision.slip, bubbleId: started } },
      effects,
    };
  }
  const slipped = applySlip(next, decision.slip, decision.id, context);
  return {
    state: withDropped(state, slipped.state, decision, popped, context),
    effects: [...effects, ...slipped.effects],
  };
};

/** The bubble's thread exists, so what waited for it goes out. */
export const launched = (state: SessionState, bubbleId: string, threadId: ThreadId): Applied => {
  const bubble = bubbleOf(state, bubbleId);
  // Popped while it started.
  if (bubble === undefined) return { state, effects: [{ kind: "end", bubbleId, threadId }] };
  // Stopped while it started.
  if (bubble.state === "landed") {
    return { state: withBubble(state, bubbleId, { threadId }, { pending: [] }), effects: [] };
  }
  const { pending, promote } = state.work.get(bubbleId) ?? NO_WORK;
  let applied: Applied = {
    state: withBubble(state, bubbleId, { threadId }, { pending: [] }),
    effects: promote === true ? [{ kind: "promote", threadId }] : [],
  };
  for (const message of pending) {
    const told = deliver(applied.state, { ...bubble, threadId }, message, new Set(), bubble.status);
    applied = { state: told.state, effects: [...applied.effects, ...told.effects] };
  }
  return applied;
};

export const launchFailed = (state: SessionState, bubbleId: string): SessionState =>
  bubbleOf(state, bubbleId) === undefined
    ? state
    : withBubble(state, bubbleId, { state: "landed", status: "Failed" });

export const stepped = (state: SessionState, bubbleId: string): SessionState =>
  state.work.get(bubbleId)?.stepped === true
    ? state
    : withBubble(state, bubbleId, {}, { stepped: true });

export const reported = (state: SessionState, bubbleId: string, finding: string): SessionState => {
  const bubble = bubbleOf(state, bubbleId);
  return bubble === undefined
    ? state
    : withBubble(
        state,
        bubbleId,
        {
          findings: bubble.findings.includes(finding)
            ? bubble.findings
            : [...bubble.findings, finding],
        },
        { stepped: true },
      );
};

export const landed = (
  state: SessionState,
  bubbleId: string,
  status: "Done" | "Stopped" | "Failed",
): SessionState => {
  const bubble = bubbleOf(state, bubbleId);
  return bubble === undefined || !isOwned(bubble)
    ? state
    : withBubble(state, bubbleId, { state: "landed", status });
};

/** The bubble's thread became a normal one, by whichever way; the board keeps a link to it. */
export const promoted = (state: SessionState, bubble: TandemBubble, now: string): Applied => ({
  state: withBubble(state, bubble.id, { state: "promoted", status: "Now a thread" }),
  effects: [
    {
      kind: "log",
      entry: {
        at: now,
        bubbleId: bubble.id,
        threadId: bubble.threadId,
        goal: bubble.goal,
        outcome: { kind: "promoted" },
      },
    },
  ],
});

/**
 * A run began on a finished bubble. Unless the session asked for it (`own`), it is more work from
 * another agent or a typed message, which what was approved was not for.
 */
export const resumed = (state: SessionState, bubble: TandemBubble, own: boolean): SessionState =>
  bubble.state === "landed"
    ? withBubble(own ? state : withoutUsed(state, bubble.id), bubble.id, {
        state: "preparing",
        status: "Working",
      })
    : state;

/** The kinds of steps that wait for the user's answer. */
export const waitingKinds = (state: SessionState): ReadonlyArray<TandemIrreversibleAction> =>
  [...state.work.values()].flatMap(({ approvals }) =>
    Records.waitingOn(approvals).map(({ approval }) => approval.action),
  );

const heldBy = (state: SessionState) =>
  [...state.work].filter(([, { approvals }]) => approvals.some(({ held }) => held !== undefined));

/** The question each bubble shows, without those behind it. */
export const openQuestions = (state: SessionState): ReadonlyArray<string> =>
  [...state.work.values()].flatMap(({ approvals }) => Records.asking(approvals)?.approval.id ?? []);

/** Whether an approval waits for the words it rests on. */
export const hasHeld = (state: SessionState) => heldBy(state).length > 0;

/** The requests whose sentence has ended by now, and that the model gave with only a part of it. */
export const partlyRead = (
  state: SessionState,
  endOf: Records.Hearing["endOf"],
): ReadonlyArray<{ readonly bubbleId: string; readonly id: string; readonly end: number }> =>
  heldBy(state).flatMap(([bubbleId, { approvals }]) =>
    approvals.flatMap(({ held, approval: { id } }) => {
      const end = held?.ends === undefined ? "open" : endOf(held.ends - 1);
      return typeof end === "number" && end > held!.read ? [{ bubbleId, id, end }] : [];
    }),
  );

/** Whether a yes waits for the end of the sentence it is in. */
export const hasHeldYes = (state: SessionState) => heldYesEnds(state).length > 0;

/** The words from here on changed, so an approval still waiting for one of them was none. */
export const rewritten = (state: SessionState, from: number): SessionState => {
  const left = [...state.work].reduce((next, [bubbleId, { approvals }]) => {
    const now = Records.rewritten(approvals, from);
    return now === approvals ? next : withApprovals(next, bubbleId, now);
  }, state);
  if (left === state) return state;
  const now = withoutUnused(state, left);
  return {
    ...now,
    answers: now.answers.map((one) => ({ ...one, words: Math.min(one.words, from) })),
  };
};

/** The words that a yes, which waits for the end of its sentence, ends with. */
export const heldYesEnds = (state: SessionState): ReadonlyArray<number> =>
  heldBy(state).flatMap(([, { approvals }]) =>
    approvals.flatMap((one) =>
      one.held !== undefined && Records.isOpen(one) ? [one.held.words] : [],
    ),
  );

/** The first word of a yes that is being asked about. */
export const askedYesFrom = (state: SessionState): number | undefined => {
  const from = heldBy(state).flatMap(([, { approvals }]) =>
    approvals.flatMap(({ held }) => (held?.asked === undefined ? [] : [held.words - 1])),
  );
  return from.length === 0 ? undefined : Math.min(...from);
};

/** The words of an answer that turned out to be none are not used up, and those of others still are. */
const withoutUnused = (before: SessionState, now: SessionState): SessionState => {
  const isHeld = (state: SessionState, { via, words }: SessionState["answers"][number]) =>
    heldBy(state).some(([, { approvals }]) =>
      approvals.some(({ held }) => held?.via === via && held.words === words),
    );
  const answers = now.answers.filter((one) => !isHeld(before, one) || isHeld(now, one));
  return answers.length === now.answers.length ? now : { ...now, answers };
};

/** Nobody could say what an answer meant, so its words are free again for the step it was for. */
const withFree = (before: SessionState, now: SessionState): SessionState => {
  const heldFor = (state: SessionState, { via, words }: SessionState["answers"][number]) =>
    heldBy(state)
      .flatMap(([, { approvals }]) => approvals)
      .find(({ held }) => held?.via === via && held.words === words)?.approval.id;
  if (now === before) return now;
  const answers = now.answers.map((one) => {
    const freeFor = heldFor(before, one);
    return freeFor === undefined || heldFor(now, one) !== undefined ? one : { ...one, freeFor };
  });
  return { ...now, answers };
};

/** A yes that waits for the end of its sentence is none until the model, which read on, repeats it. */
function yesTakenBack(state: SessionState, readTo: number): SessionState {
  let left = state;
  for (const [bubbleId, { approvals }] of heldBy(state)) {
    const now = Records.takeYesBack(approvals, readTo);
    if (now !== approvals) left = withApprovals(left, bubbleId, now);
  }
  return withoutUnused(state, left);
}

export interface Question extends Records.Question {
  readonly bubbleId: string;
}

/** The words moved on, so approvals that waited for them count now, or are asked about. */
export const settle = (
  state: SessionState,
  words: Records.Hearing,
): Applied & { readonly questions: ReadonlyArray<Question> } => {
  let applied: Applied = { state, effects: [] };
  const questions: Array<Question> = [];
  for (const [bubbleId, { approvals }] of heldBy(state)) {
    const { records, told, questions: open } = Records.settle(approvals, words);
    questions.push(...open.map((one) => ({ ...one, bubbleId })));
    const next = tellApproved(
      withApprovals(applied.state, bubbleId, records),
      bubbleId,
      told,
      "settled",
    );
    applied = { state: next.state, effects: [...applied.effects, ...next.effects] };
  }
  return { ...applied, questions };
};

/** They said more while it was asked about. */
export const reopened = (
  state: SessionState,
  { bubbleId, held }: Question,
  read: number,
): SessionState =>
  withApprovals(
    state,
    bubbleId,
    Records.reopened(state.work.get(bubbleId)?.approvals ?? NO_APPROVALS, held, read),
  );

/** Whether the user meant the step. Nothing changes if the words or the step did meanwhile. */
export const answered = (
  state: SessionState,
  { bubbleId, held }: Question,
  meant: boolean | undefined,
  said: string,
): Applied => {
  const { approvals } = state.work.get(bubbleId) ?? NO_WORK;
  const given = Records.answered(approvals, held, meant, said);
  if (given === undefined) return { state, effects: [] };
  const next = withApprovals(state, bubbleId, given.records);
  // Nobody said what it was, so their words can still approve this step, and no other.
  const freed = meant === undefined ? withFree(state, next) : next;
  return tellApproved(freed, bubbleId, given.told, "answered");
};

/** Nobody could read how the user went on, so what they were still asking for is theirs to confirm. */
export const unreadable = (state: SessionState): SessionState =>
  withFree(
    state,
    heldBy(state).reduce(
      (next, [bubbleId, { approvals }]) =>
        withApprovals(next, bubbleId, Records.unreadable(approvals)),
      state,
    ),
  );

/** No approval, question or waiting word of any bubble is left. Those `unsure` may still work. */
export const stopped = (
  state: SessionState,
  unsure: ReadonlySet<ThreadId | null>,
): SessionState => ({
  ...state.board.bubbles.reduce((next, { id, state: now, threadId }) => {
    const bare = withApprovals(next, id, NO_APPROVALS);
    return now === "landed" || now === "promoted" || unsure.has(threadId)
      ? bare
      : withBubble(landed(bare, id, "Stopped"), id, {}, { pending: [] });
  }, state),
  slip: null,
});

/** Whether a bubble may take a step of this kind that can't be undone. */
export const mayDo = (
  state: SessionState,
  bubbleId: string,
  action: TandemIrreversibleAction,
  stoppedAt = -Infinity,
) =>
  Records.standing(state.work.get(bubbleId)?.approvals ?? NO_APPROVALS, action, stoppedAt, (step) =>
    Records.usesOf(state, step, bubbleId),
  );

/** Words for this call are still being heard, or an instruction for any of its kind. */
export const isHeard = (state: SessionState, bubbleId: string, tried: Records.Tried) =>
  (state.work.get(bubbleId)?.approvals ?? NO_APPROVALS).some(
    (one) =>
      one.held !== undefined &&
      one.approval.action === tried.step.action &&
      (!Records.isAnswer(one.held) || Records.isAbout(one, tried)),
  );

/** The bubble waits for an answer from the user. */
export const needsUser = (state: SessionState, bubble: TandemBubble): SessionState =>
  withBubble(state, bubble.id, { status: "Needs you" });

/** Who holds the shared screen and who waits for it, by thread. */
export const withScreen = (
  state: SessionState,
  screen: {
    readonly driving: ThreadId | null;
    readonly waiting: ReadonlyArray<{
      readonly threadId: ThreadId;
      readonly kind: TandemQueueKind;
    }>;
  },
): SessionState => {
  const idOf = (threadId: ThreadId | null) =>
    threadId === null ? undefined : bubbleOfThread(state, threadId)?.id;
  const driving = idOf(screen.driving) ?? null;
  const queue = screen.waiting.flatMap(({ threadId, kind }) => {
    const bubbleId = idOf(threadId);
    return bubbleId === undefined ? [] : [{ bubbleId, kind }];
  });
  if (state.board.driving === driving && queue.length === 0 && state.board.queue.length === 0) {
    return state;
  }
  const bubbles = state.board.bubbles.map((bubble): TandemBubble => {
    if (!isOwned(bubble) || bubble.state === "landed") return bubble;
    const next =
      bubble.id === driving
        ? "driving"
        : queue.some(({ bubbleId }) => bubbleId === bubble.id)
          ? "waiting"
          : "preparing";
    return bubble.state === next ? bubble : { ...bubble, state: next };
  });
  return withBoard(state, { driving, queue, bubbles });
};

export const withPath = (state: SessionState, path: TandemSessionPath): SessionState =>
  state.board.path === path ? state : withBoard(state, { path });

/** News about a ledger task, shown as the normal thread it is. */
export const taskNews = (
  state: SessionState,
  task: { readonly id: string; readonly title: string; readonly threadId: ThreadId },
  news: { readonly status: string; readonly finding: string },
  now: string,
): SessionState => {
  const known = state.board.bubbles.find(
    (bubble) =>
      bubble.taskId === task.id ||
      // A promoted bubble linked to a task is already on the board.
      (bubble.taskId === undefined && bubble.threadId === task.threadId),
  );
  if (known !== undefined) {
    return withBubble(state, known.id, {
      taskId: task.id,
      status: news.status,
      findings: [...known.findings, news.finding],
    });
  }
  const id = `b${state.nextBubble}`;
  return {
    ...withBoard(state, {
      bubbles: [
        ...state.board.bubbles,
        {
          id,
          goal: task.title,
          status: news.status,
          state: "promoted",
          threadId: task.threadId,
          findings: [news.finding],
          taskId: task.id,
          startedAt: now,
        },
      ],
    }),
    work: new Map(state.work).set(id, { ...NO_WORK, stepped: true }),
    nextBubble: state.nextBubble + 1,
  };
};
