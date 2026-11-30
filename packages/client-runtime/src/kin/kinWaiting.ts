import type { KinChatSummary, KinMessage, KinPresence } from "@t3tools/contracts";

import { kinFailedTurnNotice } from "./kinChatFeed.ts";
import { kinTurnLanded, type KinFaceTurn } from "./kinFaces.ts";

/**
 * Messages a person sets to go after the agent's reply, in a direct chat. They never leave this
 * device until they go as an ordinary message: the host can't see them, so it can't send one.
 * Only one moment sends by itself: this device saw the run they wait behind end with its reply.
 */

/** What tapping Send does while the agent works; the other is in Send's menu. */
export const KIN_WAITING_DEFAULT: KinSendChoice = "now";
export type KinSendChoice = "now" | "wait";

/** How long a run's line may be gone before its reply must have landed, as the faces wait. */
export const KIN_WAITING_LANDING_GRACE_MS = 3_000;
/** How long the next one waits for the run the sent one starts; past it, nothing came. */
export const KIN_WAITING_NEXT_RUN_MS = 30_000;
/** Rows shown before "Show N more". */
export const KIN_WAITING_ROWS = 3;

/** Why a message stopped waiting. Every reason is the person's tap from here. */
export type KinHeldReason =
  | "stopped"
  | "closed"
  | "offline"
  | "noReply"
  | "unfinished"
  | "left"
  | "earlierFailed"
  | "sendFailed";

/** One message as this device keeps it. `held` null: waiting, if `session` is this one. */
export interface KinWaitingItem {
  readonly id: string;
  readonly body: string;
  readonly createdAt: string;
  /** The app session that set it to wait; any other session reads it as held. */
  readonly session: string;
  readonly held: KinHeldReason | null;
  /** Why the ordinary send refused it, in the outbox's words. */
  readonly error: string | null;
}

/** The run a chat's waiting messages are behind. Memory only: a new session has none. */
export type KinWaitingWatch =
  | {
      readonly kind: "run";
      readonly turn: KinFaceTurn;
      /** When its line went away, on this device's clock; null while it shows. */
      readonly endedAt: number | null;
    }
  | {
      /** The first one went out; the rest wait for the run it starts. */
      readonly kind: "next";
      readonly sentAt: number;
      readonly ended: KinFaceTurn;
    };

export interface KinWaitingState {
  readonly items: ReadonlyArray<KinWaitingItem>;
  readonly watch: KinWaitingWatch | null;
  /** Wake-ups someone stopped from this device: however one ends, nothing goes by itself. */
  readonly stopped: ReadonlySet<string>;
}

export const KIN_WAITING_EMPTY: KinWaitingState = { items: [], watch: null, stopped: new Set() };

/** What a chat is for waiting: a direct chat with an agent, anything else, or not known yet. */
export type KinWaitingChat =
  | { readonly kind: "direct"; readonly agentId: string }
  | { readonly kind: "other" }
  | null;

/** A direct chat's agent, from its summary; a group, the Team room or a chat with a person is other. */
export function kinWaitingChat(summary: KinChatSummary | undefined): KinWaitingChat {
  if (summary === undefined) return null;
  if (summary.kind !== "direct") return { kind: "other" };
  const agents = summary.members.flatMap((member) =>
    member.leftAt === null && member.principal._tag === "agent" ? [member.principal.agentId] : [],
  );
  return agents.length === 1 ? { kind: "direct", agentId: agents[0]! } : { kind: "other" };
}

/** What the device sees of the chat's runs right now. */
export interface KinWaitingView {
  readonly session: string;
  /** The chat's stream is connected and caught up; otherwise its working lines may be stale. */
  readonly live: boolean;
  readonly agentId: string;
  readonly presence: ReadonlyArray<KinPresence>;
  readonly messages: ReadonlyArray<KinMessage>;
  readonly now: number;
}

const going = (line: KinPresence) => line.state !== "seen" && line.state !== "deferred";

/** The agent's run in this chat that is visibly going, if any. */
export function kinWaitingRun(
  presence: ReadonlyArray<KinPresence>,
  agentId: string,
): KinFaceTurn | null {
  const line = presence.find((one) => one.agentId === agentId && going(one));
  return line === undefined
    ? null
    : { agentId: line.agentId, wakeupId: line.wakeupId, startedAt: line.startedAt };
}

