import type { EnvironmentId, MessageId, OrchestrationV2ThreadShell } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";

import type { StartThreadTurnInput } from "../operations/commands.ts";
import { resolveThreadCurrentPullRequestLink } from "../threadPullRequests.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { resolveThreadListStatus, type ThreadListStatus } from "./threadStatus.ts";

// The bot folder's hooks own these files. T3 only reads them, so a format it does not know
// shows as unreadable (to-dos, questions) or as no link (runs) instead of failing.
export const BOT_TODO_FILE = "TODO.json";
export const BOT_QUESTIONS_FILE = "QUESTIONS.json";
export const botTodoRunsFile = (todoId: string) => `workspace/tracking/${todoId}.json`;

const BotTodoRecord = Schema.Struct({
  id: Schema.String,
  parentId: Schema.NullOr(Schema.String),
  text: Schema.String,
  status: Schema.Literals(["open", "doing", "waiting", "done", "cancelled"]),
  dueAt: Schema.NullOr(Schema.String),
});
type BotTodoRecord = typeof BotTodoRecord.Type;

const decodeTodos = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(BotTodoRecord)));
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

export interface BotTodo extends BotTodoRecord {
  /** 1 when it is listed right under its parent, which only happens in the parent's group. */
  readonly depth: 0 | 1;
}

export interface BotTodoGroups {
  readonly waiting: ReadonlyArray<BotTodo>;
  readonly active: ReadonlyArray<BotTodo>;
  /** Done and cancelled, the last added first. The file records no completion time. */
  readonly closed: ReadonlyArray<BotTodo>;
}

const todoGroup = (status: BotTodoRecord["status"]): keyof BotTodoGroups =>
  status === "waiting" ? "waiting" : status === "open" || status === "doing" ? "active" : "closed";

/** Null when the contents are not the to-do list this build knows. */
export function parseBotTodoGroups(contents: string): BotTodoGroups | null {
  const records = Option.getOrNull(decodeTodos(contents));
  if (records === null) return null;
  const groups = {
    waiting: [] as BotTodo[],
    active: [] as BotTodo[],
    closed: [] as BotTodo[],
  };
  const childrenOf = new Map<string, BotTodoRecord[]>();
  const ids = new Set(records.map((record) => record.id));
  for (const record of records) {
    if (record.parentId === null || !ids.has(record.parentId)) continue;
    const children = childrenOf.get(record.parentId);
    if (children) children.push(record);
    else childrenOf.set(record.parentId, [record]);
  }
  const placed = new Set<string>();
  const place = (record: BotTodoRecord, parent: BotTodoRecord | null) => {
    if (placed.has(record.id)) return;
    placed.add(record.id);
    const group = todoGroup(record.status);
    groups[group].push({
      ...record,
      depth: parent !== null && todoGroup(parent.status) === group ? 1 : 0,
    });
    for (const child of childrenOf.get(record.id) ?? []) place(child, record);
  };
  for (const record of records) {
    if (record.parentId === null || !ids.has(record.parentId)) place(record, null);
  }
  // A cycle has no top-level entry; its to-dos still show.
  for (const record of records) place(record, null);
  groups.closed.reverse();
  return groups;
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

/** The bot's work panel shows the agents it started, its questions, its to-do list, or its token usage. */
export const BotWorkTab = Schema.Literals(["coding", "questions", "todos", "tokens"]);
export type BotWorkTab = typeof BotWorkTab.Type;

export type BotAgentGroup = "needsYou" | "running" | "mergeWaiting" | "finished";

/** Where an agent's thread is listed, from its row status and its pull request. */
export function botAgentGroup(input: {
  readonly status: ThreadListStatus;
  readonly openPullRequest: boolean;
}): BotAgentGroup {
  switch (input.status) {
    case "approval":
    case "input":
    case "action":
    case "request":
    case "failed":
    case "limited":
      return "needsYou";
    case "preparing":
    case "working":
    case "waiting":
    case "connecting":
    case "reconnecting":
    case "offline":
      return "running";
    case "ready":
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
  return {
    status,
    group: botAgentGroup({
      status,
      openPullRequest:
        resolveThreadCurrentPullRequestLink(shell.pullRequests)?.snapshot?.state === "open",
    }),
    failure:
      status === "failed" || status === "limited" ? (shell.runtime?.lastError ?? null) : null,
  };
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
