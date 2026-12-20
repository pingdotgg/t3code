import type {
  EnvironmentId,
  MessageId,
  OrchestrationV2ThreadShell,
  OrchestrationV2TurnItem,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { Atom, type AtomRegistry } from "effect/reactivity";
import * as Schema from "effect/Schema";

import type { StartThreadTurnInput } from "../operations/commands.ts";
import { resolveThreadCurrentPullRequestLink } from "../threadPullRequests.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { runAtomCommand } from "./runtime.ts";
import type { createThreadEnvironmentAtoms } from "./threadCommands.ts";
import type { createEnvironmentThreadDetailAtoms } from "./threadDetail.ts";
import { resolveThreadListStatus, type ThreadListStatus } from "./threadStatus.ts";
import { botReplyAssistantItemIdBySentItemId } from "./turnItemPresentation.ts";

// The bot folder's hooks own these files. T3 only reads them, so a format it does not know
// shows as unreadable (to-dos, questions) or as no link (runs) instead of failing.
export const BOT_TODO_FILE = "TODO.json";
export const BOT_QUESTIONS_FILE = "QUESTIONS.json";
export const botTodoRunsFile = (todoId: string) => `workspace/tracking/${todoId}.json`;

const BotTodoStatus = Schema.Literals(["open", "doing", "waiting", "done", "cancelled"]);
export type BotTodoStatus = typeof BotTodoStatus.Type;

const BotTodoRecord = Schema.Struct({
  id: Schema.String,
  parentId: Schema.NullOr(Schema.String),
  /** A one-line name of at most 40 characters. The bot folder leaves the key out when there is none. */
  title: Schema.optionalKey(Schema.String),
  text: Schema.String,
  status: BotTodoStatus,
  dueAt: Schema.NullOr(Schema.String),
});
type BotTodoRecord = typeof BotTodoRecord.Type;

const decodeTodos = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(BotTodoRecord)));
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

export interface BotTodo {
  readonly id: string;
  /** The record's title, or its text when it has none. */
  readonly title: string;
  /** The text under the title, or null when the title already shows all of it. */
  readonly content: string | null;
  readonly status: BotTodoStatus;
  readonly dueAt: string | null;
  /** In the bot's order. */
  readonly children: ReadonlyArray<BotTodo>;
}

export interface BotTodoTree {
  /** Trees with a to-do left to do, in the bot's order. */
  readonly open: ReadonlyArray<BotTodo>;
  /** Trees whose to-dos are all done or cancelled, the last added first. The file records no completion time. */
  readonly closed: ReadonlyArray<BotTodo>;
}

export const isBotTodoClosed = (status: BotTodoStatus) =>
  status === "done" || status === "cancelled";

const todoHeading = ({ title, text }: BotTodoRecord): Pick<BotTodo, "title" | "content"> =>
  title === undefined
    ? { title: text, content: null }
    : { title, content: text === title ? null : text };

/**
 * Null when the contents are not the to-do list this build knows. A to-do whose parent left the
 * list becomes a root, and a cycle is cut at its first to-do in the file, so each shows once.
 */
export function parseBotTodoTree(contents: string): BotTodoTree | null {
  const records = Option.getOrNull(decodeTodos(contents));
  if (records === null) return null;
  const ids = new Set(records.map((record) => record.id));
  const isRoot = (record: BotTodoRecord) => record.parentId === null || !ids.has(record.parentId);
  const childrenOf = new Map<string, BotTodoRecord[]>();
  for (const record of records) {
    const { parentId } = record;
    if (parentId === null || !ids.has(parentId)) continue;
    const siblings = childrenOf.get(parentId);
    if (siblings) siblings.push(record);
    else childrenOf.set(parentId, [record]);
  }
  const placed = new Set<string>();
  const place = (record: BotTodoRecord): BotTodo[] => {
    if (placed.has(record.id)) return [];
    placed.add(record.id);
    return [
      {
        id: record.id,
        ...todoHeading(record),
        status: record.status,
        dueAt: record.dueAt,
        children: (childrenOf.get(record.id) ?? []).flatMap(place),
      },
    ];
  };
  const roots = [...records.filter(isRoot), ...records].flatMap(place);
  const allClosed = (todo: BotTodo): boolean =>
    isBotTodoClosed(todo.status) && todo.children.every(allClosed);
  return {
    open: roots.filter((root) => !allClosed(root)),
    closed: roots.filter(allClosed).reverse(),
  };
}

