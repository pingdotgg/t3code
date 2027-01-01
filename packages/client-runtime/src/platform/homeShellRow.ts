import type {
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { ORCHESTRATION_CACHE_SCHEMA_VERSION, ShellCacheOrigin } from "./orchestrationCache.ts";
import type * as Persistence from "./persistence.ts";

/**
 * Raise the last digit when the stored form below changes. A row from another version is ignored,
 * and a shell cache this app cannot read must not leave its list rows behind.
 */
export const HOME_SHELL_VERSION = ORCHESTRATION_CACHE_SCHEMA_VERSION * 100 + 2;

type Thread = OrchestrationV2ThreadShell;
type Project = OrchestrationV2ShellSnapshot["projects"][number];
type KeysWith<A, Value> = {
  [K in keyof A]-?: Extract<A[K], Value> extends never ? never : K;
}[keyof A];
type RequiredKey<A> = Exclude<keyof A, KeysWith<A, undefined>>;
const keysOf = <K extends PropertyKey>(keys: Record<K, true>) =>
  Object.keys(keys) as ReadonlyArray<string> as ReadonlyArray<K>;

// Stored as epoch milliseconds. Reading thousands of ISO strings takes longer than the JSON.
const DATE_KEYS = keysOf<KeysWith<Thread, DateTime.Utc>>({
  latestRunRequestedAt: true,
  latestRunStartedAt: true,
  latestRunCompletedAt: true,
  activityRunStartedAt: true,
  latestUserMessageAt: true,
  latestUserAuthoredMessageAt: true,
  createdAt: true,
  updatedAt: true,
  archivedAt: true,
  settledAt: true,
  unsettledAt: true,
  snoozedUntil: true,
  snoozedAt: true,
  pinnedAt: true,
  autoSettleDisabledAt: true,
  activeOrderAt: true,
  lastResultAt: true,
  lastVisitedAt: true,
  deletedAt: true,
});

/** What `typeof` gives for the stored field, or whether it can be null. */
type Stored<Value> = null extends Value
  ? "nullable"
  : Value extends string
    ? "string"
    : Value extends number | DateTime.Utc
      ? "number"
      : Value extends boolean
        ? "boolean"
        : "object";
const fieldsOf = <A>(fields: { readonly [K in RequiredKey<A>]: Stored<A[K]> }) =>
  Object.entries<string>(fields);

// A contract that adds a required field fails to compile here, and older rows then lack the field.
const THREAD_FIELDS = fieldsOf<Thread>({
  createdBy: "string",
  creationSource: "string",
  id: "string",
  projectId: "string",
  title: "string",
  providerInstanceId: "string",
  modelSelection: "object",
  runtimeMode: "string",
  interactionMode: "string",
  branch: "nullable",
  worktreePath: "nullable",
  lineage: "object",
  forkedFrom: "nullable",
  activeProviderThreadId: "nullable",
  latestRunId: "nullable",
  activeRunId: "nullable",
  status: "string",
  pendingRuntimeRequest: "nullable",
  latestVisibleMessage: "nullable",
  latestUserMessageAt: "nullable",
  hasActionableProposedPlan: "boolean",
  itemCount: "number",
  visibleItemCount: "number",
  createdAt: "number",
  updatedAt: "number",
  archivedAt: "nullable",
  settledOverride: "nullable",
  settledAt: "nullable",
  deletedAt: "nullable",
});
const PROJECT_FIELDS = fieldsOf<Project>({
  id: "string",
  title: "string",
  workspaceRoot: "string",
  defaultModelSelection: "nullable",
  scripts: "object",
  createdAt: "string",
  updatedAt: "string",
});

/**
 * The shell without the large fields that the stored one brings once the launch is over: pull
 * request links, open counts, which only search ranks by, and archived threads. Everything else is
 * here with the shell's origin, since a connection resumes from these rows.
 */
export function writeHomeShell(shell: Persistence.CachedShellSnapshot): string {
  const threads = shell.threads.map((thread) => {
    const { pullRequests: _pullRequests, opens: _opens, ...row } = thread;
    const stored: Record<string, unknown> = row;
    for (const key of DATE_KEYS) {
      const time = thread[key];
      if (time) stored[key] = DateTime.toEpochMillis(time);
    }
    return stored;
  });
  return JSON.stringify({ ...shell, threads, archivedThreads: [] });
}

/** Times inside a field are ISO text in JSON. */
const withTime = <A extends object, K extends KeysWith<A, DateTime.Utc>>(
  value: A | null | undefined,
  key: K,
) => (value ? { ...value, [key]: DateTime.makeUnsafe(value[key] as DateTime.Utc) } : value);

const isComplete = (row: object, fields: ReadonlyArray<readonly [string, string]>) =>
  fields.every(([key, type]) => {
    const value = (row as Record<string, unknown>)[key];
    return type === "nullable" ? value !== undefined : value !== null && typeof value === type;
  });

/** Optional, but the tag filter reads every one. */
const isTagList = (tags: unknown) =>
  tags === undefined || (Array.isArray(tags) && tags.every((tag) => typeof tag === "string"));

const isOrigin = Schema.is(ShellCacheOrigin);

/**
 * What `writeHomeShell` stored. It runs before the first screen draws, so in place of a schema it
 * only checks what drawing a row would throw on: that each required field is there with its type,
 * and that times are times. Throws when one is not.
 */
export function readHomeShell(text: string): Persistence.CachedShellSnapshot {
  const shell = JSON.parse(text) as Omit<Persistence.CachedShellSnapshot, "threads"> & {
    readonly threads: ReadonlyArray<{ -readonly [K in keyof Thread]: Thread[K] }>;
  };
  if (
    (shell.origin !== undefined && !isOrigin(shell.origin)) ||
    !shell.projects.every((project) => isComplete(project, PROJECT_FIELDS)) ||
    !shell.threads.every((thread) => isComplete(thread, THREAD_FIELDS) && isTagList(thread.tags))
  ) {
    throw new Error("The stored list rows are incomplete.");
  }
  for (const thread of shell.threads) {
    for (const key of DATE_KEYS) {
      const time: unknown = thread[key];
      if (typeof time === "number") thread[key] = DateTime.makeUnsafe(time);
      else if (time !== null && time !== undefined) throw new Error(`${key} is not a time.`);
    }
    if (thread.pendingRuntimeRequest) {
      thread.pendingRuntimeRequest = withTime(thread.pendingRuntimeRequest, "createdAt")!;
    }
    if (thread.latestVisibleMessage) {
      thread.latestVisibleMessage = withTime(thread.latestVisibleMessage, "updatedAt")!;
    }
    if (thread.titleRegeneration) {
      thread.titleRegeneration = withTime(thread.titleRegeneration, "startedAt");
    }
    if (thread.lastTitleRegeneration) {
      thread.lastTitleRegeneration = withTime(thread.lastTitleRegeneration, "completedAt");
    }
  }
  return shell;
}