const sameTurn = (a: KinFaceTurn, b: KinFaceTurn) =>
  a.agentId === b.agentId && a.wakeupId === b.wakeupId && a.startedAt === b.startedAt;

const noticeFor = (
  messages: ReadonlyArray<KinMessage>,
  turn: KinFaceTurn,
  matches: (message: KinMessage) => boolean,
) =>
  turn.wakeupId !== null &&
  messages.some(
    (message) =>
      message.status === "posted" &&
      message.messageId.endsWith(`:${turn.wakeupId}`) &&
      matches(message),
  );

const stoppedNotice = (message: KinMessage) => message.messageId.startsWith("kin-stopped:");

/** Whether an item waits now; anything else is held. */
export const kinWaitingNow = (item: KinWaitingItem, session: string) =>
  item.held === null && item.session === session;

const holdWaiting = (
  state: KinWaitingState,
  session: string,
  reason: KinHeldReason,
): KinWaitingState => ({
  ...state,
  watch: null,
  items: state.items.map((item) =>
    kinWaitingNow(item, session) ? { ...item, held: reason } : item,
  ),
});

/**
 * Sets a message to wait behind the agent's run that is going now. Null when nothing is going:
 * then there is nothing to wait behind, and Send sends.
 */
export function kinWaitingAdd(
  state: KinWaitingState,
  view: KinWaitingView,
  message: { readonly id: string; readonly body: string; readonly createdAt: string },
): KinWaitingState | null {
  const run = view.live ? kinWaitingRun(view.presence, view.agentId) : null;
  const waiting = state.items.some((item) => kinWaitingNow(item, view.session));
  if (run === null && !(waiting && state.watch?.kind === "next")) return null;
  const item: KinWaitingItem = { ...message, session: view.session, held: null, error: null };
  const watch: KinWaitingWatch =
    waiting && state.watch !== null ? state.watch : { kind: "run", turn: run!, endedAt: null };
  return { ...state, items: [...state.items, item], watch };
}

/** Stop pressed on this device: every waiting message is held before anything else happens. */
export function kinWaitingStopped(
  state: KinWaitingState,
  session: string,
  wakeupId: string,
): KinWaitingState {
  // One added later still waits on the stopping run, and is held however that run ends.
  return {
    ...holdWaiting(state, session, "stopped"),
    stopped: new Set(state.stopped).add(wakeupId),
  };
}

/** The chat was left, or this view stopped watching it: nothing waits unwatched. */
export const kinWaitingLeft = (state: KinWaitingState, session: string): KinWaitingState =>
  holdWaiting(state, session, "left");

/**
 * One look at the chat. Returns the next state, the message to send now (already out of
 * `items`), and when to look again if nothing else changes.
 */
export function kinWaitingStep(
  state: KinWaitingState,
  view: KinWaitingView,
): {
  readonly state: KinWaitingState;
  readonly send: KinWaitingItem | null;
  readonly wakeAt: number | null;
} {
  const calm = { state, send: null, wakeAt: null };
  const waiting = state.items.filter((item) => kinWaitingNow(item, view.session));
  if (waiting.length === 0)
    return state.watch === null ? calm : { ...calm, state: { ...state, watch: null } };
  const hold = (reason: KinHeldReason) => ({
    state: holdWaiting(state, view.session, reason),
    send: null,
    wakeAt: null,
  });
  const { watch } = state;
  if (watch === null) return hold("left");
  if (!view.live) return hold("offline");
  const run = kinWaitingRun(view.presence, view.agentId);

  if (watch.kind === "next") {
    if (run !== null && !sameTurn(run, watch.ended))
      return {
        ...calm,
        state: { ...state, watch: { kind: "run", turn: run, endedAt: null } },
      };
    const until = watch.sentAt + KIN_WAITING_NEXT_RUN_MS;
    return view.now >= until ? hold("noReply") : { ...calm, wakeAt: until };
  }

  const { turn } = watch;
  if (noticeFor(view.messages, turn, stoppedNotice)) return hold("stopped");
  // A queued line has no wake-up yet; the run that starts from it takes its place.
  if (run !== null && (turn.wakeupId === null || run.wakeupId === turn.wakeupId)) {
    if (sameTurn(run, turn) && watch.endedAt === null) return calm;
    return { ...calm, state: { ...state, watch: { kind: "run", turn: run, endedAt: null } } };
  }
  // The run it waited behind is over: a new one, or none.
  if (turn.wakeupId !== null && state.stopped.has(turn.wakeupId)) return hold("stopped");
  if (kinTurnLanded(view.messages, turn)) {
    const [first, ...rest] = waiting;
    const others = state.items.filter((item) => item.id !== first!.id);
    return {
      state: {
        ...state,
        items: others,
        watch: rest.length === 0 ? null : { kind: "next", sentAt: view.now, ended: turn },
      },
      send: first!,
      wakeAt: rest.length === 0 ? null : view.now + KIN_WAITING_NEXT_RUN_MS,
    };
  }
  if (noticeFor(view.messages, turn, kinFailedTurnNotice)) return hold("unfinished");
  const endedAt = watch.endedAt ?? view.now;
  const until = endedAt + KIN_WAITING_LANDING_GRACE_MS;
  if (view.now >= until) return hold("noReply");
  return {
    state: watch.endedAt === endedAt ? state : { ...state, watch: { ...watch, endedAt } },
    send: null,
    wakeAt: until,
  };
}

