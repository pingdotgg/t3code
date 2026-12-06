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
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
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
    assert.deepEqual(shell?.lineage, {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: rootId,
    });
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
