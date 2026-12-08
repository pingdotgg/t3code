import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  OrchestrationV2Command,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const decodeCommand = Schema.decodeEffect(OrchestrationV2Command);
const decodeUnknownCommand = Schema.decodeUnknownEffect(OrchestrationV2Command);
const projectId = ProjectId.make("project:spawned-lineage");
const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed to create a thread"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const layerTest = ProviderReplayHarness.layerWithRegistry(
  { name: "spawned-lineage" },
  ProviderAdapterRegistry.layerFromAdapters([adapter]),
  { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
);

const create = (threadId: ThreadId, project = projectId) =>
  ({
    type: "thread.create",
    commandId: CommandId.make(`create:${threadId}`),
    threadId,
    projectId: project,
    title: "New thread",
    modelSelection: { instanceId, model: "gpt-5.1-codex" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "system",
    creationSource: "server",
  }) as const;

const rootId = ThreadId.make("thread:planner");
const childId = ThreadId.make("thread:driver");
const nestedId = ThreadId.make("thread:supervisor");

it.effect("creates a spawned child from a system server command", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch(create(rootId));
    const command = yield* decodeCommand({
      ...create(childId),
      parentThreadId: rootId,
    });
    yield* orchestrator.dispatch(command);

    const shell = yield* orchestrator.getThreadShell(childId);
    assert.deepEqual(shell?.lineage, {
      parentThreadId: rootId,
      relationshipToParent: null,
      rootThreadId: rootId,
    });
  }).pipe(Effect.provide(layerTest)),
);

it.effect("inherits the parent's root and keeps the child marked as a workflow step", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch(create(rootId));
    yield* orchestrator.dispatch({ ...create(childId), parentThreadId: rootId });
    yield* orchestrator.dispatch({
      ...create(nestedId),
      parentThreadId: childId,
      workflowRun: {
        environmentId: EnvironmentId.make("environment:local"),
        runId: "run:review",
        workflow: "review",
        step: "agent",
      },
    });

    const shell = yield* orchestrator.getThreadShell(nestedId);
    assert.deepEqual(shell?.lineage, {
      parentThreadId: childId,
      relationshipToParent: null,
      rootThreadId: rootId,
      workflowStep: true,
    });
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { createdBy: "user", creationSource: "server" },
  { createdBy: "system", creationSource: "web" },
  { createdBy: "agent", creationSource: "server" },
  { createdBy: "user", creationSource: "web" },
] as const)("ignores the parent for $createdBy from $creationSource", (provenance) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch(create(rootId));
    yield* orchestrator.dispatch({ ...create(childId), ...provenance, parentThreadId: rootId });

    const shell = yield* orchestrator.getThreadShell(childId);
    assert.deepEqual(shell?.lineage, {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: childId,
    });
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["missing", "deleted", "other project", "self"] as const)(
  "rejects a spawned child with a %s parent without creating it",
  (parent) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parentThreadId = parent === "self" ? childId : rootId;
      if (parent === "deleted") {
        yield* orchestrator.dispatch(create(rootId));
        yield* orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("delete:planner"),
          threadId: rootId,
        });
      }
      if (parent === "other project") {
        yield* orchestrator.dispatch(create(rootId, ProjectId.make("project:other")));
      }
      const error = yield* orchestrator
        .dispatch({ ...create(childId), parentThreadId })
        .pipe(Effect.flip);
      if (error._tag !== "OrchestratorProjectionError") {
        assert.fail(`expected OrchestratorProjectionError, got ${error._tag}`);
      }
      assert.equal(error.threadId, parentThreadId);
      assert.deepEqual(
        error.cause,
        new ProjectionStore.ProjectionStoreThreadNotFoundError({ threadId: parentThreadId }),
      );
      assert.isNull(yield* orchestrator.getThreadShell(childId));
      assert.equal(yield* orchestrator.getThreadEventSequence(childId), 0);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("ignores an unavailable parent on a client command", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      ...create(childId),
      createdBy: "user",
      creationSource: "web",
      parentThreadId: rootId,
    });
    const shell = yield* orchestrator.getThreadShell(childId);
    assert.deepEqual(shell?.lineage, {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: childId,
    });
  }).pipe(Effect.provide(layerTest)),
);

