import type { ApplicationStoredEvent } from "@t3tools/contracts/applicationEvent";
import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationProjectShell,
  OrchestrationProjectShell as ProjectShellSchema,
} from "@t3tools/contracts/orchestrationProject";
import {
  type OrchestrationV2OlderSettledCount,
  type OrchestrationV2OlderSettledThreads,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadShellPatch,
  type OrchestrationV2ThreadShellSnapshot,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2StoredEvent,
  isListedThreadLineage,
  isLiveSubagentShell,
  isMovedThreadId,
  isOlderSettledThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { turnItemCanChangeUserWait } from "@t3tools/shared/agentAwareness";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- a synchronous digest of a few project rows.
import * as NodeCrypto from "node:crypto";
import type * as Arr from "effect/Array";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import type * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import { bufferLatestLiveStream } from "./LiveStreamBudget.ts";
import type { ActiveShellIndexEntry } from "./ProjectionStore.ts";
import type { ShellChanges } from "./ShellChangeLog.ts";

type ShellDelta = Extract<OrchestrationV2ShellStreamItem, { readonly sequence: number }>;

export const SHELL_EVENT_BATCH_SIZE = 512;
// Bound the fallback replay by both event count and bytes. A single tool payload can be large.
const SHELL_RESUME_MAX_GAP = 1_000;
const SHELL_REPLAY_PAYLOAD_BUDGET_BYTES = 8 * 1024 * 1024;
// A changed row costs what a snapshot row does, about 1.6 KB decoded. A busy host's trimmed
// snapshot (the 25 newest settled threads plus every open one) is about 50 rows, so a cursor with
// more rows to send after it takes the snapshot. One replay batch reads all of them.
const SHELL_RESUME_MAX_CHANGED_ROWS = 50;

/**
 * How a shell resume catches up from a cursor: replay the events through `throughSequence`, read
 * the current rows of what changed through it, or take a snapshot.
 */
export type ShellResumePlan =
  | { readonly kind: "snapshot" }
  | { readonly kind: "events"; readonly throughSequence: number }
  | ({ readonly kind: "changes" } & ShellChanges);

/** The changes after a cursor, or undefined when the log misses one or too many would be sent. */
const sendableShellChanges = Effect.fnUntraced(function* <E, R>(
  events: Pick<OrchestrationEventStore.OrchestrationEventStore["Service"], "shellChangesAfter">,
  afterSequence: number,
  listActiveSubagentThreadIds: Effect.Effect<ReadonlyArray<ThreadId>, E, R>,
) {
  const found = yield* events.shellChangesAfter(afterSequence);
  if (found === undefined || found.changes.length <= SHELL_RESUME_MAX_CHANGED_ROWS) return found;
  // Replay drops these only when the thread is an active subagent.
  const transcriptOnly = found.changes.flatMap((change) =>
    "aggregateKind" in change || change.subagentSequence > afterSequence ? [] : [change.threadId],
  );
  const sentRows = found.changes.length - transcriptOnly.length;
  if (sentRows > SHELL_RESUME_MAX_CHANGED_ROWS) return undefined;
  const subagentThreadIds = new Set(yield* listActiveSubagentThreadIds);
  const otherRows = transcriptOnly.filter((threadId) => !subagentThreadIds.has(threadId)).length;
  return sentRows + otherRows > SHELL_RESUME_MAX_CHANGED_ROWS ? undefined : found;
});

/**
 * Plans a shell resume from a cursor. The socket resume and the HTTP snapshot's `resumeFrom` ask
 * the same question, so a client the route tells to resume is not refused by the socket.
 */
export const planShellResume = Effect.fnUntraced(function* <E, R>(
  events: Pick<
    OrchestrationEventStore.OrchestrationEventStore["Service"],
    "prunedThroughSequence" | "getReplayStats" | "shellChangesAfter" | "holdsCursor"
  >,
  afterSequence: number,
  headSequence: number,
  listActiveSubagentThreadIds: Effect.Effect<ReadonlyArray<ThreadId>, E, R>,
  eventLogId?: string,
) {
  if (!events.holdsCursor({ sequence: afterSequence, eventLogId })) {
    return { kind: "snapshot" } satisfies ShellResumePlan;
  }
  // A cursor at the head missed nothing, even where pruning has passed the head.
  if (afterSequence === headSequence) {
    return { kind: "events", throughSequence: headSequence } satisfies ShellResumePlan;
  }
  const replayGap = headSequence - afterSequence;
  if (replayGap < 0) return { kind: "snapshot" } satisfies ShellResumePlan;
  // The log already coalesced one batch. Across batches a parent may appear both before and
  // after a waking child. Keeping only its last update would force a snapshot in guardShellChains.
  if (replayGap <= SHELL_EVENT_BATCH_SIZE) {
    const changes = yield* sendableShellChanges(events, afterSequence, listActiveSubagentThreadIds);
    if (changes?.throughSequence === headSequence) {
      return { kind: "changes", ...changes } satisfies ShellResumePlan;
    }
  }
  if (replayGap <= SHELL_RESUME_MAX_GAP && afterSequence >= (yield* events.prunedThroughSequence)) {
    const stats = yield* events.getReplayStats({ afterSequence, throughSequence: headSequence });
    if (stats.rawPayloadBytes <= SHELL_REPLAY_PAYLOAD_BUDGET_BYTES) {
      return { kind: "events", throughSequence: headSequence } satisfies ShellResumePlan;
    }
    yield* Effect.logDebug("orchestration replay over its payload budget", {
      afterSequence,
      headSequence,
      replayGap,
      eventCount: stats.eventCount,
      payloadBytes: stats.rawPayloadBytes,
      payloadBudgetBytes: SHELL_REPLAY_PAYLOAD_BUDGET_BYTES,
    });
  }
  // Past the event caps, one current row per changed project or thread still catches up. The log
  // must hold the head read above: a commit it never recorded could be pruned before the tail
  // reads it from the database.
  const changes = yield* sendableShellChanges(events, afterSequence, listActiveSubagentThreadIds);
  return changes === undefined || changes.throughSequence < headSequence
    ? ({ kind: "snapshot" } satisfies ShellResumePlan)
    : ({ kind: "changes", ...changes } satisfies ShellResumePlan);
});

/**
 * Answers a client that asks for the shell with the cursor of the rows it holds: `resumable`
 * when the socket can replay from that cursor, so the client keeps its rows, else the snapshot.
 */
export const loadShellUnlessResumable = Effect.fnUntraced(function* <A, E, R, E2, R2>(input: {
  readonly events: Pick<
    OrchestrationEventStore.OrchestrationEventStore["Service"],
    | "prunedThroughSequence"
    | "getReplayStats"
    | "shellChangesAfter"
    | "holdsCursor"
    | "latestApplicationSequence"
  >;
  readonly resumeFrom: number | undefined;
  readonly eventLogId: string | undefined;
  readonly listActiveSubagentThreadIds: Effect.Effect<ReadonlyArray<ThreadId>, E2, R2>;
  readonly loadSnapshot: Effect.Effect<A, E, R>;
}) {
  if (
    input.resumeFrom !== undefined &&
    (yield* planShellResume(
      input.events,
      input.resumeFrom,
      yield* input.events.latestApplicationSequence,
      input.listActiveSubagentThreadIds,
      input.eventLogId,
    )).kind !== "snapshot"
  ) {
    return { resumable: true as const };
  }
  return yield* input.loadSnapshot;
});

/**
 * Names the repository identities a list of project shells carries. A client sends back the one
 * its HTTP snapshot had, and a resume that computes the same one skips its marked snapshot.
 */
export function projectIdentitiesDigest(
  projects: ReadonlyArray<Pick<OrchestrationProjectShell, "id" | "repositoryIdentity">>,
): string {
  const hash = NodeCrypto.createHash("sha256");
  for (const project of projects) {
    hash.update(JSON.stringify([project.id, project.repositoryIdentity ?? null]));
  }
  return hash.digest("base64url");
}

/**
 * The resolved roots a resume sends. A client that names the current identities holds them
 * already, but it keeps a cached identity over an absent one, so a root resolved to no identity
 * still goes out.
 */
export function resumeIdentityRoots(input: {
  readonly projects: ReadonlyArray<
    Pick<OrchestrationProjectShell, "id" | "workspaceRoot" | "repositoryIdentity">
  >;
  readonly resolvedRepositoryIdentityRoots: ReadonlyArray<string>;
  readonly knownProjectIdentities: string | undefined;
}): ReadonlyArray<string> {
  if (input.knownProjectIdentities !== projectIdentitiesDigest(input.projects)) {
    return input.resolvedRepositoryIdentityRoots;
  }
  const withoutIdentity = new Set(
    input.projects.flatMap((project) =>
      project.repositoryIdentity == null ? [project.workspaceRoot] : [],
    ),
  );
  return input.resolvedRepositoryIdentityRoots.filter((root) => withoutIdentity.has(root));
}

/** Snapshots, synchronization, and enrichment markers must bypass full-state coalescing. */
export const bufferShellLiveStream = <E, R>(
  source: Stream.Stream<ShellDelta, E, R>,
  limits?: { readonly maxItems?: number; readonly maxSerializedBytes?: number },
) =>
  bufferLatestLiveStream(
    source,
    (item) => {
      switch (item.kind) {
        case "cursor":
          return "cursor";
        case "project.updated":
          return `project:${item.project.id}`;
        case "project.removed":
          return `project:${item.projectId}`;
        case "thread.updated":
          return `thread:${item.location}:${item.thread.id}`;
        case "thread.patched":
          return `thread:${item.location}:${item.threadId}`;
        case "thread.removed":
          return `thread:${item.location}:${item.threadId}`;
      }
    },
    limits,
  );

function buildActiveShellSnapshot(input: {
  readonly projects: ReadonlyArray<OrchestrationProjectShell>;
  readonly threads: OrchestrationV2ThreadShellSnapshot;
  readonly snapshotSequence: number;
}): OrchestrationV2ShellSnapshot {
  return {
    schemaVersion: input.threads.schemaVersion,
    snapshotSequence: input.snapshotSequence,
    projects: input.projects,
    threads: input.threads.threads,
    archivedThreads: [],
  };
}

type ShellTrimRow = Pick<
  OrchestrationV2ThreadShell,
  "id" | "projectId" | "lineage" | "settledOverride" | "settledAt"
> & { readonly hasRemoteTasks?: boolean };

/**
 * What a subscriber's trims read across every active row. Computed from full shells or from the
 * store's index, so a snapshot read only for the rows it sends trims the same way.
 */
interface ShellTrimFacts {
  readonly subagentThreadIds: Set<string>;
  /** Only the store's index knows these; shells alone leave it empty. */
  readonly remoteTaskParentIds: ReadonlySet<string>;
  /**
   * The parent and root of every subagent with children of its own. Snapshots once kept those
   * subagents, and so the older settled threads above them; these ids keep those threads listed.
   */
  readonly nestedSubagentAncestorIds: ReadonlySet<string>;
  /** Undefined when no thread is settled, so none is older. */
  readonly olderSettledBeforeMs: number | undefined;
  readonly olderSettledCounts: ReadonlyArray<OrchestrationV2OlderSettledCount>;
}

const NEWEST_SETTLED_KEPT = 25;

/** With fewer than 25 settled, the oldest one is the cut, so nothing is older. */
function newestSettledCutMs(rows: ReadonlyArray<ShellTrimRow>): number | undefined {
  const settledTimes = rows
    .flatMap((row) =>
      isListedThreadLineage(row.lineage) &&
      row.settledOverride === "settled" &&
      row.settledAt !== null
        ? [DateTime.toEpochMillis(row.settledAt)]
        : [],
    )
    .sort((left, right) => right - left);
  return settledTimes[NEWEST_SETTLED_KEPT - 1] ?? settledTimes.at(-1);
}

function shellTrimFacts(rows: ReadonlyArray<ShellTrimRow>): ShellTrimFacts {
  const subagentParentIds = new Set<string>();
  const subagentThreadIds = new Set<string>();
  const remoteTaskParentIds = new Set<string>();
  for (const row of rows) {
    if (row.hasRemoteTasks === true) remoteTaskParentIds.add(row.id);
    if (row.lineage.relationshipToParent === "subagent") {
      subagentThreadIds.add(row.id);
      if (row.lineage.parentThreadId) subagentParentIds.add(row.lineage.parentThreadId);
    }
  }
  const olderSettledBeforeMs = newestSettledCutMs(rows);
  const counts = new Map<ProjectId, number>();
  const nestedSubagentAncestorIds = new Set<string>();
  for (const row of rows) {
    if (
      olderSettledBeforeMs !== undefined &&
      isOlderSettledThreadShell(row, olderSettledBeforeMs)
    ) {
      counts.set(row.projectId, (counts.get(row.projectId) ?? 0) + 1);
    }
    if (row.lineage.relationshipToParent === "subagent" && subagentParentIds.has(row.id)) {
      if (row.lineage.parentThreadId) nestedSubagentAncestorIds.add(row.lineage.parentThreadId);
      nestedSubagentAncestorIds.add(row.lineage.rootThreadId);
    }
  }
  return {
    subagentThreadIds,
    remoteTaskParentIds,
    nestedSubagentAncestorIds,
    olderSettledBeforeMs,
    olderSettledCounts: Array.from(counts, ([projectId, count]) => ({ projectId, count })),
  };
}

/**
 * The subagents `keep` picks and every subagent above them, so a walk from a kept child to the
 * row that badges it never meets a gap.
 */
function subagentChainIds<Row extends Pick<OrchestrationV2ThreadShell, "id" | "lineage">>(
  rows: ReadonlyArray<Row>,
  keep: (row: Row) => boolean,
): ReadonlySet<string> {
  let byId: Map<string, Row> | undefined;
  const kept = new Set<string>();
  for (const row of rows) {
    if (row.lineage.relationshipToParent !== "subagent" || !keep(row)) continue;
    byId ??= new Map(rows.map((row) => [row.id, row]));
    let current: Row | undefined = row;
    while (current?.lineage.relationshipToParent === "subagent" && !kept.has(current.id)) {
      kept.add(current.id);
      const parentId: string | null = current.lineage.parentThreadId;
      current = parentId === null ? undefined : byId.get(parentId);
    }
  }
  return kept;
}

function hiddenChildAncestorIds(
  threads: ReadonlyArray<Pick<OrchestrationV2ThreadShell, "lineage">>,
) {
  const ancestorIds = new Set<string>();
  for (const thread of threads) {
    if (isListedThreadLineage(thread.lineage)) continue;
    if (thread.lineage.parentThreadId !== null) ancestorIds.add(thread.lineage.parentThreadId);
    ancestorIds.add(thread.lineage.rootThreadId);
  }
  return ancestorIds;
}

function omitIdleSubagentShellsWith(
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  facts: Pick<ShellTrimFacts, "remoteTaskParentIds">,
): ReadonlyArray<OrchestrationV2ThreadShell> {
  const kept = subagentChainIds(
    threads,
    (thread) => isLiveSubagentShell(thread) || facts.remoteTaskParentIds.has(thread.id),
  );
  return threads.filter(
    (thread) => thread.lineage.relationshipToParent !== "subagent" || kept.has(thread.id),
  );
}

function omitOlderSettledShellsWith(
  input: {
    readonly threads: ReadonlyArray<OrchestrationV2ThreadShell>;
    readonly snapshotSequence: number;
    readonly now: DateTime.Utc;
  },
  facts: Pick<
    ShellTrimFacts,
    | "olderSettledBeforeMs"
    | "olderSettledCounts"
    | "remoteTaskParentIds"
    | "nestedSubagentAncestorIds"
  >,
): {
  readonly threads: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly olderSettled: OrchestrationV2OlderSettledThreads;
} {
  const nowMs = DateTime.toEpochMillis(input.now);
  const beforeMs = facts.olderSettledBeforeMs ?? nowMs;
  const ancestorIds = hiddenChildAncestorIds(input.threads);
  const threads = input.threads.filter(
    (thread) =>
      !isOlderSettledThreadShell(thread, beforeMs) ||
      thread.pinnedAt != null ||
      // Clients hide the copy a move left in the linked environment only while they hold this row.
      isMovedThreadId(thread.id) ||
      (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs) ||
      isLiveSubagentShell(thread) ||
      ancestorIds.has(thread.id) ||
      facts.nestedSubagentAncestorIds.has(thread.id) ||
      facts.remoteTaskParentIds.has(thread.id),
  );
  return {
    threads,
    olderSettled: {
      before: DateTime.formatIso(DateTime.makeUnsafe(beforeMs)),
      asOfSequence: input.snapshotSequence,
      counts: facts.olderSettledCounts,
    },
  };
}

/**
 * Idle subagents have no sidebar row; opted-in clients read them from their thread family. A child
 * stays while live or the parent of a linked environment's task, with every subagent above it, so
 * walks over shell rows never meet a gap. `guardShellChains` covers a dormant chain that wakes.
 */
export function omitIdleSubagentShells(
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
): ReadonlyArray<OrchestrationV2ThreadShell> {
  return omitIdleSubagentShellsWith(threads, shellTrimFacts(threads));
}

/**
 * Opted-in snapshots keep the 25 newest settled top-level threads (and ties) and count the rest per
 * project in `olderSettled`; clients page them with `getOlderSettledThreads`. Older rows stay while
 * pinned, snoozed, live, above a kept subagent, side chat or subagent parent, or the parent of a
 * task in a linked environment, so walks over shell rows and other environments' tasks find them.
 */
export function omitOlderSettledShells(input: {
  readonly threads: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly snapshotSequence: number;
  readonly now: DateTime.Utc;
}): {
  readonly threads: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly olderSettled: OrchestrationV2OlderSettledThreads;
} {
  return omitOlderSettledShellsWith(input, shellTrimFacts(input.threads));
}

interface ShellSubscriberOptions {
  readonly omitIdleSubagents: boolean;
  readonly omitOlderSettled: boolean;
}

function trimShellSnapshot(
  base: OrchestrationV2ShellSnapshot,
  facts: ShellTrimFacts,
  options: ShellSubscriberOptions & { readonly now: DateTime.Utc },
): OrchestrationV2ShellSnapshot {
  const threads = options.omitIdleSubagents
    ? omitIdleSubagentShellsWith(base.threads, facts)
    : base.threads;
  if (!options.omitOlderSettled) return { ...base, threads };
  const older = omitOlderSettledShellsWith(
    { threads, snapshotSequence: base.snapshotSequence, now: options.now },
    facts,
  );
  return { ...base, threads: older.threads, olderSettled: older.olderSettled };
}

/**
 * Select a superset of the rows the trims keep. Counts and socket filtering still need facts
 * about every active thread, including the ones we skip.
 */
function selectSubscriberThreads(
  index: ReadonlyArray<ActiveShellIndexEntry>,
  options: ShellSubscriberOptions,
) {
  const facts = shellTrimFacts(index);
  const keptSubagentIds = subagentChainIds(
    index,
    (entry) => !options.omitIdleSubagents || entry.mayBeLive || entry.hasRemoteTasks,
  );
  const ancestorIds = hiddenChildAncestorIds(
    index.filter((entry) => keptSubagentIds.has(entry.id) || entry.lineage.sideChat === true),
  );
  const beforeMs = facts.olderSettledBeforeMs;
  // Settled steps are trimmed too, but by a cut that counts them: many can settle after the 25th
  // newest listed thread, and every one of them would be sent.
  const asListed = (entry: ActiveShellIndexEntry): ActiveShellIndexEntry =>
    entry.lineage.workflowStep === true
      ? { ...entry, lineage: { ...entry.lineage, workflowStep: false } }
      : entry;
  const stepBeforeMs = newestSettledCutMs(index.map(asListed));
  const isOlderSettled = (entry: ActiveShellIndexEntry) => {
    const cutMs = entry.lineage.workflowStep === true ? stepBeforeMs : beforeMs;
    return cutMs !== undefined && isOlderSettledThreadShell(asListed(entry), cutMs);
  };
  const ids = index.flatMap((entry) =>
    entry.lineage.relationshipToParent === "subagent"
      ? keptSubagentIds.has(entry.id)
        ? [entry.id]
        : []
      : !options.omitOlderSettled ||
          !isOlderSettled(entry) ||
          entry.pinnedAt != null ||
          isMovedThreadId(entry.id) ||
          entry.snoozedUntil != null ||
          entry.mayBeLive ||
          entry.hasRemoteTasks ||
          ancestorIds.has(entry.id) ||
          facts.nestedSubagentAncestorIds.has(entry.id)
        ? [entry.id]
        : [],
  );
  return { facts, ids };
}

/**
 * A subscriber's active shell snapshot, read like `loadShellSnapshotParts`. With an opt-in, the
 * store's index decides which shells to read, so threads the trims drop are never built.
 */
export const loadSubscriberShellSnapshot = Effect.fn("ShellStream.loadSubscriberShellSnapshot")(
  function* <E1, E2, E3, E4, E5>(input: {
    readonly sql: SqlClient.SqlClient;
    readonly listShellIndex: Effect.Effect<ReadonlyArray<ActiveShellIndexEntry>, E1>;
    readonly readThreads: (
      threadIds: ReadonlyArray<ThreadId> | undefined,
    ) => Effect.Effect<Effect.Effect<OrchestrationV2ThreadShellSnapshot, E3>, E2>;
    readonly listProjects: Effect.Effect<ReadonlyArray<OrchestrationProjectShell>, E4>;
    readonly latestSequence: Effect.Effect<number, E5>;
    readonly options: ShellSubscriberOptions;
  }) {
    const trims = input.options.omitIdleSubagents || input.options.omitOlderSettled;
    const read = yield* input.sql
      .withTransaction(
        Effect.gen(function* () {
          const selection = trims
            ? selectSubscriberThreads(yield* input.listShellIndex, input.options)
            : undefined;
          return {
            facts: selection?.facts,
            decodeThreads: yield* input.readThreads(selection?.ids),
            projects: yield* input.listProjects,
            snapshotSequence: yield* input.latestSequence,
          };
        }),
      )
      .pipe(NodeSqliteClient.readOnly);
    const base = buildActiveShellSnapshot({
      projects: read.projects,
      threads: yield* read.decodeThreads,
      snapshotSequence: read.snapshotSequence,
    });
    const facts = read.facts ?? shellTrimFacts(base.threads);
    return {
      snapshot: trimShellSnapshot(base, facts, { ...input.options, now: yield* DateTime.now }),
      subagentThreadIds: facts.subagentThreadIds,
    };
  },
);

/**
 * One transaction covers the reads so they agree; the threads are decoded after it commits,
 * because the server shares one SQLite connection and decoding a large shell takes longer than
 * reading it.
 */
export const loadShellSnapshotParts = Effect.fn("ShellStream.loadShellSnapshotParts")(function* <
  E1,
  E2,
  E3,
  E4,
>(input: {
  readonly sql: SqlClient.SqlClient;
  readonly readThreads: Effect.Effect<Effect.Effect<OrchestrationV2ThreadShellSnapshot, E2>, E1>;
  readonly listProjects: Effect.Effect<ReadonlyArray<OrchestrationProjectShell>, E3>;
  readonly latestSequence: Effect.Effect<number, E4>;
}) {
  const read = yield* input.sql
    .withTransaction(
      Effect.all({
        decodeThreads: input.readThreads,
        projects: input.listProjects,
        snapshotSequence: input.latestSequence,
      }),
    )
    .pipe(NodeSqliteClient.readOnly);
  return {
    projects: read.projects,
    threads: yield* read.decodeThreads,
    snapshotSequence: read.snapshotSequence,
  };
});

/** A page of older settled threads, read and decoded like `loadShellSnapshotParts`. */
export const loadOlderSettledThreadsPage = Effect.fn("ShellStream.loadOlderSettledThreadsPage")(
  function* <E1, E2, E3, E4>(input: {
    readonly sql: SqlClient.SqlClient;
    readonly listThreads: Effect.Effect<
      {
        readonly threadIds: ReadonlyArray<ThreadId>;
        readonly counts: ReadonlyArray<OrchestrationV2OlderSettledCount>;
      },
      E1
    >;
    readonly readThreads: (
      threadIds: ReadonlyArray<ThreadId>,
    ) => Effect.Effect<Effect.Effect<OrchestrationV2ThreadShellSnapshot, E3>, E2>;
    readonly latestSequence: Effect.Effect<number, E4>;
  }) {
    const read = yield* input.sql
      .withTransaction(
        Effect.gen(function* () {
          const listed = yield* input.listThreads;
          return {
            listed,
            decodeThreads:
              listed.threadIds.length === 0 ? null : yield* input.readThreads(listed.threadIds),
            snapshotSequence: yield* input.latestSequence,
          };
        }),
      )
      .pipe(NodeSqliteClient.readOnly);
    const threads = read.decodeThreads === null ? [] : (yield* read.decodeThreads).threads;
    const order = new Map(read.listed.threadIds.map((threadId, index) => [threadId, index]));
    return {
      snapshotSequence: read.snapshotSequence,
      threads: threads.toSorted((left, right) => order.get(left.id)! - order.get(right.id)!),
      counts: read.listed.counts,
    };
  },
);

export type ShellApplicationEvent =
  | Pick<
      Extract<ApplicationStoredEvent, { readonly aggregateKind: "project" }>,
      "aggregateKind" | "aggregateId" | "type" | "sequence"
    >
  | {
      readonly sequence: number;
      readonly event: Pick<OrchestrationV2StoredEvent["event"], "threadId">;
      readonly acknowledgesCommand?: true;
      readonly workStep?: true;
    };

/** Optimistic client updates wait for these receipts, even when the command changed nothing. */
const ACKNOWLEDGED_THREAD_EVENTS: ReadonlySet<string> = new Set<
  OrchestrationV2StoredEvent["event"]["type"]
>([
  "thread.settled",
  "thread.unsettled",
  "thread.snoozed",
  "thread.unsnoozed",
  "thread.auto-settle-set",
  "thread.pinned",
  "thread.unpinned",
  "thread.pin-reordered",
  "thread.active-reordered",
  "thread.model-selection-updated",
  "thread.provider-switched",
]);

/**
 * Events that cannot change any field of `OrchestrationV2ThreadShell` (for any thread, not just
 * subagents); skipping them avoids rebuilding and decoding the full shell row every 50ms during
 * active streaming only to discard an unchanged diff.
 */
export function isNonShellThreadEvent(event: OrchestrationV2StoredEvent["event"]): boolean {
  switch (event.type) {
    case "message.updated":
      return event.payload.role !== "user";
    case "node.updated":
      return event.payload.kind !== "root_turn" || event.payload.runId !== null;
    case "provider-turn.updated":
      return true;
    case "plan.updated":
      return event.payload.kind !== "proposed_plan";
    default:
      return false;
  }
}

/**
 * Transcript updates a subagent's shell row skips; a focused subagent receives them through its
 * thread subscription. `ShellChangeLog` applies the same rule to long-gap resumes.
 */
export function isSubagentTranscriptEvent(event: OrchestrationV2StoredEvent["event"]): boolean {
  if (isNonShellThreadEvent(event)) return true;
  switch (event.type) {
    case "turn-item.updated":
      return !turnItemCanChangeUserWait(event.payload);
    case "message.updated":
      return true;
    default:
      return false;
  }
}

/**
 * Work steps whose updates move a running thread's item counts. The other turn items, and T3's
 * own tools (a thread wait), can change its status, error or pending request.
 */
function isWorkStep(event: OrchestrationV2StoredEvent["event"]): boolean {
  if (event.type !== "turn-item.updated") return false;
  switch (event.payload.type) {
    case "assistant_message":
    case "reasoning":
    case "command_execution":
    case "file_change":
    case "file_search":
    case "web_search":
      return true;
    case "dynamic_tool":
      return resolveT3McpToolId(event.payload.toolName) === null;
    default:
      return false;
  }
}

/** Focused subagents and streaming transcript deltas skip full shell rebuilds. */
export function shouldPublishShellApplicationEvent(
  stored: ApplicationStoredEvent,
  subagentThreadIds: Set<string>,
): boolean {
  if ("aggregateKind" in stored) return true;
  const { event } = stored;
  if (event.type === "thread.created") {
    if (event.payload.lineage.relationshipToParent === "subagent") {
      subagentThreadIds.add(event.threadId);
    }
    return true;
  }
  if (event.type === "thread.deleted") {
    // Replay and the live tail overlap; keep known IDs so late events stay filtered.
    return true;
  }
  if (isNonShellThreadEvent(event)) return false;
  return !(subagentThreadIds.has(event.threadId) && isSubagentTranscriptEvent(event));
}

/** Shell updates refetch an aggregate; drop transcript bodies before retaining an event. */
export function toShellApplicationEvent(stored: ApplicationStoredEvent): ShellApplicationEvent {
  return "aggregateKind" in stored
    ? {
        aggregateKind: stored.aggregateKind,
        aggregateId: stored.aggregateId,
        type: stored.type,
        sequence: stored.sequence,
      }
    : {
        sequence: stored.sequence,
        event: { threadId: stored.event.threadId },
        ...(ACKNOWLEDGED_THREAD_EVENTS.has(stored.event.type) && { acknowledgesCommand: true }),
      };
}

/** Marks what `groupShellEvents` may hold back. Replayed events carry no mark and never wait. */
export function toLiveShellEvent(stored: ApplicationStoredEvent): ShellApplicationEvent {
  const event = toShellApplicationEvent(stored);
  return "event" in stored && "event" in event && isWorkStep(stored.event)
    ? { ...event, workStep: true }
    : event;
}

export function coalesceShellApplicationEvents<A extends ShellApplicationEvent>(
  events: ReadonlyArray<A>,
): ReadonlyArray<A> {
  const latestByAggregate = new Map<string, A>();
  for (const stored of events) {
    const key =
      "aggregateKind" in stored
        ? `project:${stored.aggregateId}`
        : `thread:${stored.event.threadId}`;
    const previous = latestByAggregate.get(key);
    latestByAggregate.set(
      key,
      previous && "acknowledgesCommand" in previous
        ? { ...stored, acknowledgesCommand: true }
        : stored,
    );
  }
  return Array.from(latestByAggregate.values()).sort(
    (left, right) => left.sequence - right.sequence,
  );
}

const SHELL_EVENT_WINDOW_MS = 50;
const SHELL_WORK_STEP_WINDOW_MS = 1_000;

/**
 * Each changed row costs a read per subscriber, so work steps wait for the next whole second,
 * where subscribers share the read. Any other event also sends the waiting ones: clients
 * ignore a row whose sequence is behind the last one they got.
 */
export const groupShellEvents = <E, R>(
  source: Stream.Stream<ShellApplicationEvent, E, R>,
): Stream.Stream<ReadonlyArray<ShellApplicationEvent>, E, R> =>
  Stream.transformPull(source, (pull, scope) =>
    Effect.sync(() => {
      let group: Array<ShellApplicationEvent> = [];
      let dueAt = Number.POSITIVE_INFINITY;
      let pulling:
        | Fiber.Fiber<Exit.Exit<Arr.NonEmptyReadonlyArray<ShellApplicationEvent>, E | Cause.Done>>
        | undefined;
      let ended: Cause.Cause<E | Cause.Done> | undefined;
      const take = (): Arr.NonEmptyReadonlyArray<ReadonlyArray<ShellApplicationEvent>> => {
        const events = group;
        group = [];
        dueAt = Number.POSITIVE_INFINITY;
        return [events];
      };
      // Runs for every group of live events; the subscription's span covers it.
      return Effect.gen(function* () {
        while (true) {
          if (ended !== undefined)
            return group.length > 0 ? take() : yield* Effect.failCause(ended);
          const now = yield* Clock.currentTimeMillis;
          if (group.length >= SHELL_EVENT_BATCH_SIZE || now >= dueAt) return take();
          pulling ??= yield* Effect.forkIn(Effect.exit(pull), scope);
          const pulled =
            group.length === 0
              ? Option.some(yield* Fiber.join(pulling))
              : yield* Effect.timeoutOption(Fiber.join(pulling), dueAt - now);
          if (Option.isNone(pulled)) return take();
          pulling = undefined;
          if (Exit.isFailure(pulled.value)) {
            ended = pulled.value.cause;
            continue;
          }
          const pulledAt = yield* Clock.currentTimeMillis;
          for (const event of pulled.value.value) {
            group.push(event);
            dueAt = Math.min(
              dueAt,
              "workStep" in event
                ? (Math.floor(pulledAt / SHELL_WORK_STEP_WINDOW_MS) + 1) * SHELL_WORK_STEP_WINDOW_MS
                : pulledAt + SHELL_EVENT_WINDOW_MS,
            );
          }
        }
      });
    }),
  );

/** Emit the authoritative initial snapshot before marked enrichment. */
export function composeShellStreamWithEnrichment<A, E, R, A2, E2, R2, A3, E3, R3>(input: {
  readonly initial: Stream.Stream<A, E, R>;
  readonly tail: Stream.Stream<A2, E2, R2>;
  readonly enrichment: Stream.Stream<A3, E3, R3>;
}): Stream.Stream<A | A2 | A3, E | E2 | E3, R | R2 | R3> {
  const merged = Stream.fromPull(
    Effect.gen(function* () {
      const output = yield* Queue.bounded<
        {
          readonly items: Arr.NonEmptyReadonlyArray<A2 | A3>;
          readonly acknowledged?: Deferred.Deferred<void>;
        },
        E2 | E3 | Cause.Done
      >(0);
      yield* Effect.addFinalizer(() => Queue.shutdown(output));
      let remaining = 2;
      const drain = (effect: Effect.Effect<void, E2 | E3, R2 | R3>) =>
        effect.pipe(
          Effect.exit,
          Effect.flatMap((exit) =>
            Exit.isFailure(exit)
              ? Queue.failCause(output, exit.cause)
              : --remaining === 0
                ? Queue.end(output)
                : Effect.void,
          ),
          Effect.forkScoped,
        );
      yield* drain(
        input.tail.pipe(
          Stream.runForEachArray((items) =>
            Effect.gen(function* () {
              const acknowledged = yield* Deferred.make<void>();
              yield* Queue.offer(output, { items, acknowledged });
              yield* Deferred.await(acknowledged);
            }),
          ),
        ),
      );
      // Keep draining the sliding enrichment subscription after each handoff,
      // as Stream.merge does, while only the budgeted tail waits for an ACK.
      yield* drain(
        input.enrichment.pipe(Stream.runForEachArray((items) => Queue.offer(output, { items }))),
      );
      let previous: Deferred.Deferred<void> | undefined;
      // Stream.merge pulls ahead after handing off each batch. Wait for the next
      // downstream pull so shell delivery keeps that batch charged until its RPC ACK.
      return Effect.gen(function* () {
        if (previous) yield* Deferred.succeed(previous, undefined);
        const next = yield* Queue.take(output);
        previous = next.acknowledged;
        return next.items;
      });
    }),
  ).pipe(Stream.scoped);
  return Stream.concat(input.initial, merged);
}

const sameProjects = Schema.toEquivalence(Schema.Array(ProjectShellSchema));

export function dedupeShellEnrichment<E, R>(
  stream: Stream.Stream<OrchestrationV2ShellStreamItem, E, R>,
): Stream.Stream<OrchestrationV2ShellStreamItem, E, R> {
  return Stream.suspend(() => {
    // Refresh rounds split into frames by size and timing, so compare each root with what this
    // subscriber was last sent for it rather than with the previous frame.
    const sent = new Map<string, ReadonlyArray<OrchestrationProjectShell>>();
    return stream.pipe(
      Stream.filter((item) => {
        if (item.kind !== "snapshot") {
          if (item.kind === "project.updated" || item.kind === "project.removed") sent.clear();
          return true;
        }
        if (
          item.resolvedRepositoryIdentityRoots === undefined ||
          item.snapshot.threads.length > 0 ||
          item.snapshot.archivedThreads.length > 0
        ) {
          sent.clear();
          return true;
        }
        const byRoot = new Map(
          item.resolvedRepositoryIdentityRoots.map((root) => [
            root,
            item.snapshot.projects.filter((project) => project.workspaceRoot === root),
          ]),
        );
        const unchanged = [...byRoot].every(([root, projects]) => {
          const prior = sent.get(root);
          return prior !== undefined && sameProjects(prior, projects);
        });
        if (unchanged) return false;
        for (const [root, projects] of byRoot) sent.set(root, projects);
        return true;
      }),
    );
  });
}

export function shellStreamItemFromEnrichmentRefresh(input: {
  readonly snapshot: OrchestrationV2ShellSnapshot;
  readonly changes: ReadonlyArray<{ readonly workspaceRoot: string }>;
}): Extract<OrchestrationV2ShellStreamItem, { readonly kind: "snapshot" }> {
  const resolvedRepositoryIdentityRoots = [
    ...new Set(input.changes.map((change) => change.workspaceRoot)),
  ];
  return {
    kind: "snapshot",
    snapshot: {
      ...input.snapshot,
      projects: input.snapshot.projects.filter((project) =>
        resolvedRepositoryIdentityRoots.includes(project.workspaceRoot),
      ),
      threads: [],
      archivedThreads: [],
    },
    resolvedRepositoryIdentityRoots,
  };
}

function enrichmentSnapshotItem(
  snapshot: OrchestrationV2ShellSnapshot,
  roots: ReadonlyArray<string>,
): Extract<OrchestrationV2ShellStreamItem, { readonly kind: "snapshot" }> {
  const uniqueRoots = [...new Set(roots)];
  return {
    kind: "snapshot",
    snapshot: {
      ...snapshot,
      projects: snapshot.projects.filter((project) => uniqueRoots.includes(project.workspaceRoot)),
      threads: [],
      archivedThreads: [],
    },
    resolvedRepositoryIdentityRoots: uniqueRoots,
  };
}

export function shellStreamItemsFromInitialSnapshot(input: {
  readonly snapshot: OrchestrationV2ShellSnapshot;
  readonly resolvedRepositoryIdentityRoots: ReadonlyArray<string>;
}): ReadonlyArray<Extract<OrchestrationV2ShellStreamItem, { readonly kind: "snapshot" }>> {
  const authoritative = {
    kind: "snapshot" as const,
    snapshot: input.snapshot,
  };
  if (input.resolvedRepositoryIdentityRoots.length === 0) {
    return [authoritative];
  }
  // Authoritative snapshots already apply non-null repository identities; a marked follow-up
  // is only needed so clients clear a stale cached identity on roots resolved to null.
  const hasResolvedIdentity = (root: string) => {
    let matched = false;
    for (const project of input.snapshot.projects) {
      if (project.workspaceRoot !== root) continue;
      matched = true;
      if (project.repositoryIdentity == null) return false;
    }
    return matched;
  };
  const rootsToConfirmNull = [...new Set(input.resolvedRepositoryIdentityRoots)].filter(
    (root) => !hasResolvedIdentity(root),
  );
  if (rootsToConfirmNull.length === 0) {
    return [authoritative];
  }
  return [authoritative, enrichmentSnapshotItem(input.snapshot, rootsToConfirmNull)];
}

export function shellStreamItemsFromResumeSnapshot(input: {
  readonly snapshot: OrchestrationV2ShellSnapshot;
  readonly resolvedRepositoryIdentityRoots: ReadonlyArray<string>;
}): ReadonlyArray<Extract<OrchestrationV2ShellStreamItem, { readonly kind: "snapshot" }>> {
  if (input.resolvedRepositoryIdentityRoots.length === 0) {
    return [];
  }
  return [enrichmentSnapshotItem(input.snapshot, input.resolvedRepositoryIdentityRoots)];
}

const UNCHANGED_THREAD_SHELL_RESEND_MS = 5_000;
const MAX_SHELL_PATCH_FIELDS = 12;
const MAX_TRACKED_SHELL_THREADS = 2_048;

function shellValuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") {
    return false;
  }
  if (DateTime.isDateTime(left) && DateTime.isDateTime(right)) {
    return DateTime.toEpochMillis(left) === DateTime.toEpochMillis(right);
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false;
    }
    for (let index = 0; index < left.length; index++) {
      if (!shellValuesEqual(left[index], right[index])) return false;
    }
    return true;
  }
  const leftObj = left as Readonly<Record<string, unknown>>;
  const rightObj = right as Readonly<Record<string, unknown>>;
  let leftCount = 0;
  for (const key in leftObj) {
    if (!Object.hasOwn(leftObj, key) || leftObj[key] === undefined) continue;
    leftCount++;
    if (!shellValuesEqual(leftObj[key], rightObj[key])) return false;
  }
  let rightCount = 0;
  for (const key in rightObj) {
    if (Object.hasOwn(rightObj, key) && rightObj[key] !== undefined) rightCount++;
  }
  return leftCount === rightCount;
}

