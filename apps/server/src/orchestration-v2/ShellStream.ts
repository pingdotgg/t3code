import type {
  ApplicationStoredEvent,
  OrchestrationProjectShell,
  OrchestrationV2OlderSettledCount,
  OrchestrationV2OlderSettledThreads,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadShell,
  OrchestrationV2ThreadShellPatch,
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

type ShellDelta = Extract<OrchestrationV2ShellStreamItem, { readonly sequence: number }>;

// Replaying each intervening event costs a shell refetch; past this gap a
// single O(active-threads) snapshot is cheaper and bounded.
const SHELL_RESUME_MAX_GAP = 1_000;
// Row counts do not bound large tool payloads; sum stored JSON bytes in SQL and snapshot above budget.
const SHELL_REPLAY_PAYLOAD_BUDGET_BYTES = 8 * 1024 * 1024;

/**
 * Whether the events after a shell cursor can be replayed. The socket resume and the HTTP
 * snapshot's `resumeFrom` ask the same question, so a client the route tells to resume is not
 * refused by the socket.
 */
export const canResumeShellFrom = Effect.fnUntraced(function* (
  events: Pick<
    OrchestrationEventStore.OrchestrationEventStore["Service"],
    "prunedThroughSequence" | "getReplayStats"
  >,
  afterSequence: number,
  headSequence: number,
) {
  // A cursor at the head missed nothing, even where pruning has passed the head.
  if (afterSequence === headSequence) return true;
  const replayGap = headSequence - afterSequence;
  if (replayGap < 0 || replayGap > SHELL_RESUME_MAX_GAP) return false;
  if (afterSequence < (yield* events.prunedThroughSequence)) return false;
  const stats = yield* events.getReplayStats({ afterSequence, throughSequence: headSequence });
  if (stats.rawPayloadBytes > SHELL_REPLAY_PAYLOAD_BUDGET_BYTES) {
    yield* Effect.logDebug("orchestration replay replaced by snapshot", {
      afterSequence,
      headSequence,
      replayGap,
      eventCount: stats.eventCount,
      payloadBytes: stats.rawPayloadBytes,
      payloadBudgetBytes: SHELL_REPLAY_PAYLOAD_BUDGET_BYTES,
    });
    return false;
  }
  return true;
});

/**
 * Answers a client that asks for the shell with the cursor of the rows it holds: `resumable`
 * when the socket can replay from that cursor, so the client keeps its rows, else the snapshot.
 */
export const loadShellUnlessResumable = Effect.fnUntraced(function* <A, E, R>(input: {
  readonly events: Pick<
    OrchestrationEventStore.OrchestrationEventStore["Service"],
    "prunedThroughSequence" | "getReplayStats" | "latestApplicationSequence"
  >;
  readonly resumeFrom: number | undefined;
  readonly loadSnapshot: Effect.Effect<A, E, R>;
}) {
  if (
    input.resumeFrom !== undefined &&
    (yield* canResumeShellFrom(
      input.events,
      input.resumeFrom,
      yield* input.events.latestApplicationSequence,
    ))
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
  readonly subagentParentIds: ReadonlySet<string>;
  readonly subagentThreadIds: Set<string>;
  /** Only the store's index knows these; shells alone leave it empty. */
  readonly remoteTaskParentIds: ReadonlySet<string>;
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
  if (olderSettledBeforeMs !== undefined) {
    for (const row of rows) {
      if (isOlderSettledThreadShell(row, olderSettledBeforeMs)) {
        counts.set(row.projectId, (counts.get(row.projectId) ?? 0) + 1);
      }
    }
  }
  return {
    subagentParentIds,
    subagentThreadIds,
    remoteTaskParentIds,
    olderSettledBeforeMs,
    olderSettledCounts: Array.from(counts, ([projectId, count]) => ({ projectId, count })),
  };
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
  facts: Pick<ShellTrimFacts, "subagentParentIds" | "remoteTaskParentIds">,
): ReadonlyArray<OrchestrationV2ThreadShell> {
  return threads.filter(
    (thread) =>
      thread.lineage.relationshipToParent !== "subagent" ||
      isLiveSubagentShell(thread) ||
      facts.subagentParentIds.has(thread.id) ||
      facts.remoteTaskParentIds.has(thread.id),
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
    "olderSettledBeforeMs" | "olderSettledCounts" | "remoteTaskParentIds"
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
 * Idle subagent children have no sidebar row, so clients that opt in read them from their thread
 * family instead. A child stays while it is live or the parent of another child, so the request
 * and working walks over shell rows never meet a gap in a nested chain. It also stays as the
 * parent of a task in a linked environment, whose clients nest that task under it.
 */
export function omitIdleSubagentShells(
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
): ReadonlyArray<OrchestrationV2ThreadShell> {
  return omitIdleSubagentShellsWith(threads, shellTrimFacts(threads));
}

/**
 * The active rows a shell subscriber gets, and the subagent ids whose transcript events its stream
 * drops. The ids come from every row, so an omitted child that wakes keeps that filter.
 */
export function activeShellRowsForSubscriber(
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  omitIdleSubagents: boolean,
): {
  readonly threads: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly subagentThreadIds: Set<string>;
} {
  const facts = shellTrimFacts(threads);
  return {
    threads: omitIdleSubagents ? omitIdleSubagentShellsWith(threads, facts) : threads,
    subagentThreadIds: facts.subagentThreadIds,
  };
}

/**
 * Opted-in snapshots keep the 25 newest settled top-level threads (and ties) and count the rest per
 * project in `olderSettled`; clients page them with `getOlderSettledThreads`. Older rows stay while
 * pinned, snoozed, live, above a kept subagent or side chat, or the parent of a task in a linked
 * environment, so walks over shell rows and other environments' tasks still find them.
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
  const subagents = index.filter(
    (entry) =>
      entry.lineage.relationshipToParent === "subagent" &&
      (!options.omitIdleSubagents ||
        entry.mayBeLive ||
        entry.hasRemoteTasks ||
        facts.subagentParentIds.has(entry.id)),
  );
  const ancestorIds = hiddenChildAncestorIds([
    ...subagents,
    ...index.filter((entry) => entry.lineage.sideChat === true),
  ]);
  const keptSubagentIds = new Set(subagents.map((entry) => entry.id));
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
          ancestorIds.has(entry.id)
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
  if (event.type === "turn-item.updated" && turnItemCanChangeUserWait(event.payload)) {
    return true;
  }
  return !(
    subagentThreadIds.has(event.threadId) &&
    (event.type === "node.updated" ||
      event.type === "turn-item.updated" ||
      event.type === "provider-turn.updated" ||
      event.type === "message.updated")
  );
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

const sameThreadShell = Schema.toEquivalence(ThreadShellSchema);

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
  for (const key of Object.keys(leftObj)) {
    if (leftObj[key] === undefined) continue;
    leftCount++;
    if (!shellValuesEqual(leftObj[key], rightObj[key])) return false;
  }
  let rightCount = 0;
  for (const key of Object.keys(rightObj)) {
    if (rightObj[key] !== undefined) rightCount++;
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
  for (const key of Object.keys(prevRecord)) {
    if (key === "id") continue;
    if (prevRecord[key] !== undefined && nextRecord[key] === undefined) return null;
  }
  const patch: Record<string, unknown> = {};
  let changed = 0;
  for (const key of Object.keys(nextRecord)) {
    if (key === "id") continue;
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
  return Stream.suspend(() => {
    const lastSent = new Map<OrchestrationV2ThreadShell["id"], TrackedShellEntry>();
    return stream.pipe(
      Stream.mapEffect((item) =>
        Effect.map(Clock.currentTimeMillis, (now): OrchestrationV2ShellStreamItem | null => {
          switch (item.kind) {
            case "snapshot": {
              if (acceptShellDeltas && item.resolvedRepositoryIdentityRoots === undefined) {
                lastSent.clear();
                for (const thread of item.snapshot.threads) {
                  rememberSentThread(lastSent, thread, now);
                }
              }
              return {
                ...item,
                ...(compactShell ? { compactShell: true as const } : {}),
                ...(compactIds ? { idTable: true as const } : {}),
              };
            }
            case "project.updated":
              return compactShell ? { ...item, compactShell: true as const } : item;
            case "thread.removed":
              lastSent.delete(item.threadId);
              return item;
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
                return fullItem;
              }
              if (!acceptShellDeltas) {
                return fullItem;
              }
              const previous = lastSent.get(item.thread.id);
              if (previous !== undefined) {
                if (
                  sameThreadShell(
                    { ...item.thread, updatedAt: previous.thread.updatedAt },
                    previous.thread,
                  )
                ) {
                  if (
                    acknowledgesCommand ||
                    now - previous.sentAt >= UNCHANGED_THREAD_SHELL_RESEND_MS
                  ) {
                    // Client still holds previous.thread.updatedAt; keep it as the diff base.
                    rememberSentThread(lastSent, previous.thread, now);
                    return { kind: "cursor" as const, sequence: item.sequence };
                  }
                  return null;
                }
                const patch = diffThreadShell(previous.thread, item.thread);
                if (patch !== null) {
                  rememberSentThread(lastSent, item.thread, now);
                  return Object.keys(patch).length === 0
                    ? { kind: "cursor" as const, sequence: item.sequence }
                    : {
                        kind: "thread.patched" as const,
                        sequence: item.sequence,
                        location: item.location,
                        threadId: item.thread.id,
                        patch,
                      };
                }
              }
              rememberSentThread(lastSent, item.thread, now);
              return fullItem;
            }
            default:
              return item;
          }
        }),
      ),
      Stream.filter((item): item is OrchestrationV2ShellStreamItem => item !== null),
    );
  });
}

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
