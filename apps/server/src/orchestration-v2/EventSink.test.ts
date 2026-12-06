import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import { planProjectCommand } from "./ProjectCommands.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const layer = EventSink.layer.pipe(
  Layer.provideMerge(
    Layer.merge(
      EventStore.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ),
  ),
  Layer.provide(Sqlite.layerMemory),
);

it.effect("rejects a planned fork whose source was deleted before it committed", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const sourceId = ThreadId.make("fork-source");
    const targetId = ThreadId.make("fork-target");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const source: OrchestrationV2AppThread = {
      id: sourceId,
      projectId: ProjectId.make("project"),
      title: "Source",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: sourceId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      lastVisitedAt: null,
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("source-created"),
          type: "thread.created",
          threadId: sourceId,
          occurredAt: now,
          payload: source,
        },
      ],
    });
    const plannedFork = {
      commandId: CommandId.make("fork"),
      commandType: "thread.fork",
      threadId: targetId,
      acceptedAt: now,
      effects: [],
      events: [
        {
          id: EventId.make("fork-created"),
          type: "thread.created" as const,
          threadId: targetId,
          occurredAt: now,
          payload: {
            ...source,
            id: targetId,
            forkedFrom: { type: "run" as const, threadId: sourceId, runId: RunId.make("run") },
          },
        },
      ],
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("source-deleted"),
          type: "thread.deleted",
          threadId: sourceId,
          occurredAt: now,
          payload: { ...source, deletedAt: now },
        },
      ],
    });
    const rejected = yield* sink.commitCommand(plannedFork);
    assert.equal(rejected.receipt.status, "rejected");
    assert.isFalse(rejected.committed);
    const replayed = yield* sink.commitCommand(plannedFork);
    assert.deepEqual(replayed.receipt, rejected.receipt);
    assert.isFalse(replayed.committed);
    const missing = yield* projections.getThread(targetId).pipe(Effect.flip);
    assert.instanceOf(missing, ProjectionStore.ProjectionStoreThreadNotFoundError);
  }).pipe(Effect.provide(layer)),
);

it.effect("skips a project command's pre-commit write when a thread command owns its id", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const commandId = CommandId.make("shared-command");
    yield* sink.commitRejectedCommand({
      commandId,
      threadId: ThreadId.make("thread"),
      commandType: "thread.archive",
      rejectedAt: now,
      error: "rejected",
    });
    const projectId = ProjectId.make("project");
    const planned = planProjectCommand({
      command: { type: "project.create", commandId, projectId, title: "P", workspaceRoot: "/p" },
      state: { project: undefined, workspaceOwner: undefined },
      eventId: EventId.make("project-created"),
      now,
    });
    assert.isTrue(Result.isSuccess(planned));
    if (!Result.isSuccess(planned)) return;
    let wrote = false;
    yield* sink
      .commitProjectCommand({
        commandId,
        projectId,
        commandType: "project.create",
        acceptedAt: now,
        event: planned.success,
        beforeCommit: Effect.sync(() => {
          wrote = true;
        }),
      })
      .pipe(Effect.flip);
    assert.isFalse(wrote);
  }).pipe(Effect.provide(layer)),
);

it.effect("fails bounded live catch-up when pruning advances after a page read", () =>
  Effect.gen(function* () {
    let prunedThrough = 0;
    let shouldAdvancePruneOnRead = false;
    const wrappedEventStoreLayer = Layer.effect(
      EventStore.EventStoreV2,
      Effect.gen(function* () {
        const base = yield* EventStore.EventStoreV2;
        return EventStore.EventStoreV2.of({
          ...base,
          read: (input) =>
            base.read(input).pipe(
              Stream.ensuring(
                Effect.sync(() => {
                  if (shouldAdvancePruneOnRead) prunedThrough = 2;
                }),
              ),
            ),
          prunedThroughSequence: Effect.sync(() => prunedThrough),
        });
      }),
    ).pipe(Layer.provide(EventStore.layer));
    const prunedLayer = EventSink.layer.pipe(
      Layer.provideMerge(
        Layer.merge(
          wrappedEventStoreLayer,
          ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
        ),
      ),
      Layer.provide(Sqlite.layerMemory),
    );

    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("pruned-catchup-thread");
      const providerInstanceId = ProviderInstanceId.make("codex");
      const thread: OrchestrationV2AppThread = {
        id: threadId,
        projectId: ProjectId.make("project-pruned"),
        title: "Initial",
        createdBy: "user",
        creationSource: "web",
        providerInstanceId,
        modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        deletedAt: null,
        settledOverride: null,
        settledAt: null,
        snoozedUntil: null,
        snoozedAt: null,
        lastVisitedAt: null,
      };
      yield* sink.write({
        events: [
          {
            id: EventId.make("prune-ev-1"),
            type: "thread.created",
            threadId,
            occurredAt: now,
            payload: thread,
          },
          {
            id: EventId.make("prune-ev-2"),
            type: "thread.metadata-updated",
            threadId,
            occurredAt: now,
            payload: { ...thread, title: "Updated 2" },
          },
          {
            id: EventId.make("prune-ev-3"),
            type: "thread.metadata-updated",
            threadId,
            occurredAt: now,
            payload: { ...thread, title: "Updated 3" },
          },
        ],
      });

      shouldAdvancePruneOnRead = true;
      const yielded: Array<unknown> = [];
      const error = yield* sink.stream({ threadId, afterSequence: 1, bounded: true }).pipe(
        Stream.tap((event) =>
          Effect.sync(() => {
            yielded.push(event);
          }),
        ),
        Stream.runDrain,
        Effect.flip,
      );
      assert.instanceOf(error, EventSink.EventSinkStreamError);
      assert.instanceOf(error.cause, EventStore.EventStoreReadEventsError);
      assert.deepEqual(yielded, []);
    }).pipe(Effect.provide(prunedLayer));
  }),
);