/**
 * Computes a sparse field patch between two versions of the same thread shell, or `null` when
 * a key became undefined or too many fields changed (calling for a full `thread.updated` row).
 */
export function diffThreadShell(
  previous: OrchestrationV2ThreadShell,
  next: OrchestrationV2ThreadShell,
): OrchestrationV2ThreadShellPatch | null {
  if (previous.id !== next.id) return null;
  const prevRecord = previous as Readonly<Record<string, unknown>>;
  const nextRecord = next as Readonly<Record<string, unknown>>;
  for (const key in prevRecord) {
    if (key === "id" || !Object.hasOwn(prevRecord, key)) continue;
    if (prevRecord[key] !== undefined && nextRecord[key] === undefined) return null;
  }
  const patch: Record<string, unknown> = {};
  let changed = 0;
  for (const key in nextRecord) {
    if (key === "id" || !Object.hasOwn(nextRecord, key)) continue;
    const nextValue = nextRecord[key];
    if (nextValue === undefined) continue;
    if (shellValuesEqual(prevRecord[key], nextValue)) continue;
    changed++;
    if (changed > MAX_SHELL_PATCH_FIELDS) return null;
    patch[key] = nextValue;
  }
  return patch as OrchestrationV2ThreadShellPatch;
}

interface TrackedShellEntry {
  readonly thread: OrchestrationV2ThreadShell;
  readonly sentAt: number;
}