export type BotTodoCounts = Readonly<Record<BotTodoStatus, number>>;

/** How many to-dos of each status the trees hold, at any depth. */
export function countBotTodos(trees: ReadonlyArray<BotTodo>): BotTodoCounts {
  const counts = { open: 0, doing: 0, waiting: 0, done: 0, cancelled: 0 };
  const visit = (todo: BotTodo) => {
    counts[todo.status] += 1;
    todo.children.forEach(visit);
  };
  trees.forEach(visit);
  return counts;
}

export const openBotTodoCount = (counts: BotTodoCounts) =>
  counts.waiting + counts.doing + counts.open;

export const totalBotTodoCount = (counts: BotTodoCounts) =>
  openBotTodoCount(counts) + counts.done + counts.cancelled;

/** The order a collapsed to-do lists its children's statuses in. */
export const BOT_TODO_SUMMARY_ORDER = ["waiting", "doing", "open", "done", "cancelled"] as const;

export interface BotTodoRow {
  readonly todo: BotTodo;
  readonly depth: number;
  readonly parent: BotTodo | null;
}

/** The rows the trees show, depth first, without the children of collapsed to-dos. */
export function visibleBotTodoRows(
  trees: ReadonlyArray<BotTodo>,
  collapsed: ReadonlySet<string>,
): ReadonlyArray<BotTodoRow> {
  const rows: BotTodoRow[] = [];
  const visit = (todo: BotTodo, depth: number, parent: BotTodo | null) => {
    rows.push({ todo, depth, parent });
    if (!collapsed.has(todo.id)) for (const child of todo.children) visit(child, depth + 1, todo);
  };
  for (const tree of trees) visit(tree, 0, null);
  return rows;
}

/** The collapsed set after toggling one to-do, without the ids that left the list. */
export function toggleCollapsedBotTodo(
  collapsed: ReadonlySet<string>,
  id: string,
  tree: BotTodoTree,
): ReadonlyArray<string> {
  const present = new Set<string>();
  const visit = (todo: BotTodo) => {
    present.add(todo.id);
    todo.children.forEach(visit);
  };
  tree.open.forEach(visit);
  tree.closed.forEach(visit);
  const next = [...collapsed].filter((key) => key !== id && present.has(key));
  return collapsed.has(id) ? next : [...next, id];
}

export interface BotTodoRun {
  /** A launched thread's id, or a delegated task's id. */
  readonly id: string;
  /** The thread that does the work, when the bot's machine has one. */
  readonly threadId: string | null;
}

const text = (value: unknown) => (typeof value === "string" && value.length > 0 ? value : null);

/** The threads and tasks the bot started for one to-do, oldest first. Empty when unreadable. */
export function parseBotTodoRuns(contents: string): ReadonlyArray<BotTodoRun> {
  const state = Option.getOrNull(decodeJson(contents));
  const runs =
    typeof state === "object" && state !== null && "runs" in state ? state.runs : undefined;
  if (!Array.isArray(runs)) return [];
  return runs.flatMap((run: unknown): BotTodoRun[] => {
    if (typeof run !== "object" || run === null) return [];
    const { id, child, kind } = run as Record<string, unknown>;
    const runId = text(id);
    if (runId === null) return [];
    return [{ id: runId, threadId: kind === "task" ? text(child) : runId }];
  });
}