it.effect("creates both children when they concurrently name the same archived parent", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch(create(rootId));
    yield* orchestrator.dispatch({
      type: "thread.archive",
      commandId: CommandId.make("archive:planner"),
      threadId: rootId,
    });
    yield* Effect.all(
      [
        orchestrator.dispatch({ ...create(childId), parentThreadId: rootId }),
        orchestrator.dispatch({ ...create(nestedId), parentThreadId: rootId }),
      ],
      { concurrency: "unbounded" },
    );

    for (const id of [childId, nestedId]) {
      const shell = yield* orchestrator.getThreadShell(id);
      assert.equal(shell?.id, id);
      assert.deepEqual(shell?.lineage, {
        parentThreadId: rootId,
        relationshipToParent: null,
        rootThreadId: rootId,
      });
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("uses the thread as its own root when no parent is provided", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const command = yield* decodeCommand(create(rootId));
    yield* orchestrator.dispatch(command);

    const shell = yield* orchestrator.getThreadShell(rootId);
    assert.notProperty((yield* orchestrator.getThreadRecords(rootId, [])).thread, "handedOffFrom");
    assert.notProperty(shell, "handedOffFrom");
    assert.deepEqual(shell?.lineage, {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: rootId,
    });
  }).pipe(Effect.provide(layerTest)),
);

const handedOffFrom = {
  environmentId: EnvironmentId.make("environment:source"),
  threadId: rootId,
  title: "Plan the work",
  file: "/tmp/handoffs/plan.md",
};
const handedOffTo = {
  environmentId: EnvironmentId.make("environment:target"),
  threadId: childId,
  title: "Continue the work",
};
const recordHandoff = (commandId: string) => ({
  type: "thread.handed-off.record" as const,
  commandId: CommandId.make(commandId),
  threadId: rootId,
  handedOffTo,
});

it.effect("stores a handoff in both directions without making the fresh thread a child", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch(create(rootId));
    const command = yield* decodeCommand({ ...create(childId), handedOffFrom });
    yield* orchestrator.dispatch(command);

    const { thread } = yield* orchestrator.getThreadRecords(childId, []);
    const shell = yield* orchestrator.getThreadShell(childId);
    assert.deepEqual(thread.handedOffFrom, handedOffFrom);
    assert.deepEqual(shell?.handedOffFrom, handedOffFrom);
    assert.deepEqual(shell?.lineage, {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: childId,
    });

    const record = recordHandoff("record:first");
    const first = yield* orchestrator.dispatch(record);
    assert.deepEqual(
      first.storedEvents.map(({ event }) => event.type),
      ["thread.metadata-updated"],
    );
    assert.deepEqual(
      (yield* orchestrator.getThreadRecords(rootId, [])).thread.handedOffTo,
      handedOffTo,
    );
    assert.deepEqual((yield* orchestrator.getThreadShell(rootId))?.handedOffTo, handedOffTo);
    assert.notProperty((yield* orchestrator.getThreadRecords(childId, [])).thread, "handedOffTo");

    const replay = yield* orchestrator.dispatch(record);
    assert.isTrue(replay.replayed);
    assert.equal(yield* orchestrator.getThreadEventSequence(rootId), first.sequence);
    const repeated = yield* orchestrator.dispatch(recordHandoff("record:same-link"));
    assert.deepEqual(repeated.storedEvents, []);
    assert.equal(yield* orchestrator.getThreadEventSequence(rootId), first.sequence);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("stores a linked server's handoff with the original title and an empty file value", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const link = { ...handedOffFrom, file: "" };
    yield* orchestrator.dispatch({
      ...create(childId),
      linkOrigin: { sessionId: "mcp-session:source", label: "Source environment" },
      handedOffFrom: link,
    });
    assert.deepEqual(
      (yield* orchestrator.getThreadRecords(childId, [])).thread.handedOffFrom,
      link,
    );
    assert.deepEqual((yield* orchestrator.getThreadShell(childId))?.handedOffFrom, link);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { name: "null link", value: null, field: '["handedOffFrom"]' },
  { name: "missing file", value: handedOffTo, field: '["file"]' },
  { name: "non-string file", value: { ...handedOffFrom, file: 0 }, field: '["file"]' },
  {
    name: "empty environment id",
    value: { ...handedOffFrom, environmentId: "" },
    field: '["environmentId"]',
  },
  { name: "blank thread id", value: { ...handedOffFrom, threadId: " " }, field: '["threadId"]' },
  { name: "non-string title", value: { ...handedOffFrom, title: false }, field: '["title"]' },
])("rejects a malformed creation handoff ($name)", ({ value, field }) =>
  Effect.gen(function* () {
    const error = yield* decodeUnknownCommand({
      ...create(childId),
      handedOffFrom: value,
    }).pipe(Effect.flip);
    assert.include(error.message, '["handedOffFrom"]');
    assert.include(error.message, field);
  }),
);

