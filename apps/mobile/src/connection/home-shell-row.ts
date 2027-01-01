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
type DateKey = {
  [K in keyof Thread]-?: Extract<Thread[K], DateTime.Utc> extends never ? never : K;
}[keyof Thread];

// Stored as epoch milliseconds. Reading thousands of ISO strings takes longer than the JSON.
const DATE_KEYS = Object.keys({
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
} satisfies Record<DateKey, true>) as ReadonlyArray<DateKey>;

/**
 * The shell's list rows, without what is large or read only once a thread is open. The full shell
 * brings that a moment later. Keeps nulls: a field that is absent can mean something else, and
 * `JSON.parse` builds a whole row several times faster than code can add the missing keys.
 */
export function writeHomeShell(shell: OrchestrationV2ShellSnapshot): string {
  const threads = shell.threads.map((thread) => {
    const {
      pullRequests: _pullRequests,
      opens: _opens,
      toolOverrides: _toolOverrides,
      lastTitleRegeneration: _lastTitleRegeneration,
      ...row
    } = thread;
    const stored: Record<string, unknown> = {
      ...row,
      activeProviderThreadId: null,
      latestVisibleMessage: null,
    };
    for (const key of DATE_KEYS) {
      const time = thread[key];
      if (time) stored[key] = DateTime.toEpochMillis(time);
    }
    return stored;
  });
  return JSON.stringify({ ...shell, threads, archivedThreads: [] });
}

/** What `writeHomeShell` stored, without a schema pass: this version of the app wrote it. */
export function readHomeShell(text: string): OrchestrationV2ShellSnapshot {
  const shell = JSON.parse(text) as Omit<OrchestrationV2ShellSnapshot, "threads"> & {
    readonly threads: ReadonlyArray<{ -readonly [K in keyof Thread]: Thread[K] }>;
  };
  for (const thread of shell.threads) {
    for (const key of DATE_KEYS) {
      const time: unknown = thread[key];
      if (typeof time === "number") thread[key] = DateTime.makeUnsafe(time);
    }
    // Times inside a field are ISO text in JSON.
    if (thread.pendingRuntimeRequest) {
      const { createdAt, ...request } = thread.pendingRuntimeRequest;
      thread.pendingRuntimeRequest = { ...request, createdAt: DateTime.makeUnsafe(createdAt) };
    }
    if (thread.titleRegeneration) {
      const { requestId, startedAt } = thread.titleRegeneration;
      thread.titleRegeneration = { requestId, startedAt: DateTime.makeUnsafe(startedAt) };
    }
  }
  return shell;
}
