/**
 * Claude artifacts a thread published: new ones are recorded as their tool calls complete, and a
 * thread's stored history is read for earlier ones once.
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

const artifactChangeOf = (item: DynamicToolItem) =>
  item.toolName === null ? null : claudeArtifactChange({ ...item, toolName: item.toolName });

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
): ReadonlyArray<ThreadArtifact> {
  const byUrl = new Map(inherited.map((artifact) => [artifact.url, artifact]));
  for (const item of items) {
    const change = artifactChangeOf(item);
    if (change === null) continue;
    if (change.kind === "deleted") {
      for (const { url, artifactId } of byUrl.values()) {
        if (artifactId === change.artifactId) byUrl.delete(url);
      }
      continue;
    }
    const artifact = artifactOf(item, change);
    const publishedAt = byUrl.get(change.url)?.publishedAt ?? artifact.publishedAt;
    byUrl.set(change.url, { ...artifact, publishedAt });
  }
  return [...byUrl.values()];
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
  // A reconnecting client opens many threads at once, and each history read holds a SQLite reader.
  const historyReads = yield* Semaphore.make(1);
  // Only opening or forking a thread trusts this: a publish or removal always checks the history.
  const withoutArtifacts = new Set<ThreadId>();

  const recordScan = (threadId: ThreadId, artifacts: ReadonlyArray<ThreadArtifact>) =>
    orchestrator.dispatch({
      type: "thread.artifacts.record",
      commandId: CommandId.make(`server:artifact-scan:${threadId}`),
      threadId,
      artifacts,
      scanned: true,
    });

  /** The thread's artifacts, reading its history first if needed. The caller holds its lock. */
  const scannedArtifacts = Effect.fn("ThreadArtifactService.scannedArtifacts")(function* (
    thread: OrchestrationV2AppThread,
    trustMemory: boolean,
  ): Effect.fn.Return<ReadonlyArray<ThreadArtifact>, ThreadArtifactError> {
    if (thread.artifactsScannedAt !== undefined) return thread.artifacts ?? [];
    if (trustMemory && withoutArtifacts.has(thread.id)) return [];
    const inherited = yield* sourceArtifacts(thread, trustMemory);
    const items = yield* historyReads.withPermit(projections.getArtifactToolItems(thread.id));
    const artifacts = replayArtifacts(inherited, items);
    // Most threads never publish: an event for each would reach every client that opens one.
    if (artifacts.length === 0) withoutArtifacts.add(thread.id);
    else if (thread.deletedAt === null) yield* recordScan(thread.id, artifacts);
    return artifacts;
  });

  /** What a fork copied, or would have if its source had been scanned by then. */
  const sourceArtifacts = Effect.fn("ThreadArtifactService.sourceArtifacts")(function* (
    thread: OrchestrationV2AppThread,
    trustMemory: boolean,
  ): Effect.fn.Return<ReadonlyArray<ThreadArtifact>, ThreadArtifactError> {
    const { parentThreadId, relationshipToParent } = thread.lineage;
    if (relationshipToParent !== "fork" || parentThreadId === null) return [];
    const forkedAt = DateTime.formatIso(thread.createdAt);
    const artifacts = yield* withThread(parentThreadId, (source) =>
      scannedArtifacts(source, trustMemory),
    );
    return (artifacts ?? []).filter(({ publishedAt }) => publishedAt <= forkedAt);
  });

  // Holding a fork's lock while taking its source's cannot deadlock: only descendants wait on ancestors.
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
      // Unmarked, every later removal here would read the whole history again.
      if (
        artifacts.length === 0 &&
        thread.artifactsScannedAt === undefined &&
        thread.deletedAt === null
      ) {
        yield* recordScan(thread.id, []);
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
      if (change.kind === "deleted") {
        yield* removeListed(
          thread,
          change.artifactId,
          `server:artifact-delete:${thread.id}:${item.id}`,
        );
        return;
      }
      yield* scannedArtifacts(thread, false);
      // Sent even when the scan listed this publish: its receipt keeps a redelivered item from
      // restoring a row removed since. It also marks the scan done, which a scan that found
      // nothing (the artifact is already deleted) leaves to it.
      yield* orchestrator.dispatch({
        type: "thread.artifacts.record",
        commandId: CommandId.make(`server:artifact:${thread.id}:${item.id}`),
        threadId: thread.id,
        artifacts: [artifactOf(item, change)],
        scanned: true,
      });
    });

  const applyChange = Effect.fn("ThreadArtifactService.applyChangeToFamily")(function* (
    item: DynamicToolItem,
    change: ClaudeArtifactChange,
  ) {
    let threadId: ThreadId | null = item.threadId;
    while (threadId !== null) {
      const target: ThreadId = threadId;
      yield* withThread(target, applyTo(item, change)).pipe(
        Effect.catchCause(logFailure("recording a thread's artifact failed", target)),
      );
      const thread: OrchestrationV2AppThread | null = yield* projections.findThread(target);
      threadId =
        thread?.lineage.relationshipToParent === "subagent" ? thread.lineage.parentThreadId : null;
    }
  });

  const start: ThreadArtifactService["Service"]["start"] = Effect.gen(function* () {
    // A history read delays only its own thread's later changes, which stay in order.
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
        const change = artifactChangeOf(item);
        if (change === null) return Effect.void;
        // A fork made before this change is recorded must read the history, not the old answer.
        withoutArtifacts.delete(item.threadId);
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
