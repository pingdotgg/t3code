import { ORCHESTRATION_CACHE_SCHEMA_VERSION } from "@t3tools/client-runtime/platform";
import type {
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

/**
 * Raise the last digit when the stored form below changes. A row from another version is ignored,
 * and a shell cache this app cannot read must not leave its list rows behind.
 */
export const HOME_SHELL_VERSION = ORCHESTRATION_CACHE_SCHEMA_VERSION * 100 + 1;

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

// A contract that adds a required field fails to compile here, and older rows then lack the field.
const THREAD_KEYS = keysOf<RequiredKey<Thread>>({
  createdBy: true,
  creationSource: true,
  id: true,
  projectId: true,
  title: true,
  providerInstanceId: true,
  modelSelection: true,
  runtimeMode: true,
  interactionMode: true,
  branch: true,
  worktreePath: true,
  lineage: true,
  forkedFrom: true,
  activeProviderThreadId: true,
  latestRunId: true,
  activeRunId: true,
  status: true,
  pendingRuntimeRequest: true,
  latestVisibleMessage: true,
  latestUserMessageAt: true,
  hasActionableProposedPlan: true,
  itemCount: true,
  visibleItemCount: true,
  createdAt: true,
  updatedAt: true,
  archivedAt: true,
  settledOverride: true,
  settledAt: true,
  deletedAt: true,
});
const PROJECT_KEYS = keysOf<RequiredKey<Project>>({
  id: true,
  title: true,
  workspaceRoot: true,
  defaultModelSelection: true,
  scripts: true,
  createdAt: true,
  updatedAt: true,
});

/**
 * The shell's list rows, without the large fields that the full shell brings a moment later: pull
 * request links, which that one fills in late too, and open counts, which only search ranks by.
 * Lists keep a row whose other fields are equal, so leaving out more would redraw every row then.
 */
export function writeHomeShell(shell: OrchestrationV2ShellSnapshot): string {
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

const isComplete = (row: object, keys: ReadonlyArray<string>) =>
  keys.every((key) => (row as Record<string, unknown>)[key] !== undefined);

/**
 * What `writeHomeShell` stored. It runs before the first screen draws, so in place of a schema it
 * only checks that no required field is missing. Throws when one is.
 */
export function readHomeShell(text: string): OrchestrationV2ShellSnapshot {
  const shell = JSON.parse(text) as Omit<OrchestrationV2ShellSnapshot, "threads"> & {
    readonly threads: ReadonlyArray<{ -readonly [K in keyof Thread]: Thread[K] }>;
  };
  if (
    !shell.projects.every((project) => isComplete(project, PROJECT_KEYS)) ||
    !shell.threads.every((thread) => isComplete(thread, THREAD_KEYS))
  ) {
    throw new Error("The stored list rows are incomplete.");
  }
  for (const thread of shell.threads) {
    for (const key of DATE_KEYS) {
      const time: unknown = thread[key];
      if (typeof time === "number") thread[key] = DateTime.makeUnsafe(time);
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
