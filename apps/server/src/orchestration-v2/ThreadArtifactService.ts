/**
 * Claude artifacts a thread published: new ones are recorded as their tool calls complete, and a
 * thread's stored history reconciles missed changes once per server session.
 *
 * @module orchestration-v2/ThreadArtifactService
 */
import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ThreadArtifact } from "@t3tools/contracts/threadArtifact";
import { claudeArtifactChange, type ClaudeArtifactChange } from "@t3tools/shared/claudeArtifact";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

type ThreadArtifactError =
  | Orchestrator.OrchestratorV2Error
  | ProjectionStore.ProjectionStoreV2Error;

export class ThreadArtifactService extends Context.Service<
  ThreadArtifactService,
  {
    readonly start: Effect.Effect<void, never, Scope.Scope>;
    /** Reads the thread's stored history unless that is done. Failures are logged. */
    readonly scan: (threadId: ThreadId) => Effect.Effect<void>;
    readonly remove: (input: {
      readonly threadId: ThreadId;
      readonly artifactId: string;
    }) => Effect.Effect<{ readonly wasListed: boolean }, ThreadArtifactError>;
  }
>()("t3/orchestration-v2/ThreadArtifactService") {}

type DynamicToolItem = Extract<OrchestrationV2TurnItem, { readonly type: "dynamic_tool" }>;

const artifactOf = (
  item: DynamicToolItem,
  { url, artifactId, title }: Extract<ClaudeArtifactChange, { readonly kind: "published" }>,
): ThreadArtifact => {
  const at = DateTime.formatIso(item.completedAt ?? item.updatedAt);
  return { url, artifactId, title, publishedAt: at, updatedAt: at };
};

function replayArtifacts(
  inherited: ReadonlyArray<ThreadArtifact>,
  items: ReadonlyArray<DynamicToolItem>,
  through?: string,
  removed = new Map<string, string>(),
) {
  const deleted = new Map<string, string>();
  const byUrl = new Map(inherited.map((artifact) => [artifact.url, artifact]));
  for (const item of items) {
    const at = DateTime.formatIso(item.completedAt ?? item.updatedAt);
    if (through !== undefined && at > through) continue;
    const change = claudeArtifactChange(item);
    if (change === null || (removed.get(change.artifactId) ?? "") >= at) continue;
    if (change.kind === "deleted") {
      deleted.set(change.artifactId, at);
      for (const { url, artifactId } of byUrl.values()) {
        if (artifactId === change.artifactId) byUrl.delete(url);
      }
      continue;
    }
    const artifact = artifactOf(item, change);
    const publishedAt = byUrl.get(change.url)?.publishedAt ?? artifact.publishedAt;
    byUrl.set(change.url, { ...artifact, publishedAt });
  }
  return { artifacts: [...byUrl.values()], deletedThrough: Object.fromEntries(deleted) };
}

const logFailure =
  (message: string, threadId: ThreadId) =>
  <E>(cause: Cause.Cause<E>): Effect.Effect<void> =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.interrupt
      : Effect.logWarning(message, { threadId, cause });

