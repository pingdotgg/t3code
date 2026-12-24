import { graphemePrefixByCodePoints } from "@t3tools/shared/graphemes";
import type { ScreenReaderAnnouncements } from "@t3tools/contracts/settings";
import { searchToolLabelParts } from "@t3tools/shared/toolActivity";
import { type M, mSource, msg } from "gt-i18n";

import { workEntryFileAction, type WorkLogPresentationEntry } from "../work-log/presentation.ts";
import type { ThreadActivityStatus } from "./threadActivityAnnouncement.ts";

export interface TurnMessage {
  readonly id: string;
  /** Markdown. */
  readonly text: string;
  /** The agent stopped writing it and went on working. A turn's closing reply never is. */
  readonly finished: boolean;
  /** It arrived after the entry the caller last saw, unlike history loaded above it. */
  readonly fresh: boolean;
}

export interface TurnDetail {
  /** The step the agent is on, or null when its newest output is not a step. */
  readonly activity: string | null;
  /** The agent's messages in the latest turn, oldest first. */
  readonly messages: ReadonlyArray<TurnMessage>;
  /** The thread's newest entry. */
  readonly tailId: string | null;
}

export const NO_TURN_DETAIL: TurnDetail = { activity: null, messages: [], tailId: null };

const ACTIVITY_MAX_LENGTH = 120;
// Parsing is synchronous, and nobody listens to a longer message through a live region.
const MESSAGE_MAX_LENGTH = 2_000;

/** `text` cut to `maxLength` code points, or null when it fits. */
function cutText(text: string, maxLength: number): string | null {
  const kept = graphemePrefixByCodePoints(text, maxLength);
  return kept.length < text.length ? kept : null;
}

// The app builds these labels as a whole "Searched ..." sentence: a web search from its search
// parts, a file search without a provider title from its parts or as "Searched files".
function appLabelledSearch(work: WorkLogPresentationEntry): boolean {
  const data = work.toolData;
  const record =
    data !== null && typeof data === "object" && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : undefined;
  if (work.itemType === "file_search") {
    return typeof record?.title !== "string" || record.title.trim() === "";
  }
  const { query, glob, target } = searchToolLabelParts(record);
  return Boolean(query || glob || target);
}

// On screen these labels are a path or a query beside an icon.
function withVerb(work: WorkLogPresentationEntry, label: string, m: M) {
  if (work.itemType === "file_change" && !workEntryFileAction(work))
    return m(msg`Editing ${{ label }}`);
  if (work.itemType !== "file_search" && work.itemType !== "web_search") return label;
  if (appLabelledSearch(work)) return label;
  // Labels that did not come from the search parts are provider text, which stays English.
  if (/^search(?:ed|ing)?\s/i.test(label)) return label;
  return work.itemType === "web_search"
    ? m(msg`Searching the web for ${{ label }}`)
    : m(msg`Searching for ${{ label }}`);
}

/** A running step's label with the verb its icon stands for, at a length worth hearing. */
export function spokenStepLabel(work: WorkLogPresentationEntry, label: string, m: M): string {
  const spoken = withVerb(work, label, m);
  const cut = cutText(spoken, ACTIVITY_MAX_LENGTH);
  return cut === null ? spoken : `${cut.trimEnd()}…`;
}

/** One entry of the thread as the spoken turn sees it; clients read their own rows into it. */
export type SpokenEntry = {
  readonly id: string;
  /** The run and attempt it belongs to, which an entry after it shows the agent kept working in. */
  readonly runId: string | null;
  readonly attemptId: string | null;
} & (
  | {
      /** `start` begins the turn; `aside` sits beside its steps, like a notice or a steer. */
      readonly kind: "start" | "aside";
    }
  /** A reply, plan or rendered page. */
  | { readonly kind: "output" }
  | {
      readonly kind: "message";
      readonly messageId: string;
      readonly text: string;
      readonly streaming: boolean;
      readonly attemptSuperseded: boolean;
      /** Whether the reply was complete before a steer replaced its attempt. */
      readonly completedBeforeSuperseded: () => boolean;
    }
  | {
      readonly kind: "step";
      /** Null for one that ended, and undefined for a request, which is spoken as a status. */
      readonly label: () => string | null | undefined;
    }
  /** Compacting is a step while it runs, though not one the agent took. */
  | { readonly kind: "compaction"; readonly label: string | null }
);