const BotQuestionRecord = Schema.Struct({
  id: Schema.Union([Schema.String, Schema.Number]),
  text: Schema.String,
  options: Schema.Array(Schema.String),
  /** One of `options`, picked for the owner until they pick another. */
  recommended: Schema.NullOr(Schema.String),
  reason: Schema.NullOr(Schema.String),
  status: Schema.Literals(["pending", "answered", "cancelled"]),
  answer: Schema.NullOr(Schema.String),
  askedAt: Schema.String,
  resolvedAt: Schema.NullOr(Schema.String),
  closeReason: Schema.NullOr(Schema.String),
  /** The `tool_use_id` of the bot's `send_message` call that explains the question. */
  messageToolUseId: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type BotQuestion = typeof BotQuestionRecord.Type;

const decodeQuestions = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ version: Schema.Literal(1), questions: Schema.Array(BotQuestionRecord) }),
  ),
);

export interface BotQuestionGroups {
  /** In the bot's order. */
  readonly pending: ReadonlyArray<BotQuestion>;
  /** Answered and cancelled, the last closed first. */
  readonly closed: ReadonlyArray<BotQuestion>;
}

/** Null when the contents are not the question list this build knows. */
export function parseBotQuestionGroups(contents: string): BotQuestionGroups | null {
  const file = Option.getOrNull(decodeQuestions(contents));
  if (file === null) return null;
  const closedAt = (question: BotQuestion) => Date.parse(question.resolvedAt ?? question.askedAt);
  return {
    pending: file.questions.filter((question) => question.status === "pending"),
    closed: file.questions
      .filter((question) => question.status !== "pending")
      .sort((left, right) => closedAt(right) - closedAt(left)),
  };
}

/**
 * The question list in a read of the bot folder's file: empty while the bot has asked nothing,
 * since it writes the file with its first question, and null when the format is unknown.
 */
export function botQuestionGroupsOf(file: {
  readonly contents: string;
  readonly exists?: boolean | undefined;
}): BotQuestionGroups | null {
  return file.exists === false
    ? { pending: [], closed: [] }
    : parseBotQuestionGroups(file.contents);
}

export const botQuestionKey = (question: BotQuestion) => String(question.id);

/** Open questions the owner has not answered here; a sent answer only waits for the bot. */
export function botQuestionsWaiting(groups: BotQuestionGroups | null, drafts: BotQuestionDrafts) {
  return (
    groups?.pending.filter((question) => drafts.get(botQuestionKey(question))?.sent === undefined)
      .length ?? 0
  );
}

/** What the owner has done with one pending question on this device, before the bot records it. */
export interface BotQuestionDraft {
  readonly choice?: string;
  /** The owner's own answer, which wins over any option while it has text. */
  readonly custom?: string;
  /** Left out of the next send. */
  readonly skipped?: boolean;
  /** The answer already sent, kept until the bot's list closes the question. */
  readonly sent?: string;
}

type BotAnswerBatch = ReadonlyArray<{ readonly question: BotQuestion; readonly answer: string }>;

/** Locks a batch as sent and keeps each question's picks, so a failed send can give them back. */
export function withBotAnswersSent(drafts: BotQuestionDrafts, batch: BotAnswerBatch) {
  const next = new Map(drafts);
  for (const { question, answer } of batch) {
    const key = botQuestionKey(question);
    next.set(key, { ...next.get(key), sent: answer });
  }
  return next;
}

/** Unlocks sent questions with the picks they had, for a send that failed or never reached the bot. */
export function withoutBotAnswersSent(drafts: BotQuestionDrafts, keys: Iterable<string>) {
  const next = new Map(drafts);
  for (const key of keys) {
    const { sent: _sent, ...picks } = next.get(key) ?? {};
    next.set(key, picks);
  }
  return next;
}

export type BotQuestionDrafts = ReadonlyMap<string, BotQuestionDraft>;

