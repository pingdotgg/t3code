import { msg } from "gt-react";
import { m } from "../i18n/messages";
import {
  type ForkBotAskItem,
  type ForkBotItem,
  forkBotItemDueMs,
  isForkBotAskItem,
  isForkBotItemSnoozed,
  type OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts";
import { create } from "zustand";

interface CardSource {
  readonly environmentId: string;
  readonly threadId: string;
  readonly botId: string;
}

interface PickerSource extends CardSource {
  readonly requestId?: string;
  readonly createdAt: string;
  readonly questions: ReadonlyArray<{ readonly header: string; readonly question: string }>;
}

/** An open Comma draft a bot wrote, which goes out or not with the card it sits on. */
interface DraftSource extends CardSource {
  readonly turnItemId: string;
  readonly createdAt: string;
  readonly text: string;
}

/** A queue item a bot reported, with its thread. */
export interface ForkBotLoggedItem extends CardSource {
  readonly item: ForkBotItem;
}

/** A logged decide the user can answer here, because it carries its question and options. */
export type ForkBotLoggedAsk<I extends ForkBotLoggedItem> = I & {
  readonly item: ForkBotAskItem | (ForkBotItem & { readonly kind: "do" });
};

interface CardExtras<D extends DraftSource> {
  readonly due: number | null;
  readonly followUpTo: string | null;
  readonly drafts: readonly D[];
}

export type ForkBotCard<
  P extends PickerSource,
  I extends ForkBotLoggedItem,
  D extends DraftSource,
> =
  | (P & { readonly kind: "picker" } & CardExtras<D>)
  | (ForkBotLoggedAsk<I> & { readonly kind: "item" } & CardExtras<D>)
  | (D & { readonly kind: "draft" } & CardExtras<D>);

const key = (environmentId: string, id: string) => `${environmentId}\n${id}`;

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whether a picker names the item by id, so "ADS-3" matches "ADS-3: ship it?" but not "ADS-30". */
export function pickerNamesItem(picker: PickerSource, id: string): boolean {
  const pattern = new RegExp(`(^|[^A-Za-z0-9])${escapeRegExp(id)}(?![A-Za-z0-9])`);
  return picker.questions.some(
    (question) => pattern.test(question.header) || pattern.test(question.question),
  );
}

/**
 * Cards grouped by bot thread: one per open picker, unnamed logged ask, and draft no later picker
 * takes. Due cards first, then follow-ups to answers given here, then sidebar order. Unquestioned
 * decides are only counted, in `olderAsks`, and `do` items stay out.
 */
export function buildForkBotCards<
  P extends PickerSource,
  I extends ForkBotLoggedItem,
  D extends DraftSource,
>(
  pickers: readonly P[],
  items: readonly I[],
  drafts: readonly D[],
  input: {
    /** Bot threads keyed `environmentId\nthreadId`, in sidebar order. */
    readonly sidebarOrder: readonly string[];
    readonly answeredBots: ReadonlyMap<string, AnsweredBot>;
    readonly answeredItems: ReadonlySet<string>;
    readonly nowMs: number;
  },
) {
  const sameThread = (left: CardSource, right: CardSource) =>
    left.environmentId === right.environmentId && left.threadId === right.threadId;
  const dueOf = (item: ForkBotItem) => (item.due === undefined ? null : forkBotItemDueMs(item.due));
  const followUpTo = (source: CardSource) =>
    input.answeredBots.get(key(source.environmentId, source.botId))?.header ?? null;
  const namedByPicker = (entry: I) =>
    pickers.some((picker) => sameThread(entry, picker) && pickerNamesItem(picker, entry.item.id));
  const unanswered = items.filter((entry) => !input.answeredItems.has(forkBotItemKey(entry)));
  const snoozed = unanswered
    .filter((entry) => isForkBotItemSnoozed(entry.item, input.nowMs))
    .toSorted(
      (left, right) =>
        Date.parse(left.item.snoozedUntil ?? "") - Date.parse(right.item.snoozedUntil ?? ""),
    );
  const open = unanswered.filter(
    (entry) => !isForkBotItemSnoozed(entry.item, input.nowMs) && !namedByPicker(entry),
  );

  const pickerOf = (draft: D) => {
    const after = pickers.filter(
      (picker) =>
        !picker.requestId?.startsWith("fork:inbox:") &&
        sameThread(picker, draft) &&
        Date.parse(picker.createdAt) >= Date.parse(draft.createdAt),
    );
    return after.toSorted((left, right) => left.createdAt.localeCompare(right.createdAt))[0];
  };
  const draftsOf = new Map<P | undefined, D[]>();
  for (const draft of drafts) {
    const picker = pickerOf(draft);
    draftsOf.set(picker, [...(draftsOf.get(picker) ?? []), draft]);
  }

  const pickerCards = pickers.map((picker) => {
    const dues = items.flatMap((entry) =>
      sameThread(entry, picker) && pickerNamesItem(picker, entry.item.id)
        ? (dueOf(entry.item) ?? [])
        : [],
    );
    return {
      ...picker,
      kind: "picker" as const,
      due: dues.length > 0 ? Math.min(...dues) : null,
      followUpTo: picker.requestId?.startsWith("fork:inbox:") ? null : followUpTo(picker),
      drafts: draftsOf.get(picker) ?? [],
    };
  });
  const draftCards = (draftsOf.get(undefined) ?? []).map((draft) => ({
    ...draft,
    kind: "draft" as const,
    due: null,
    followUpTo: followUpTo(draft),
    drafts: [draft],
  }));
  const itemCards = open.flatMap((entry) =>
    entry.item.kind === "do" || isForkBotAskItem(entry.item)
      ? [
          {
            ...(entry as ForkBotLoggedAsk<I>),
            kind: "item" as const,
            due: dueOf(entry.item),
            followUpTo: followUpTo(entry),
            drafts: [],
          },
        ]
      : [],
  );

  const position = new Map(input.sidebarOrder.map((threadKey, index) => [threadKey, index]));
  const sorted = [...pickerCards, ...itemCards, ...draftCards]
    .map((card) => ({
      card,
      tier: card.due !== null ? 0 : card.followUpTo !== null ? 1 : 2,
      position: position.get(key(card.environmentId, card.threadId)) ?? Infinity,
      createdAt: card.kind === "picker" ? card.createdAt : "",
    }))
    .toSorted(
      (left, right) =>
        left.tier - right.tier ||
        (left.card.due ?? 0) - (right.card.due ?? 0) ||
        (left.tier === 1 ? 0 : left.position - right.position) ||
        left.createdAt.localeCompare(right.createdAt),
    )
    .map(({ card }) => card as ForkBotCard<P, I, D>);

  // Each bot thread's cards in a group, placed where its first card sorts.
  const groups = new Map<string, Array<ForkBotCard<P, I, D>>>();
  for (const card of sorted) {
    const threadKey = key(card.environmentId, card.threadId);
    groups.set(threadKey, [...(groups.get(threadKey) ?? []), card]);
  }
  return {
    groups: [...groups.values()],
    /** Decides logged before they carried a question, which their bot has to ask again. */
    olderAsks: open.filter(
      (entry) => entry.item.kind === "decide" && !isForkBotAskItem(entry.item),
    ),
    /** Asks the user snoozed past `nowMs`, which have no card: soonest to return first. */
    snoozed,
  };
}

/**
 * Cards in the order the page already shows them, new ones at the bottom, so nothing moves under
 * the user. `order` keeps keys of cards that left, so a card handed back after a failed send
 * returns to its place. Each run of one bot thread's cards is a group.
 */
export function holdForkBotCardOrder<C extends CardSource>(
  shown: readonly string[],
  cards: readonly C[],
  cardKey: (card: C) => string,
) {
  const byKey = new Map(cards.map((card) => [cardKey(card), card]));
  const shownSet = new Set(shown);
  const order = [...shown, ...[...byKey.keys()].filter((cardKey) => !shownSet.has(cardKey))];
  const groups: C[][] = [];
  for (const cardKey of order) {
    const card = byKey.get(cardKey);
    if (card === undefined) continue;
    const last = groups.at(-1);
    if (
      last &&
      key(last[0]!.environmentId, last[0]!.threadId) === key(card.environmentId, card.threadId)
    ) {
      last.push(card);
    } else {
      groups.push([card]);
    }
  }
  return { order, groups };
}

/** An option the bot marked as its pick, which the card lists first. */
export function recommendedFirst<T extends { readonly label: string }>(options: readonly T[]) {
  const recommended = (option: T) => /\(recommended\)/i.test(option.label);
  return options.toSorted((left, right) => Number(recommended(right)) - Number(recommended(left)));
}

/** A logged ask as the one question its card shows, headed by the bot's id for it. */
export function forkBotAskQuestion(item: ForkBotAskItem): OrchestrationV2UserInputQuestion {
  return {
    id: item.id,
    header: item.id,
    question: item.question,
    options: item.options,
    ...(item.multiSelect === undefined ? {} : { multiSelect: item.multiSelect }),
    allowCustomAnswer: true,
  };
}

/** Text sent to a bot when the user drops a question from the questions view without answering. */
export const FORK_BOT_DISMISS_TEXT = "Dismissed (user chose not to answer; drop this item)";

/** The line that answers a logged ask: the bot reads which item it settles from the id. */
export function forkBotItemAnswer(id: string, answer: string | readonly string[]) {
  return `${id}: ${typeof answer === "string" ? answer.trim() : answer.join(", ")}`;
}

/** The line that dismisses a logged ask without answering it. */
export function forkBotItemDismiss(id: string) {
  return forkBotItemAnswer(id, FORK_BOT_DISMISS_TEXT);
}

/** Dismiss answers for every question in a live picker card. */
export function forkBotPickerDismissAnswers(
  questions: ReadonlyArray<{ readonly id: string }>,
): Record<string, string> {
  return Object.fromEntries(questions.map((question) => [question.id, FORK_BOT_DISMISS_TEXT]));
}

export interface ForkBotDepartmentBot {
  readonly id: string;
  readonly name: string;
  readonly group?: string | undefined;
  readonly lead?: boolean | undefined;
}

export interface ForkBotDepartment {
  readonly id: string;
  readonly label: string;
  readonly iconBotKey: string | null;
  readonly count: number;
}

function findGroupLead(
  group: string,
  bots: ReadonlyMap<string, ForkBotDepartmentBot>,
  preferredEnvironmentId?: string,
): { readonly botKey: string; readonly bot: ForkBotDepartmentBot } | null {
  let fallback: { readonly botKey: string; readonly bot: ForkBotDepartmentBot } | null = null;
  const prefix = preferredEnvironmentId === undefined ? null : `${preferredEnvironmentId}\n`;
  for (const [botKey, candidate] of bots) {
    if (candidate.group !== group || candidate.lead !== true) continue;
    if (prefix !== null && botKey.startsWith(prefix)) return { botKey, bot: candidate };
    fallback ??= { botKey, bot: candidate };
  }
  return fallback;
}

/** Department a card belongs to, matching the sidebar's lead-or-group / ungrouped-bot grouping. */
export function resolveForkBotDepartment(
  source: Pick<CardSource, "environmentId" | "botId">,
  bots: ReadonlyMap<string, ForkBotDepartmentBot>,
): Omit<ForkBotDepartment, "count"> {
  if (source.botId.startsWith("thread:"))
    return { id: "threads", label: m(msg("Threads")), iconBotKey: null };
  const botKey = key(source.environmentId, source.botId);
  const bot = bots.get(botKey);
  if (bot?.group !== undefined) {
    const lead = findGroupLead(bot.group, bots, source.environmentId);
    return {
      id: `group:${bot.group}`,
      label: lead?.bot.name || bot.group,
      iconBotKey: lead?.botKey ?? botKey,
    };
  }
  return {
    id: `bot:${source.botId}`,
    label: bot?.name ?? source.botId,
    iconBotKey: botKey,
  };
}

function resolveEmptyDepartment(
  selectedId: string,
  bots: ReadonlyMap<string, ForkBotDepartmentBot>,
): ForkBotDepartment {
  if (selectedId === "threads")
    return { id: selectedId, label: m(msg("Threads")), iconBotKey: null, count: 0 };
  if (selectedId.startsWith("group:")) {
    const group = selectedId.slice("group:".length);
    const lead = findGroupLead(group, bots);
    if (lead !== null) {
      return { id: selectedId, label: lead.bot.name || group, iconBotKey: lead.botKey, count: 0 };
    }
    for (const [botKey, candidate] of bots) {
      if (candidate.group === group) {
        return { id: selectedId, label: group, iconBotKey: botKey, count: 0 };
      }
    }
    return { id: selectedId, label: group, iconBotKey: null, count: 0 };
  }
  if (selectedId.startsWith("bot:")) {
    const botId = selectedId.slice("bot:".length);
    for (const [botKey, candidate] of bots) {
      if (candidate.id === botId) {
        return { id: selectedId, label: candidate.name, iconBotKey: botKey, count: 0 };
      }
    }
    return { id: selectedId, label: botId, iconBotKey: null, count: 0 };
  }
  return { id: selectedId, label: selectedId, iconBotKey: null, count: 0 };
}

/** Departments with open cards, sorted by label, keeping an emptied selected tab visible at 0. */
export function buildForkBotDepartments<C extends Pick<CardSource, "environmentId" | "botId">>(
  cards: readonly C[],
  bots: ReadonlyMap<string, ForkBotDepartmentBot>,
  selectedId: string | null = null,
): ForkBotDepartment[] {
  const byId = new Map<string, ForkBotDepartment>();
  for (const card of cards) {
    const department = resolveForkBotDepartment(card, bots);
    const existing = byId.get(department.id);
    byId.set(
      department.id,
      existing === undefined
        ? { ...department, count: 1 }
        : { ...existing, count: existing.count + 1 },
    );
  }
  if (selectedId !== null && !byId.has(selectedId)) {
    byId.set(selectedId, resolveEmptyDepartment(selectedId, bots));
  }
  return [...byId.values()].toSorted((left, right) => left.label.localeCompare(right.label));
}

export function filterByForkBotDepartment<T extends Pick<CardSource, "environmentId" | "botId">>(
  entries: readonly T[],
  bots: ReadonlyMap<string, ForkBotDepartmentBot>,
  selectedId: string | null,
): T[] {
  if (selectedId === null) return [...entries];
  return entries.filter((entry) => resolveForkBotDepartment(entry, bots).id === selectedId);
}

export const FORK_BOT_UNDO_WINDOW_MS = 6_000;

export type ForkBotSubmissionKind = "answer" | "dismiss" | "clarify";

export interface ForkBotPendingUndoEntry {
  readonly id: string;
  readonly kind: ForkBotSubmissionKind;
  readonly label: string;
}

export interface ForkBotBatchedSubmission {
  readonly kind: ForkBotSubmissionKind;
  readonly label: string;
  readonly threadKey: string;
  readonly text: string;
  readonly send: (text: string) => Promise<string | null>;
  /** Called once the batch went out, with the error when it did not. */
  readonly settle: (error: string | null) => void;
  /** Called when the user undoes this entry before it dispatches. */
  readonly restore: () => void;
}

export interface ForkBotStandaloneSubmission {
  readonly kind: ForkBotSubmissionKind;
  readonly label: string;
  readonly dispatch: () => void | Promise<void>;
  /** Called when the user undoes this entry before it dispatches. */
  readonly restore: () => void;
}

interface PendingBatchedEntry extends ForkBotPendingUndoEntry {
  readonly mode: "batched";
  readonly threadKey: string;
  readonly text: string;
  readonly settle: (error: string | null) => void;
  readonly restore: () => void;
}

interface PendingStandaloneEntry extends ForkBotPendingUndoEntry {
  readonly mode: "standalone";
  readonly dispatch: () => void | Promise<void>;
  readonly restore: () => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

type PendingBufferEntry = PendingBatchedEntry | PendingStandaloneEntry;

interface PendingBatch {
  readonly entries: PendingBatchedEntry[];
  send: (text: string) => Promise<string | null>;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Holds bot question submissions for `windowMs` in a shared LIFO undo stack. Batched entries for
 * one bot thread coalesce into a single newline-joined message; standalone entries dispatch on
 * their own timer.
 */
export function createForkBotSubmissionBuffer(windowMs: number) {
  let nextId = 0;
  const stack: PendingBufferEntry[] = [];
  const batches = new Map<string, PendingBatch>();
  const standalones = new Map<string, PendingStandaloneEntry>();
  const listeners = new Set<(pending: readonly ForkBotPendingUndoEntry[]) => void>();

  const getPending = (): readonly ForkBotPendingUndoEntry[] =>
    stack.map(({ id, kind, label }) => ({ id, kind, label }));

  const notify = () => {
    const snapshot = getPending();
    for (const listener of listeners) listener(snapshot);
  };

  const removeFromStack = (id: string) => {
    const index = stack.findIndex((entry) => entry.id === id);
    if (index !== -1) stack.splice(index, 1);
  };

  const dispatchBatch = (threadKey: string) => {
    const batch = batches.get(threadKey);
    if (batch === undefined) return;
    clearTimeout(batch.timer);
    batches.delete(threadKey);
    const items = [...batch.entries];
    batch.entries.length = 0;
    const removedIds = new Set(items.map((item) => item.id));
    for (let index = stack.length - 1; index >= 0; index -= 1) {
      if (removedIds.has(stack[index]!.id)) stack.splice(index, 1);
    }
    notify();
    if (items.length === 0) return;
    void batch.send(items.map((item) => item.text).join("\n")).then((error) => {
      for (const item of items) item.settle(error);
    });
  };

  const enqueueBatched = (submission: ForkBotBatchedSubmission): string => {
    const id = String(++nextId);
    const entry: PendingBatchedEntry = {
      id,
      mode: "batched",
      kind: submission.kind,
      label: submission.label,
      threadKey: submission.threadKey,
      text: submission.text,
      settle: submission.settle,
      restore: submission.restore,
    };
    stack.push(entry);

    const existing = batches.get(submission.threadKey);
    if (existing !== undefined) {
      clearTimeout(existing.timer);
      existing.entries.push(entry);
      existing.send = submission.send;
      existing.timer = setTimeout(() => dispatchBatch(submission.threadKey), windowMs);
    } else {
      const timer = setTimeout(() => dispatchBatch(submission.threadKey), windowMs);
      batches.set(submission.threadKey, {
        entries: [entry],
        send: submission.send,
        timer,
      });
    }

    notify();
    return id;
  };

  const enqueueStandalone = (submission: ForkBotStandaloneSubmission): string => {
    const id = String(++nextId);
    const timer = setTimeout(() => {
      const pending = standalones.get(id);
      if (pending === undefined) return;
      standalones.delete(id);
      removeFromStack(id);
      notify();
      void pending.dispatch();
    }, windowMs);

    const entry: PendingStandaloneEntry = {
      id,
      mode: "standalone",
      kind: submission.kind,
      label: submission.label,
      dispatch: submission.dispatch,
      restore: submission.restore,
      timer,
    };
    stack.push(entry);
    standalones.set(id, entry);
    notify();
    return id;
  };

  const undo = (id: string): boolean => {
    const stackIndex = stack.findIndex((entry) => entry.id === id);
    if (stackIndex === -1) return false;
    const [entry] = stack.splice(stackIndex, 1);
    if (entry === undefined) return false;

    if (entry.mode === "standalone") {
      clearTimeout(entry.timer);
      standalones.delete(id);
    } else {
      const batch = batches.get(entry.threadKey);
      if (batch !== undefined) {
        const batchIndex = batch.entries.findIndex((queued) => queued.id === id);
        if (batchIndex !== -1) batch.entries.splice(batchIndex, 1);
        if (batch.entries.length === 0) {
          clearTimeout(batch.timer);
          batches.delete(entry.threadKey);
        }
      }
    }

    entry.restore();
    notify();
    return true;
  };

  const undoLatest = (): boolean => {
    const latest = stack.at(-1);
    return latest === undefined ? false : undo(latest.id);
  };

  const flushAll = () => {
    if (stack.length === 0 && batches.size === 0 && standalones.size === 0) return;

    const pendingBatches = [...batches.values()].map((batch) => {
      clearTimeout(batch.timer);
      return { entries: [...batch.entries], send: batch.send };
    });
    const pendingStandalones = [...standalones.values()].map((entry) => {
      clearTimeout(entry.timer);
      return entry;
    });

    batches.clear();
    standalones.clear();
    stack.length = 0;
    notify();

    for (const batch of pendingBatches) {
      if (batch.entries.length === 0) continue;
      void batch.send(batch.entries.map((item) => item.text).join("\n")).then((error) => {
        for (const item of batch.entries) item.settle(error);
      });
    }
    for (const entry of pendingStandalones) {
      void entry.dispatch();
    }
  };

  const subscribe = (listener: (pending: readonly ForkBotPendingUndoEntry[]) => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  return {
    enqueueBatched,
    enqueueStandalone,
    undo,
    undoLatest,
    flushAll,
    getPending,
    subscribe,
  };
}

export interface ForkBotUndoKeyEvent {
  readonly key: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly defaultPrevented?: boolean;
  readonly isComposing?: boolean;
  readonly repeat?: boolean;
}

export function isForkBotUndoShortcut(event: ForkBotUndoKeyEvent, isMac: boolean): boolean {
  if (
    event.defaultPrevented ||
    event.isComposing ||
    event.repeat ||
    event.shiftKey ||
    event.altKey
  ) {
    return false;
  }
  const modifierMatches = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  return modifierMatches && event.key.toLowerCase() === "z";
}

export interface ForkBotFocusTarget {
  readonly tagName?: string;
  readonly type?: string;
  readonly value?: string;
  readonly readOnly?: boolean;
  readonly disabled?: boolean;
  readonly isContentEditable?: boolean;
  readonly contentEditable?: string;
  readonly textContent?: string | null;
  readonly closest?: (selector: string) => ForkBotFocusTarget | null;
  readonly parentElement?: ForkBotFocusTarget | null;
}

const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

function isContentEditableTarget(element: ForkBotFocusTarget): boolean {
  if (element.isContentEditable === true) return true;
  if (element.isContentEditable === false) return false;
  if (typeof element.contentEditable !== "string") return false;
  const mode = element.contentEditable.toLowerCase();
  return mode === "true" || mode === "" || mode === "plaintext-only";
}

export function hasEditableTextFocus(target: EventTarget | ForkBotFocusTarget | null): boolean {
  if (target === null || typeof target !== "object") return false;
  const element = target as ForkBotFocusTarget;
  const tag = typeof element.tagName === "string" ? element.tagName.toUpperCase() : "";

  if (tag === "TEXTAREA") {
    if (element.readOnly === true || element.disabled === true) return false;
    return typeof element.value === "string" && element.value.length > 0;
  }

  if (tag === "INPUT") {
    if (element.readOnly === true || element.disabled === true) return false;
    const inputType = typeof element.type === "string" ? element.type.toLowerCase() : "text";
    if (NON_TEXT_INPUT_TYPES.has(inputType)) return false;
    return typeof element.value === "string" && element.value.length > 0;
  }

  if (isContentEditableTarget(element)) {
    let editableRoot = element;
    while (
      editableRoot.parentElement !== null &&
      editableRoot.parentElement !== undefined &&
      isContentEditableTarget(editableRoot.parentElement)
    ) {
      editableRoot = editableRoot.parentElement;
    }
    if (editableRoot === element && typeof element.closest === "function") {
      const closest = element.closest("[contenteditable]");
      if (closest !== null && isContentEditableTarget(closest)) {
        editableRoot = closest;
      }
    }
    return (editableRoot.textContent ?? "").trim().length > 0;
  }

  return false;
}

interface AnsweredBot {
  /** The answered card's first question header, or the item id, which a follow-up names. */
  readonly header: string;
}

/**
 * What this tab answered in the view. A card leaves the moment it is submitted and comes back with
 * the error only if the answer fails to send; a bot's next picker reads as a follow-up.
 */
export const useForkBotQuestionsSession = create<{
  readonly answeredBots: ReadonlyMap<string, AnsweredBot>;
  readonly answeredRequests: ReadonlySet<string>;
  readonly answeredItems: ReadonlySet<string>;
  /** Logged asks answered and waiting in a batch to go out, already off the page. */
  readonly sendingItems: ReadonlySet<string>;
  readonly answeredDrafts: ReadonlySet<string>;
  /** The user's edits, decision, and clarification, by draft key, kept while a card is away. */
  readonly draftChoices: ReadonlyMap<string, ForkBotDraftChoice & { readonly base: string }>;
  /** Send failures, by request, item, or draft key. */
  readonly errors: ReadonlyMap<string, string>;
}>(() => ({
  answeredBots: new Map(),
  answeredRequests: new Set(),
  answeredItems: new Set(),
  sendingItems: new Set(),
  answeredDrafts: new Set(),
  draftChoices: new Map(),
  errors: new Map(),
}));

const withoutKey = <T>(collection: ReadonlyMap<string, T>, itemKey: string) => {
  const next = new Map(collection);
  next.delete(itemKey);
  return next;
};
const withoutMember = (collection: ReadonlySet<string>, itemKey: string) => {
  const next = new Set(collection);
  next.delete(itemKey);
  return next;
};

interface PickerAnswer {
  readonly environmentId: string;
  readonly botId: string;
  readonly requestId: string;
  readonly questions: ReadonlyArray<{ readonly header: string }>;
}

/** Takes the picker off the page as the answer leaves. */
export function markForkBotQuestionAnswered(question: PickerAnswer) {
  const requestKey = forkBotRequestKey(question);
  useForkBotQuestionsSession.setState((state) => ({
    answeredRequests: new Set(state.answeredRequests).add(requestKey),
    errors: withoutKey(state.errors, requestKey),
  }));
}

/** Returns a pending picker to the page when the user undoes its submission. */
export function restoreForkBotQuestion(question: {
  readonly environmentId: string;
  readonly requestId: string;
}) {
  const requestKey = forkBotRequestKey(question);
  useForkBotQuestionsSession.setState((state) => ({
    answeredRequests: withoutMember(state.answeredRequests, requestKey),
    errors: withoutKey(state.errors, requestKey),
  }));
}

interface SettleOptions {
  readonly followUp?: boolean;
}

/** The answer landed, so the bot's next picker reads as a follow-up; or it failed and the card returns. */
export function settleForkBotQuestion(
  question: PickerAnswer,
  error: string | null,
  options?: SettleOptions,
) {
  const requestKey = forkBotRequestKey(question);
  useForkBotQuestionsSession.setState((state) => {
    if (error !== null) {
      return {
        answeredRequests: withoutMember(state.answeredRequests, requestKey),
        errors: new Map(state.errors).set(requestKey, error),
      };
    }
    if (options?.followUp === false || question.requestId.startsWith("fork:inbox:")) return {};
    return {
      answeredBots: new Map(state.answeredBots).set(key(question.environmentId, question.botId), {
        header: question.questions[0]?.header ?? "",
      }),
    };
  });
}

export function markForkBotItemSending(entry: ForkBotLoggedItem) {
  const itemKey = forkBotItemKey(entry);
  useForkBotQuestionsSession.setState((state) => ({
    sendingItems: new Set(state.sendingItems).add(itemKey),
    errors: withoutKey(state.errors, itemKey),
  }));
}

/** Returns a pending logged ask to the page when the user undoes its submission. */
export function restoreForkBotItem(entry: ForkBotLoggedItem) {
  const itemKey = forkBotItemKey(entry);
  useForkBotQuestionsSession.setState((state) => ({
    sendingItems: withoutMember(state.sendingItems, itemKey),
    errors: withoutKey(state.errors, itemKey),
  }));
}

/** The batch carrying this answer went out, or failed and hands the card back with the error. */
export function settleForkBotItem(
  entry: ForkBotLoggedItem,
  error: string | null,
  options?: SettleOptions,
) {
  const itemKey = forkBotItemKey(entry);
  useForkBotQuestionsSession.setState((state) => {
    const sendingItems = withoutMember(state.sendingItems, itemKey);
    if (error !== null) {
      return { sendingItems, errors: new Map(state.errors).set(itemKey, error) };
    }
    return {
      sendingItems,
      ...(options?.followUp === false
        ? {}
        : {
            answeredBots: new Map(state.answeredBots).set(key(entry.environmentId, entry.botId), {
              header: entry.item.id,
            }),
          }),
      answeredItems: new Set(state.answeredItems).add(itemKey),
    };
  });
}

export const forkBotRequestKey = (question: {
  readonly environmentId: string;
  readonly requestId: string;
}) => key(question.environmentId, question.requestId);

/** Includes the question, so a bot that asks again under the same id gets a fresh card. */
export const forkBotItemKey = (entry: ForkBotLoggedItem) =>
  [
    entry.environmentId,
    entry.threadId,
    entry.item.id,
    entry.item.kind === "do" ? entry.item.summary : (entry.item.question ?? ""),
  ].join("\n");

export const forkBotDraftKey = (draft: {
  readonly environmentId: string;
  readonly turnItemId: string;
}) => key(draft.environmentId, draft.turnItemId);

export type ForkBotDraftDecision = "send" | "discard" | "clarify";

export interface ForkBotDraftChoice {
  readonly text: string;
  /** `null` until the user picks Send, Don't send, or Reply to agent. */
  readonly decision: ForkBotDraftDecision | null;
  /** Typed clarification for the agent when replying instead of sending. */
  readonly clarification: string;
}

export function isForkBotDraftChoiceReady(choice: ForkBotDraftChoice): boolean {
  if (choice.decision === "discard") return true;
  if (choice.decision === "send") return choice.text.trim().length > 0;
  if (choice.decision === "clarify") return choice.clarification.trim().length > 0;
  return false;
}

const FORK_BOT_DRAFT_PLATFORM_LABELS: Readonly<Record<string, string>> = {
  imessage: "iMessage",
  slack: "Slack",
  gmail: "Gmail",
};

export interface ForkBotDraftClarificationSource {
  readonly recipientName: string;
  readonly recipientAddress?: string | undefined;
  readonly platform: string;
  readonly note?: string | undefined;
  readonly subject?: string | undefined;
}

export function forkBotDraftClarificationMessage(
  draft: ForkBotDraftClarificationSource,
  clarification: string,
): string {
  const recipient = draft.recipientName.trim() || draft.recipientAddress?.trim() || "recipient";
  const platform = FORK_BOT_DRAFT_PLATFORM_LABELS[draft.platform.trim()] ?? draft.platform.trim();
  const qualifiers = [platform, draft.note?.trim(), draft.subject?.trim()].filter(
    (entry): entry is string => entry !== undefined && entry.length > 0,
  );
  const qualifierText = qualifiers.length > 0 ? ` (${qualifiers.join(", ")})` : "";
  // oxlint-disable-next-line t3code/no-untranslated-copy, t3code/no-em-dash-copy -- message sent to the bot thread, not UI copy
  return `Draft to ${recipient}${qualifierText} — do not send yet: ${clarification.trim()}`;
}

/** The user's choice for a draft; a new text from Comma starts it over. */
export function forkBotDraftChoice(
  choices: ReadonlyMap<string, ForkBotDraftChoice & { readonly base: string }>,
  draft: DraftSource,
): ForkBotDraftChoice {
  const stored = choices.get(forkBotDraftKey(draft));
  return stored !== undefined && stored.base === draft.text
    ? stored
    : { text: draft.text, decision: null, clarification: "" };
}

export function setForkBotDraftChoice(draft: DraftSource, change: Partial<ForkBotDraftChoice>) {
  useForkBotQuestionsSession.setState((state) => ({
    draftChoices: new Map(state.draftChoices).set(forkBotDraftKey(draft), {
      ...forkBotDraftChoice(state.draftChoices, draft),
      ...change,
      base: draft.text,
    }),
  }));
}

/** Takes a card's drafts off the page as they go out. */
export function markForkBotDraftsSubmitted(drafts: readonly DraftSource[], cardKey: string) {
  useForkBotQuestionsSession.setState((state) => ({
    answeredDrafts: new Set([...state.answeredDrafts, ...drafts.map(forkBotDraftKey)]),
    errors: withoutKey(state.errors, cardKey),
  }));
}

/** Hands back the drafts that did not go out, with the error on their card. */
export function returnForkBotDrafts(
  drafts: readonly DraftSource[],
  cardKey: string,
  error: string,
) {
  const returned = new Set(drafts.map(forkBotDraftKey));
  useForkBotQuestionsSession.setState((state) => ({
    answeredDrafts: new Set([...state.answeredDrafts].filter((draft) => !returned.has(draft))),
    errors: new Map(state.errors).set(cardKey, error),
  }));
}

/** Returns pending drafts to the page when the user undoes their submission. */
export function restoreForkBotDrafts(drafts: readonly DraftSource[], cardKey: string) {
  const restored = new Set(drafts.map(forkBotDraftKey));
  useForkBotQuestionsSession.setState((state) => ({
    answeredDrafts: new Set([...state.answeredDrafts].filter((draft) => !restored.has(draft))),
    errors: withoutKey(state.errors, cardKey),
  }));
}

/** Records a clarified draft so the bot's follow-up picker reads as a follow-up. */
export function markForkBotDraftClarified(
  draft: Pick<CardSource, "environmentId" | "botId"> & {
    readonly recipientName?: string | undefined;
  },
) {
  useForkBotQuestionsSession.setState((state) => ({
    answeredBots: new Map(state.answeredBots).set(key(draft.environmentId, draft.botId), {
      header: draft.recipientName?.trim() ?? "",
    }),
  }));
}