it.effect.each([
  {
    changed: "environment id",
    next: { ...handedOffTo, environmentId: EnvironmentId.make("environment:other") },
  },
  { changed: "thread id", next: { ...handedOffTo, threadId: nestedId } },
  {
    changed: "environment and thread ids",
    next: {
      ...handedOffTo,
      environmentId: EnvironmentId.make("environment:other"),
      threadId: nestedId,
    },
  },
] as const)("replaces the handoff destination for a different $changed", ({ next }) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch(create(rootId));
    const initial = recordHandoff("record:first");
    yield* orchestrator.dispatch(initial);
    yield* orchestrator.dispatch({
      type: "thread.archive",
      commandId: CommandId.make("archive:source"),
      threadId: rootId,
    });
    const archived = (yield* orchestrator.getThreadRecords(rootId, [])).thread.archivedAt;
    yield* TestClock.adjust("1 second");
    const now = yield* DateTime.now;
    const updated = yield* orchestrator.dispatch({
      ...recordHandoff("record:replacement"),
      handedOffTo: next,
    });

    assert.deepEqual(
      updated.storedEvents.map(({ event }) => event.type),
      ["thread.metadata-updated"],
    );
    const event = updated.storedEvents[0]?.event;
    if (event?.type !== "thread.metadata-updated") assert.fail(`unexpected event ${event?.type}`);
    assert.equal(event.threadId, rootId);
    assert.deepEqual(event.payload.handedOffTo, next);
    assert.deepEqual(event.payload.updatedAt, now);
    assert.deepEqual((yield* orchestrator.getThreadRecords(rootId, [])).thread.handedOffTo, next);
    yield* orchestrator.dispatch(initial);
    assert.equal(yield* orchestrator.getThreadEventSequence(rootId), updated.sequence);
    const shell = yield* orchestrator.getThreadShell(rootId);
    assert.deepEqual(shell?.handedOffTo, next);
    assert.deepEqual(shell?.archivedAt, archived);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("ignores destination title changes when the environment and thread match", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch(create(rootId));
    const first = yield* orchestrator.dispatch(recordHandoff("record:first"));
    const renamed = yield* orchestrator.dispatch({
      ...recordHandoff("record:renamed"),
      handedOffTo: { ...handedOffTo, title: "Renamed destination" },
    });

    assert.deepEqual(renamed.storedEvents, []);
    assert.equal(yield* orchestrator.getThreadEventSequence(rootId), first.sequence);
    assert.deepEqual((yield* orchestrator.getThreadShell(rootId))?.handedOffTo, handedOffTo);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("records one event when identical handoff destinations are dispatched concurrently", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch(create(rootId));
    const results = yield* Effect.all(
      [
        orchestrator.dispatch(recordHandoff("record:concurrent-a")),
        orchestrator.dispatch(recordHandoff("record:concurrent-b")),
      ],
      { concurrency: "unbounded" },
    );

    assert.deepEqual(
      results.flatMap(({ storedEvents }) => storedEvents.map(({ event }) => event.type)),
      ["thread.metadata-updated"],
    );
    assert.deepEqual((yield* orchestrator.getThreadShell(rootId))?.handedOffTo, handedOffTo);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["missing", "deleted"] as const)(
  "rejects a handoff record on a %s thread",
  (state) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      if (state === "deleted") {
        yield* orchestrator.dispatch(create(rootId));
        yield* orchestrator.dispatch(recordHandoff("record:before-delete"));
        yield* orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("delete:source"),
          threadId: rootId,
        });
      }
      const before = yield* orchestrator.getThreadEventSequence(rootId);
      const error = yield* orchestrator
        .dispatch(recordHandoff("record:unavailable"))
        .pipe(Effect.flip);

      if (state === "deleted") {
        assert.equal(error._tag, "OrchestratorDispatchError");
        assert.propertyVal(error, "cause", `Thread ${rootId} is deleted.`);
      } else {
        assert.equal(error._tag, "OrchestratorProjectionError");
        assert.deepPropertyVal(
          error,
          "cause",
          new ProjectionStore.ProjectionStoreThreadNotFoundError({ threadId: rootId }),
        );
      }
      assert.equal(yield* orchestrator.getThreadEventSequence(rootId), before);
      assert.isNull(yield* orchestrator.getThreadShell(rootId));
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { name: "empty", value: "" },
  { name: "blank", value: " " },
  { name: "null", value: null },
  { name: "undefined", value: undefined },
  { name: "numeric", value: 0 },
])("rejects an invalid parent id at command decoding ($name)", ({ value }) =>
  Effect.gen(function* () {
    const error = yield* decodeUnknownCommand({
      ...create(childId),
      parentThreadId: value,
    }).pipe(Effect.flip);
    assert.include(error.message, '["parentThreadId"]');
  }),
);