/** Kept for the session, so closing the bot's pane or drawer keeps the owner's picks. */
export const botQuestionDraftsAtom = Atom.family((_environmentId: EnvironmentId) =>
  Atom.make<BotQuestionDrafts>(new Map()).pipe(Atom.keepAlive),
);

/**
 * A send of answers in flight from any view of the questions. Every view waits for it, since an
 * answer unlocked elsewhere meanwhile could be sent again, or relocked and then unlocked by the
 * first send's failure.
 */
export const botQuestionAnswersSendingAtom = Atom.family((_environmentId: EnvironmentId) =>
  Atom.make(false).pipe(Atom.keepAlive),
);

/** The answer the next send carries, or null when this question is left out of it. */
export function botQuestionAnswer(
  question: BotQuestion,
  draft: BotQuestionDraft | undefined,
): string | null {
  if (draft?.skipped || draft?.sent !== undefined) return null;
  const custom = draft?.custom?.trim() ?? "";
  if (custom.length > 0) return custom;
  const choice = draft?.choice ?? question.recommended;
  return choice !== null && question.options.includes(choice) ? choice : null;
}

// The bot's prompt hook finds this message by its marker line, not the prompt's first line, since
// the server can put context before it (`User message:`), and records the JSON on its last line.
export const BOT_ANSWERS_MARKER = "[t3-answers v1]";

export const isBotAnswersMessage = (text: string | undefined) =>
  text?.startsWith(`${BOT_ANSWERS_MARKER}\n`) === true;

export function formatBotQuestionAnswers(answers: BotAnswerBatch): string {
  const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
  return [
    BOT_ANSWERS_MARKER,
    ...answers.map(({ question, answer }) => `- ${oneLine(question.text)} → ${oneLine(answer)}`),
    JSON.stringify({
      answers: answers.map(({ question, answer }) => ({ id: question.id, answer })),
    }),
  ].join("\n");
}

/**
 * The send that carries the owner's answers. Claude takes a message sent into a running turn only
 * as an attachment of that turn, which the bot's prompt hook never sees, so the answers wait for
 * the running turn to end and start the next one.
 */
export function botAnswersTurnInput(input: {
  readonly shell: EnvironmentThreadShell;
  readonly messageId: MessageId;
  readonly text: string;
}): StartThreadTurnInput {
  const { shell } = input;
  return {
    threadId: shell.id,
    message: { messageId: input.messageId, role: "user", text: input.text, attachments: [] },
    modelSelection: shell.modelSelection,
    runtimeMode: shell.runtimeMode,
    interactionMode: shell.interactionMode,
    dispatchMode: "queue",
    resendUntilAnswered: true,
  };
}

const itemTime = (item: OrchestrationV2TurnItem) =>
  DateTime.toEpochMillis(item.startedAt ?? item.updatedAt);

const isSentMessage = (item: OrchestrationV2TurnItem) =>
  item.type === "dynamic_tool" &&
  item.status === "completed" &&
  sentMessageFromToolItem(item) !== undefined;

export type BotQuestionMessageStep =
  | { readonly _tag: "found"; readonly item: OrchestrationV2TurnItem }
  | { readonly _tag: "load"; readonly gapSeamItemId?: string }
  | { readonly _tag: "missing" };

type BotHistory = {
  readonly hasMoreHistory: boolean;
  readonly gaps?:
    | ReadonlyArray<{
        readonly seamItemId: string;
        readonly ordinal: number;
        readonly afterOrdinal: number;
      }>
    | undefined;
};

// The bot's hook lets a message ask only within two minutes of adding a question, or when it cites
// the question's number. Only `질문 25` counts as a citation here: the bot writes pull requests as `#25`.
const ASKING_MESSAGE_WINDOW_MS = 2 * 60_000;
const QUESTION_CITATION = /질문\s*#?(\d+)/g;
const citesQuestion = (text: string, question: BotQuestion) =>
  [...text.matchAll(QUESTION_CITATION)].some((match) => match[1] === String(question.id));