const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const random = yield* SecureRandom.SecureRandom;
  const threadLock = yield* KeyedLock.make<ThreadId>();
  const historyReads = yield* Semaphore.make(1);
  const reconciled = new Set<ThreadId>();
  const emptyHistory = new Set<ThreadId>();

  const recordScan = (
    threadId: ThreadId,
    artifacts: ReadonlyArray<ThreadArtifact>,
    deletedThrough: Readonly<Record<string, string>> = {},
  ) =>
    random.uuidV4().pipe(
      Effect.orDie,
      Effect.flatMap((uuid) =>
        orchestrator.dispatch({
          type: "thread.artifacts.record",
          commandId: CommandId.make(`server:artifact-scan:${threadId}:${uuid}`),
          threadId,
          artifacts,
          deletedThrough,
          scanned: true,
        }),
      ),
    );

  // A fork without a snapshot predates artifact tracking. Its parent's current list can
  // include later renames and removals, so replay only the history visible at each fork.
  const sourceArtifacts = Effect.fn("ThreadArtifactService.sourceArtifacts")(function* (
    thread: OrchestrationV2AppThread,
  ): Effect.fn.Return<ReadonlyArray<ThreadArtifact>, ThreadArtifactError> {
    const { parentThreadId, relationshipToParent } = thread.lineage;
    if (
      relationshipToParent !== "fork" ||
      parentThreadId === null ||
      emptyHistory.has(parentThreadId)
    )
      return [];
    const parent = yield* projections.findThread(parentThreadId);
    if (parent === null) return [];
    const inherited = yield* sourceArtifacts(parent);
    const items = yield* historyReads.withPermit(projections.getArtifactToolItems(parentThreadId));
    if (!items.length && !inherited.length) emptyHistory.add(parentThreadId);
    return replayArtifacts(inherited, items, DateTime.formatIso(thread.createdAt)).artifacts;
  });

  const scannedArtifacts = Effect.fn("ThreadArtifactService.scannedArtifacts")(function* (
    thread: OrchestrationV2AppThread,
    trustMemory: boolean,
  ): Effect.fn.Return<ReadonlyArray<ThreadArtifact>, ThreadArtifactError> {
    const marker = thread.artifactsScannedAt;
    if (marker !== undefined && reconciled.has(thread.id)) return thread.artifacts ?? [];
    if (marker === undefined && trustMemory && emptyHistory.has(thread.id)) return [];
    const inherited = marker === undefined ? yield* sourceArtifacts(thread) : [];
    const items = yield* historyReads.withPermit(projections.getArtifactToolItems(thread.id));
    if (!items.length && !inherited.length) emptyHistory.add(thread.id);
    const removals = new Map(Object.entries(thread.artifactRemovals ?? {}));
    const { artifacts, deletedThrough } = replayArtifacts(inherited, items, undefined, removals);
    if (thread.deletedAt !== null) return artifacts;
    const current = new Map(thread.artifacts?.map((row) => [row.url, row]));
    const missing = artifacts.filter((row) => {
      const listed = current.get(row.url);
      return !listed || listed.updatedAt < row.updatedAt || listed.publishedAt > row.publishedAt;
    });
    if (missing.length || Object.keys(deletedThrough).length) {
      yield* recordScan(thread.id, missing, deletedThrough);
      const updated = yield* projections.getThread(thread.id);
      reconciled.add(thread.id);
      return updated.artifacts ?? [];
    }
    if (marker !== undefined) reconciled.add(thread.id);
    return thread.artifacts ?? [];
  });

  const withThread = <A>(
    threadId: ThreadId,
    use: (thread: OrchestrationV2AppThread) => Effect.Effect<A, ThreadArtifactError>,
  ) =>
    threadLock.withLock(
      threadId,
      projections
        .findThread(threadId)
        .pipe(
          Effect.flatMap((thread): Effect.Effect<A | null, ThreadArtifactError> =>
            thread === null ? Effect.succeed(null) : use(thread),
          ),
        ),
    );

  const scan: ThreadArtifactService["Service"]["scan"] = Effect.fn("ThreadArtifactService.scan")(
    function* (threadId) {
      yield* withThread(threadId, (thread) => scannedArtifacts(thread, true));
    },
    (effect, threadId) =>
      Effect.catchCause(effect, logFailure("reading a thread's artifacts failed", threadId)),
  );

  /** Takes a listed artifact off the thread; false when it was not listed. */
  const removeListed = Effect.fn("ThreadArtifactService.removeListed")(function* (
    thread: OrchestrationV2AppThread,
    artifactId: string,
    commandId: string,
  ) {
    const artifacts = yield* scannedArtifacts(thread, false);
    if (!artifacts.some((artifact) => artifact.artifactId === artifactId)) {
      if (
        artifacts.length === 0 &&
        thread.artifactsScannedAt === undefined &&
        thread.deletedAt === null
      ) {
        yield* recordScan(thread.id, []);
        reconciled.add(thread.id);
      }
      return false;
    }
    yield* orchestrator.dispatch({
      type: "thread.artifact.remove",
      commandId: CommandId.make(commandId),
      threadId: thread.id,
      artifactId,
    });
    return true;
  });

  const remove: ThreadArtifactService["Service"]["remove"] = Effect.fn(
    "ThreadArtifactService.remove",
  )(function* ({ threadId, artifactId }) {
    const uuid = yield* random.uuidV4().pipe(Effect.orDie);
    const removed = yield* withThread(threadId, (thread) =>
      removeListed(thread, artifactId, `server:artifact-remove:${threadId}:${uuid}`),
    );
    return { wasListed: removed === true };
  });

  const applyTo = (item: DynamicToolItem, change: ClaudeArtifactChange) =>
    Effect.fn("ThreadArtifactService.applyChange")(function* (thread: OrchestrationV2AppThread) {
      if (thread.deletedAt !== null) return;
      yield* scannedArtifacts(thread, true);
      emptyHistory.delete(thread.id);
      const deleted = change.kind === "deleted";
      yield* orchestrator.dispatch({
        type: "thread.artifacts.record",
        commandId: CommandId.make(
          `server:${deleted ? "artifact-delete" : "artifact"}:${thread.id}:${item.id}`,
        ),
        threadId: thread.id,
        artifacts: deleted ? [] : [artifactOf(item, change)],
        ...(deleted && {
          deletedThrough: {
            [change.artifactId]: DateTime.formatIso(item.completedAt ?? item.updatedAt),
          },
        }),
        scanned: true,
      });
      reconciled.add(thread.id);
    });

  const applyChange = Effect.fn("ThreadArtifactService.applyChangeToFamily")(function* (
    item: DynamicToolItem,
    change: ClaudeArtifactChange,
  ) {
    let threadId: ThreadId | null = item.threadId;
    while (threadId !== null) {
      const target: ThreadId = threadId;
      yield* withThread(target, applyTo(item, change)).pipe(
        Effect.catchCause((cause) => {
          reconciled.delete(target);
          emptyHistory.delete(target);
          return logFailure("recording a thread's artifact failed", target)(cause);
        }),
      );
      const thread: OrchestrationV2AppThread | null = yield* projections.findThread(target);
      threadId =
        thread?.lineage.relationshipToParent === "subagent" ? thread.lineage.parentThreadId : null;
    }
  });

  const start: ThreadArtifactService["Service"]["start"] = Effect.gen(function* () {
    const threadChanges = yield* KeyedLock.makeRunner<ThreadId>();
    yield* forkParked(
      Stream.runForEach(orchestrator.streamReactorEvents("withTurnItems"), (event) => {
        if (event.type === "thread.created") {
          return event.payload.lineage.relationshipToParent === "fork" &&
            event.payload.artifactsScannedAt === undefined
            ? threadChanges.run(event.threadId, scan(event.threadId))
            : Effect.void;
        }
        if (event.type !== "turn-item.updated" || event.payload.type !== "dynamic_tool") {
          return Effect.void;
        }
        const item = event.payload;
        const change = claudeArtifactChange(item);
        if (change === null) return Effect.void;
        return threadChanges.run(
          item.threadId,
          applyChange(item, change).pipe(
            Effect.catchCause(logFailure("recording an artifact failed", item.threadId)),
          ),
        );
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("artifact event stream failed", { cause }),
        ),
      ),
    );
  }).pipe(Effect.withSpan("ThreadArtifactService.start"));

  return ThreadArtifactService.of({ start, scan, remove });
});

export const layer = Layer.effect(ThreadArtifactService, make);