function rememberSentThread(
  lastSent: Map<OrchestrationV2ThreadShell["id"], TrackedShellEntry>,
  thread: OrchestrationV2ThreadShell,
  sentAt: number,
): void {
  lastSent.delete(thread.id);
  lastSent.set(thread.id, { thread, sentAt });
  if (lastSent.size > MAX_TRACKED_SHELL_THREADS) {
    const oldest = lastSent.keys().next().value;
    if (oldest !== undefined) lastSent.delete(oldest);
  }
}

interface ShellStreamWireOptions {
  readonly compactShell?: boolean;
  readonly compactIds?: boolean;
  readonly acceptShellDeltas?: boolean;
}

/**
 * Applies opt-in wire compaction (`compactShell`, `compactIds`) and sparse delta delivery
 * (`cursor` heartbeats and `thread.patched` diffs) after slow-client coalescing so buffered
 * full rows never drop earlier patch fields.
 */
export function applyShellStreamWireOptions<E, R>(
  stream: Stream.Stream<OrchestrationV2ShellStreamItem, E, R>,
  options: ShellStreamWireOptions,
): Stream.Stream<OrchestrationV2ShellStreamItem, E, R> {
  const compactShell = options.compactShell === true;
  const compactIds = options.compactIds === true;
  const acceptShellDeltas = options.acceptShellDeltas === true;
  if (!compactShell && !compactIds && !acceptShellDeltas) return stream;
  // Transform per chunk so rechunked replay+synchronized batches stay in one RPC frame.
  return stream.pipe(
    Stream.mapAccumArrayEffect(
      () => new Map<OrchestrationV2ThreadShell["id"], TrackedShellEntry>(),
      (lastSent, items) =>
        Effect.map(Clock.currentTimeMillis, (now) => {
          const sent: Array<OrchestrationV2ShellStreamItem> = [];
          for (const item of items) {
            switch (item.kind) {
              case "snapshot": {
                if (acceptShellDeltas && item.resolvedRepositoryIdentityRoots === undefined) {
                  lastSent.clear();
                  for (const thread of item.snapshot.threads) {
                    rememberSentThread(lastSent, thread, now);
                  }
                }
                sent.push({
                  ...item,
                  ...(compactShell ? { compactShell: true as const } : {}),
                  ...(compactIds ? { idTable: true as const } : {}),
                });
                break;
              }
              case "project.updated":
                sent.push(compactShell ? { ...item, compactShell: true as const } : item);
                break;
              case "thread.removed":
                lastSent.delete(item.threadId);
                sent.push(item);
                break;
              case "thread.updated": {
                const acknowledgesCommand =
                  "acknowledgesCommand" in item &&
                  (item as { readonly acknowledgesCommand?: true }).acknowledgesCommand === true;
                const fullItem = {
                  kind: "thread.updated" as const,
                  sequence: item.sequence,
                  location: item.location,
                  thread: item.thread,
                  ...(compactShell ? { compactShell: true as const } : {}),
                };
                if (item.location !== "active") {
                  lastSent.delete(item.thread.id);
                  sent.push(fullItem);
                  break;
                }
                if (!acceptShellDeltas) {
                  sent.push(fullItem);
                  break;
                }
                const previous = lastSent.get(item.thread.id);
                if (previous !== undefined) {
                  const patch = diffThreadShell(previous.thread, item.thread);
                  if (patch !== null) {
                    const patchKeys = Object.keys(patch);
                    if (
                      !acknowledgesCommand &&
                      now - previous.sentAt < UNCHANGED_THREAD_SHELL_RESEND_MS &&
                      (patchKeys.length === 0 ||
                        (patchKeys.length === 1 && patchKeys[0] === "updatedAt"))
                    ) {
                      break;
                    }
                    rememberSentThread(lastSent, item.thread, now);
                    sent.push(
                      patchKeys.length === 0
                        ? { kind: "cursor" as const, sequence: item.sequence }
                        : {
                            kind: "thread.patched" as const,
                            sequence: item.sequence,
                            location: item.location,
                            threadId: item.thread.id,
                            patch,
                          },
                    );
                    break;
                  }
                }
                rememberSentThread(lastSent, item.thread, now);
                sent.push(fullItem);
                break;
              }
              default:
                sent.push(item);
                break;
            }
          }
          return [lastSent, sent] as const;
        }),
    ),
  );
}

