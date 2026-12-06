import type {
  ApplicationStoredEvent,
  OrchestrationProjectShell,
  OrchestrationV2OlderSettledCount,
  OrchestrationV2OlderSettledThreads,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadShell,
  OrchestrationV2ThreadShellSnapshot,
  OrchestrationV2ShellStreamItem,
  OrchestrationV2StoredEvent,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import {
  isListedThreadLineage,
  isLiveSubagentShell,
  isOlderSettledThreadShell,
  OrchestrationProjectShell as ProjectShellSchema,
  OrchestrationV2ThreadShell as ThreadShellSchema,
} from "@t3tools/contracts";
import { turnItemCanChangeUserWait } from "@t3tools/shared/agentAwareness";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
// @effect-diagnostics-next-line nodeBuiltinImport:off - a synchronous digest of a few project rows.
import * as NodeCrypto from "node:crypto";
import type * as Arr from "effect/Array";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import type * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import { bufferLatestLiveStream } from "./LiveStreamBudget.ts";
import type { ActiveShellIndexEntry } from "./ProjectionStore.ts";
import type { ShellChanges } from "./ShellChangeLog.ts";

type ShellDelta = Extract<OrchestrationV2ShellStreamItem, { readonly sequence: number }>;

/**
 * An authoritative snapshot the shell stream sends in place of a batch. `sequence` orders it in
 * the live buffer; the wire schema drops it, as it drops `acknowledgesCommand`.
 */
type ShellResyncItem = Extract<OrchestrationV2ShellStreamItem, { readonly kind: "snapshot" }> & {
  readonly sequence: number;
};

/** What the shell stream projects from each batch of events. */
export type ShellBatchItem = ShellDelta | ShellResyncItem;

// Replaying each intervening event costs a shell refetch; past this gap a
// single O(active-threads) snapshot is cheaper and bounded.
const SHELL_RESUME_MAX_GAP = 1_000;
// Row counts do not bound large tool payloads; sum stored JSON bytes in SQL and snapshot above budget.
const SHELL_REPLAY_PAYLOAD_BUDGET_BYTES = 8 * 1024 * 1024;

/**
 * How a shell resume catches up from a cursor: replay the events through `throughSequence`, read
 * the current rows of what changed through it, or take a snapshot.
 */
export type ShellResumePlan =
  | { readonly kind: "snapshot" }
  | { readonly kind: "events"; readonly throughSequence: number }
  | ({ readonly kind: "changes" } & ShellChanges);

/**
 * Plans a shell resume from a cursor. The socket resume and the HTTP snapshot's `resumeFrom` ask
 * the same question, so a client the route tells to resume is not refused by the socket.
 */
export const planShellResume = Effect.fnUntraced(function* (
  events: Pick<
    OrchestrationEventStore.OrchestrationEventStore["Service"],
    "prunedThroughSequence" | "getReplayStats" | "shellChangesAfter"
  >,
  afterSequence: number,
  headSequence: number,
) {
  // A cursor at the head missed nothing, even where pruning has passed the head.
  if (afterSequence === headSequence) {
    return { kind: "events", throughSequence: headSequence } satisfies ShellResumePlan;
  }
  const replayGap = headSequence - afterSequence;
  if (replayGap < 0) return { kind: "snapshot" } satisfies ShellResumePlan;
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
  const changes = yield* events.shellChangesAfter(afterSequence);
  return changes === undefined || changes.throughSequence < headSequence
    ? ({ kind: "snapshot" } satisfies ShellResumePlan)
    : ({ kind: "changes", ...changes } satisfies ShellResumePlan);
});

/**
 * Answers a client that asks for the shell with the cursor of the rows it holds: `resumable`
 * when the socket can replay from that cursor, so the client keeps its rows, else the snapshot.
 */
export const loadShellUnlessResumable = Effect.fnUntraced(function* <A, E, R>(input: {
  readonly events: Pick<
    OrchestrationEventStore.OrchestrationEventStore["Service"],
    "prunedThroughSequence" | "getReplayStats" | "shellChangesAfter" | "latestApplicationSequence"
  >;
  readonly resumeFrom: number | undefined;
  readonly loadSnapshot: Effect.Effect<A, E, R>;
}) {
  if (
    input.resumeFrom !== undefined &&
    (yield* planShellResume(
      input.events,
      input.resumeFrom,
      yield* input.events.latestApplicationSequence,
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

/**
 * Synchronization and enrichment markers must bypass full-state coalescing. A resync snapshot
 * replaces only an older one and sorts after the deltas it already holds.
 */
export const bufferShellLiveStream = <E, R>(
  source: Stream.Stream<ShellBatchItem, E, R>,
  limits?: { readonly maxItems?: number; readonly maxSerializedBytes?: number },
) =>
  bufferLatestLiveStream(
    source,
    (item) => {
      switch (item.kind) {
        case "snapshot":
          return "snapshot";
        case "project.updated":
          return `project:${item.project.id}`;
        case "project.removed":
          return `project:${item.projectId}`;
        case "thread.updated":
          return `thread:${item.location}:${item.thread.id}`;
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

function shellTrimFacts(rows: ReadonlyArray<ShellTrimRow>): ShellTrimFacts {
  const subagentParentIds = new Set<string>();
  const subagentThreadIds = new Set<string>();
  const remoteTaskParentIds = new Set<string>();
  const settledTimes: Array<number> = [];
  for (const row of rows) {
    if (row.hasRemoteTasks === true) remoteTaskParentIds.add(row.id);
    if (row.lineage.relationshipToParent === "subagent") {
      subagentThreadIds.add(row.id);
      if (row.lineage.parentThreadId) subagentParentIds.add(row.lineage.parentThreadId);
    } else if (
      isListedThreadLineage(row.lineage) &&
      row.settledOverride === "settled" &&
      row.settledAt !== null
    ) {
      settledTimes.push(DateTime.toEpochMillis(row.settledAt));
    }
  }
  settledTimes.sort((left, right) => right - left);
  // With fewer than 25, the oldest one is the cut, so nothing is older.
  const olderSettledBeforeMs = settledTimes[NEWEST_SETTLED_KEPT - 1] ?? settledTimes.at(-1);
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
  const byId = new Map<string, Row>(rows.map((row) => [row.id, row]));
  const kept = new Set<string>();
  for (const row of rows) {
    if (row.lineage.relationshipToParent !== "subagent" || !keep(row)) continue;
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
 * walks over shell rows never meet a gap. `makeSubagentChainRestorer` sends a dormant chain on wake.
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
 * The threads whose shells a trimmed snapshot can contain: a superset of what the trims keep, so
 * trimming the shells read for these ids gives the snapshot trimming every shell would.
 */
function shellSubscriberThreadIds(
  index: ReadonlyArray<ActiveShellIndexEntry>,
  options: ShellSubscriberOptions,
): ReadonlyArray<ThreadId> {
  const facts = shellTrimFacts(index);
  const keptSubagentIds = subagentChainIds(
    index,
    (entry) => !options.omitIdleSubagents || entry.mayBeLive || entry.hasRemoteTasks,
  );
  const ancestorIds = hiddenChildAncestorIds(
    index.filter((entry) => keptSubagentIds.has(entry.id) || entry.lineage.sideChat === true),
  );
  const beforeMs = facts.olderSettledBeforeMs;
  return index.flatMap((entry) =>
    entry.lineage.relationshipToParent === "subagent"
      ? keptSubagentIds.has(entry.id)
        ? [entry.id]
        : []
      : !options.omitOlderSettled ||
          beforeMs === undefined ||
          !isOlderSettledThreadShell(entry, beforeMs) ||
          entry.pinnedAt != null ||
          entry.snoozedUntil != null ||
          entry.mayBeLive ||
          entry.hasRemoteTasks ||
          ancestorIds.has(entry.id) ||
          facts.nestedSubagentAncestorIds.has(entry.id)
        ? [entry.id]
        : [],
  );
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
          const index = trims ? yield* input.listShellIndex : null;
          return {
            index,
            decodeThreads: yield* input.readThreads(
              index === null ? undefined : shellSubscriberThreadIds(index, input.options),
            ),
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
    const facts = shellTrimFacts(read.index ?? base.threads);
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
 * Transcript updates a subagent's shell row skips; a focused subagent receives them through its
 * thread subscription. `ShellChangeLog` applies the same rule to long-gap resumes.
 */
export function isSubagentTranscriptEvent(event: OrchestrationV2StoredEvent["event"]): boolean {
  switch (event.type) {
    case "turn-item.updated":
      return !turnItemCanChangeUserWait(event.payload);
    case "node.updated":
    case "provider-turn.updated":
    case "message.updated":
      return true;
    default:
      return false;
  }
}

/** Focused subagents receive these updates through their thread subscription. */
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
    let previous:
      | {
          readonly projects: ReadonlyArray<OrchestrationProjectShell>;
          readonly roots: ReadonlySet<string>;
        }
      | undefined;
    return stream.pipe(
      Stream.filter((item) => {
        if (item.kind !== "snapshot") {
          if (item.kind === "project.updated" || item.kind === "project.removed")
            previous = undefined;
          return true;
        }
        if (
          item.resolvedRepositoryIdentityRoots === undefined ||
          item.snapshot.threads.length > 0 ||
          item.snapshot.archivedThreads.length > 0
        ) {
          previous = undefined;
          return true;
        }
        const roots = new Set(item.resolvedRepositoryIdentityRoots);
        const prior = previous;
        if (
          prior !== undefined &&
          roots.size === prior.roots.size &&
          [...roots].every((root) => prior.roots.has(root)) &&
          sameProjects(prior.projects, item.snapshot.projects)
        )
          return false;
        previous = { projects: item.snapshot.projects, roots };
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
  return [
    authoritative,
    {
      kind: "snapshot" as const,
      snapshot: {
        ...input.snapshot,
        projects: input.snapshot.projects.filter((project) =>
          input.resolvedRepositoryIdentityRoots.includes(project.workspaceRoot),
        ),
        threads: [],
        archivedThreads: [],
      },
      resolvedRepositoryIdentityRoots: [...new Set(input.resolvedRepositoryIdentityRoots)],
    },
  ];
}

export function shellStreamItemsFromResumeSnapshot(input: {
  readonly snapshot: OrchestrationV2ShellSnapshot;
  readonly resolvedRepositoryIdentityRoots: ReadonlyArray<string>;
}): ReadonlyArray<Extract<OrchestrationV2ShellStreamItem, { readonly kind: "snapshot" }>> {
  return shellStreamItemsFromInitialSnapshot(input).filter(
    (item) => item.resolvedRepositoryIdentityRoots !== undefined,
  );
}

const sameThreadShell = Schema.toEquivalence(ThreadShellSchema);

const UNCHANGED_THREAD_SHELL_RESEND_MS = 5_000;

/** Resend unchanged shells after UNCHANGED_THREAD_SHELL_RESEND_MS so skipped deltas cannot leave resume cursors behind. */
export function skipUnchangedThreadShells<A extends OrchestrationV2ShellStreamItem, E, R>(
  stream: Stream.Stream<A, E, R>,
): Stream.Stream<A, E, R> {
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
            sameThreadShell(
              { ...item.thread, updatedAt: previous.thread.updatedAt },
              previous.thread,
            )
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
  };
}

type ThreadUpdatedItem = Extract<ShellDelta, { readonly kind: "thread.updated" }>;

/**
 * Sends the dormant subagents above a woken child. Clients apply only rising sequences, so each
 * takes an unused sequence between the client's cursor and the child's, and any cursor holding the
 * child holds its chain. Too few such sequences, or a failed read, answer null: the caller then
 * sends a snapshot in place of the batch, which holds every live chain.
 */
export function makeSubagentChainRestorer<E, R>(
  readShells: (
    threadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<ReadonlyArray<OrchestrationV2ThreadShell>, E, R>,
) {
  /** Rows the client holds, each with every subagent above it. */
  let held = new Set<string>();
  /** The highest sequence the client can hold before the next batch. */
  let afterSequence = 0;

  /** The parent a live child's walk continues to; a root is never a subagent. */
  const subagentParentOf = (thread: OrchestrationV2ThreadShell) =>
    thread.lineage.parentThreadId !== null &&
    thread.lineage.parentThreadId !== thread.lineage.rootThreadId
      ? [thread.lineage.parentThreadId]
      : [];

  return {
    /** A snapshot's rows hold their chains; a resume knows none of the rows it holds. */
    start: (input: { readonly afterSequence: number; readonly threadIds?: Iterable<string> }) => {
      held = new Set(input.threadIds);
      afterSequence = input.afterSequence;
    },
    /** Each batch of shell items, in sequence order, with the events they came from. */
    restore: Effect.fn("ShellStream.restoreSubagentChains")(function* <A extends ShellDelta>(
      events: ReadonlyArray<{ readonly sequence: number }>,
      items: ReadonlyArray<A>,
    ) {
      const from = afterSequence;
      for (const event of events) afterSequence = Math.max(afterSequence, event.sequence);
      // A snapshot sent in place of an earlier batch already holds these.
      const fresh = items.filter((item) => item.sequence > from);
      const sent = new Map<string, OrchestrationV2ThreadShell>();
      // Every restored row lands before the first child that needs one.
      let before = Number.POSITIVE_INFINITY;
      let frontier: Array<ThreadId> = [];
      for (const item of fresh) {
        if (item.kind === "thread.removed") held.delete(item.threadId);
        if (item.kind !== "thread.updated") continue;
        const thread = item.thread;
        sent.set(thread.id, thread);
        if (thread.lineage.relationshipToParent !== "subagent" || !isLiveSubagentShell(thread)) {
          continue;
        }
        held.add(thread.id);
        const parents = subagentParentOf(thread).filter((id) => !held.has(id));
        if (parents.length === 0) continue;
        before = Math.min(before, item.sequence);
        frontier.push(...parents);
      }
      // Each pass reads the next generation up.
      const missing: Array<OrchestrationV2ThreadShell> = [];
      const reached: Array<string> = [];
      const visited = new Set<string>();
      while (frontier.length > 0) {
        const ids = [...new Set(frontier)].filter((id) => !visited.has(id) && !held.has(id));
        for (const id of ids) visited.add(id);
        const unread = ids.filter((id) => !sent.has(id));
        const read =
          unread.length === 0
            ? []
            : yield* readShells(unread).pipe(Effect.orElseSucceed(() => null));
        if (read === null) return null;
        const readById = new Map<string, OrchestrationV2ThreadShell>(
          read.map((thread) => [thread.id, thread]),
        );
        frontier = [];
        for (const id of ids) {
          const thread = sent.get(id) ?? readById.get(id);
          // A deleted or archived ancestor ends the walk, as it does on the client.
          if (thread === undefined || thread.archivedAt !== null) continue;
          reached.push(id);
          if (thread.lineage.relationshipToParent !== "subagent") continue;
          if (!sent.has(id)) missing.push(thread);
          frontier.push(...subagentParentOf(thread));
        }
      }
      const used = new Set(fresh.map((item) => item.sequence));
      const restored: Array<ThreadUpdatedItem> = [];
      let slot = from;
      for (const thread of missing) {
        do slot++;
        while (used.has(slot));
        if (slot >= before) return null;
        restored.push({ kind: "thread.updated", sequence: slot, location: "active", thread });
      }
      for (const id of reached) held.add(id);
      return restored.length === 0
        ? fresh
        : [...fresh, ...restored].toSorted((left, right) => left.sequence - right.sequence);
    }),
  };
}