/**
 * The bot message a question shows under: the `send_message` call its `messageToolUseId` names, else
 * the first one after it was asked, while it waited, sent within the hook's window or citing it, else
 * the bot's last message before it was asked. History and gaps load before the message is missing.
 */
export function botQuestionMessageStep(input: {
  readonly question: BotQuestion;
  readonly rows: ReadonlyArray<{ readonly item: OrchestrationV2TurnItem }>;
  readonly history: BotHistory;
}): BotQuestionMessageStep {
  const { question, rows } = input;
  const askedAt = Date.parse(question.askedAt);
  const closedAt = question.resolvedAt === null ? Infinity : Date.parse(question.resolvedAt);
  const toolUseId = question.messageToolUseId;
  const named =
    toolUseId == null
      ? undefined
      : rows.find(({ item }) => item.nativeItemRef?.nativeId === toolUseId && isSentMessage(item))
          ?.item;
  const askedIndex = rows.findLastIndex(({ item }) => itemTime(item) <= askedAt);
  const asked = rows[askedIndex]?.item;
  const afterAsked = rows[askedIndex + 1]?.item;
  const reached = !input.history.hasMoreHistory || Number.isNaN(askedAt) || asked !== undefined;
  if (named === undefined && !reached) return { _tag: "load" };
  const gaps = input.history.gaps ?? [];
  // Only a gap that opens right after the last row before the ask can hold an earlier pick.
  const hiding =
    asked === undefined
      ? undefined
      : gaps.find(
          (gap) =>
            gap.afterOrdinal >= asked.ordinal &&
            (afterAsked === undefined || gap.afterOrdinal < afterAsked.ordinal),
        );
  const asking = rows.find(({ item }) => {
    if (item.type !== "dynamic_tool" || !isSentMessage(item)) return false;
    const at = itemTime(item);
    return (
      at >= askedAt &&
      at <= closedAt &&
      (at - askedAt <= ASKING_MESSAGE_WINDOW_MS ||
        citesQuestion(sentMessageFromToolItem(item) ?? "", question))
    );
  })?.item;
  const before = rows.findLast(({ item }) => isSentMessage(item) && itemTime(item) <= askedAt);
  const sent = named ?? (hiding ? undefined : (asking ?? before?.item));
  if (sent === undefined) {
    const gap = hiding ?? gaps[0];
    return gap === undefined
      ? { _tag: "missing" }
      : { _tag: "load", gapSeamItemId: gap.seamItemId };
  }
  const settledId = botReplyAssistantItemIdBySentItemId(rows).get(sent.id);
  return {
    _tag: "found",
    item: rows.find(({ item }) => item.id === settledId)?.item ?? sent,
  };
}

/**
 * The bot's questions by the turn item of the message each one shows under, from the loaded rows
 * only. A question whose message needs more history waits for it, so a week of closed questions does
 * not pile up at the top of the loaded conversation.
 */
export function botQuestionsByMessage(input: {
  readonly questions: ReadonlyArray<BotQuestion>;
  readonly rows: ReadonlyArray<{ readonly item: OrchestrationV2TurnItem }>;
  readonly history: BotHistory;
}): ReadonlyMap<string, ReadonlyArray<BotQuestion>> {
  const byMessage = new Map<string, BotQuestion[]>();
  for (const question of input.questions) {
    const step = botQuestionMessageStep({ question, rows: input.rows, history: input.history });
    if (step._tag !== "found") continue;
    const shown = byMessage.get(step.item.id);
    if (shown === undefined) byMessage.set(step.item.id, [question]);
    else shown.push(question);
  }
  return byMessage;
}

// ponytail: pages one older history page at a time; a question far back stops at this cap.
const MAX_QUESTION_HISTORY_PAGES = 20;