function sameThreadShellIgnoringUpdatedAt(
  left: OrchestrationV2ThreadShell,
  right: OrchestrationV2ThreadShell,
): boolean {
  const leftObj = left as Readonly<Record<string, unknown>>;
  const rightObj = right as Readonly<Record<string, unknown>>;
  let leftCount = 0;
  for (const key in leftObj) {
    if (!Object.hasOwn(leftObj, key) || key === "updatedAt" || leftObj[key] === undefined) {
      continue;
    }
    leftCount++;
    if (!shellValuesEqual(leftObj[key], rightObj[key])) return false;
  }
  let rightCount = 0;
  for (const key in rightObj) {
    if (Object.hasOwn(rightObj, key) && key !== "updatedAt" && rightObj[key] !== undefined) {
      rightCount++;
    }
  }
  return leftCount === rightCount;
}

/** Resend unchanged shells after UNCHANGED_THREAD_SHELL_RESEND_MS so skipped deltas cannot leave resume cursors behind. */
export function skipUnchangedThreadShells<E, R>(
  stream: Stream.Stream<OrchestrationV2ShellStreamItem, E, R>,
): Stream.Stream<OrchestrationV2ShellStreamItem, E, R> {
  return Stream.suspend(() => {
    const lastSent = new Map<
      OrchestrationV2ThreadShell["id"],
      { readonly thread: OrchestrationV2ThreadShell; readonly sentAt: number }
    >();
    return stream.pipe(
      Stream.filterEffect((item) =>
        Effect.map(Clock.currentTimeMillis, (now) => {
          if (item.kind === "snapshot") {
            // The client now holds the snapshot's rows, not the ones sent before it.
            if (item.resolvedRepositoryIdentityRoots === undefined) lastSent.clear();
            return true;
          }
          if (item.kind === "thread.removed") {
            lastSent.delete(item.threadId);
            return true;
          }
          if (item.kind !== "thread.updated") return true;
          const previous = lastSent.get(item.thread.id);
          if (
            previous !== undefined &&
            !("acknowledgesCommand" in item) &&
            now - previous.sentAt < UNCHANGED_THREAD_SHELL_RESEND_MS &&
            sameThreadShellIgnoringUpdatedAt(item.thread, previous.thread)
          ) {
            return false;
          }
          lastSent.set(item.thread.id, { thread: item.thread, sentAt: now });
          return true;
        }),
      ),
    );
  });
}

