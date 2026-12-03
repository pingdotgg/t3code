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
/** Away from the front this long or more, everything waiting on the phone is held on return. */
export const KIN_WAITING_AWAY_MS = 30_000;
/** Rows shown before "Show N more". */
export const KIN_WAITING_ROWS = 3;

/** Why a message stopped waiting. Every reason is the person's tap from here. */
export type KinHeldReason =
  | "stopped"
  | "closed"
  | "offline"
  | "noReply"
  | "unfinished"
  | "offscreen"
  | "away"
  | "earlierFailed"
  | "sendFailed"
  /** This device couldn't save a change to it; it stays here, in sight. */
  | "notSaved"
  /** A window took it to send and closed before saying it went. */
  | "sendUnknown";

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
  /**
   * Another open window set it to wait and will send it: this one shows it and touches nothing.
   * Never stored; read from which windows are open.
   */
  readonly elsewhere?: true;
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
      /** The first one went out (or the run was stopped); the rest wait for the next run. */
      readonly kind: "next";
      /** Since when nothing of `ended` shows: the next run has this long to start. */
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

/** A run as one source shows it; the Chats list knows its wake-up but not when it began. */
interface KinWaitingRunLine {
  readonly agentId: string;
  readonly wakeupId: string | null;
  readonly startedAt: string | null;
}

/**
 * What the device sees of the chat's runs right now: from the open chat (`chat`), or from the
 * Chats list row the client already holds for a chat that isn't open (`list`).
 */
export interface KinWaitingView {
  readonly source: "chat" | "list";
  readonly session: string;
  /** The stream this comes from is connected and caught up; otherwise it may be stale. */
  readonly live: boolean;
  readonly agentId: string;
  readonly runs: ReadonlyArray<KinWaitingRunLine>;
  /** The row says an agent works here but names no wake-up for this one: it can't be told. */
  readonly unnamed: boolean;
  /** The chat's feed; off screen, every newest message its row has shown since the run began. */
  readonly messages: ReadonlyArray<KinMessage>;
  /** Off screen, the newest message's time: a run first seen there began no earlier. */
  readonly since: string | null;
  readonly now: number;
}

const going = (line: KinPresence) => line.state !== "seen" && line.state !== "deferred";

/** The open chat's view, from its working lines and feed. */
export function kinWaitingChatView(input: {
  readonly session: string;
  readonly live: boolean;
  readonly agentId: string;
  readonly presence: ReadonlyArray<KinPresence>;
  readonly messages: ReadonlyArray<KinMessage>;
  readonly now: number;
}): KinWaitingView {
  return {
    source: "chat",
    session: input.session,
    live: input.live,
    agentId: input.agentId,
    runs: input.presence
      .filter(going)
      .map(({ agentId, wakeupId, startedAt }) => ({ agentId, wakeupId, startedAt })),
    unnamed: false,
    messages: input.messages,
    since: null,
    now: input.now,
  };
}

/** A chat that isn't open, from its Chats list row and the newest messages the row has shown. */
export function kinWaitingListView(input: {
  readonly session: string;
  readonly live: boolean;
  readonly agentId: string;
  readonly summary: Pick<KinChatSummary, "working" | "activeWakeups" | "lastMessage">;
  readonly seen: ReadonlyArray<KinMessage>;
  readonly now: number;
}): KinWaitingView {
  const runs = (input.summary.activeWakeups ?? []).map(({ agentId, wakeupId }) => ({
    agentId,
    wakeupId,
    startedAt: null,
  }));
  return {
    source: "list",
    session: input.session,
    live: input.live,
    agentId: input.agentId,
    runs,
    unnamed: input.summary.working === true && !runs.some((run) => run.agentId === input.agentId),
    messages: input.seen,
    since: input.summary.lastMessage?.createdAt ?? null,
    now: input.now,
  };
}

/** The agent's runs that visibly go; the Chats list can name more than one. */
function runsOf(view: KinWaitingView): ReadonlyArray<KinFaceTurn> {
  // A run first seen on the list began after the newest message the row showed then.
  return view.runs
    .filter((one) => one.agentId === view.agentId)
    .map((line) => ({
      agentId: line.agentId,
      wakeupId: line.wakeupId,
      startedAt: line.startedAt ?? view.since ?? "",
    }));
}

/** Whether the agent's run is going: the waiting choice is offered only then. */
export const kinWaitingRunGoing = (view: KinWaitingView) => view.live && runsOf(view).length > 0;

const sameTurn = (a: KinFaceTurn, b: KinFaceTurn) =>
  a.agentId === b.agentId && a.wakeupId === b.wakeupId && a.startedAt === b.startedAt;

/** The same run, by its wake-up; a queued line (no wake-up yet) by when it began. */
const sameRun = (a: KinFaceTurn, b: KinFaceTurn) =>
  a.wakeupId === null || b.wakeupId === null
    ? a.startedAt === b.startedAt
    : a.wakeupId === b.wakeupId;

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

