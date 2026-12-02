import type { OrchestrationV2ThreadShell, ThreadId } from "@t3tools/contracts";
import {
  formatThreadStatus,
  isCheckCommand,
  lastMessageLine,
  threadStatusDigest,
  type ThreadStatusDigest,
  type ThreadStatusExtras,
} from "@t3tools/shared/threadStatus";
import * as Effect from "effect/Effect";

import type {
  ProjectionRecordField,
  ProjectionRecordFilter,
  ProjectionRecords,
} from "./ProjectionStore.ts";

/** Children read per status; a lead with more shows counts for these and says how many it left out. */
const MAX_CHILDREN_READ = 40;

/** The projection reads a status needs; the store, the orchestrator and thread management all have them. */
export interface ThreadStatusReads<E> {
  readonly getThreadShell: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2ThreadShell | null, E>;
  readonly listAppOwnedChildThreadIds: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<ThreadId>, E>;
  readonly getThreadRecords: <K extends ProjectionRecordField>(
    threadId: ThreadId,
    fields: ReadonlyArray<K>,
    filter?: ProjectionRecordFilter,
  ) => Effect.Effect<ProjectionRecords<K>, E>;
}

export interface ThreadStatusReport {
  readonly shell: OrchestrationV2ThreadShell;
  readonly digest: ThreadStatusDigest;
  readonly text: string;
}

/** The latest run's last agent line and last test or check command: bounded to one run. */
const latestRunExtras = Effect.fn("ThreadStatusReader.latestRunExtras")(function* <E>(
  threads: ThreadStatusReads<E>,
  shell: OrchestrationV2ThreadShell,
) {
  if (shell.latestRunId === null) return {} satisfies ThreadStatusExtras;
  const records = yield* threads.getThreadRecords(shell.id, ["messages", "turnItems"], {
    messageRoles: ["assistant"],
    messageRunIds: [shell.latestRunId],
    turnItemRunIds: [shell.latestRunId],
    turnItemTypes: ["command_execution"],
  });
  const lastLine = lastMessageLine(records.messages.findLast((message) => message.text)?.text);
  const check = records.turnItems.findLast(
    (item) => item.type === "command_execution" && isCheckCommand(item.input),
  );
  return {
    lastLine,
    lastCheck:
      check?.type === "command_execution"
        ? { command: check.input, exitCode: check.exitCode ?? null }
        : null,
  } satisfies ThreadStatusExtras;
});

/**
 * T3's answer to "where are we": the thread's brief, pull requests and checks, children, background
 * work and last check, from records it already holds. Null for a missing or deleted thread.
 */
export const readThreadStatus = Effect.fn("ThreadStatusReader.read")(function* <E>(
  threads: ThreadStatusReads<E>,
  threadId: ThreadId,
  options: {
    readonly nowMs: number;
    readonly link?: (threadId: ThreadId, title: string) => string;
    /** Skip the message and command reads, as a turn note listing many threads does. */
    readonly shellOnly?: boolean;
  },
) {
  const shell = yield* threads.getThreadShell(threadId);
  if (shell === null || shell.deletedAt !== null) return null;
  const childIds = yield* threads.listAppOwnedChildThreadIds(threadId);
  const childShells = yield* Effect.forEach(
    childIds.slice(-MAX_CHILDREN_READ),
    (childId) => threads.getThreadShell(childId),
    { concurrency: 8 },
  );
  const children = childShells.flatMap((child) =>
    child === null || child.deletedAt !== null
      ? []
      : [
          {
            shell: child,
            ...(options.link === undefined ? {} : { link: options.link(child.id, child.title) }),
          },
        ],
  );
  const extras = options.shellOnly ? {} : yield* latestRunExtras(threads, shell);
  const digest = threadStatusDigest({ shell, children, extras, nowMs: options.nowMs });
  const omitted = childIds.length - childShells.length;
  const text = formatThreadStatus(
    digest,
    options.link === undefined ? {} : { link: options.link(shell.id, shell.title) },
  );
  return {
    shell,
    digest,
    text: omitted > 0 ? `${text}\n(${omitted} older subagents not shown)` : text,
  } satisfies ThreadStatusReport;
});