export function shellStreamItemFromThreadShell(input: {
  readonly stored: Extract<ShellApplicationEvent, { readonly event: unknown }>;
  readonly shell: OrchestrationV2ThreadShell | null;
}): Extract<
  OrchestrationV2ShellStreamItem,
  { readonly kind: "thread.updated" | "thread.removed" }
> & { readonly acknowledgesCommand?: true } {
  if (input.shell !== null) {
    if (input.shell.archivedAt !== null) {
      return {
        kind: "thread.removed",
        sequence: input.stored.sequence,
        location: "active",
        threadId: input.shell.id,
      };
    }
    return {
      kind: "thread.updated",
      sequence: input.stored.sequence,
      location: "active",
      thread: input.shell,
      ...("acknowledgesCommand" in input.stored && { acknowledgesCommand: true }),
    };
  }

  return {
    kind: "thread.removed",
    sequence: input.stored.sequence,
    location: "active",
    threadId: input.stored.event.threadId,
    deleted: true,
  };
}

/** Where a client's walk from a row goes next: its parent, or nowhere once the row is listed. */
const nextInWalk = (thread: OrchestrationV2ThreadShell) =>
  isListedThreadLineage(thread.lineage) ? null : thread.lineage.parentThreadId;

/** A live child row's walk must reach its listed ancestor to show what it is doing there. */
const needsChain = (thread: OrchestrationV2ThreadShell) =>
  !isListedThreadLineage(thread.lineage) && isLiveSubagentShell(thread);