/** What a screen reader can be told about the latest turn beyond its status. */
export function spokenTurnDetail<Entry>(
  entries: ReadonlyArray<Entry>,
  read: (entry: Entry) => SpokenEntry,
  knownTailId: string | null,
): TurnDetail {
  const messages: TurnMessage[] = [];
  // Runs and attempts the agent kept working in after the entry being looked at.
  const continuedRunIds = new Set<string | null>();
  const continuedAttemptIds = new Set<string>();
  const markContinued = (entry: SpokenEntry) => {
    continuedRunIds.add(entry.runId);
    if (entry.attemptId !== null) continuedAttemptIds.add(entry.attemptId);
  };
  let activity: string | null | undefined;
  let fresh = true;
  let index = entries.length - 1;
  for (; index >= 0; index -= 1) {
    const entry = read(entries[index]!);
    if (entry.kind === "start") break;
    if (entry.id === knownTailId) fresh = false;
    if (entry.kind === "aside") continue;
    if (entry.kind === "compaction") {
      activity ??= entry.label;
      continue;
    }
    if (entry.kind === "step") {
      markContinued(entry);
      // Once a request is answered, the step it was for goes on.
      if (activity === undefined) activity = entry.label();
      continue;
    }
    // A reply, plan or rendered page is newer than any step before it.
    activity ??= null;
    if (entry.kind === "message") {
      messages.push({
        id: entry.messageId,
        text: entry.text,
        finished:
          !entry.streaming &&
          continuedRunIds.has(entry.runId) &&
          (!entry.attemptSuperseded ||
            (entry.attemptId !== null && continuedAttemptIds.has(entry.attemptId)) ||
            entry.completedBeforeSuperseded()),
        fresh,
      });
    }
    markContinued(entry);
  }
  // Nothing is known to be new when the entry last seen is gone, or there was none.
  let tailKnown = !fresh;
  if (knownTailId !== null) {
    for (; !tailKnown && index >= 0; index -= 1)
      tailKnown = read(entries[index]!).id === knownTailId;
  }
  return {
    activity: activity ?? null,
    messages: (tailKnown
      ? messages
      : messages.map((message) => ({ ...message, fresh: false }))
    ).reverse(),
    tailId: entries.length === 0 ? null : read(entries.at(-1)!).id,
  };
}

export interface TurnDetailSnapshot extends TurnDetail {
  readonly level: ScreenReaderAnnouncements;
  readonly status: ThreadActivityStatus;
}

export interface TurnDetailMemory {
  readonly activity: string | null;
  /** Each message seen in the turn, and whether it was already finished then. */
  readonly messages: ReadonlyMap<string, boolean>;
  readonly tailId: string | null;
}

/** The heading every agent message has in the timeline. */
const MESSAGE_AUTHOR = "T3 Code";

/**
 * Decides which of the turn's messages and steps a screen reader hears next.
 * The first snapshot of a thread is a silent baseline, like its status.
 */
export function nextTurnDetailAnnouncement(
  previous: TurnDetailMemory | null,
  next: TurnDetailSnapshot,
  /** The text a message's Markdown shows. */
  plainText: (markdown: string) => string,
  m: M = mSource,
): {
  readonly memory: TurnDetailMemory;
  readonly messages: ReadonlyArray<string>;
  readonly activity: string | null;
} {
  const memory: TurnDetailMemory = {
    // A step is spoken again after a pause for an approval or a question.
    activity: next.status === "working" ? next.activity : null,
    messages: new Map(next.messages.map((message) => [message.id, message.finished])),
    tailId: next.tailId,
  };
  // A turn that already ended is history, however late its entries arrive.
  if (previous === null || next.level === "status" || next.status === "idle") {
    return { memory, messages: [], activity: null };
  }
  return {
    memory,
    messages: next.messages
      .filter(
        (message) =>
          message.finished &&
          previous.messages.get(message.id) !== true &&
          (message.fresh || previous.messages.has(message.id)),
      )
      .map((message) => {
        const cut = cutText(message.text, MESSAGE_MAX_LENGTH);
        return cut === null
          ? plainText(message.text)
          : m(msg`${{ text: plainText(cut) }} More in the thread.`);
      })
      .filter((text) => text !== "")
      .map((text) => `${MESSAGE_AUTHOR}: ${text}`),
    activity:
      next.level === "everything" && memory.activity !== previous.activity ? memory.activity : null,
  };
}

