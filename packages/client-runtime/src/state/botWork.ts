import type { OrchestrationV2ThreadShell } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { resolveThreadCurrentPullRequestLink } from "../threadPullRequests.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { resolveThreadListStatus, type ThreadListStatus } from "./threadStatus.ts";

// The bot folder's hooks own both files. T3 only reads them, so a format it does not know
// shows as unreadable (to-dos) or as no link (runs) instead of failing.
export const BOT_TODO_FILE = "TODO.json";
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

/** The bot's work panel shows its to-do list, the agents it started, or its token usage. */
export const BotWorkTab = Schema.Literals(["todos", "coding", "tokens"]);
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