function firstMissingAncestor(
  thread: OrchestrationV2ThreadShell,
  held: ReadonlyMap<string, string | null>,
): string | undefined {
  const seen = new Set<string>();
  let id: string | null = nextInWalk(thread);
  while (id !== null && !seen.has(id)) {
    seen.add(id);
    const next = held.get(id);
    if (next === undefined) return id;
    id = next;
  }
  return undefined;
}

interface ShellChainState {
  /** Rows the client holds, each with where its walk goes next. */
  held: Map<string, string | null>;
  /** Whether `held` is every row the client holds, as after a snapshot. */
  complete: boolean;
  /** The latest snapshot's sequence; items at or below it are already in it. */
  coveredThrough: number;
  /**
   * Ancestors the latest snapshot left out of its own live chains. They are archived or deleted,
   * so another snapshot would not hold them either.
   */
  absent: ReadonlySet<string>;
}

function holdSnapshot(state: ShellChainState, snapshot: OrchestrationV2ShellSnapshot) {
  state.held = new Map(snapshot.threads.map((thread) => [thread.id, nextInWalk(thread)]));
  state.complete = true;
  state.coveredThrough = snapshot.snapshotSequence;
  state.absent = new Set(
    snapshot.threads.flatMap((thread) => {
      const missing = needsChain(thread) ? firstMissingAncestor(thread, state.held) : undefined;
      return missing === undefined ? [] : [missing];
    }),
  );
}

