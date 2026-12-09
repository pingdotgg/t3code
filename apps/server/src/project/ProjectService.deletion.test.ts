import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2AppThread,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import { OrchestrationEffectRequestV2 } from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ProjectionReplay from "../orchestration-v2/testkit/ProjectionReplay.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import { planThreadDeletion } from "../orchestration-v2/ThreadDeletion.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectSettingsOverrideSweep from "../provider/ProjectSettingsOverrideSweep.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ProjectEnrichmentService from "./ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "./ProjectFaviconResolver.ts";
import * as ProjectService from "./ProjectService.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";

const layerEventPersistence = EventSink.layer.pipe(
  Layer.provideMerge(
    Layer.merge(
      EventStore.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ),
  ),
);
const layerServices = Layer.mergeAll(
  LegacyV1ThreadImporter.layer.pipe(Layer.provideMerge(layerEventPersistence)),
  ProjectionReplay.layer.pipe(Layer.provide(layerEventPersistence)),
  ProjectStore.layer,
  IdAllocator.layer,
  ThreadCommandExecutor.layer,
  Layer.succeed(WorkspacePaths.WorkspacePaths, {
    normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
    resolveRelativePathWithinRoot: ({ workspaceRoot, relativePath }) =>
      Effect.succeed({ absolutePath: `${workspaceRoot}/${relativePath}`, relativePath }),
  }),
).pipe(
  Layer.provideMerge(
    ProjectEnrichmentService.layer.pipe(
      Layer.provide(
        Layer.merge(
          Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
            resolve: () => Effect.succeed(null),
          }),
          Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
            invalidate: () => Effect.void,
            resolvePath: () => Effect.succeed(null),
          }),
        ),
      ),
    ),
  ),
  Layer.provideMerge(ServerSettings.layerTest()),
);
const layerDatabase = SqlitePersistence.layerMemory.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "project-deletion-test-" })),
  Layer.provideMerge(NodeServices.layer),
);
const decodeEffectRequest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationEffectRequestV2),
);