/** Loads the bot's history until the message a question shows under is in it, or null. */
export async function findBotQuestionMessage(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly details: Pick<
    ReturnType<typeof createEnvironmentThreadDetailAtoms>,
    "timelineVisibleTurnItemsAtom" | "historyAtom"
  >;
  readonly loadEarlier: ReturnType<typeof createThreadEnvironmentAtoms>["loadEarlierHistory"];
  readonly thread: ScopedThreadRef;
  readonly question: BotQuestion;
}): Promise<OrchestrationV2TurnItem | null> {
  const { registry, details, thread } = input;
  for (let page = 0; ; page += 1) {
    const step = botQuestionMessageStep({
      question: input.question,
      rows: registry.get(details.timelineVisibleTurnItemsAtom(thread)),
      history: registry.get(details.historyAtom(thread)),
    });
    if (step._tag === "found") return step.item;
    if (step._tag === "missing" || page === MAX_QUESTION_HISTORY_PAGES) return null;
    const result = await runAtomCommand(
      registry,
      input.loadEarlier,
      {
        environmentId: thread.environmentId,
        input: {
          threadId: thread.threadId,
          ...(step.gapSeamItemId === undefined ? {} : { gapSeamItemId: step.gapSeamItemId }),
        },
      },
      { label: "load bot question history", reportFailure: false },
    );
    if (result._tag !== "Success" || result.value._tag !== "loaded") return null;
  }
}

/** The id a conversation row uses for a bot message: its message id, or a sent message's item id. */
export const botMessageSourceId = (item: OrchestrationV2TurnItem): string =>
  item.type === "assistant_message" ? item.messageId : item.id;

/** The bot's work panel shows the agents it started, its questions, its to-do list, or its token usage. */
export const BotWorkTab = Schema.Literals(["coding", "questions", "todos", "tokens"]);
export type BotWorkTab = typeof BotWorkTab.Type;

export const BOT_SETTLED_AGENT_LIMIT = 20;
export const BOT_SETTLED_AGENT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export type BotAgentGroup = "needsYou" | "running" | "mergeWaiting" | "finished" | "settled";

/** Where an agent's thread is listed, from its row status, pull request, and settlement. */
export function botAgentGroup(input: {
  readonly status: ThreadListStatus;
  readonly openPullRequest: boolean;
  readonly settled?: boolean;
}): BotAgentGroup {
  switch (input.status) {
    case "approval":
    case "input":
    case "action":
    case "request":
      return "needsYou";
    case "preparing":
    case "working":
    case "waiting":
      return "running";
    case "failed":
    case "limited":
      return input.settled ? "settled" : "needsYou";
    case "connecting":
    case "reconnecting":
    case "offline":
      return input.settled ? "settled" : "running";
    case "ready":
      if (input.settled) return "settled";
      return input.openPullRequest ? "mergeWaiting" : "finished";
  }
}

export interface BotThreadAgent {
  readonly status: ThreadListStatus;
  readonly group: BotAgentGroup;
  /** Why the latest run failed, while the thread shows that failure. */
  readonly failure: string | null;
}

/**
 * A launched thread as the work panel lists it: always its latest run's state. Thread lists show a
 * failure the user has seen as ready, and any client showing the thread counts as seeing it, such
 * as the main pane behind the bot pane, so a resumed run's failure there looked finished at once.
 */
export function botThreadAgent(shell: EnvironmentThreadShell): BotThreadAgent {
  const status = resolveThreadListStatus(shell);
  const group = botAgentGroup({
    status,
    openPullRequest:
      resolveThreadCurrentPullRequestLink(shell.pullRequests)?.snapshot?.state === "open",
    settled: shell.settledOverride === "settled",
  });
  return {
    status,
    group,
    failure:
      group === "needsYou" && (status === "failed" || status === "limited")
        ? (shell.runtime?.lastError ?? null)
        : null,
  };
}

export interface BotTaskAgent {
  readonly group: BotAgentGroup;
  /** When the task's thread was settled, or null when unsettled or unrecorded. */
  readonly settledAt: string | null;
}