/** Stopped, here or by anyone: its line may show a while longer, but no reply is coming. */
const stoppedRun = (state: KinWaitingState, view: KinWaitingView, run: KinFaceTurn) =>
  run.wakeupId !== null &&
  (state.stopped.has(run.wakeupId) || noticeFor(view.messages, run, stoppedNotice));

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
  const runs = view.live ? runsOf(view) : [];
  // A run already going that nobody stopped is the one it waits behind.
  const run = runs.find((one) => !stoppedRun(state, view, one)) ?? runs[0] ?? null;
  const waiting = state.items.some((item) => kinWaitingNow(item, view.session));
  if (run === null && !(waiting && state.watch?.kind === "next")) return null;
  const item: KinWaitingItem = { ...message, session: view.session, held: null, error: null };
  const watch: KinWaitingWatch =
    waiting && state.watch !== null
      ? state.watch
      : // Behind a stopped run, the reply it waits for is the next run's.
        stoppedRun(state, view, run!)
        ? { kind: "next", sentAt: view.now, ended: run! }
        : { kind: "run", turn: run!, endedAt: null };
  return { ...state, items: [...state.items, item], watch };
}

/** Stop pressed on this device: every waiting message is held before anything else happens. */
export function kinWaitingStopped(
  state: KinWaitingState,
  session: string,
  wakeupId: string,
): KinWaitingState {
  // One added later waits for the run after this one (see `kinWaitingAdd`).
  return {
    ...holdWaiting(state, session, "stopped"),
    stopped: new Set(state.stopped).add(wakeupId),
  };
}

/** The phone was away 30 s or more: everything waiting here is held, for a tap. */
export const kinWaitingAway = (state: KinWaitingState, session: string): KinWaitingState =>
  state.items.some((item) => kinWaitingNow(item, session))
    ? holdWaiting(state, session, "away")
    : state;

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
  // Waiting with nothing watched: this session lost track of it.
  if (watch === null) return hold("away");
  if (!view.live) return hold("offline");
  const runs = runsOf(view);
  const unknown = view.source === "chat" ? "noReply" : "offscreen";

  if (watch.kind === "next") {
    // The run before still shows (a stopped one can linger): the wait for the next hasn't begun.
    if (runs.some((one) => sameRun(one, watch.ended)))
      return {
        ...calm,
        state: { ...state, watch: { ...watch, sentAt: view.now } },
        wakeAt: view.now + KIN_WAITING_NEXT_RUN_MS,
      };
    const fresh = runs.find((one) => !stoppedRun(state, view, one));
    if (fresh !== undefined)
      return {
        ...calm,
        state: { ...state, watch: { kind: "run", turn: fresh, endedAt: null } },
      };
    const until = watch.sentAt + KIN_WAITING_NEXT_RUN_MS;
    return view.now >= until ? hold(unknown) : { ...calm, wakeAt: until };
  }

  const { turn } = watch;
  if (noticeFor(view.messages, turn, stoppedNotice)) return hold("stopped");
  // A queued line has no wake-up yet; the run that starts from it takes its place.
  const run =
    turn.wakeupId === null
      ? (runs[0] ?? null)
      : (runs.find((one) => one.wakeupId === turn.wakeupId) ?? null);
  if (run !== null) {
    // Off screen a run has no start of its own: the one known from the chat stays.
    const next = view.source === "list" && turn.wakeupId !== null ? turn : run;
    if (sameTurn(next, turn) && watch.endedAt === null) return calm;
    return { ...calm, state: { ...state, watch: { kind: "run", turn: next, endedAt: null } } };
  }
  // The list says something works here but not which run: it can't be told off screen.
  if (view.unnamed) return hold("offscreen");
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
  if (view.now >= until) return hold(unknown);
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
  /** Its first line, for names such as "Send now: …". */
  readonly line: string;
  /** All of it: a row shows two lines, and the whole on a press. */
  readonly body: string;
  readonly waiting: boolean;
  /** Waiting in another open window: no Send now, Edit or Remove here. */
  readonly elsewhere: boolean;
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
    const elsewhere = item.elsewhere === true;
    const waiting = elsewhere || kinWaitingNow(item, session);
    return {
      id: item.id,
      line: firstLine(item.body),
      body: item.body.trim(),
      waiting,
      elsewhere,
      status: elsewhere
        ? KIN_WAITING_COPY.elsewhere
        : waiting
          ? KIN_WAITING_COPY.waiting
          : KIN_WAITING_COPY.held[item.held ?? "closed"],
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

/** Why a message can't wait, or null: only text waits, as uploads and doc links are the host's. */
export const kinWaitingRefusal = (files: number, docLink: boolean) =>
  files > 0 || docLink ? KIN_WAITING_COPY.onlyText : null;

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
  elsewhere: "Waiting in another window",
  held: {
    stopped: "Stopped",
    closed: "App was closed",
    offline: "Connection lost",
    noReply: "No reply came",
    unfinished: "Reply didn't finish",
    offscreen: "Open the chat to send",
    away: "Ended while away",
    earlierFailed: "Earlier one didn't send",
    sendFailed: "Not sent",
    notSaved: "Couldn't save",
    sendUnknown: "May have sent",
  } satisfies Record<KinHeldReason, string>,
  countWaiting: (count: number) => `${count} waiting`,
  countHeld: (count: number) => `${count} held`,
  listLabel: "Messages to send after the reply",
  sendAll: "Send all",
  edit: "Edit",
  remove: "Remove",
  onlyText: "Only text can wait. Send it now, or remove the attachment.",
  notKept: "Not set to wait: this device couldn't save it. It's still here to send now.",
  more: (count: number) => `Show ${count} more`,
  fewer: "Show fewer",
} as const;