// Long enough for a screen reader to finish a short label before the next one.
const ACTIVITY_GAP_MS = 2_000;
// Announcements queue, so steps spoken while a message is still being read would all be heard
// late. They wait this long.
const MESSAGE_HOLD_MS_PER_CHARACTER = 50;
const MESSAGE_HOLD_MAX_MS = 15_000;

/** How long steps wait after `text`; a status passes nothing and holds them briefly. */
export function spokenHoldMs(text = ""): number {
  return Math.min(
    MESSAGE_HOLD_MAX_MS,
    Math.max(ACTIVITY_GAP_MS, text.length * MESSAGE_HOLD_MS_PER_CHARACTER),
  );
}

export function asOneAnnouncement(texts: ReadonlyArray<string>): string {
  return texts
    .map((text, index) => (index === texts.length - 1 || /[.!?:…]$/.test(text) ? text : `${text}.`))
    .join(" ");
}

/**
 * Speaks an open thread's messages and steps through a platform screen reader that queues what it
 * is given. The thread's status is announced on its own.
 */
export function createTurnDetailSpeaker(speak: (text: string) => void) {
  let state: {
    readonly threadKey: string;
    readonly level: ScreenReaderAnnouncements;
    readonly memory: TurnDetailMemory;
  } | null = null;
  let quietUntil = 0;
  let waiting: { readonly label: string; readonly timer: ReturnType<typeof setTimeout> } | null =
    null;
  const takeWaiting = () => {
    const label = waiting?.label ?? null;
    if (waiting !== null) clearTimeout(waiting.timer);
    waiting = null;
    return label;
  };
  // oxlint-disable-next-line effecttsgo/global-date -- times speech outside Effect
  const now = () => Date.now();
  const say = (text: string) => {
    speak(text);
    // After what is still being read: announcements queue.
    quietUntil = Math.max(quietUntil, now()) + spokenHoldMs(text);
  };
  return {
    /** Forgets the thread, so showing it again starts from a silent baseline. */
    reset: () => {
      takeWaiting();
      state = null;
      quietUntil = 0;
    },
    /** Holds a waiting step back until the next update, for while the thread's detail is behind. */
    pause: () => {
      if (takeWaiting() !== null && state !== null) {
        state = { ...state, memory: { ...state.memory, activity: null } };
      }
    },
    update: (input: {
      readonly threadKey: string;
      readonly level: ScreenReaderAnnouncements;
      readonly status: ThreadActivityStatus;
      readonly detail: (knownTailId: string | null) => TurnDetail;
      readonly plainText: (markdown: string) => string;
      readonly m: M;
    }) => {
      const { threadKey, level, status, m } = input;
      const waitingLabel = takeWaiting();
      // A new level starts from what the turn already holds, so raising it replays nothing.
      const previous =
        state?.threadKey === threadKey && state.level === level ? state.memory : null;
      const next = nextTurnDetailAnnouncement(
        previous,
        { ...input.detail(previous?.tailId ?? null), level, status },
        input.plainText,
        m,
      );
      state = { threadKey, level, memory: next.memory };
      if (next.messages.length > 0) say(asOneAnnouncement(next.messages));
      const label =
        level !== "everything" || next.memory.activity === null
          ? null
          : (next.activity ?? waitingLabel);
      if (label === null) return;
      const wait = quietUntil - now();
      if (wait <= 0) {
        say(label);
        return;
      }
      // oxlint-disable-next-line effecttsgo/global-timers -- times speech outside Effect
      const timer = setTimeout(() => {
        waiting = null;
        say(label);
      }, wait);
      waiting = { label, timer };
    },
  };
}