/**
 * Where a delegated task or provider subagent is listed. A finished task whose local or remote
 * child thread has settled moves to `settled`; one still active or asking the user stays above.
 */
export function botTaskAgent(input: {
  readonly active: boolean;
  readonly asksUser: boolean;
  readonly settledOverride: "settled" | "active" | null | undefined;
  readonly settledAt: string | null | undefined;
}): BotTaskAgent {
  if (input.asksUser) return { group: "needsYou", settledAt: null };
  if (input.active) return { group: "running", settledAt: null };
  if (input.settledOverride === "settled") {
    return { group: "settled", settledAt: input.settledAt ?? null };
  }
  return { group: "finished", settledAt: null };
}

export interface BotSettledPartition<A> {
  /** Settled within the age window, newest settled first, capped at `limit`. */
  readonly visible: ReadonlyArray<A>;
  /** Remaining settled items (beyond `limit` or outside the age window), newest settled first. */
  readonly hidden: ReadonlyArray<A>;
  /** All settled items (`visible` followed by `hidden`), newest settled first. */
  readonly all: ReadonlyArray<A>;
}

/**
 * Splits settled coding agents into the initially shown slice (settled within `maxAgeMs` and at
 * most `limit` items, newest settled first) and the folded remainder behind "Show N more".
 * Items without a valid `settledAt` timestamp never pass the age window and go to `hidden`.
 */
export function partitionBotSettledAgents<
  A extends {
    readonly key: string;
    readonly at: number;
    readonly settledAt: number | null;
  },
>(
  items: ReadonlyArray<A>,
  options: {
    readonly nowMs: number;
    readonly limit?: number;
    readonly maxAgeMs?: number;
  },
): BotSettledPartition<A> {
  const limit = options.limit ?? BOT_SETTLED_AGENT_LIMIT;
  const maxAgeMs = options.maxAgeMs ?? BOT_SETTLED_AGENT_MAX_AGE_MS;
  const cutoffMs = options.nowMs - maxAgeMs;
  const sorted = [...items].sort((left, right) => {
    const leftSettled =
      left.settledAt !== null && Number.isFinite(left.settledAt) ? left.settledAt : null;
    const rightSettled =
      right.settledAt !== null && Number.isFinite(right.settledAt) ? right.settledAt : null;
    if ((leftSettled !== null) !== (rightSettled !== null)) return leftSettled !== null ? -1 : 1;
    const leftTime = leftSettled ?? left.at;
    const rightTime = rightSettled ?? right.at;
    if (rightTime !== leftTime) return rightTime - leftTime;
    if (right.at !== left.at) return right.at - left.at;
    return left.key < right.key ? -1 : left.key > right.key ? 1 : 0;
  });
  const visible: A[] = [];
  const hidden: A[] = [];
  for (const item of sorted) {
    const withinWindow =
      item.settledAt !== null && Number.isFinite(item.settledAt) && item.settledAt >= cutoffMs;
    if (withinWindow && visible.length < limit) visible.push(item);
    else hidden.push(item);
  }
  return { visible, hidden, all: sorted };
}

/**
 * A thread the bot started with `t3_thread_launch`. The launch records no caller on the thread,
 * but it puts the thread in the bot's group, on this machine and on a linked one. Delegated tasks
 * are left out: the bot's own subagent records list them.
 */
export function isBotLaunchedThread(
  thread: Pick<
    OrchestrationV2ThreadShell,
    "createdBy" | "creationSource" | "group" | "lineage" | "delegatedFrom"
  >,
  botGroupId: string | null,
): boolean {
  return (
    botGroupId !== null &&
    thread.group?.id === botGroupId &&
    thread.createdBy === "agent" &&
    thread.creationSource === "mcp" &&
    thread.lineage.relationshipToParent !== "subagent" &&
    thread.delegatedFrom == null
  );
}