/**
 * The ordinary send refused the one that went by itself: it is held with the refusal, and so is
 * every one behind it, as there is no run left to wait on.
 */
export function kinWaitingSendFailed(
  state: KinWaitingState,
  session: string,
  failed: KinWaitingItem,
  error: string,
): KinWaitingState {
  const held = holdWaiting(state, session, "earlierFailed");
  // Back where it stood: ahead of the ones that waited behind it.
  const at = state.items.findIndex((item) => kinWaitingNow(item, session));
  const items = [...held.items];
  items.splice(at < 0 ? items.length : at, 0, { ...failed, held: "sendFailed", error });
  return { ...held, items };
}

/** Rows as a person sees them: the first line, and why it isn't waiting. */
export interface KinWaitingRow {
  readonly id: string;
  readonly line: string;
  readonly waiting: boolean;
  /** "Waiting", or why it is held. */
  readonly status: string;
  /** The ordinary send's refusal, said in full. */
  readonly error: string | null;
}

const firstLine = (body: string) => body.trim().split("\n", 1)[0]!.trim();

export function kinWaitingRows(
  items: ReadonlyArray<KinWaitingItem>,
  session: string,
): ReadonlyArray<KinWaitingRow> {
  return items.map((item) => {
    const waiting = kinWaitingNow(item, session);
    return {
      id: item.id,
      line: firstLine(item.body),
      waiting,
      status: waiting ? KIN_WAITING_COPY.waiting : KIN_WAITING_COPY.held[item.held ?? "closed"],
      error: item.error,
    };
  });
}

/** The pill's count: "2 waiting" while any waits, "2 held" once none does. */
export function kinWaitingCount(rows: ReadonlyArray<KinWaitingRow>): string | null {
  if (rows.length === 0) return null;
  const waiting = rows.filter((row) => row.waiting).length;
  return waiting > 0
    ? KIN_WAITING_COPY.countWaiting(waiting)
    : KIN_WAITING_COPY.countHeld(rows.length);
}

export const KIN_WAITING_COPY = {
  sendNow: "Send now",
  sendNowDetail: "The agent reads it while it works",
  wait: "Send after the reply",
  waitDetail: "Stays on this device until the agent replies",
  /** Web's Send tooltip while the agent works. */
  sendTooltip: (modifier: string, shortcut: string | null) =>
    shortcut === null
      ? `Click to send now, ${modifier}-click to send after the reply`
      : `Click to send now, ${modifier}-click or ${shortcut} to send after the reply`,
  choose: "Choose when to send",
  waiting: "Waiting",
  held: {
    stopped: "Stopped",
    closed: "App was closed",
    offline: "Connection lost",
    noReply: "No reply came",
    unfinished: "Reply didn't finish",
    left: "You left the chat",
    earlierFailed: "Earlier one didn't send",
    sendFailed: "Not sent",
  } satisfies Record<KinHeldReason, string>,
  countWaiting: (count: number) => `${count} waiting`,
  countHeld: (count: number) => `${count} held`,
  listLabel: "Messages to send after the reply",
  sendAll: "Send all",
  edit: "Edit",
  remove: "Remove",
  onlyText: "Only text can wait. Send it now, or remove the attachment.",
  more: (count: number) => `Show ${count} more`,
  fewer: "Show fewer",
} as const;