const seedProject = Effect.fn("ProjectDeletionTest.seedProject")(function* (projectId: ProjectId) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO projection_projects (
      project_id, title, workspace_root, default_model_selection_json,
      scripts_json, created_at, updated_at, deleted_at
    ) VALUES (
      ${projectId}, 'Deletion test', ${`/work/${projectId}`}, NULL,
      '[]', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL
    )
  `;
});

function nativeThreadCreated(projectId: ProjectId, threadId: ThreadId) {
  const createdAt = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
  const providerInstanceId = ProviderInstanceId.make("codex");
  const payload: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId,
    title: threadId,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt,
    updatedAt: createdAt,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
  return {
    id: EventId.make(`created:${threadId}`),
    type: "thread.created" as const,
    threadId,
    providerInstanceId,
    occurredAt: createdAt,
    payload,
  };
}

it.effect("retries a partial project deletion without repeating child events or cleanup", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:partial-deletion");
    const threadIds = [ThreadId.make("thread:delete-a"), ThreadId.make("thread:delete-b")] as const;
    const commandId = CommandId.make("command:partial-project-delete");
    yield* seedProject(projectId);
    yield* TestClock.setTime(Date.parse("2026-09-04T12:00:00.000Z"));

    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      yield* eventSink.write({
        events: threadIds.map((threadId) => nativeThreadCreated(projectId, threadId)),
      });
      const attempts: ThreadId[] = [];
      const failingEventSink = EventSink.EventSinkV2.of({
        ...eventSink,
        commitCommand: Effect.fn("ProjectDeletionTest.failSecondChild")(function* (
          input: Parameters<EventSink.EventSinkV2Shape["commitCommand"]>[0],
        ) {
          attempts.push(input.threadId);
          if (attempts.length === 2) {
            return yield* new EventSink.EventSinkWriteError({
              commandId: input.commandId,
              eventCount: input.events.length,
              cause: new Error("Injected failure for the second child"),
            });
          }
          return yield* eventSink.commitCommand(input);
        }),
      });
      const service = yield* ProjectService.make.pipe(
        Effect.provideService(EventSink.EventSinkV2, failingEventSink),
      );
      const input = { commandId, projectId, force: true };
      const failure = yield* service.delete(input).pipe(Effect.flip);
      assert.instanceOf(failure, ProjectService.ProjectOperationError);
      if (failure._tag !== "ProjectOperationError") return assert.fail("Expected a child failure");
      assert.equal(failure.operation, "delete-thread");
      assert.lengthOf(attempts, 2);
      const firstThreadId = attempts[0] ?? assert.fail("The first child was not attempted");
      const failedThreadId = attempts[1] ?? assert.fail("The second child was not attempted");
      assert.notEqual(firstThreadId, failedThreadId);
      assert.isTrue(Option.isSome(yield* service.getById(projectId)));
      assert.isNotNull((yield* projections.getThreadProjection(firstThreadId)).thread.deletedAt);
      assert.isNull((yield* projections.getThreadProjection(failedThreadId)).thread.deletedAt);

      const readDeletions = sql<{
        readonly sequence: number;
        readonly stream_id: string;
        readonly command_id: string;
        readonly event_type: string;
      }>`
        SELECT sequence, stream_id, command_id, event_type
        FROM orchestration_events
        WHERE event_type IN ('thread.deleted', 'project.deleted')
          AND stream_id IN (${threadIds[0]}, ${threadIds[1]}, ${projectId})
        ORDER BY sequence ASC
      `;
      const readCleanup = sql<{
        readonly effect_id: string;
        readonly thread_id: string;
        readonly command_id: string;
        readonly effect_type: string;
      }>`
        SELECT effect_id, thread_id, command_id, effect_type
        FROM orchestration_v2_effect_outbox
        WHERE thread_id IN (${threadIds[0]}, ${threadIds[1]})
        ORDER BY effect_id ASC
      `;
      const partialEvents = yield* readDeletions;
      const partialCleanup = yield* readCleanup;
      assert.lengthOf(partialEvents, 1);
      assert.equal(partialEvents[0]?.stream_id, firstThreadId);
      assert.equal(partialEvents[0]?.event_type, "thread.deleted");
      assert.deepEqual(
        partialCleanup.map((effect) => [effect.thread_id, effect.effect_type]),
        [
          [firstThreadId, "preview.cleanup"],
          [firstThreadId, "scheduled-tasks.cleanup"],
          [firstThreadId, "terminal.cleanup"],
          [firstThreadId, "thread-content.purge"],
        ],
      );

      const deletedProject = yield* service.delete(input);
      assert.isNotNull(deletedProject.deletedAt);
      assert.isTrue(Option.isNone(yield* service.getById(projectId)));
      assert.deepEqual(attempts, [firstThreadId, failedThreadId, failedThreadId]);
      for (const threadId of threadIds) {
        assert.isNotNull((yield* projections.getThreadProjection(threadId)).thread.deletedAt);
      }
      const finalEvents = yield* readDeletions;
      assert.deepEqual(
        finalEvents.map((event) => [event.stream_id, event.event_type]),
        [
          [firstThreadId, "thread.deleted"],
          [failedThreadId, "thread.deleted"],
          [projectId, "project.deleted"],
        ],
      );
      assert.deepEqual(finalEvents[0], partialEvents[0]);
      assert.equal(finalEvents[2]?.command_id, commandId);
      const finalCleanup = yield* readCleanup;
      assert.lengthOf(finalCleanup, 8);
      assert.deepEqual(
        finalCleanup.filter((effect) => effect.thread_id === firstThreadId),
        partialCleanup,
      );
      for (const threadId of threadIds) {
        const expectedCommandId = `${commandId}:delete-thread:${threadId}`;
        assert.deepEqual(
          finalCleanup.filter((effect) => effect.thread_id === threadId),
          [
            {
              effect_id: `effect:${expectedCommandId}:preview.cleanup`,
              thread_id: threadId,
              command_id: expectedCommandId,
              effect_type: "preview.cleanup",
            },
            {
              effect_id: `effect:${expectedCommandId}:scheduled-tasks.cleanup`,
              thread_id: threadId,
              command_id: expectedCommandId,
              effect_type: "scheduled-tasks.cleanup",
            },
            {
              effect_id: `effect:${expectedCommandId}:terminal.cleanup`,
              thread_id: threadId,
              command_id: expectedCommandId,
              effect_type: "terminal.cleanup",
            },
            {
              effect_id: `effect:${expectedCommandId}:thread-content.purge`,
              thread_id: threadId,
              command_id: expectedCommandId,
              effect_type: "thread-content.purge",
            },
          ],
        );
      }
    }).pipe(Effect.provide(layerServices));
  }).pipe(Effect.provide(layerDatabase)),
);

it.effect(
  "hydrates a migrated transcript before deleting its project and cleaning attachments",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project:legacy-deletion");
      const threadId = ThreadId.make("thread:legacy-deletion");
      const commandId = CommandId.make("command:legacy-project-delete");
      yield* seedProject(projectId);
      yield* sql`
      INSERT INTO projection_threads (
        thread_id, project_id, title, model_selection_json,
        runtime_mode, interaction_mode, branch, worktree_path, latest_turn_id,
        created_at, updated_at, archived_at, deleted_at
      ) VALUES (
        ${threadId}, ${projectId}, 'Legacy thread', '{"instanceId":"codex","model":"gpt-5.4"}',
        'full-access', 'default', NULL, NULL, NULL,
        '2026-01-01T00:00:00.000Z', '2026-01-04T00:00:00.000Z', NULL, NULL
      )
    `;
      yield* sql`
      INSERT INTO projection_thread_messages (
        message_id, thread_id, turn_id, role, text, attachments_json,
        is_streaming, created_at, updated_at
      ) VALUES
        (
          'message:legacy-delete:1', ${threadId}, NULL, 'user', 'First question with screenshot',
          '[{"type":"image","id":"legacy_screenshot","name":"screenshot.png","mimeType":"image/png","sizeBytes":128}]',
          0, '2026-01-01T01:00:00.000Z', '2026-01-01T01:00:00.000Z'
        ),
        (
          'message:legacy-delete:2', ${threadId}, NULL, 'assistant', 'First answer', '[]',
          0, '2026-01-02T01:00:00.000Z', '2026-01-02T01:00:00.000Z'
        ),
        (
          'message:legacy-delete:3', ${threadId}, NULL, 'user', 'Follow-up question', '[]',
          0, '2026-01-03T01:00:00.000Z', '2026-01-03T01:00:00.000Z'
        ),
        (
          'message:legacy-delete:4', ${threadId}, NULL, 'assistant', 'Follow-up answer', '[]',
          0, '2026-01-04T01:00:00.000Z', '2026-01-04T01:00:00.000Z'
        )
    `;
      yield* TestClock.setTime(Date.parse("2026-09-04T12:00:00.000Z"));

      yield* Effect.gen(function* () {
        const importer = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
        const maintenance = yield* ProjectionReplay.ProjectionReplay;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const service = yield* ProjectService.make;
        assert.deepEqual(yield* importer.reconcileShells, {
          importedThreadCount: 1,
          importedMessageCount: 2,
        });
        assert.equal(yield* importer.pendingThreadCount, 1);
        assert.isTrue((yield* maintenance.rebuild).valid);
        const shellProjection = yield* projections.getThreadProjection(threadId);
        assert.deepEqual(
          shellProjection.messages.map((message) => message.id),
          ["message:legacy-delete:3", "message:legacy-delete:4"],
        );
        assert.deepEqual(
          shellProjection.messages.flatMap((message) => message.attachments),
          [],
        );

        const deletedProject = yield* service.delete({ commandId, projectId, force: true });
        assert.isNotNull(deletedProject.deletedAt);
        assert.isTrue(Option.isNone(yield* service.getById(projectId)));
        const projection = yield* projections.getThreadProjection(threadId);
        assert.isNotNull(projection.thread.deletedAt);
        assert.lengthOf(projection.messages, 4);
        assert.equal(yield* importer.pendingThreadCount, 0);
        const rows = yield* sql<{
          readonly v2_deleted_at: string | null;
          readonly project_deleted_at: string | null;
        }>`
        SELECT v2.deleted_at AS v2_deleted_at,
          project.deleted_at AS project_deleted_at
        FROM orchestration_v2_projection_threads AS v2
        JOIN projection_projects AS project ON project.project_id = v2.project_id
        WHERE v2.thread_id = ${threadId}
      `;
        assert.lengthOf(rows, 1);
        assert.isNotNull(rows[0]?.v2_deleted_at);
        assert.isNotNull(rows[0]?.project_deleted_at);
        const legacyEvents = yield* sql`
          SELECT sequence FROM orchestration_events
          WHERE application_event_version = 1 AND stream_id = ${threadId}
        `;
        assert.deepEqual(legacyEvents, []);

        const cleanup = yield* sql<{
          readonly command_id: string;
          readonly payload_json: string;
          readonly status: string;
        }>`
        SELECT command_id, payload_json, status
        FROM orchestration_v2_effect_outbox
        WHERE thread_id = ${threadId} AND effect_type = 'attachment.cleanup'
      `;
        assert.lengthOf(cleanup, 1);
        assert.equal(cleanup[0]?.command_id, `${commandId}:delete-thread:${threadId}`);
        assert.equal(cleanup[0]?.status, "pending");
        const request = yield* decodeEffectRequest(cleanup[0]?.payload_json);
        assert.deepEqual(request, {
          type: "attachment.cleanup",
          attachmentIds: ["legacy_screenshot"],
        });
      }).pipe(Effect.provide(layerServices));
    }).pipe(Effect.provide(layerDatabase)),
);

it.effect("deletes a project without force once its imported threads were deleted in V2", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:imported-emptied");
    const threadId = ThreadId.make("thread:imported-emptied");
    yield* seedProject(projectId);
    yield* sql`
      INSERT INTO projection_threads (
        thread_id, project_id, title, model_selection_json,
        runtime_mode, interaction_mode, branch, worktree_path, latest_turn_id,
        created_at, updated_at, archived_at, deleted_at
      ) VALUES (
        ${threadId}, ${projectId}, 'Imported thread', '{"instanceId":"codex","model":"gpt-5.4"}',
        'full-access', 'default', NULL, NULL, NULL,
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL, NULL
      )
    `;
    yield* TestClock.setTime(Date.parse("2026-09-04T12:00:00.000Z"));

    yield* Effect.gen(function* () {
      const importer = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const service = yield* ProjectService.make;
      yield* importer.reconcileShells;
      const early = yield* service
        .delete({ commandId: CommandId.make("command:emptied:early"), projectId })
        .pipe(Effect.flip);
      assert.equal(early._tag, "ProjectNotEmptyError");

      yield* importer.ensureTranscript(threadId);
      const command = {
        type: "thread.delete" as const,
        commandId: CommandId.make("command:emptied:thread-delete"),
        threadId,
      };
      const now = yield* DateTime.now;
      const plan = yield* planThreadDeletion({
        command,
        projection: yield* projections.getThreadRecords(threadId, [
          "runs",
          "attempts",
          "nodes",
          "runtimeRequests",
          "subagents",
          "providerSessions",
        ]),
        attachmentIds: [],
        now,
        idAllocator,
      });
      yield* eventSink.commitCommand({
        commandId: command.commandId,
        commandType: command.type,
        threadId,
        acceptedAt: now,
        events: plan.events,
        effects: plan.effects,
      });
      const legacy = yield* sql<{ readonly deleted_at: string | null }>`
        SELECT deleted_at FROM projection_threads WHERE thread_id = ${threadId}
      `;
      assert.deepEqual(legacy, [{ deleted_at: null }]);

      const deleted = yield* service.delete({
        commandId: CommandId.make("command:emptied:project-delete"),
        projectId,
      });
      assert.isNotNull(deleted.deletedAt);
      assert.isTrue(Option.isNone(yield* service.getById(projectId)));
    }).pipe(Effect.provide(layerServices));
  }).pipe(Effect.provide(layerDatabase)),
);

it.effect.each([
  { policy: "no", worktreeCleanup: undefined },
  { policy: "its off", worktreeCleanup: { mode: "off" } as const },
])(
  "clears a deleted project's settings overrides, keeping $policy worktree cleanup policy, so a machine-disabled instance cannot stay alive",
  ({ worktreeCleanup }) =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:overrides-cleanup");
      const instanceId = ProviderInstanceId.make("codex_work");
      yield* seedProject(projectId);

      yield* Effect.gen(function* () {
        const service = yield* ProjectService.make;
        const serverSettings = yield* ServerSettings.ServerSettingsService;
        yield* serverSettings.updateSettings({
          projectSettingsOverrides: {
            [projectId]: {
              providerInstances: { [instanceId]: { enabled: true } },
              defaultAutoPull: true,
              ...(worktreeCleanup === undefined ? {} : { worktreeCleanup }),
            },
          },
        });

        yield* service.delete({
          commandId: CommandId.make("command:overrides-cleanup:project-delete"),
          projectId,
        });

        const entry = (yield* serverSettings.getSettings).projectSettingsOverrides[projectId];
        if (worktreeCleanup === undefined) {
          assert.isUndefined(entry);
        } else {
          assert.deepStrictEqual(entry, { worktreeCleanup, providerInstances: {} });
        }

        const liveProjectId = ProjectId.make("project:still-live");
        const missingProjectId = ProjectId.make("project:missing");
        yield* seedProject(liveProjectId);
        // Older deletions or interrupted best-effort cleanup can leave the original overrides on restart.
        yield* serverSettings.updateSettings({
          projectSettingsOverrides: {
            [projectId]: {
              providerInstances: { [instanceId]: { enabled: true } },
              defaultAutoPull: true,
              ...(worktreeCleanup === undefined ? {} : { worktreeCleanup }),
            },
            [liveProjectId]: { defaultAutoPull: true },
            [missingProjectId]: { worktreeCleanup: { mode: "off" } },
          },
        });
        yield* ProjectSettingsOverrideSweep.sweep;
        assert.deepStrictEqual((yield* serverSettings.getSettings).projectSettingsOverrides, {
          [liveProjectId]: { defaultAutoPull: true },
          ...(worktreeCleanup === undefined
            ? {}
            : { [projectId]: { worktreeCleanup, providerInstances: {} } }),
        });
      }).pipe(Effect.provide(layerServices));
    }).pipe(Effect.provide(layerDatabase)),
);

it.effect(
  "force-deletes a project without reading finished runs' attempt/node history or resolved runtime requests",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project:bounded-force-delete");
      const threadId = ThreadId.make("thread:bounded-force-delete");
      const commandId = CommandId.make("command:bounded-force-delete");
      const providerInstanceId = ProviderInstanceId.make("codex");
      const driver = ProviderDriverKind.make("codex");
      const providerThreadId = ProviderThreadId.make("provider-thread:bounded-force-delete");
      const modelSelection = { instanceId: providerInstanceId, model: "gpt-5" };
      const oldStartedAt = DateTime.makeUnsafe("2026-01-01T00:01:00.000Z");
      const oldCompletedAt = DateTime.makeUnsafe("2026-01-01T00:02:00.000Z");
      const latestStartedAt = DateTime.makeUnsafe("2026-01-01T00:03:00.000Z");
      const latestCompletedAt = DateTime.makeUnsafe("2026-01-01T00:04:00.000Z");
      const oldRunId = RunId.make("run:bounded-force-delete:old");
      const oldRootNodeId = NodeId.make("node:bounded-force-delete:old");
      const oldSubagentId = NodeId.make("subagent:bounded-force-delete:old");
      const latestRunId = RunId.make("run:bounded-force-delete:latest");
      const latestRootNodeId = NodeId.make("node:bounded-force-delete:latest");
      const latestAttemptId = RunAttemptId.make("attempt:bounded-force-delete:latest");
      const pendingRequestId = RuntimeRequestId.make("request:bounded-force-delete:pending");

      yield* seedProject(projectId);
      yield* TestClock.setTime(Date.parse("2026-09-04T12:00:00.000Z"));

      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const service = yield* ProjectService.make;

        yield* eventSink.write({
          events: [
            nativeThreadCreated(projectId, threadId),
            {
              id: EventId.make("event:bounded-force-delete:old-run"),
              type: "run.created",
              threadId,
              runId: oldRunId,
              providerInstanceId,
              occurredAt: oldCompletedAt,
              payload: {
                id: oldRunId,
                threadId,
                ordinal: 1,
                providerInstanceId,
                modelSelection,
                providerThreadId,
                userMessageId: MessageId.make("message:bounded-force-delete:old"),
                rootNodeId: oldRootNodeId,
                activeAttemptId: RunAttemptId.make("attempt:bounded-force-delete:old"),
                status: "completed",
                queuePosition: null,
                requestedAt: oldStartedAt,
                startedAt: oldStartedAt,
                completedAt: oldCompletedAt,
                checkpointId: null,
                contextHandoffId: null,
                delegatedCompletion: {
                  disposition: "open",
                  nextGeneration: 2,
                  delivery: null,
                },
              },
            },
            {
              id: EventId.make("event:bounded-force-delete:old-subagent"),
              type: "subagent.updated",
              threadId,
              runId: oldRunId,
              nodeId: oldSubagentId,
              driver,
              providerInstanceId,
              occurredAt: oldCompletedAt,
              payload: {
                id: oldSubagentId,
                threadId,
                runId: oldRunId,
                parentNodeId: oldRootNodeId,
                origin: "app_owned",
                createdBy: "agent",
                driver,
                providerInstanceId,
                providerThreadId: null,
                childThreadId: null,
                nativeTaskRef: null,
                prompt: "Inspect older work",
                title: null,
                model: null,
                completionDelivery: { state: "claimed", observedByRunId: null },
                status: "completed",
                result: "done",
                startedAt: oldStartedAt,
                completedAt: oldCompletedAt,
                updatedAt: oldCompletedAt,
              },
            },
            {
              id: EventId.make("event:bounded-force-delete:latest-run"),
              type: "run.created",
              threadId,
              runId: latestRunId,
              providerInstanceId,
              occurredAt: latestCompletedAt,
              payload: {
                id: latestRunId,
                threadId,
                ordinal: 2,
                providerInstanceId,
                modelSelection,
                providerThreadId,
                userMessageId: MessageId.make("message:bounded-force-delete:latest"),
                rootNodeId: latestRootNodeId,
                activeAttemptId: latestAttemptId,
                status: "completed",
                queuePosition: null,
                requestedAt: latestStartedAt,
                startedAt: latestStartedAt,
                completedAt: latestCompletedAt,
                checkpointId: null,
                contextHandoffId: null,
              },
            },
            {
              id: EventId.make("event:bounded-force-delete:latest-attempt"),
              type: "run-attempt.created",
              threadId,
              runId: latestRunId,
              nodeId: latestRootNodeId,
              providerInstanceId,
              occurredAt: latestCompletedAt,
              payload: {
                id: latestAttemptId,
                runId: latestRunId,
                attemptOrdinal: 1,
                rootNodeId: latestRootNodeId,
                providerInstanceId,
                providerThreadId,
                providerTurnId: null,
                reason: "initial",
                status: "completed",
                startedAt: latestStartedAt,
                completedAt: latestCompletedAt,
              },
            },
            {
              id: EventId.make("event:bounded-force-delete:latest-node"),
              type: "node.updated",
              threadId,
              runId: latestRunId,
              nodeId: latestRootNodeId,
              providerInstanceId,
              occurredAt: latestCompletedAt,
              payload: {
                id: latestRootNodeId,
                threadId,
                runId: latestRunId,
                parentNodeId: null,
                rootNodeId: latestRootNodeId,
                kind: "root_turn",
                status: "completed",
                countsForRun: true,
                providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                runtimeRequestId: null,
                checkpointScopeId: null,
                startedAt: latestStartedAt,
                completedAt: latestCompletedAt,
              },
            },
            {
              id: EventId.make("event:bounded-force-delete:pending-request"),
              type: "runtime-request.updated",
              threadId,
              nodeId: oldRootNodeId,
              occurredAt: oldCompletedAt,
              payload: {
                id: pendingRequestId,
                nodeId: oldRootNodeId,
                providerTurnId: null,
                nativeRequestRef: null,
                kind: "user_input",
                status: "pending",
                responseCapability: { type: "message" },
                createdAt: oldCompletedAt,
                resolvedAt: null,
              },
            },
          ],
        });

        // Rows from an older finished run and a resolved request; reading them fails strict decode.
        yield* sql`
          INSERT INTO orchestration_v2_projection_run_attempts
            (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider,
              provider_thread_id, status, payload_json)
          VALUES
            ('obsolete-attempt', ${threadId}, ${oldRunId}, 1, ${oldRootNodeId}, 'codex',
              ${providerThreadId}, 'completed', '{"obsolete":true}')
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_nodes
            (node_id, thread_id, run_id, root_node_id, kind, status, payload_json)
          VALUES
            ('obsolete-tool-call', ${threadId}, ${oldRunId}, ${oldRootNodeId}, 'tool_call',
              'completed', '{"obsolete":true}')
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_runtime_requests
            (runtime_request_id, thread_id, node_id, kind, status, created_at, resolved_at,
              payload_json)
          VALUES
            ('obsolete-resolved-request', ${threadId}, ${oldRootNodeId}, 'user_input', 'resolved',
              '2026-01-01T00:01:00.000Z', '2026-01-01T00:02:00.000Z', '{"obsolete":true}')
        `;

        const deletedProject = yield* service.delete({ commandId, projectId, force: true });
        assert.isNotNull(deletedProject.deletedAt);
        assert.isTrue(Option.isNone(yield* service.getById(projectId)));
        assert.isNotNull((yield* projections.getThread(threadId)).deletedAt);

        const after = yield* projections.getThreadRecords(
          threadId,
          ["runs", "subagents", "runtimeRequests"],
          { runtimeRequestStatuses: ["pending", "cancelled"] },
        );
        assert.lengthOf(after.runtimeRequests, 1);
        const cancelledRequest = after.runtimeRequests[0]!;
        assert.equal(cancelledRequest.id, pendingRequestId);
        assert.equal(cancelledRequest.nodeId, oldRootNodeId);
        assert.equal(cancelledRequest.status, "cancelled");
        assert.deepEqual(cancelledRequest.responseCapability, {
          type: "not_resumable",
          reason: "The thread was deleted.",
        });
        assert.isNotNull(cancelledRequest.resolvedAt);

        const disposedRun = after.runs.find((run) => run.id === oldRunId);
        assert.isDefined(disposedRun);
        assert.deepEqual(disposedRun!.delegatedCompletion, {
          disposition: "disposed",
          nextGeneration: 2,
          delivery: null,
        });
        const latestRun = after.runs.find((run) => run.id === latestRunId);
        assert.isDefined(latestRun);
        assert.equal(latestRun!.status, "completed");

        assert.lengthOf(after.subagents, 1);
        assert.equal(after.subagents[0]!.id, oldSubagentId);
        assert.deepEqual(after.subagents[0]!.completionDelivery, {
          state: "disposed",
          observedByRunId: null,
        });

        const deletionEvents = yield* sql<{
          readonly stream_id: string;
          readonly event_type: string;
        }>`
          SELECT stream_id, event_type
          FROM orchestration_events
          WHERE event_type IN ('thread.deleted', 'project.deleted')
            AND stream_id IN (${threadId}, ${projectId})
          ORDER BY sequence ASC
        `;
        assert.deepEqual(deletionEvents, [
          { stream_id: threadId, event_type: "thread.deleted" },
          { stream_id: projectId, event_type: "project.deleted" },
        ]);
      }).pipe(Effect.provide(layerServices));
    }).pipe(Effect.provide(layerDatabase)),
);