/**
 * Clients commit a cursor per delta, so a live child goes out only after its walk's rows, else a
 * snapshot (which holds every live chain) replaces it. Runs after the live buffer, which can move a
 * parent after its child. A resumed stream knows only rows it sent, and trusts the root.
 */
export const guardShellChains =
  <E2, R2>(loadSnapshot: Effect.Effect<OrchestrationV2ShellSnapshot, E2, R2>) =>
  <E, R>(stream: Stream.Stream<OrchestrationV2ShellStreamItem, E, R>) =>
    stream.pipe(
      Stream.mapAccumArrayEffect(
        (): ShellChainState => ({
          held: new Map(),
          complete: false,
          coveredThrough: -1,
          absent: new Set(),
        }),
        (state, items) =>
          Effect.gen(function* () {
            const sent: Array<OrchestrationV2ShellStreamItem> = [];
            for (const item of items) {
              if (item.kind === "snapshot") {
                if (item.resolvedRepositoryIdentityRoots === undefined) {
                  holdSnapshot(state, item.snapshot);
                }
                sent.push(item);
                continue;
              }
              if ("sequence" in item && item.sequence <= state.coveredThrough) continue;
              if (item.kind === "thread.removed") state.held.delete(item.threadId);
              if (item.kind === "thread.updated") {
                const thread = item.thread;
                if (item.location !== "active") {
                  state.held.delete(thread.id);
                } else {
                  const missing = needsChain(thread)
                    ? firstMissingAncestor(thread, state.held)
                    : undefined;
                  if (
                    missing !== undefined &&
                    !state.absent.has(missing) &&
                    (state.complete || missing !== thread.lineage.rootThreadId)
                  ) {
                    const snapshot = yield* loadSnapshot;
                    holdSnapshot(state, snapshot);
                    sent.push({ kind: "snapshot", snapshot });
                    if (item.sequence <= state.coveredThrough) continue;
                  }
                  state.held.set(thread.id, nextInWalk(thread));
                }
              }
              sent.push(item);
            }
            return [state, sent] as const;
          }),
      ),
    );
