import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  CommandId,
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  EventId,
  IssueTrackerKind,
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  RequirementIssueError,
  ServerSettingsError,
  type ServerProvider,
  type OrchestrationV2Run,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ServerCommand,
  type WorkItemListResult,
  WorkItem,
  WorkItemExecutionId,
  WorkItemId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { McpSchema, McpServer } from "effect/ai";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import * as WorkItems from "./WorkItemService.ts";
import * as DeliveryAutomation from "./DeliveryAutomationService.ts";
import * as Issues from "../sourceControl/IssueService.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import {
  ThreadIssueService,
  type LinkThreadIssueInput,
  type UnlinkThreadIssueInput,
} from "../orchestration-v2/ThreadIssueService.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { threadShellFromProjection } from "../orchestration-v2/ProjectionStore.ts";
import { workspaceThreadFixture } from "../../testkit/workspaceFixtures.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Providers from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";

const projectId = ProjectId.make("project:tasks");
const now = "2026-11-09T01:00:00.000Z";
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "test" };
const participant = {
  assignment: "Implement the feature",
  modelSelection,
  runtimeMode: "full-access",
  interactionMode: "default",
  workspaceStrategy: { type: "root" },
} as const;
const command = (suffix: string) => CommandId.make(`task-test:${suffix}`);
const proposalProvider: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  displayName: "Codex",
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: now,
  models: [{ slug: "test", name: "test", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
  supportedRuntimeModes: ["auto", "full-access", "approval-required"],
  supportsReadOnly: true,
};

function projection(threadId: ThreadId): OrchestrationV2ThreadProjection {
  const at = DateTime.makeUnsafe(now);
  const thread = {
    ...workspaceThreadFixture(),
    id: threadId,
    projectId,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
  };
  const run: OrchestrationV2Run = {
    id: RunId.make(`run:${threadId}`),
    threadId,
    ordinal: 1,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make(`message:${threadId}`),
    rootNodeId: null,
    activeAttemptId: null,
    status: "running",
    requestedAt: at,
    startedAt: at,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };
  return {
    thread,
    runs: [run],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    plans: [],
    turnItems: [],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [],
    updatedAt: at,
  };
}

function setup(
  events?: Queue.Queue<OrchestrationV2DomainEvent>,
  eventStream?: Stream.Stream<OrchestrationV2DomainEvent>,
  settingsLayer = ServerSettings.layerTest(),
  providers: ReadonlyArray<ServerProvider> = [],
) {
  const projections = new Map<ThreadId, OrchestrationV2ThreadProjection>();
  const references: LinkThreadIssueInput[] = [];
  const unreferences: UnlinkThreadIssueInput[] = [];
  const recordBarriers = new Map<ThreadId, Effect.Effect<void>>();
  const threadRecordReads: ThreadId[] = [];
  const launched: Array<Parameters<ThreadLaunch.ThreadLaunchService["Service"]["launch"]>[0]> = [];
  const stopped: ThreadId[] = [];
  const dispatched = new Map<CommandId, OrchestrationV2ServerCommand>();
  const failures = {
    shell: false,
    records: false,
    launch: false,
    dispatchReply: false,
    unsupported: false,
  };
  const draftRequests: Array<{ readonly projectId: ProjectId; readonly context: string }> = [];
  const dependencies = Layer.mergeAll(
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed(providers),
    }),
    Layer.mock(Providers.ProviderInstanceRegistry)({
      getInstance: () =>
        Effect.succeed({
          orchestrationAdapter: {
            getCapabilities: () =>
              Effect.succeed({ runtimePolicy: { supportsReadOnly: !failures.unsupported } }),
          },
        } as unknown as ProviderInstance),
    }),
    Layer.mock(TextGeneration.TextGeneration)({
      generateWorkItemDraft: (input) => {
        draftRequests.push({ projectId: input.projectId, context: input.context });
        return Effect.succeed({
          title: "Draft",
          description: "Goal",
          constraints: [],
          acceptanceCriteria: ["Observable result"],
        });
      },
    }),
    settingsLayer,
    Layer.mock(ThreadLaunch.ThreadLaunchService)({
      launch: (input) =>
        Effect.gen(function* () {
          const result = yield* Effect.sync(() => {
            const threadId = input.threadId ?? ThreadId.make("missing");
            launched.push(input);
            const current = projections.get(threadId) ?? projection(threadId);
            projections.set(threadId, current);
            return {
              threadId,
              projection: current,
              resumed: launched.some(
                (prior) => prior !== input && prior.commandId === input.commandId,
              ),
            };
          });
          if (failures.launch)
            return yield* new ThreadLaunch.ThreadLaunchError({
              operation: "dispatch-message",
              commandId: input.commandId,
              projectId: input.projectId,
              threadId: result.threadId,
              cause: new Error("Lost launch response"),
            });
          return result;
        }),
    }),
    Layer.mock(ThreadIssueService)({
      link: (input) =>
        Effect.sync(() => {
          references.push(input);
          return { alreadyLinked: false };
        }),
      unlink: (input) =>
        Effect.sync(() => {
          unreferences.push(input);
          return { wasLinked: true };
        }),
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      streamDomainEvents:
        eventStream ?? (events === undefined ? Stream.never : Stream.fromQueue(events)),
      getThreadShell: (id) =>
        failures.shell
          ? Effect.fail(new Orchestrator.OrchestratorProjectionError({ threadId: id }))
          : Effect.succeed(
              projections.has(id)
                ? threadShellFromProjection(projections.get(id) ?? projection(id))
                : null,
            ),
      getThreadRecords: (id) =>
        failures.records
          ? Effect.fail(new Orchestrator.OrchestratorProjectionError({ threadId: id }))
          : Effect.sync(() => {
              threadRecordReads.push(id);
            }).pipe(
              Effect.andThen(Effect.succeed(projections.get(id) ?? projection(id))),
              Effect.tap(() => recordBarriers.get(id) ?? Effect.void),
            ),
      interruptThread: (input) =>
        Effect.sync(() => {
          stopped.push(input.threadId);
          const current = projections.get(input.threadId);
          if (current)
            projections.set(input.threadId, {
              ...current,
              runs: current.runs.map((run) => ({
                ...run,
                status: "interrupted",
                completedAt: DateTime.makeUnsafe(now),
              })),
            });
          return { type: "no_active_run" };
        }),
      dispatch: (input) =>
        Effect.gen(function* () {
          if (dispatched.has(input.commandId)) return { sequence: 1, storedEvents: [] };
          dispatched.set(input.commandId, input);
          if (input.type === "thread.fork") {
            const source = projections.get(input.sourceThreadId)!;
            projections.set(input.targetThreadId, {
              ...projection(input.targetThreadId),
              thread: {
                ...source.thread,
                id: input.targetThreadId,
                lineage: {
                  ...source.thread.lineage,
                  parentThreadId: input.sourceThreadId,
                  relationshipToParent: "fork",
                  sideChat: input.sideChat,
                },
              },
              runs: [],
            });
          }
          if (input.type === "message.dispatch") {
            const current = projections.get(input.threadId)!;
            projections.set(input.threadId, {
              ...current,
              runs: projection(input.threadId).runs.map((run) => ({
                ...run,
                userMessageId: input.messageId,
              })),
            });
            if (failures.dispatchReply)
              return yield* new Orchestrator.OrchestratorProjectionError({
                threadId: input.threadId,
              });
          }
          if (input.type === "thread.stop") {
            const current = projections.get(input.threadId);
            if (
              input.expectedRunIds !== undefined &&
              current?.runs.some((run) => !input.expectedRunIds?.includes(run.id))
            )
              return yield* new Orchestrator.OrchestratorDispatchError({
                commandId: input.commandId,
                commandType: input.type,
                cause: "The thread has work outside this stop request's execution scope.",
              });
            stopped.push(input.threadId);
            if (current)
              projections.set(input.threadId, {
                ...current,
                runs: current.runs.map((run) => ({
                  ...run,
                  status: "interrupted",
                  completedAt: DateTime.makeUnsafe(now),
                })),
              });
          }
          return { sequence: 1, storedEvents: [] };
        }),
      listAppOwnedChildThreadIds: () => Effect.succeed([]),
      stopDelegatedTasks: () => Effect.void,
    }),
    Layer.mock(ProjectStore.ProjectStoreV2)({
      get: (id) =>
        Effect.succeedSome({
          projectId: id,
          title: "Project",
          hasCustomTitle: false,
          workspaceRoot: "/repo",
          trackedFolders: [],
          defaultModelSelection: modelSelection,
          defaultThreadEnvMode: null,
          autoPull: false,
          faviconPath: null,
          projectIcon: null,
          scripts: [],
          pinnedAt: null,
          archivedAt: null,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        }),
    }),
  );
  const layer = WorkItems.layer.pipe(
    Layer.provideMerge(dependencies),
    Layer.provide(NodeCrypto.layer),
    Layer.provideMerge(Sqlite.layerMemory),
  );
  return {
    layer,
    dependencies,
    projections,
    references,
    unreferences,
    recordBarriers,
    threadRecordReads,
    launched,
    stopped,
    failures,
    events,
    dispatched,
    draftRequests,
  };
}

const create = (service: WorkItems.WorkItemService["Service"], suffix = "create") =>
  service.mutate({
    type: "create",
    commandId: command(suffix),
    projectId,
    title: "Implement board",
    description: "Keep the original behavior",
    constraints: ["Keep data local"],
    acceptanceCriteria: ["Two agents can run independently"],
    priority: "P1",
    sources: [],
  });

it.effect("generates an editable draft without persisting or dispatching a task", () => {
  const { layer, launched } = setup();
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const draft = yield* service.generateDraft({ projectId, context: "Goal" });
    assert.equal(draft.title, "Draft");
    assert.deepEqual((yield* service.list({ projectId })).items, []);
    assert.deepEqual(launched, []);
  }).pipe(Effect.provide(layer), Effect.scoped);
});

it.effect(
  "preserves local history and invalidates delivery confirmation when scope changes",
  () => {
    const test = setup();
    return Effect.gen(function* () {
      const service = yield* WorkItems.WorkItemService;
      const { item } = yield* create(service);
      assert.equal(item.delivery, undefined);
      const linked = yield* service.mutate({
        type: "link_issue",
        commandId: command("link"),
        id: item.id,
        expectedVersion: item.version,
        issue: {
          provider: "github",
          repository: "acme/app",
          id: "1",
          url: "https://github.com/acme/app/issues/1",
        },
      });
      const confirmed = yield* service.mutate({
        type: "confirm_scope",
        commandId: command("confirm"),
        id: item.id,
        expectedVersion: linked.item.version,
        scopeRevision: 1,
      });
      const synced = yield* service.recordDelivery(item.id, confirmed.item.version, {
        ...confirmed.item.delivery!,
        syncedRevision: 1,
      });
      const changed = yield* service.mutate({
        type: "delivery_scope",
        commandId: command("scope"),
        id: item.id,
        expectedVersion: synced.version,
        requiredPullRequests: ["https://github.com/acme/app/pull/2"],
        changedServices: [],
      });
      assert.equal(changed.item.delivery?.scope.revision, 2);
      assert.equal(changed.item.delivery?.scope.confirmedRevision, null);
      assert.ok(changed.item.delivery?.evidence.anomaly);
      assert.deepEqual(changed.item.constraints, item.constraints);
      assert.deepEqual((yield* service.get(item.id)).delivery, changed.item.delivery);
      const stale = yield* Effect.result(
        service.mutate({
          type: "confirm_scope",
          commandId: command("stale"),
          id: item.id,
          expectedVersion: changed.item.version,
          scopeRevision: 1,
        }),
      );
      assert.equal(stale._tag, "Failure");
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect("leaves reference URLs unassociated until the agent identifies a delivery goal", () =>
  Effect.gen(function* () {
    const consumed = yield* Deferred.make<void>();
    const threadId = ThreadId.make("reference-source");
    const event: OrchestrationV2DomainEvent = {
      id: EventId.make("reference-message"),
      type: "message.updated",
      threadId,
      occurredAt: DateTime.makeUnsafe(now),
      payload: {
        id: MessageId.make("reference-message"),
        threadId,
        runId: null,
        nodeId: null,
        createdBy: "user",
        creationSource: "web",
        role: "user",
        text: "Only explain this background issue; do not implement it: https://github.com/acme/app/issues/42",
        attachments: [],
        streaming: false,
        createdAt: DateTime.makeUnsafe(now),
        updatedAt: DateTime.makeUnsafe(now),
      },
    };
    const test = setup(
      undefined,
      Stream.make(event).pipe(Stream.ensuring(Deferred.succeed(consumed, undefined))),
    );
    test.projections.set(threadId, projection(threadId));
    yield* Effect.gen(function* () {
      const service = yield* WorkItems.WorkItemService;
      yield* Deferred.await(consumed);
      assert.deepEqual((yield* service.list({ threadId })).items, []);
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  }),
);

it.effect("deduplicates issue conversations and preserves explicit unlinking across replay", () => {
  const test = setup();
  const threadId = ThreadId.make("issue-source");
  test.projections.set(threadId, projection(threadId));
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const input = {
      projectId,
      threadId,
      title: "Deliver reconnect fix",
      automatic: true,
      issue: {
        provider: "github",
        repository: "acme/app",
        id: "1",
        url: "https://github.com/acme/app/issues/1",
      },
    } as const;
    const first = yield* service.associateIssue(input);
    assert.deepEqual(test.references.at(-1), {
      threadId,
      ref: {
        projectId,
        tracker: IssueTrackerKind.make("github"),
        host: "github.com",
        scope: "acme/app",
        key: "1",
      },
      url: input.issue.url,
      displayKey: "#1",
      title: input.title,
      source: "agent",
    });
    const repeated = yield* service.associateIssue(input);
    assert.equal(first.id, repeated.id);
    assert.equal(repeated.sources.length, 1);
    assert.equal((yield* service.list({ threadId })).items[0]?.id, first.id);
    assert.equal((yield* service.list({ issueUrl: input.issue.url })).item?.id, first.id);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`WITH RECURSIVE newer(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM newer WHERE n < 101)
      INSERT INTO work_items (id, project_id, updated_at, active_count, item_json)
      SELECT 'newer-' || n, project_id, '2026-11-10T01:00:00.000Z', 0,
        json_remove(json_set(item_json, '$.id', 'newer-' || n), '$.delivery')
      FROM work_items, newer WHERE id = ${first.id}`;
    assert.equal(
      (yield* service.list({ limit: 100 })).items.some((item) => item.id === first.id),
      false,
    );
    const tracked = yield* service.list({ issueUrls: [input.issue.url], limit: 100 });
    assert.deepEqual(
      tracked.items.map((item) => item.id),
      [first.id],
    );
    assert.equal(tracked.nextCursor, null);
    assert.equal(tracked.item, undefined);
    assert.deepEqual(tracked.candidates, []);
    yield* sql`DELETE FROM work_items WHERE id LIKE 'newer-%'`;
    const unlinked = yield* service.mutate({
      type: "unlink_issue_thread",
      commandId: command("unlink"),
      id: first.id,
      expectedVersion: first.version,
      threadId,
    });
    assert.equal(unlinked.item.sources.length, 0);
    const priorReferences = test.references.length;
    assert.equal((yield* service.associateIssue(input)).sources.length, 0);
    assert.equal(test.references.length, priorReferences);
    assert.equal((yield* service.list({ threadId })).items.length, 0);
    assert.equal((yield* service.associateIssue({ ...input, automatic: false })).sources.length, 1);
    assert.equal(test.references.at(-1)?.source, "manual");
    const otherThreadId = ThreadId.make("other-project-source");
    const otherProjectId = ProjectId.make("other-project");
    const other = projection(otherThreadId);
    test.projections.set(otherThreadId, {
      ...other,
      thread: { ...other.thread, projectId: otherProjectId },
    });
    const shared = yield* service.associateIssue({
      ...input,
      projectId: otherProjectId,
      threadId: otherThreadId,
    });
    assert.equal(shared.id, first.id);
    assert.equal(shared.sources.length, 2);
    assert.equal((yield* service.list({ projectId: otherProjectId })).items[0]?.id, first.id);
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect("syncs thread issue links and projects when linking and unlinking a task issue", () => {
  const test = setup();
  const threadId = ThreadId.make("issue-sync-thread");
  test.projections.set(threadId, projection(threadId));
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const sql = yield* SqlClient.SqlClient;
    const created = yield* service.mutate({
      type: "create",
      commandId: command("issue-sync-create"),
      projectId,
      title: "Issue sync",
      description: "Track issue links",
      constraints: [],
      acceptanceCriteria: [],
      priority: "P2",
      sources: [{ threadId, title: "Linked conversation" }],
    });
    const linked = yield* service.mutate({
      type: "link_issue",
      commandId: command("issue-sync-link"),
      id: created.item.id,
      expectedVersion: created.item.version,
      issue: {
        provider: "github",
        repository: "acme/app",
        id: "77",
        url: "https://github.com/acme/app/issues/77",
      },
    });
    assert.deepEqual(test.references.at(-1), {
      threadId,
      ref: {
        projectId,
        tracker: IssueTrackerKind.make("github"),
        host: "github.com",
        scope: "acme/app",
        key: "77",
      },
      url: "https://github.com/acme/app/issues/77",
      displayKey: "#77",
      title: "Linked conversation",
      source: "manual",
    });
    const projectRows = yield* sql<{
      project_id: string;
    }>`SELECT project_id FROM work_item_issue_projects WHERE work_item_id = ${created.item.id}`;
    assert.deepEqual(
      projectRows.map((row) => row.project_id),
      [projectId],
    );
    yield* service.mutate({
      type: "unlink_issue_thread",
      commandId: command("issue-sync-unlink"),
      id: linked.item.id,
      expectedVersion: linked.item.version,
      threadId,
    });
    assert.deepEqual(test.unreferences.at(-1), {
      threadId,
      key: {
        tracker: IssueTrackerKind.make("github"),
        host: "github.com",
        scope: "acme/app",
        key: "77",
        url: "https://github.com/acme/app/issues/77",
      },
    });
    const projectsAfterUnlink = yield* sql<{
      project_id: string;
    }>`SELECT project_id FROM work_item_issue_projects WHERE work_item_id = ${created.item.id}`;
    assert.deepEqual(
      projectsAfterUnlink.map((row) => row.project_id),
      [projectId],
    );
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect(
  "reuses the original issue creation action after a client remount or lost dispatch reply",
  () => {
    const test = setup(
      undefined,
      undefined,
      ServerSettings.layerTest({ sourceControlHosts: { meituan: { mis: "acme.user" } } }),
    );
    const threadId = ThreadId.make("create-issue-source");
    test.projections.set(threadId, projection(threadId));
    const source = { provider: "github", host: "github.com", scope: "acme/app" } as const;
    const mepSource = { provider: "meituan", host: "mep.sankuai.com", scope: "123" } as const;
    const layer = DeliveryAutomation.layer.pipe(
      Layer.provide(test.dependencies),
      Layer.provide(
        Layer.mock(Issues.IssueService)({
          sources: () =>
            Effect.succeed([
              { projectId, repository: "acme/app", sources: [source, mepSource], manual: true },
            ]),
        }),
      ),
      Layer.provideMerge(test.layer),
    );
    return Effect.gen(function* () {
      const automation = yield* DeliveryAutomation.DeliveryAutomationService;
      const service = yield* WorkItems.WorkItemService;
      test.failures.unsupported = true;
      const unsupported = yield* Effect.result(
        automation.createIssue({ commandId: command("unsupported"), threadId, source }),
      );
      assert.equal(unsupported._tag, "Failure");
      assert.equal((yield* service.list({ projectId })).items.length, 0);
      test.failures.unsupported = false;
      const ready = test.projections.get(threadId)!;
      for (const blocked of [
        {
          ...ready,
          thread: {
            ...ready.thread,
            lineage: { ...ready.thread.lineage, relationshipToParent: "subagent" as const },
          },
        },
        {
          ...ready,
          thread: {
            ...ready.thread,
            delegatedFrom: {
              environmentId: EnvironmentId.make("remote"),
              threadId: ThreadId.make("remote-parent"),
              title: "Remote parent",
            },
          },
        },
      ]) {
        test.projections.set(threadId, blocked);
        const refused = yield* Effect.result(
          automation.createIssue({ commandId: command("blocked-parent"), threadId, source }),
        );
        assert.equal(refused._tag, "Failure");
        assert.equal((yield* service.list({ projectId })).items.length, 0);
      }
      test.projections.set(threadId, {
        ...ready,
        thread: { ...ready.thread, worktreePath: null },
        runs: ready.runs.map((run) => ({
          ...run,
          status: "preparing",
          startedAt: null,
          workspacePreparation: { type: "worktree", baseRef: "main" },
        })),
      });
      const preparing = yield* Effect.result(
        automation.createIssue({ commandId: command("preparing"), threadId, source }),
      );
      assert.equal(preparing._tag, "Failure");
      assert.equal((yield* service.list({ projectId })).items.length, 0);
      test.projections.set(threadId, ready);
      const first = yield* automation.createIssue({
        commandId: command("create-issue"),
        threadId,
        source,
      });
      assert.equal(first.item.executions[0]?.sideChatOf, threadId);
      test.failures.dispatchReply = true;
      yield* service.drain();
      const repeated = yield* automation.createIssue({
        commandId: command("create-issue-remount"),
        threadId,
        source,
      });
      yield* service.drain();
      assert.equal(first.item.id, repeated.item.id);
      assert.equal(first.item.executions[0]?.id, repeated.item.executions[0]?.id);
      assert.equal((yield* service.get(first.item.id)).executions.length, 1);
      assert.equal(test.launched.length, 0);
      const execution = (yield* service.get(first.item.id)).executions[0]!;
      const sideChat = test.projections.get(execution.threadId)!;
      assert.equal(sideChat.thread.lineage.sideChat, true);
      assert.equal(sideChat.thread.lineage.parentThreadId, threadId);
      assert.equal(
        sideChat.thread.worktreePath,
        test.projections.get(threadId)!.thread.worktreePath,
      );
      assert.equal(sideChat.runs.length, 1);
      assert.equal(sideChat.runs[0]?.id, execution.runId);
      assert.equal(test.projections.get(threadId)!.runs.length, 1);
      assert.equal(
        [...test.dispatched.values()].filter((entry) => entry.type === "message.dispatch").length,
        1,
      );
      const refused = yield* Effect.result(
        automation.createIssue({
          commandId: command("bad-destination"),
          threadId,
          source: { ...source, scope: "other/repo" },
        }),
      );
      assert.equal(refused._tag, "Failure");
      test.failures.dispatchReply = false;
      test.projections.set(execution.threadId, {
        ...sideChat,
        thread: { ...sideChat.thread, deletedAt: DateTime.makeUnsafe(now) },
      });
      const [restarted, concurrent] = yield* Effect.all(
        [
          automation.createIssue({
            commandId: command("create-issue-after-delete"),
            threadId,
            source,
          }),
          automation.createIssue({
            commandId: command("create-issue-concurrent"),
            threadId,
            source,
          }),
        ],
        { concurrency: "unbounded" },
      );
      yield* service.drain();
      assert.equal(restarted.item.id, first.item.id);
      assert.equal(restarted.item.executions.length, 2);
      const replacement = restarted.item.executions.at(-1)!;
      assert.equal(concurrent.item.executions.at(-1)?.id, replacement.id);
      assert.notEqual(replacement.threadId, execution.threadId);
      assert.equal(replacement.sideChatOf, threadId);
      const retried = yield* automation.createIssue({
        commandId: command("create-issue-retry-replacement"),
        threadId,
        source,
      });
      assert.equal(retried.item.executions.length, 2);
      assert.equal(retried.item.executions.at(-1)?.id, replacement.id);
      test.projections.delete(replacement.threadId);
      const missing = yield* automation.createIssue({
        commandId: command("create-issue-after-missing"),
        threadId,
        source,
      });
      assert.equal(missing.item.id, first.item.id);
      assert.equal(missing.item.executions.length, 3);
      assert.equal((yield* service.list({ projectId })).items.length, 1);
      assert.isFalse(/acme\.user|customField13642/u.test(execution.prompt));
      yield* TestClock.setTime(Date.parse("2026-11-08T16:30:00Z"));
      const mep = yield* automation.createIssue({
        commandId: command("create-mep-issue"),
        threadId,
        source: mepSource,
      });
      const prompt = mep.item.executions[0]!.prompt;
      assert.isTrue(prompt.includes("acme.user"));
      assert.isTrue(prompt.includes("customField13642"));
      assert.isTrue(prompt.includes("2026-11-13"));
    }).pipe(Effect.provide(layer), Effect.scoped);
  },
);

it.effect(
  "authorizes only the assigned side chat and never repeats an uncertain external creation",
  () => {
    const test = setup();
    const threadId = ThreadId.make("issue-action-source");
    test.projections.set(threadId, projection(threadId));
    const source = { provider: "github", host: "github.com", scope: "acme/app" } as const;
    let creates = 0;
    let failure: "outcome-unknown" | "unavailable" | null = "outcome-unknown";
    const layer = DeliveryAutomation.layer.pipe(
      Layer.provide(test.dependencies),
      Layer.provide(
        Layer.mock(Issues.IssueService)({
          sources: () =>
            Effect.succeed([
              { projectId, repository: "acme/app", sources: [source], manual: true },
            ]),
          metadata: () => Effect.succeed({ subtypes: [], fields: [] }),
          read: () =>
            Effect.succeed({
              id: "42",
              url: "https://github.com/acme/app/issues/42",
              title: "Issue",
              body: "",
              bodyFormat: "markdown",
              state: "OPEN",
              stateCategory: "todo",
              type: "REQUIREMENT",
              assignees: [],
              priority: "",
              updatedAt: now,
              transitions: [],
            }),
          create: () =>
            Effect.gen(function* () {
              creates++;
              if (failure)
                return yield* new RequirementIssueError({ operation: "create", reason: failure });
              return {
                id: String(41 + creates),
                url: `https://github.com/acme/app/issues/${41 + creates}`,
                title: "Issue",
                body: "",
                bodyFormat: "markdown",
                state: "OPEN",
                stateCategory: "todo",
                type: "REQUIREMENT",
                assignees: [],
                priority: "",
                updatedAt: now,
                transitions: [],
              };
            }),
        }),
      ),
      Layer.provideMerge(test.layer),
    );
    return Effect.gen(function* () {
      const automation = yield* DeliveryAutomation.DeliveryAutomationService;
      const { item } = yield* automation.createIssue({
        commandId: command("authorized-create"),
        threadId,
        source,
      });
      let sideChatId = item.executions[0]!.threadId;
      const action = {
        operation: "create",
        type: "REQUIREMENT",
        subtype: "",
        title: "Issue",
        body: "From conversation",
        assignees: [],
        fields: {},
      } as const;
      const denied = yield* Effect.result(
        automation.issueAction({ id: item.id, action }, threadId),
      );
      assert.equal(denied._tag, "Failure");
      assert.equal(creates, 0);
      const metadata = yield* automation.issueAction(
        { id: item.id, action: { operation: "metadata", type: "REQUIREMENT", subtype: "" } },
        sideChatId,
      );
      assert.deepEqual(metadata, { subtypes: [], fields: [] });
      const failed = yield* Effect.result(
        automation.issueAction({ id: item.id, action }, sideChatId),
      );
      assert.equal(failed._tag, "Failure");
      failure = null;
      const retry = yield* Effect.result(
        automation.issueAction({ id: item.id, action }, sideChatId),
      );
      assert.equal(retry._tag, "Failure");
      assert.equal(creates, 1);
      const service = yield* WorkItems.WorkItemService;
      yield* service.drain();
      const sideChat = test.projections.get(sideChatId)!;
      test.projections.set(sideChatId, {
        ...sideChat,
        thread: { ...sideChat.thread, deletedAt: DateTime.makeUnsafe(now) },
      });
      const restarted = yield* automation.createIssue({
        commandId: command("uncertain-create-after-delete"),
        threadId,
        source,
      });
      sideChatId = restarted.item.executions.at(-1)!.threadId;
      assert.notEqual(sideChatId, item.executions[0]!.threadId);
      const uncertain = yield* Effect.result(
        automation.issueAction({ id: item.id, action }, sideChatId),
      );
      assert.equal(uncertain._tag, "Failure");
      assert.equal(creates, 1);
      const wrongSource = yield* Effect.result(
        automation.issueAction(
          {
            id: item.id,
            action: { operation: "recover", url: "https://github.com/other/app/issues/42" },
          },
          sideChatId,
        ),
      );
      assert.equal(wrongSource._tag, "Failure");
      const recovered = yield* automation.issueAction(
        {
          id: item.id,
          action: { operation: "recover", url: "https://github.com/acme/app/issues/42" },
        },
        sideChatId,
      );
      assert.isTrue("item" in recovered);
      if ("item" in recovered) assert.equal(recovered.item.delivery?.issue.id, "42");
      yield* automation.issueAction({ id: item.id, action }, sideChatId);
      assert.equal(creates, 1);
      const linked = yield* automation.createIssue({
        commandId: command("already-linked-create"),
        threadId,
        source,
      });
      assert.equal(linked.item.delivery?.issue.id, "42");
      assert.equal(linked.item.executions.length, 2);
      const nextId = ThreadId.make("issue-action-next");
      test.projections.set(nextId, projection(nextId));
      const next = yield* automation.createIssue({
        commandId: command("issue-next"),
        threadId: nextId,
        source,
      });
      const nextSideChat = next.item.executions[0]!.threadId;
      failure = "unavailable";
      const unavailable = yield* Effect.result(
        automation.issueAction({ id: next.item.id, action }, nextSideChat),
      );
      assert.equal(unavailable._tag, "Failure");
      failure = null;
      const completed = yield* automation.issueAction({ id: next.item.id, action }, nextSideChat);
      assert.isTrue("item" in completed);
      if ("item" in completed) assert.equal(completed.item.delivery?.issue.id, "44");
      yield* automation.issueAction({ id: next.item.id, action }, nextSideChat);
      assert.equal(creates, 3);
    }).pipe(Effect.provide(layer), Effect.scoped);
  },
);

it.effect(
  "keeps a proposal's title and body and files each command as a separate issue task",
  () => {
    const test = setup();
    const threadId = ThreadId.make("proposal-source");
    test.projections.set(threadId, projection(threadId));
    const source = { provider: "github", host: "github.com", scope: "acme/app" } as const;
    const layer = DeliveryAutomation.layer.pipe(
      Layer.provide(test.dependencies),
      Layer.provide(
        Layer.mock(Issues.IssueService)({
          sources: () =>
            Effect.succeed([
              { projectId, repository: "acme/app", sources: [source], manual: true },
            ]),
        }),
      ),
      Layer.provideMerge(test.layer),
    );
    return Effect.gen(function* () {
      const automation = yield* DeliveryAutomation.DeliveryAutomationService;
      const service = yield* WorkItems.WorkItemService;
      const sql = yield* SqlClient.SqlClient;
      const first = yield* automation.createIssueFromProposal({
        commandId: command("proposal-one"),
        projectId,
        source,
        title: "Release checklist",
        body: "Please file the release checklist",
        sourceThreadId: threadId,
      });
      assert.equal(first.item.title, "Release checklist");
      assert.equal(first.item.description, "Please file the release checklist");
      assert.deepEqual(
        first.item.sources.map((entry) => entry.threadId),
        [threadId],
      );
      const sideChat = first.item.executions.at(-1)!;
      assert.equal(sideChat.sideChatOf, threadId);
      assert.equal(first.threadId, sideChat.threadId);
      const actions = yield* sql<{
        payload_json: string;
      }>`SELECT payload_json FROM work_item_delivery_actions WHERE work_item_id = ${first.item.id} AND kind = 'create_issue_thread'`;
      assert.equal(actions.length, 1);
      assert.equal(JSON.parse(actions[0]!.payload_json).threadId, String(sideChat.threadId));

      const second = yield* automation.createIssueFromProposal({
        commandId: command("proposal-two"),
        projectId,
        source,
        title: "Second checklist",
        body: "A second, distinct proposal",
        sourceThreadId: threadId,
      });
      assert.notEqual(second.item.id, first.item.id);
      assert.equal(second.item.title, "Second checklist");
      assert.equal(second.item.description, "A second, distinct proposal");
      assert.equal((yield* service.list({ projectId })).items.length, 2);
    }).pipe(Effect.provide(layer), Effect.scoped);
  },
);

it.effect(
  "files a proposal without a source thread in its own read-only execution and authorizes only it",
  () => {
    const test = setup(undefined, undefined, ServerSettings.layerTest(), [proposalProvider]);
    const source = { provider: "github", host: "github.com", scope: "acme/app" } as const;
    const layer = DeliveryAutomation.layer.pipe(
      Layer.provide(test.dependencies),
      Layer.provide(
        Layer.mock(Issues.IssueService)({
          sources: () =>
            Effect.succeed([
              { projectId, repository: "acme/app", sources: [source], manual: true },
            ]),
          metadata: () => Effect.succeed({ subtypes: [], fields: [] }),
        }),
      ),
      Layer.provideMerge(test.layer),
    );
    return Effect.gen(function* () {
      const automation = yield* DeliveryAutomation.DeliveryAutomationService;
      const service = yield* WorkItems.WorkItemService;
      const sql = yield* SqlClient.SqlClient;
      const created = yield* automation.createIssueFromProposal({
        commandId: command("proposal-standalone"),
        projectId,
        source,
        title: "Standalone proposal",
        body: "No source conversation is eligible",
      });
      yield* service.drain();
      const creationExecution = created.item.executions.at(-1)!;
      assert.isUndefined(creationExecution.sideChatOf);
      assert.isTrue(creationExecution.readOnlyWorkspace);
      assert.isTrue(test.launched.at(-1)?.readOnlyWorkspace);
      assert.equal(created.threadId, creationExecution.threadId);
      const actions = yield* sql<{
        payload_json: string;
      }>`SELECT payload_json FROM work_item_delivery_actions WHERE work_item_id = ${created.item.id} AND kind = 'create_issue_thread'`;
      assert.equal(actions.length, 1);
      assert.equal(
        JSON.parse(actions[0]!.payload_json).threadId,
        String(creationExecution.threadId),
      );

      const action = {
        operation: "metadata",
        type: "REQUIREMENT",
        subtype: "",
      } as const;
      const allowed = yield* automation.issueAction(
        { id: created.item.id, action },
        creationExecution.threadId,
      );
      assert.deepEqual(allowed, { subtypes: [], fields: [] });

      const other = (yield* service.mutate({
        type: "start",
        commandId: command("proposal-other-execution"),
        id: created.item.id,
        specRevision: created.item.specRevision,
        participants: [{ ...participant }],
      })).item;
      const otherThreadId = other.executions.at(-1)!.threadId;
      assert.notEqual(otherThreadId, creationExecution.threadId);
      const denied = yield* Effect.result(
        automation.issueAction({ id: created.item.id, action }, otherThreadId),
      );
      assert.equal(denied._tag, "Failure");
    }).pipe(Effect.provide(layer), Effect.scoped);
  },
);

it.effect("keeps an ineligible source conversation out of a proposal's description", () => {
  const test = setup(undefined, undefined, ServerSettings.layerTest(), [proposalProvider]);
  const source = { provider: "github", host: "github.com", scope: "acme/app" } as const;
  const crossProjectId = ThreadId.make("proposal-cross-project");
  const crossProject = projection(crossProjectId);
  const transcript = (threadId: ThreadId, text: string) => ({
    id: MessageId.make(`message:${threadId}`),
    threadId,
    runId: null,
    nodeId: null,
    role: "user" as const,
    text,
    attachments: [],
    streaming: false,
    createdBy: "user" as const,
    creationSource: "web" as const,
    createdAt: DateTime.makeUnsafe(now),
    updatedAt: DateTime.makeUnsafe(now),
  });
  test.projections.set(crossProjectId, {
    ...crossProject,
    thread: { ...crossProject.thread, projectId: ProjectId.make("other") },
    messages: [transcript(crossProjectId, "SECRET CROSS-PROJECT TRANSCRIPT")],
  });
  const deletedId = ThreadId.make("proposal-deleted");
  const deleted = projection(deletedId);
  test.projections.set(deletedId, {
    ...deleted,
    thread: { ...deleted.thread, deletedAt: DateTime.makeUnsafe(now) },
    messages: [transcript(deletedId, "SECRET DELETED TRANSCRIPT")],
  });
  const layer = DeliveryAutomation.layer.pipe(
    Layer.provide(test.dependencies),
    Layer.provide(
      Layer.mock(Issues.IssueService)({
        sources: () =>
          Effect.succeed([{ projectId, repository: "acme/app", sources: [source], manual: true }]),
        metadata: () => Effect.succeed({ subtypes: [], fields: [] }),
      }),
    ),
    Layer.provideMerge(test.layer),
  );
  return Effect.gen(function* () {
    const automation = yield* DeliveryAutomation.DeliveryAutomationService;
    for (const sourceThreadId of [crossProjectId, deletedId]) {
      const created = yield* automation.createIssueFromProposal({
        commandId: command(`proposal-leak-${sourceThreadId}`),
        projectId,
        source,
        title: "Leak check",
        sourceThreadId,
      });
      assert.equal(created.item.description, "");
      const execution = created.item.executions.at(-1)!;
      assert.isUndefined(execution.sideChatOf);
      assert.isTrue(execution.readOnlyWorkspace);
    }
  }).pipe(Effect.provide(layer), Effect.scoped);
});

it.effect("rejects unavailable side chat sources and sources outside the task project", () => {
  const test = setup();
  const otherId = ThreadId.make("other-project");
  const other = projection(otherId);
  test.projections.set(otherId, {
    ...other,
    thread: { ...other.thread, projectId: ProjectId.make("other") },
  });
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const { item } = yield* create(service);
    for (const sideChatOf of [ThreadId.make("missing"), otherId]) {
      const refused = yield* Effect.result(
        service.mutate({
          type: "start",
          commandId: command(sideChatOf),
          id: item.id,
          specRevision: 1,
          participants: [{ ...participant, sideChatOf }],
        }),
      );
      assert.equal(refused._tag, "Failure");
    }
    assert.equal((yield* service.get(item.id)).executions.length, 0);
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect("allows side chats to report only their own execution through MCP", () => {
  const test = setup();
  const parentId = ThreadId.make("report-source");
  test.projections.set(parentId, projection(parentId));
  const layer = McpHttpServer.layerWorkItemToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(test.dependencies),
    Layer.provide(Layer.mock(DeliveryAutomation.DeliveryAutomationService)({})),
    Layer.provideMerge(test.layer),
  );
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const server = yield* McpServer.McpServer;
    const { item } = yield* create(service);
    const started = yield* service.mutate({
      type: "start",
      commandId: command("report-side-chat"),
      id: item.id,
      specRevision: 1,
      participants: [{ ...participant, sideChatOf: parentId }],
    });
    yield* service.drain();
    const execution = started.item.executions[0]!;
    const call = (name: string, callerThreadId: ThreadId, submitted = false) =>
      server
        .callTool({
          name,
          arguments: {
            commandId: command(`${name}:${callerThreadId}`),
            id: item.id,
            executionId: execution.id,
            specRevision: 1,
            summary: "Issue creation progress",
            artifacts: [],
            ...(name === "work_item_report" ? { submitted } : {}),
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            environmentId: EnvironmentId.make("report-environment"),
            requestNamespace: "report-session",
            thread: {
              threadId: callerThreadId,
              providerSessionId: "report-session",
              providerInstanceId: modelSelection.instanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"] as const),
            issuedAt: 0,
          }),
          Effect.provideService(
            McpSchema.McpServerClient,
            McpSchema.McpServerClient.of({
              clientId: 1,
              protocolVersion: "2025-06-18",
              clientCapabilities: {},
              clientInfo: { name: "report-test", version: "1" },
              initializePayload: {
                protocolVersion: "2025-06-18",
                capabilities: {},
                clientInfo: { name: "report-test", version: "1" },
              },
              getClient: Effect.die("unused"),
            }),
          ),
        );
    const report = yield* call("work_item_report", execution.threadId);
    assert.notEqual(report.isError, true);
    assert.equal((yield* service.get(item.id)).executions[0]?.summary, "Issue creation progress");
    const submitted = yield* call("work_item_submit", execution.threadId);
    assert.notEqual(submitted.isError, true);
    assert.equal((yield* service.get(item.id)).executions[0]?.submitted, true);
    const foreignId = ThreadId.make("foreign-side-chat");
    const foreign = projection(foreignId);
    test.projections.set(foreignId, {
      ...foreign,
      thread: { ...foreign.thread, lineage: { ...foreign.thread.lineage, sideChat: true } },
    });
    assert.equal((yield* call("work_item_report", foreignId)).isError, true);
    const own = test.projections.get(execution.threadId)!;
    test.projections.set(execution.threadId, {
      ...own,
      runs: own.runs.map((run) => ({ ...run, status: "completed" })),
    });
    assert.equal((yield* call("work_item_report", execution.threadId)).isError, true);
  }).pipe(Effect.provide(layer), Effect.scoped);
});

it.effect(
  "resumes an unfinished issue side chat without replacing its task or creation attempt",
  () => {
    const test = setup();
    const parentId = ThreadId.make("resume-issue-source");
    test.projections.set(parentId, projection(parentId));
    const source = { provider: "github", host: "github.com", scope: "acme/app" } as const;
    const layer = DeliveryAutomation.layer.pipe(
      Layer.provide(test.dependencies),
      Layer.provide(
        Layer.mock(Issues.IssueService)({
          sources: () =>
            Effect.succeed([
              { projectId, repository: "acme/app", sources: [source], manual: true },
            ]),
        }),
      ),
      Layer.provideMerge(test.layer),
    );
    return Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(now)));
      const service = yield* WorkItems.WorkItemService;
      const automation = yield* DeliveryAutomation.DeliveryAutomationService;
      const sql = yield* SqlClient.SqlClient;
      const { item } = yield* automation.createIssue({
        commandId: command("resume-issue"),
        threadId: parentId,
        source,
      });
      yield* service.drain();
      const execution = (yield* service.get(item.id)).executions[0]!;
      yield* sql`INSERT INTO work_item_delivery_actions (work_item_id, scope_revision, kind, payload_json) VALUES (${item.id}, 0, 'issue_create_attempt', '{}')`;
      yield* service.mutate({
        type: "stop",
        commandId: command("stop-issue"),
        id: item.id,
        executionId: execution.id,
      });
      yield* service.drain();
      assert.equal((yield* service.get(item.id)).executions[0]?.status, "cancelled");
      const current = test.projections.get(execution.threadId)!;
      const root = current.runs[0]!;
      const continued = {
        ...root,
        id: RunId.make("issue-user-continuation"),
        userMessageId: MessageId.make("issue-continue"),
        ordinal: 2,
        status: "running" as const,
        completedAt: null,
      };
      const message = {
        id: continued.userMessageId,
        threadId: execution.threadId,
        runId: continued.id,
        nodeId: null,
        role: "user" as const,
        text: "Continue the issue task",
        attachments: [],
        streaming: false,
        createdBy: "user" as const,
        creationSource: "web" as const,
        createdAt: DateTime.makeUnsafe(now),
        updatedAt: DateTime.makeUnsafe(now),
      };
      for (const blocked of [
        {
          ...current,
          runs: [...current.runs, continued],
          messages: [{ ...message, createdBy: "agent" as const, creationSource: "mcp" as const }],
        },
        {
          ...current,
          runs: [...current.runs, { ...continued, status: "queued" as const }],
          messages: [message],
        },
        {
          ...current,
          thread: { ...current.thread, lineage: { ...current.thread.lineage, sideChat: false } },
          runs: [...current.runs, continued],
          messages: [message],
        },
      ]) {
        test.projections.set(execution.threadId, blocked);
        yield* service.drain();
        assert.equal((yield* service.get(item.id)).executions[0]?.runId, root.id);
        assert.equal((yield* service.get(item.id)).executions[0]?.status, "cancelled");
      }
      test.projections.set(execution.threadId, {
        ...current,
        runs: [...current.runs, continued],
        messages: [message],
      });
      const refreshRead = yield* Deferred.make<void>();
      const releaseRefresh = yield* Deferred.make<void>();
      test.recordBarriers.set(
        execution.threadId,
        Deferred.succeed(refreshRead, undefined).pipe(
          Effect.andThen(Deferred.await(releaseRefresh)),
        ),
      );
      const refresh = yield* service.drain().pipe(Effect.forkChild);
      yield* Deferred.await(refreshRead);
      const archived = yield* service.mutate({
        type: "archive",
        commandId: command("archive-during-resume"),
        id: item.id,
        expectedVersion: (yield* service.get(item.id)).version,
        archived: true,
      });
      test.recordBarriers.delete(execution.threadId);
      yield* Deferred.succeed(releaseRefresh, undefined);
      yield* Fiber.join(refresh);
      yield* service.drain();
      const archivedExecution = (yield* service.get(item.id)).executions[0]!;
      assert.equal(archivedExecution.runId, root.id);
      assert.equal(archivedExecution.status, "cancelled");
      yield* service.mutate({
        type: "archive",
        commandId: command("restore-before-resume"),
        id: item.id,
        expectedVersion: archived.item.version,
        archived: false,
      });
      yield* service.mutate(
        {
          type: "report",
          commandId: command("report-before-resume-refresh"),
          id: item.id,
          executionId: execution.id,
          specRevision: 1,
          summary: "Continued issue creation",
          artifacts: ["https://example.com/issue-evidence"],
          submitted: true,
        },
        execution.threadId,
      );
      yield* service.drain();
      const resumed = (yield* service.get(item.id)).executions[0]!;
      assert.equal(resumed.id, execution.id);
      assert.equal(resumed.runId, continued.id);
      assert.equal(resumed.status, "running");
      assert.equal(resumed.stopRequested, false);
      assert.equal(resumed.summary, "Continued issue creation");
      assert.equal(resumed.submitted, true);
      assert.deepEqual(resumed.artifacts, ["https://example.com/issue-evidence"]);
      assert.equal(
        (yield* sql`SELECT 1 FROM work_item_delivery_actions WHERE work_item_id = ${item.id} AND kind = 'issue_create_attempt'`)
          .length,
        1,
      );
      yield* service.mutate({
        type: "stop",
        commandId: command("stop-resumed-issue"),
        id: item.id,
        executionId: execution.id,
      });
      yield* service.drain();
      assert.equal((yield* service.get(item.id)).executions[0]?.status, "cancelled");
      assert.equal(test.stopped.length, 2);
      const immediate = {
        ...continued,
        id: RunId.make("issue-immediate-stop"),
        userMessageId: MessageId.make("issue-immediate-request"),
        ordinal: 3,
      };
      const stopped = test.projections.get(execution.threadId)!;
      test.projections.set(execution.threadId, {
        ...stopped,
        runs: [...stopped.runs, immediate],
        messages: [
          ...stopped.messages,
          { ...message, id: immediate.userMessageId, runId: immediate.id },
        ],
      });
      yield* sql`INSERT INTO work_item_outbox (execution_id, work_item_id, effect_type, command_id) VALUES (${execution.id}, ${item.id}, 'stop', 'retained-previous-stop')`;
      test.failures.records = true;
      const unavailableStop = yield* Effect.result(
        service.mutate({
          type: "stop",
          commandId: command("stop-before-resume-refresh"),
          id: item.id,
          executionId: execution.id,
        }),
      );
      assert.equal(unavailableStop._tag, "Failure");
      test.failures.records = false;
      yield* service.mutate({
        type: "stop",
        commandId: command("stop-before-resume-refresh"),
        id: item.id,
        executionId: execution.id,
      });
      yield* service.drain();
      const immediatelyStopped = (yield* service.get(item.id)).executions[0]!;
      assert.equal(immediatelyStopped.runId, immediate.id);
      assert.equal(immediatelyStopped.status, "cancelled");
      assert.equal(test.stopped.length, 3);
      assert.equal(
        (yield* sql`SELECT 1 FROM work_item_outbox WHERE execution_id = ${execution.id} AND effect_type = 'stop'`)
          .length,
        0,
      );
      const finalRun = {
        ...continued,
        id: RunId.make("issue-final-run"),
        userMessageId: MessageId.make("issue-final-request"),
        ordinal: 4,
        status: "completed" as const,
        completedAt: DateTime.makeUnsafe(now),
      };
      test.projections.set(execution.threadId, {
        ...current,
        runs: [
          ...current.runs,
          { ...continued, status: "interrupted", completedAt: DateTime.makeUnsafe(now) },
          { ...immediate, status: "interrupted", completedAt: DateTime.makeUnsafe(now) },
          finalRun,
        ],
        messages: [
          message,
          { ...message, id: finalRun.userMessageId, runId: finalRun.id },
          {
            ...message,
            id: MessageId.make("issue-result"),
            runId: finalRun.id,
            createdBy: "agent",
            creationSource: "provider",
            role: "assistant",
            text: "Recovered the issue",
          },
        ],
      });
      yield* service.mutate({
        type: "link_issue",
        commandId: command("link-before-refresh"),
        id: item.id,
        expectedVersion: (yield* service.get(item.id)).version,
        issue: {
          provider: "github",
          repository: "acme/app",
          id: "42",
          url: "https://github.com/acme/app/issues/42",
        },
      });
      yield* service.drain();
      const completed = (yield* service.get(item.id)).executions[0]!;
      assert.equal(completed.status, "completed");
      assert.equal(completed.runId, finalRun.id);
      assert.equal(completed.summary, "Recovered the issue");
      assert.equal((yield* service.get(item.id)).executions.length, 1);
      const finished = test.projections.get(execution.threadId)!;
      const later = {
        ...finalRun,
        id: RunId.make("post-issue-chat"),
        userMessageId: MessageId.make("post-issue-message"),
        ordinal: 5,
        requestedAt: DateTime.makeUnsafe("2026-11-09T01:00:01.000Z"),
        status: "running" as const,
        completedAt: null,
      };
      test.projections.set(execution.threadId, {
        ...finished,
        runs: [...finished.runs, later],
        messages: [...finished.messages, { ...message, id: later.userMessageId, runId: later.id }],
      });
      yield* service.drain();
      assert.equal((yield* service.get(item.id)).executions[0]?.runId, finalRun.id);
      assert.equal((yield* service.get(item.id)).executions[0]?.status, "completed");
    }).pipe(Effect.provide(layer), Effect.scoped);
  },
);

it.effect(
  "deduplicates the same dispatch while permitting parallel agents and stopping only one",
  () => {
    const test = setup();
    return Effect.gen(function* () {
      const service = yield* WorkItems.WorkItemService;
      const sql = yield* SqlClient.SqlClient;
      const { item } = yield* create(service);
      const input = {
        type: "start",
        commandId: command("start"),
        id: item.id,
        specRevision: 1,
        participants: [participant, { ...participant, assignment: "Review the design" }],
      } as const;
      const first = yield* service.mutate(input);
      const retry = yield* service.mutate(input);
      assert.deepEqual(
        retry.item.executions.map((entry) => entry.id),
        first.item.executions.map((entry) => entry.id),
      );
      yield* service.drain();
      assert.equal(test.launched.length, 2);
      const firstExecution = first.item.executions[0];
      const secondExecution = first.item.executions[1];
      assert.ok(firstExecution && secondExecution);
      const stopping = yield* service.mutate({
        type: "stop",
        commandId: command("stop"),
        id: item.id,
        executionId: firstExecution.id,
      });
      assert.equal(
        stopping.item.executions.find((entry) => entry.id === secondExecution.id)?.stopRequested,
        false,
      );
      yield* service.drain();
      assert.deepEqual(test.stopped, [firstExecution.threadId]);
      const final = yield* service.get(item.id);
      assert.equal(
        final.executions.find((entry) => entry.id === firstExecution.id)?.status,
        "cancelled",
      );
      assert.equal(
        final.executions.find((entry) => entry.id === secondExecution.id)?.status,
        "running",
      );
      const events = yield* sql<{
        count: number;
      }>`SELECT COUNT(*) AS count FROM work_item_events WHERE event_type = 'start'`;
      assert.equal(events[0]?.count, 1);
      const conflict = yield* Effect.result(
        service.mutate({ ...input, participants: [participant] }),
      );
      assert.equal(conflict._tag, "Failure");
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect("keeps work item events bounded to start and link_issue markers", () => {
  const test = setup();
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const sql = yield* SqlClient.SqlClient;
    const { item } = yield* create(service, "event-bounds");
    yield* service.mutate({
      type: "link_issue",
      commandId: command("event-bounds-link"),
      id: item.id,
      expectedVersion: item.version,
      issue: {
        provider: "github",
        repository: "acme/app",
        id: "1",
        url: "https://github.com/acme/app/issues/1",
      },
    });
    const started = yield* service.mutate({
      type: "start",
      commandId: command("event-bounds-start"),
      id: item.id,
      specRevision: 1,
      participants: [participant],
    });
    yield* service.drain();
    const current = yield* service.get(item.id);
    yield* service.recordDelivery(current.id, current.version, {
      ...current.delivery!,
      syncedRevision: 1,
    });
    yield* service.mutate({
      type: "update",
      commandId: command("event-bounds-update"),
      id: item.id,
      expectedVersion: (yield* service.get(item.id)).version,
      title: "Updated",
      description: item.description,
      constraints: item.constraints,
      acceptanceCriteria: item.acceptanceCriteria,
      priority: item.priority,
      sources: item.sources,
    });
    assert.equal(started.item.executions.length, 1);
    const events = yield* sql<{
      event_type: string;
      payload_json: string;
    }>`SELECT event_type, payload_json FROM work_item_events WHERE work_item_id = ${item.id} ORDER BY event_type`;
    assert.deepEqual(
      events.map((event) => event.event_type),
      ["link_issue", "start"],
    );
    assert.isTrue(events.every((event) => event.payload_json === "{}"));
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect("prunes old work item command receipts while retaining delivery issue keys", () => {
  const test = setup();
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const sql = yield* SqlClient.SqlClient;
    const { item } = yield* create(service, "command-bounds");
    yield* sql`WITH RECURSIVE newer(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM newer WHERE n < 550)
      INSERT INTO work_item_commands (command_id, input_json, result_json)
      SELECT 'seed:' || n, '{}', '{}' FROM newer`;
    for (const index of [1, 2, 3])
      yield* sql`INSERT INTO work_item_commands (command_id, input_json, result_json) VALUES (${`delivery:issue:keep-${index}`}, '{}', '{}')`;
    yield* service.mutate({
      type: "update",
      commandId: command("command-bounds-update"),
      id: item.id,
      expectedVersion: item.version,
      title: "Updated",
      description: item.description,
      constraints: item.constraints,
      acceptanceCriteria: item.acceptanceCriteria,
      priority: item.priority,
      sources: item.sources,
    });
    const remaining = yield* sql<{
      command_id: string;
    }>`SELECT command_id FROM work_item_commands WHERE command_id NOT LIKE 'delivery:issue:%' ORDER BY rowid DESC`;
    assert.equal(remaining.length, 500);
    assert.equal(remaining[0]?.command_id, "task-test:command-bounds-update");
    assert.isFalse(remaining.some((row) => row.command_id === "seed:1"));
    const deliveryKeys = yield* sql<{
      count: number;
    }>`SELECT COUNT(*) AS count FROM work_item_commands WHERE command_id LIKE 'delivery:issue:%'`;
    assert.equal(deliveryKeys[0]?.count, 3);
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect(
  "freezes requirements and recovers durable launches with stable command and message identifiers",
  () => {
    const test = setup();
    return Effect.gen(function* () {
      const service = yield* WorkItems.WorkItemService;
      const sql = yield* SqlClient.SqlClient;
      const { item } = yield* create(service);
      const started = yield* service.mutate({
        type: "start",
        commandId: command("start"),
        id: item.id,
        specRevision: 1,
        participants: [participant],
      });
      const execution = started.item.executions[0];
      assert.ok(execution);
      yield* service.mutate({
        type: "update",
        commandId: command("update"),
        id: item.id,
        expectedVersion: started.item.version,
        title: "A changed title",
        description: "A new requirement",
        constraints: [],
        acceptanceCriteria: [],
        priority: "P1",
        sources: [],
      });
      yield* service.drain();
      assert.ok(test.launched[0]?.initialMessage?.text.includes("Keep the original behavior"));
      assert.equal(test.launched[0]?.initialMessage?.text.includes("A new requirement"), false);
      yield* sql`INSERT INTO work_item_outbox (execution_id, work_item_id, effect_type, command_id) VALUES (${execution.id}, ${item.id}, 'launch', ${`work-item:${execution.id}:launch`})`;
      yield* service.drain();
      assert.equal(test.launched.length, 2);
      assert.equal(test.launched[0]?.commandId, test.launched[1]?.commandId);
      assert.equal(
        test.launched[0]?.initialMessage?.messageId,
        test.launched[1]?.initialMessage?.messageId,
      );
      const current = yield* service.get(item.id);
      assert.equal(current.executions.length, 1);
      assert.equal(current.executions[0]?.specRevision, 1);
      assert.equal(current.specRevision, 2);
      const stale = yield* Effect.result(
        service.mutate({
          type: "submit",
          commandId: command("old-submit"),
          id: item.id,
          expectedVersion: current.version,
          specRevision: 1,
          executionIds: [execution.id],
          summary: "Old result",
          artifacts: [],
        }),
      );
      assert.equal(stale._tag, "Failure");
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect("holds completion for children and requires explicit current-version review", () => {
  const test = setup();
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const { item } = yield* create(service);
    const started = yield* service.mutate({
      type: "start",
      commandId: command("start"),
      id: item.id,
      specRevision: 1,
      participants: [participant],
    });
    yield* service.drain();
    const execution = started.item.executions[0];
    assert.ok(execution);
    const current = test.projections.get(execution.threadId);
    assert.ok(current);
    const approvalNodeId = NodeId.make("approval-owned-root");
    const approval = {
      id: RuntimeRequestId.make("approval-owned"),
      nodeId: approvalNodeId,
      providerTurnId: null,
      nativeRequestRef: null,
      kind: "command",
      status: "pending",
      responseCapability: { type: "message" },
      createdAt: DateTime.makeUnsafe(now),
      resolvedAt: null,
    } as const;
    const unrelatedApproval = {
      ...approval,
      id: RuntimeRequestId.make("approval-unrelated"),
      nodeId: NodeId.make("unrelated-root"),
      kind: "mcp-elicitation",
    } as const;
    test.projections.set(execution.threadId, {
      ...current,
      runs: current.runs.map((run) => ({ ...run, rootNodeId: approvalNodeId })),
      runtimeRequests: [approval, unrelatedApproval],
    });
    yield* service.drain();
    assert.equal((yield* service.get(item.id)).executions[0]?.status, "waiting");
    test.projections.set(execution.threadId, {
      ...current,
      runs: current.runs.map((run) => ({ ...run, rootNodeId: approvalNodeId })),
      runtimeRequests: [
        { ...approval, status: "resolved", resolvedAt: DateTime.makeUnsafe(now) },
        unrelatedApproval,
      ],
    });
    yield* service.drain();
    assert.equal((yield* service.get(item.id)).executions[0]?.status, "running");
    const child = {
      id: NodeId.make("child"),
      threadId: execution.threadId,
      runId: current.runs[0]?.id ?? null,
      parentNodeId: NodeId.make("parent"),
      origin: "app_owned",
      createdBy: "agent",
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: modelSelection.instanceId,
      providerThreadId: null,
      childThreadId: ThreadId.make("child-thread"),
      nativeTaskRef: null,
      prompt: "Review",
      title: null,
      model: null,
      status: "running",
      result: null,
      startedAt: DateTime.makeUnsafe(now),
      completedAt: null,
      updatedAt: DateTime.makeUnsafe(now),
    } as const;
    test.projections.set(execution.threadId, {
      ...current,
      runs: current.runs.map((run) => ({
        ...run,
        status: "completed",
        completedAt: DateTime.makeUnsafe(now),
      })),
      subagents: [child],
    });
    yield* service.drain();
    let task = yield* service.get(item.id);
    assert.equal(task.executions[0]?.status, "waiting");
    assert.equal(task.status, "in_progress");
    const premature = yield* Effect.result(
      service.mutate({
        type: "submit",
        commandId: command("premature"),
        id: task.id,
        expectedVersion: task.version,
        specRevision: 1,
        executionIds: [execution.id],
        summary: "Done",
        artifacts: [],
      }),
    );
    assert.equal(premature._tag, "Failure");
    test.projections.set(execution.threadId, {
      ...current,
      runs: current.runs.map((run) => ({
        ...run,
        status: "completed",
        completedAt: DateTime.makeUnsafe(now),
      })),
      subagents: [{ ...child, status: "completed" }],
    });
    yield* service.drain();
    task = yield* service.get(item.id);
    assert.equal(task.executions[0]?.status, "completed");
    assert.equal(task.status, "in_progress");
    const submitted = yield* service.mutate({
      type: "submit",
      commandId: command("submit"),
      id: task.id,
      expectedVersion: task.version,
      specRevision: 1,
      executionIds: [execution.id],
      summary: "Implemented",
      artifacts: ["src/board.ts"],
    });
    const forbidden = yield* Effect.result(
      service.mutate(
        {
          type: "review",
          commandId: command("agent-accept"),
          id: task.id,
          expectedVersion: submitted.item.version,
          decision: "accept",
          note: "",
        },
        execution.threadId,
      ),
    );
    assert.equal(forbidden._tag, "Failure");
    const accepted = yield* service.mutate({
      type: "review",
      commandId: command("accept"),
      id: task.id,
      expectedVersion: submitted.item.version,
      decision: "accept",
      note: "Verified",
    });
    assert.equal(accepted.item.status, "done");
    const reopened = yield* service.mutate({
      type: "reopen",
      commandId: command("reopen"),
      id: task.id,
      expectedVersion: accepted.item.version,
    });
    assert.equal(reopened.item.status, "todo");
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect("streams work items when unrelated provider secrets cannot be read", () => {
  const settingsLayer = Layer.effect(
    ServerSettings.ServerSettingsService,
    Effect.map(ServerSettings.ServerSettingsService, (settings) => ({
      ...settings,
      getSettings: Effect.fail(
        new ServerSettingsError({ settingsPath: "settings.json", operation: "read-secret" }),
      ),
    })),
  ).pipe(Layer.provide(ServerSettings.layerTest()));
  const test = setup(undefined, undefined, settingsLayer);
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const { item } = yield* create(service);
    const [initial] = yield* service
      .subscribeList({ projectId })
      .pipe(Stream.take(1), Stream.runCollect);
    assert.deepEqual(
      initial?.items.map(({ id }) => id),
      [item.id],
    );
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect("rejects reports from conversations that do not own the execution", () => {
  const test = setup();
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const sourceId = ThreadId.make("source");
    test.projections.set(sourceId, projection(sourceId));
    const { item } = yield* create(service);
    const started = yield* service.mutate({
      type: "start",
      commandId: command("start"),
      id: item.id,
      specRevision: 1,
      participants: [participant],
    });
    const execution = started.item.executions[0];
    assert.ok(execution);
    const wrongCaller = yield* Effect.result(
      service.mutate(
        {
          type: "report",
          commandId: command("report"),
          id: item.id,
          executionId: execution.id,
          specRevision: 1,
          summary: "Done",
          artifacts: [],
          submitted: true,
        },
        sourceId,
      ),
    );
    assert.equal(wrongCaller._tag, "Failure");
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect(
  "paginates all tasks and keeps a detail subscription addressable after its card moves",
  () => {
    const test = setup();
    return Effect.gen(function* () {
      const service = yield* WorkItems.WorkItemService;
      const first = yield* create(service, "one");
      yield* create(service, "two");
      const page = yield* service.list({ projectId, limit: 1 });
      assert.equal(page.items.length, 1);
      assert.ok(page.nextCursor);
      const next = yield* service.list({ projectId, limit: 1, cursor: page.nextCursor });
      assert.equal(next.items.length, 1);
      assert.notEqual(next.items[0]?.id, page.items[0]?.id);
      const details = yield* service.list({ projectId, id: first.item.id });
      assert.equal(details.items[0]?.id, first.item.id);
      assert.equal(details.item?.id, first.item.id);
      assert.equal("executions" in page.items[0]!, false);
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect("retains uncertain launch and stop requests until reads recover", () => {
  const test = setup();
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const sql = yield* SqlClient.SqlClient;
    const { item } = yield* create(service);
    test.failures.shell = true;
    test.failures.launch = true;
    const started = yield* service.mutate({
      type: "start",
      commandId: command("uncertain-start"),
      id: item.id,
      specRevision: 1,
      participants: [participant],
    });
    const execution = started.item.executions[0];
    assert.ok(execution);
    yield* service.drain();
    assert.equal((yield* service.get(item.id)).executions[0]?.status, "recovering");
    assert.equal(
      (yield* sql<{ count: number }>`SELECT COUNT(*) AS count FROM work_item_outbox`)[0]?.count,
      1,
    );
    test.failures.shell = false;
    test.failures.records = true;
    yield* service.drain();
    assert.equal(
      (yield* sql<{ count: number }>`SELECT COUNT(*) AS count FROM work_item_outbox`)[0]?.count,
      1,
    );
    test.failures.launch = false;
    test.failures.records = false;
    yield* service.drain();
    assert.equal((yield* service.get(item.id)).executions[0]?.status, "running");
    assert.equal(new Set(test.launched.map((request) => request.commandId)).size, 1);
    test.failures.shell = true;
    yield* service.mutate({
      type: "stop",
      commandId: command("uncertain-stop"),
      id: item.id,
      executionId: execution.id,
    });
    yield* service.drain();
    assert.notEqual((yield* service.get(item.id)).executions[0]?.status, "cancelled");
    assert.equal(test.stopped.length, 0);
    assert.equal(
      (yield* sql<{
        count: number;
      }>`SELECT COUNT(*) AS count FROM work_item_outbox WHERE effect_type = 'stop'`)[0]?.count,
      1,
    );
    test.failures.shell = false;
    yield* service.drain();
    assert.equal((yield* service.get(item.id)).executions[0]?.status, "cancelled");
    assert.deepEqual(test.stopped, [execution.threadId]);
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect("clears lingering stop outbox rows for terminal and missing executions", () => {
  const test = setup();
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const sql = yield* SqlClient.SqlClient;
    const { item } = yield* create(service, "stale-stop");
    const started = yield* service.mutate({
      type: "start",
      commandId: command("stale-stop-start"),
      id: item.id,
      specRevision: 1,
      participants: [participant],
    });
    const execution = started.item.executions[0];
    assert.ok(execution);
    yield* service.drain();
    const current = yield* service.get(item.id);
    const cancelled: WorkItem = {
      ...current,
      executions: current.executions.map((entry) =>
        entry.id === execution.id ? { ...entry, status: "cancelled" as const } : entry,
      ),
    };
    yield* sql`UPDATE work_items SET item_json = ${yield* encodeWorkItemForTest(cancelled)} WHERE id = ${item.id}`;
    yield* sql`INSERT INTO work_item_outbox (execution_id, work_item_id, effect_type, command_id, caller_thread_id, caller_limits_json) VALUES (${execution.id}, ${item.id}, 'stop', 'stale-stop', 'missing-caller', NULL)`;
    yield* sql`INSERT INTO work_item_outbox (execution_id, work_item_id, effect_type, command_id) VALUES (${WorkItemExecutionId.make("missing-execution")}, ${item.id}, 'stop', 'orphan-stop')`;
    yield* service.drain();
    assert.equal((yield* service.get(item.id)).executions[0]?.status, "cancelled");
    assert.equal(
      (yield* sql<{
        count: number;
      }>`SELECT COUNT(*) AS count FROM work_item_outbox WHERE work_item_id = ${item.id}`)[0]?.count,
      0,
    );
    assert.deepEqual(test.stopped, []);
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect(
  "skips soft-deleted threads when syncing issue links and rejects associating them",
  () => {
    const test = setup();
    const deletedThreadId = ThreadId.make("deleted-issue-source");
    const aliveThreadId = ThreadId.make("alive-issue-source");
    const deleted = projection(deletedThreadId);
    test.projections.set(deletedThreadId, {
      ...deleted,
      thread: { ...deleted.thread, deletedAt: DateTime.makeUnsafe(now) },
    });
    test.projections.set(aliveThreadId, projection(aliveThreadId));
    return Effect.gen(function* () {
      const service = yield* WorkItems.WorkItemService;
      const created = yield* service.mutate({
        type: "create",
        commandId: command("deleted-issue-create"),
        projectId,
        title: "Deleted source",
        description: "Skip deleted conversations",
        constraints: [],
        acceptanceCriteria: [],
        priority: "P2",
        sources: [
          { threadId: deletedThreadId, title: "Deleted conversation" },
          { threadId: aliveThreadId, title: "Alive conversation" },
        ],
      });
      const issue = {
        provider: "github",
        repository: "acme/app",
        id: "88",
        url: "https://github.com/acme/app/issues/88",
      } as const;
      const linked = yield* service.mutate({
        type: "link_issue",
        commandId: command("deleted-issue-link"),
        id: created.item.id,
        expectedVersion: created.item.version,
        issue,
      });
      assert.deepEqual(
        test.references.map((reference) => reference.threadId),
        [aliveThreadId],
      );
      const unlinkedDeleted = yield* service.mutate({
        type: "unlink_issue_thread",
        commandId: command("deleted-issue-unlink-deleted"),
        id: linked.item.id,
        expectedVersion: linked.item.version,
        threadId: deletedThreadId,
      });
      assert.equal(test.unreferences.length, 0);
      const unlinkedAlive = yield* service.mutate({
        type: "unlink_issue_thread",
        commandId: command("deleted-issue-unlink-alive"),
        id: unlinkedDeleted.item.id,
        expectedVersion: unlinkedDeleted.item.version,
        threadId: aliveThreadId,
      });
      assert.deepEqual(
        test.unreferences.map((reference) => reference.threadId),
        [aliveThreadId],
      );
      assert.equal(unlinkedAlive.item.sources.length, 0);
      const rejected = yield* Effect.result(
        service.associateIssue({
          projectId,
          threadId: deletedThreadId,
          title: "Deleted conversation",
          automatic: true,
          issue: { ...issue, id: "89", url: "https://github.com/acme/app/issues/89" },
        }),
      );
      assert.equal(rejected._tag, "Failure");
      if (rejected._tag === "Failure") assert.equal(rejected.failure.code, "invalid_request");
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect("delivery_scope keeps a pending stop ceiling for a non-delivery execution", () => {
  const test = setup();
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const sql = yield* SqlClient.SqlClient;
    const created = yield* create(service, "scope-stop-limits");
    const linked = yield* service.mutate({
      type: "link_issue",
      commandId: command("scope-stop-limits-link"),
      id: created.item.id,
      expectedVersion: created.item.version,
      issue: {
        provider: "github",
        repository: "acme/app",
        id: "55",
        url: "https://github.com/acme/app/issues/55",
      },
    });
    const started = yield* service.mutate({
      type: "start",
      commandId: command("scope-stop-limits-start"),
      id: linked.item.id,
      specRevision: linked.item.specRevision,
      participants: [participant],
    });
    yield* service.drain();
    const execution = started.item.executions[0];
    assert.ok(execution);
    const current = test.projections.get(execution.threadId);
    assert.ok(current);
    test.projections.set(execution.threadId, {
      ...current,
      thread: { ...current.thread, runtimeMode: "full-access" },
    });
    yield* service.mutate(
      {
        type: "stop",
        commandId: command("scope-stop-limits-stop"),
        id: linked.item.id,
        executionId: execution.id,
      },
      undefined,
      { runtimeMode: "approval-required", interactionMode: "default" },
    );
    yield* service.drain();
    const before = yield* sql<{
      command_id: string;
      caller_limits_json: string;
    }>`SELECT command_id, caller_limits_json FROM work_item_outbox WHERE effect_type = 'stop' AND execution_id = ${execution.id}`;
    assert.equal(before.length, 1);
    assert.ok(before[0]?.caller_limits_json.includes("approval-required"));
    const item = yield* service.get(linked.item.id);
    const scoped = yield* service.mutate(
      {
        type: "delivery_scope",
        commandId: command("scope-stop-limits-scope"),
        id: item.id,
        expectedVersion: item.version,
        requiredPullRequests: ["https://github.com/acme/app/pull/9"],
        changedServices: [],
      },
      ThreadId.make("agent-thread"),
    );
    assert.equal(scoped.item.delivery?.scope.revision, 2);
    const after = yield* sql<{
      command_id: string;
      caller_limits_json: string;
    }>`SELECT command_id, caller_limits_json FROM work_item_outbox WHERE effect_type = 'stop' AND execution_id = ${execution.id}`;
    assert.deepEqual(after, before);
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect(
  "retains an external MCP client's permission ceiling until a queued stop executes",
  () => {
    const test = setup();
    return Effect.gen(function* () {
      const service = yield* WorkItems.WorkItemService;
      const sql = yield* SqlClient.SqlClient;
      const { item } = yield* create(service);
      const started = yield* service.mutate({
        type: "start",
        commandId: command("client-limits-start"),
        id: item.id,
        specRevision: 1,
        participants: [participant],
      });
      yield* service.drain();
      const execution = started.item.executions[0];
      assert.ok(execution);
      const current = test.projections.get(execution.threadId);
      assert.ok(current);
      test.projections.set(execution.threadId, {
        ...current,
        thread: { ...current.thread, runtimeMode: "full-access" },
      });
      yield* service.mutate(
        {
          type: "stop",
          commandId: command("client-limits-stop"),
          id: item.id,
          executionId: execution.id,
        },
        undefined,
        { runtimeMode: "approval-required", interactionMode: "default" },
      );
      yield* service.drain();
      assert.deepEqual(test.stopped, []);
      assert.notEqual((yield* service.get(item.id)).executions[0]?.status, "cancelled");
      const rows = yield* sql<{
        caller_thread_id: string | null;
        caller_limits_json: string;
      }>`SELECT caller_thread_id, caller_limits_json FROM work_item_outbox WHERE effect_type = 'stop'`;
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.caller_thread_id, null);
      assert.ok(rows[0]?.caller_limits_json.includes("approval-required"));
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect("does not replace a failed execution with a later unrelated successful run", () => {
  const test = setup();
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const { item } = yield* create(service);
    yield* service.mutate({
      type: "start",
      commandId: command("start"),
      id: item.id,
      specRevision: 1,
      participants: [participant],
    });
    yield* service.drain();
    const execution = (yield* service.get(item.id)).executions[0];
    assert.ok(execution);
    const current = test.projections.get(execution.threadId);
    const root = current?.runs[0];
    assert.ok(current && root);
    const unrelated = {
      ...root,
      id: RunId.make("unrelated-success"),
      userMessageId: MessageId.make("unrelated-request"),
      ordinal: 2,
      status: "completed",
      completedAt: DateTime.makeUnsafe(now),
    } as const;
    test.projections.set(execution.threadId, {
      ...current,
      runs: [{ ...root, status: "failed", completedAt: DateTime.makeUnsafe(now) }, unrelated],
      turnItems: [
        {
          id: TurnItemId.make("owned-failure"),
          threadId: execution.threadId,
          runId: root.id,
          nodeId: root.rootNodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "failed",
          title: null,
          startedAt: null,
          completedAt: DateTime.makeUnsafe(now),
          updatedAt: DateTime.makeUnsafe(now),
          type: "error",
          failure: {
            class: "validation_error",
            message: "Branch policy requires main.",
            code: null,
            retryable: false,
          },
        },
      ],
      messages: [
        {
          createdBy: "user",
          creationSource: "web",
          id: MessageId.make("unrelated-response"),
          threadId: execution.threadId,
          runId: unrelated.id,
          nodeId: null,
          role: "assistant",
          text: "A successful result for a different request",
          attachments: [],
          streaming: false,
          createdAt: DateTime.makeUnsafe(now),
          updatedAt: DateTime.makeUnsafe(now),
        },
      ],
    });
    yield* service.drain();
    const result = (yield* service.get(item.id)).executions[0];
    assert.equal(result?.status, "failed");
    assert.equal(result?.error, "Branch policy requires main.");
    assert.equal(result?.summary.includes("different request"), false);
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect(
  "follows explicit completion wakes while excluding a notification steered into an unrelated run",
  () => {
    const test = setup();
    return Effect.gen(function* () {
      const service = yield* WorkItems.WorkItemService;
      const { item } = yield* create(service);
      yield* service.mutate({
        type: "start",
        commandId: command("start"),
        id: item.id,
        specRevision: 1,
        participants: [participant],
      });
      yield* service.drain();
      const execution = (yield* service.get(item.id)).executions[0];
      assert.ok(execution);
      const current = test.projections.get(execution.threadId);
      const root = current?.runs[0];
      assert.ok(current && root);
      const wake = {
        ...root,
        id: RunId.make("owned-wake"),
        userMessageId: MessageId.make("wake-request"),
        ordinal: 2,
        status: "completed",
        completedAt: DateTime.makeUnsafe(now),
      } as const;
      const unrelated = {
        ...wake,
        id: RunId.make("unrelated-run"),
        userMessageId: MessageId.make("unrelated-request"),
        ordinal: 3,
      };
      const message = {
        createdBy: "agent",
        creationSource: "server",
        threadId: execution.threadId,
        nodeId: null,
        role: "user",
        text: "Completion notification",
        attachments: [],
        streaming: false,
        createdAt: DateTime.makeUnsafe(now),
        updatedAt: DateTime.makeUnsafe(now),
      } as const;
      const completion = { parentRunId: root.id, generation: 1, taskIds: [] };
      test.projections.set(execution.threadId, {
        ...current,
        runs: [
          { ...root, status: "completed", completedAt: DateTime.makeUnsafe(now) },
          wake,
          unrelated,
        ],
        messages: [
          { ...message, id: wake.userMessageId, runId: wake.id, delegatedCompletion: completion },
          {
            ...message,
            createdBy: "user",
            creationSource: "web",
            id: unrelated.userMessageId,
            runId: unrelated.id,
            text: "Unrelated request",
          },
          {
            ...message,
            id: MessageId.make("steered-completion"),
            runId: unrelated.id,
            delegatedCompletion: completion,
          },
          {
            ...message,
            id: MessageId.make("owned-response"),
            runId: wake.id,
            role: "assistant",
            text: "The owned final result",
          },
          {
            ...message,
            id: MessageId.make("unrelated-response"),
            runId: unrelated.id,
            role: "assistant",
            text: "An unrelated final result",
          },
        ],
      });
      yield* service.drain();
      const result = (yield* service.get(item.id)).executions[0];
      assert.equal(result?.status, "completed");
      assert.equal(result?.summary, "The owned final result");
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect("retains a stop conflict without interrupting an unrelated active run", () => {
  const test = setup();
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const sql = yield* SqlClient.SqlClient;
    const { item } = yield* create(service);
    yield* service.mutate({
      type: "start",
      commandId: command("start"),
      id: item.id,
      specRevision: 1,
      participants: [participant],
    });
    yield* service.drain();
    const execution = (yield* service.get(item.id)).executions[0];
    assert.ok(execution);
    const current = test.projections.get(execution.threadId);
    const root = current?.runs[0];
    assert.ok(current && root);
    const unrelated = {
      ...root,
      id: RunId.make("unrelated-running"),
      userMessageId: MessageId.make("unrelated-user"),
      ordinal: 2,
    };
    test.projections.set(execution.threadId, { ...current, runs: [root, unrelated] });
    yield* service.mutate({
      type: "stop",
      commandId: command("stop"),
      id: item.id,
      executionId: execution.id,
    });
    yield* service.drain();
    assert.equal(test.stopped.length, 0);
    assert.equal(
      test.projections.get(execution.threadId)?.runs.find((run) => run.id === unrelated.id)?.status,
      "running",
    );
    const stopped = (yield* service.get(item.id)).executions[0];
    assert.equal(stopped?.status, "recovering");
    assert.ok(stopped?.error?.includes("unrelated work"));
    assert.equal(
      (yield* sql<{
        count: number;
      }>`SELECT COUNT(*) AS count FROM work_item_outbox WHERE effect_type = 'stop'`)[0]?.count,
      1,
    );
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect(
  "freezes the selected workspace and checkpoint evidence without borrowing a later run's code",
  () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const test = setup(events);
      return yield* Effect.gen(function* () {
        const service = yield* WorkItems.WorkItemService;
        const { item } = yield* create(service);
        yield* service.mutate({
          type: "start",
          commandId: command("start"),
          id: item.id,
          specRevision: 1,
          participants: [participant],
        });
        yield* service.drain();
        const execution = (yield* service.get(item.id)).executions[0];
        assert.ok(execution);
        const current = test.projections.get(execution.threadId);
        const root = current?.runs[0];
        assert.ok(current && root);
        const scopeId = CheckpointScopeId.make("owned-scope");
        test.projections.set(execution.threadId, {
          ...current,
          thread: { ...current.thread, worktreePath: null },
          runs: [
            {
              ...root,
              status: "preparing",
              workspacePreparation: { type: "worktree", baseRef: "main" },
            },
          ],
        });
        yield* service.drain();
        assert.equal((yield* service.get(item.id)).executions[0]?.resolvedWorkspacePath, null);
        test.projections.set(execution.threadId, {
          ...current,
          thread: { ...current.thread, worktreePath: "/work/owned", branch: "feature/owned" },
        });
        yield* service.drain();
        const checkpointId = CheckpointId.make("owned-checkpoint");
        const checkpointRef = CheckpointRef.make("refs/t3/owned-checkpoint");
        const unrelated = {
          ...root,
          id: RunId.make("other-code-run"),
          userMessageId: MessageId.make("other-code-user"),
          ordinal: 2,
          status: "completed",
          completedAt: DateTime.makeUnsafe(now),
        } as const;
        test.projections.set(execution.threadId, {
          ...current,
          runs: [{ ...root, status: "completed", completedAt: DateTime.makeUnsafe(now) }],
        });
        yield* service.drain();
        assert.equal((yield* service.get(item.id)).executions[0]?.status, "completed");
        assert.isNull((yield* service.get(item.id)).executions[0]?.checkpointRef);
        test.projections.set(execution.threadId, {
          ...current,
          thread: {
            ...current.thread,
            worktreePath: "/work/unrelated",
            branch: "feature/unrelated",
          },
          runs: [
            { ...root, status: "completed", completedAt: DateTime.makeUnsafe(now) },
            unrelated,
          ],
          checkpointScopes: [
            {
              id: scopeId,
              threadId: execution.threadId,
              runId: root.id,
              nodeId: NodeId.make("root"),
              parentScopeId: null,
              providerThreadId: null,
              kind: "root_run",
              ordinalWithinParent: 1,
              advancesAppRunCount: true,
              cwd: "/work/owned",
              createdAt: DateTime.makeUnsafe(now),
            },
          ],
          checkpoints: [
            {
              id: checkpointId,
              threadId: execution.threadId,
              scopeId,
              runId: root.id,
              nodeId: NodeId.make("root"),
              parentCheckpointId: null,
              ordinalWithinScope: 1,
              appRunOrdinal: 1,
              ref: checkpointRef,
              status: "ready",
              files: [],
              capturedAt: DateTime.makeUnsafe(now),
            },
            {
              id: CheckpointId.make("unrelated-checkpoint"),
              threadId: execution.threadId,
              scopeId,
              runId: unrelated.id,
              nodeId: NodeId.make("other-node"),
              parentCheckpointId: null,
              ordinalWithinScope: 2,
              appRunOrdinal: 2,
              ref: CheckpointRef.make("refs/t3/unrelated-checkpoint"),
              status: "ready",
              files: [],
              capturedAt: DateTime.makeUnsafe("2026-11-09T02:00:00Z"),
            },
          ],
        });
        const captured = test.projections.get(execution.threadId)?.checkpoints[0];
        assert.ok(captured);
        yield* Queue.offer(events, {
          id: EventId.make("late-checkpoint-event"),
          type: "checkpoint.captured",
          threadId: execution.threadId,
          occurredAt: DateTime.makeUnsafe(now),
          payload: captured,
        });
        const observed = yield* service.subscribeList({ id: item.id }).pipe(
          Stream.filter((result) => result.item?.executions[0]?.checkpointRef === checkpointRef),
          Stream.runHead,
        );
        assert.isTrue(observed._tag === "Some");
        const finished = yield* service.get(item.id);
        assert.equal(finished.executions[0]?.resolvedWorkspacePath, "/work/owned");
        assert.equal(finished.executions[0]?.branch, "feature/owned");
        assert.equal(finished.executions[0]?.checkpointRef, checkpointRef);
        const submitted = yield* service.mutate({
          type: "submit",
          commandId: command("submit-evidence"),
          id: item.id,
          expectedVersion: finished.version,
          specRevision: 1,
          executionIds: [execution.id],
          summary: "Selected the owned delivery",
          artifacts: [],
        });
        assert.equal(
          submitted.item.submission?.executionEvidence?.[0]?.checkpointRef,
          checkpointRef,
        );
        assert.equal(
          submitted.item.submission?.executionEvidence?.[0]?.workspacePath,
          "/work/owned",
        );
        test.projections.set(execution.threadId, {
          ...current,
          thread: {
            ...current.thread,
            worktreePath: "/work/changed-again",
            branch: "another-branch",
          },
        });
        yield* service.drain();
        assert.equal(
          (yield* service.get(item.id)).submission?.executionEvidence?.[0]?.branch,
          "feature/owned",
        );
      }).pipe(Effect.provide(test.layer), Effect.scoped);
    }),
);

it.effect(
  "generates a work item draft from conversation messages and validates project ownership",
  () => {
    const test = setup();
    const threadId = ThreadId.make("draft-source");
    const otherThreadId = ThreadId.make("draft-other-project");
    const base = projection(threadId);
    test.projections.set(threadId, {
      ...base,
      thread: { ...base.thread, title: "Fix issue creation" },
      messages: [
        {
          createdBy: "user",
          creationSource: "web",
          id: MessageId.make("m1"),
          threadId,
          runId: null,
          nodeId: null,
          role: "user",
          text: "Direct form should auto-fill from the thread",
          attachments: [],
          streaming: false,
          createdAt: DateTime.makeUnsafe(now),
          updatedAt: DateTime.makeUnsafe(now),
        },
        {
          createdBy: "agent",
          creationSource: "provider",
          id: MessageId.make("m2"),
          threadId,
          runId: null,
          nodeId: null,
          role: "assistant",
          text: "Still streaming",
          attachments: [],
          streaming: true,
          createdAt: DateTime.makeUnsafe(now),
          updatedAt: DateTime.makeUnsafe(now),
        },
      ],
    });
    const other = projection(otherThreadId);
    test.projections.set(otherThreadId, {
      ...other,
      thread: { ...other.thread, projectId: ProjectId.make("other-project") },
    });
    return Effect.gen(function* () {
      const service = yield* WorkItems.WorkItemService;
      const draft = yield* service.generateDraft({
        projectId,
        threadId,
        context: "Extra user note",
      });
      assert.equal(draft.title, "Draft");
      assert.equal(test.draftRequests.length, 1);
      assert.include(test.draftRequests[0]!.context, "Conversation title: Fix issue creation");
      assert.include(
        test.draftRequests[0]!.context,
        "user: Direct form should auto-fill from the thread",
      );
      assert.notInclude(test.draftRequests[0]!.context, "Still streaming");
      assert.include(test.draftRequests[0]!.context, "Extra user note");

      const wrongProject = yield* Effect.result(
        service.generateDraft({ projectId, threadId: otherThreadId }),
      );
      assert.equal(wrongProject._tag, "Failure");
      const emptyContext = yield* Effect.result(
        service.generateDraft({ projectId, context: "   " }),
      );
      assert.equal(emptyContext._tag, "Failure");
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect("rejects a soft-deleted conversation when generating a draft", () => {
  const test = setup();
  const threadId = ThreadId.make("draft-deleted");
  const base = projection(threadId);
  test.projections.set(threadId, {
    ...base,
    thread: { ...base.thread, deletedAt: DateTime.makeUnsafe(now) },
  });
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const failure = yield* Effect.flip(
      service.generateDraft({ projectId, threadId, context: "Extra user note" }),
    );
    assert.equal(failure._tag, "WorkItemError");
    assert.equal(failure.code, "not_found");
    assert.deepEqual(test.draftRequests, []);
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect("keeps the conversation title and the transcript tail within the context limit", () => {
  const test = setup();
  const threadId = ThreadId.make("draft-long-transcript");
  const base = projection(threadId);
  const longText = `TRANSCRIPT_HEAD${"x".repeat(20_000)}TRANSCRIPT_TAIL`;
  test.projections.set(threadId, {
    ...base,
    thread: { ...base.thread, title: "Fix issue creation" },
    messages: [
      {
        createdBy: "user",
        creationSource: "web",
        id: MessageId.make("long-message"),
        threadId,
        runId: null,
        nodeId: null,
        role: "user",
        text: longText,
        attachments: [],
        streaming: false,
        createdAt: DateTime.makeUnsafe(now),
        updatedAt: DateTime.makeUnsafe(now),
      },
    ],
  });
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    yield* service.generateDraft({
      projectId,
      threadId,
      context: "Extra user note",
    });
    assert.equal(test.draftRequests.length, 1);
    const context = test.draftRequests[0]!.context;
    assert.isAtMost(context.length, 7_000);
    assert.isTrue(context.startsWith("Conversation title: Fix issue creation"));
    assert.include(context, "TRANSCRIPT_HEAD");
    assert.include(context, "[...]");
    assert.include(context, "TRANSCRIPT_TAIL");
    assert.include(context, "Additional context:\nExtra user note");
    assert.isTrue(context.endsWith("Additional context:\nExtra user note"));
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect("binds a zero-form Todo to a launched thread and archives it reversibly", () =>
  Effect.gen(function* () {
    const test = setup();
    const threadId = ThreadId.make("todo-thread");
    test.projections.set(threadId, projection(threadId));
    yield* Effect.gen(function* () {
      const service = yield* WorkItems.WorkItemService;
      const todo = (yield* create(service, "todo")).item;
      assert.equal(todo.status, "todo");
      assert.isUndefined(todo.delivery);

      const attached = yield* service.attachTodoThread({
        id: todo.id,
        projectId,
        threadId,
        title: "Todo thread",
      });
      assert.equal(attached.status, "in_progress");
      assert.equal(attached.projectId, projectId);
      assert.deepEqual(
        attached.sources.map((source) => source.threadId),
        [threadId],
      );

      const active = yield* service.listActiveFull(100);
      assert.isTrue(active.some((item) => item.id === todo.id));

      const archived = yield* service.archiveTodo({ id: todo.id, archived: true });
      assert.isTrue(archived.archived);
      assert.isFalse((yield* service.listActiveFull(100)).some((item) => item.id === todo.id));

      const unarchived = yield* service.archiveTodo({ id: todo.id, archived: false });
      assert.isFalse(unarchived.archived);
      assert.isTrue((yield* service.listActiveFull(100)).some((item) => item.id === todo.id));
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  }),
);

it.effect("synchronizes the project column when a Todo is rebound to another project", () => {
  const test = setup();
  const targetProjectId = ProjectId.make("project:target");
  const threadId = ThreadId.make("todo-rebind-thread");
  const base = projection(threadId);
  test.projections.set(threadId, {
    ...base,
    thread: { ...base.thread, projectId: targetProjectId },
  });
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const todo = (yield* create(service, "rebind")).item;
    const attached = yield* service.attachTodoThread({
      id: todo.id,
      projectId: targetProjectId,
      threadId,
      title: "Rebound Todo",
    });
    assert.equal(attached.projectId, targetProjectId);
    const listed = yield* service.list({ projectId: targetProjectId });
    assert.isTrue(listed.items.some((item) => item.id === todo.id));
    const todos = yield* service.listTodos({ projectId: targetProjectId });
    assert.deepEqual(
      todos.map((item) => item.id),
      [todo.id],
    );
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect("filters Todos in SQL so newer delivery items never crowd them out", () => {
  const test = setup();
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    yield* TestClock.setTime(Date.parse("2026-11-09T01:00:00.000Z"));
    const todo = (yield* create(service, "crowded-todo")).item;
    for (const [suffix, at] of [
      ["100", "2026-11-09T02:00:00.000Z"],
      ["200", "2026-11-09T03:00:00.000Z"],
      ["300", "2026-11-09T04:00:00.000Z"],
    ] as const) {
      yield* TestClock.setTime(Date.parse(at));
      const { item } = yield* create(service, suffix);
      yield* service.mutate({
        type: "link_issue",
        commandId: command(`${suffix}-link`),
        id: item.id,
        expectedVersion: item.version,
        issue: {
          provider: "github",
          repository: "acme/app",
          id: suffix,
          url: `https://github.com/acme/app/issues/${suffix}`,
        },
      });
    }
    const todos = yield* service.listTodos({ limit: 2 });
    assert.deepEqual(
      todos.map((item) => item.id),
      [todo.id],
    );
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect(
  "does not emit subscribeList updates or trigger refreshExecutions on idempotent mutate replay",
  () => {
    const test = setup();
    return Effect.gen(function* () {
      const service = yield* WorkItems.WorkItemService;
      const { item } = yield* create(service, "replay-item");
      const started = yield* service.mutate({
        type: "start",
        commandId: command("replay-start"),
        id: item.id,
        specRevision: 1,
        participants: [participant],
      });
      yield* service.drain();
      yield* TestClock.adjust("0 seconds");

      const emissions = yield* Queue.unbounded<WorkItemListResult>();
      yield* service.subscribeList({ projectId }).pipe(
        Stream.runForEach((result) => Queue.offer(emissions, result)),
        Effect.forkScoped,
      );
      const initial = yield* Queue.take(emissions);
      assert.equal(initial.items[0]?.title, "Implement board");
      const readsBeforeReplay = test.threadRecordReads.length;

      const replayed = yield* service.mutate({
        type: "start",
        commandId: command("replay-start"),
        id: item.id,
        specRevision: 1,
        participants: [participant],
      });
      assert.equal(replayed.item.version, started.item.version);
      yield* TestClock.adjust("0 seconds");

      assert.equal(test.threadRecordReads.length, readsBeforeReplay);
      assert.equal(yield* Queue.size(emissions), 0);

      const latest = yield* service.get(item.id);
      yield* service.mutate({
        type: "update",
        commandId: command("replay-rename"),
        id: item.id,
        expectedVersion: latest.version,
        title: "Updated board",
        description: latest.description,
        constraints: latest.constraints,
        acceptanceCriteria: latest.acceptanceCriteria,
        priority: latest.priority,
        sources: latest.sources,
      });
      const updated = yield* Queue.take(emissions);
      assert.equal(updated.items[0]?.title, "Updated board");

      // Replay still wakes pending recovery when an earlier outbox effect remains unconsumed.
      const recoverable = (yield* create(service, "replay-recover-item")).item;
      test.failures.shell = true;
      test.failures.launch = true;
      yield* service.mutate({
        type: "start",
        commandId: command("replay-recover-start"),
        id: recoverable.id,
        specRevision: 1,
        participants: [participant],
      });
      yield* service.drain();
      yield* TestClock.adjust("0 seconds");
      assert.equal((yield* service.get(recoverable.id)).executions[0]?.status, "recovering");
      test.failures.shell = false;
      test.failures.launch = false;
      yield* TestClock.adjust("0 seconds");
      assert.equal((yield* service.get(recoverable.id)).executions[0]?.status, "recovering");

      const recovered = service.subscribeList({ id: recoverable.id }).pipe(
        Stream.filter((result) => result.item?.executions[0]?.status === "running"),
        Stream.runHead,
      );
      const recoverFiber = yield* Effect.forkScoped(recovered);
      yield* service.mutate({
        type: "start",
        commandId: command("replay-recover-start"),
        id: recoverable.id,
        specRevision: 1,
        participants: [participant],
      });
      const recoveredResult = yield* Fiber.join(recoverFiber);
      assert.isTrue(recoveredResult._tag === "Some");
      assert.equal((yield* service.get(recoverable.id)).executions[0]?.status, "running");
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect(
  "skips subscribeList notifications for no-op drain and archiveTodo calls while emitting real changes",
  () => {
    const test = setup();
    return Effect.gen(function* () {
      const service = yield* WorkItems.WorkItemService;
      const todo = (yield* create(service, "noop-todo")).item;
      const active = (yield* create(service, "noop-active")).item;
      yield* service.mutate({
        type: "start",
        commandId: command("noop-start"),
        id: active.id,
        specRevision: 1,
        participants: [participant],
      });
      yield* service.drain();
      yield* TestClock.adjust("0 seconds");

      const emissions = yield* Queue.unbounded<WorkItemListResult>();
      yield* service.subscribeList({ projectId }).pipe(
        Stream.runForEach((result) => Queue.offer(emissions, result)),
        Effect.forkScoped,
      );
      const initial = yield* Queue.take(emissions);
      assert.equal(initial.items.length, 2);

      yield* service.drain();
      const unchangedTodo = yield* service.archiveTodo({ id: todo.id, archived: false });
      assert.isFalse(unchangedTodo.archived);
      yield* TestClock.adjust("0 seconds");

      assert.equal(yield* Queue.size(emissions), 0);

      yield* service.archiveTodo({ id: todo.id, archived: true });
      const archivedEmission = yield* Queue.take(emissions);
      assert.isTrue(archivedEmission.items.find((entry) => entry.id === todo.id)?.archived);

      const execution = (yield* service.get(active.id)).executions[0];
      assert.ok(execution);
      const current = test.projections.get(execution.threadId);
      const root = current?.runs[0];
      assert.ok(current && root);
      test.projections.set(execution.threadId, {
        ...current,
        runs: [{ ...root, status: "completed", completedAt: DateTime.makeUnsafe(now) }],
      });
      yield* service.drain();
      const completedEmission = yield* Queue.take(emissions);
      assert.equal(
        completedEmission.items.find((entry) => entry.id === active.id)?.activeExecutionCount,
        0,
      );
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect(
  "treats an externally completed ONES issue as complete and blocks automatic delivery launches",
  () => {
    const test = setup();
    return Effect.gen(function* () {
      const service = yield* WorkItems.WorkItemService;
      const sql = yield* SqlClient.SqlClient;
      const { item } = yield* create(service, "external-done");
      const linked = yield* service.mutate({
        type: "link_issue",
        commandId: command("external-done-link"),
        id: item.id,
        expectedVersion: item.version,
        issue: {
          provider: "meituan",
          repository: "123",
          id: "1",
          url: "https://mep.sankuai.com/app/ones/space/123/workItem/requirement/detail/1",
        },
      });
      const pr = "https://github.com/acme/app/pull/1";
      const scoped = yield* service.mutate({
        type: "delivery_scope",
        commandId: command("external-done-scope"),
        id: item.id,
        expectedVersion: linked.item.version,
        requiredPullRequests: [pr],
        changedServices: [{ appkey: "acme.api", target: "prod", revision: pr }],
      });
      const confirmed = yield* service.mutate({
        type: "confirm_scope",
        commandId: command("external-done-confirm"),
        id: item.id,
        expectedVersion: scoped.item.version,
        scopeRevision: scoped.item.delivery!.scope.revision,
      });
      const recorded = yield* service.recordDelivery(item.id, confirmed.item.version, {
        ...confirmed.item.delivery!,
        externalStateCategory: "done",
        evidence: {
          ...confirmed.item.delivery!.evidence,
          pullRequests: [{ url: pr, merged: true }],
        },
      });
      const listed = yield* service.list({ projectId, id: item.id });
      const summary = listed.items[0]?.deliverySummary;
      assert.equal(summary?.progress, "delivery_complete");
      assert.equal(summary?.synced, true);
      assert.equal(summary?.error, null);
      assert.equal(summary?.releasedServices, 0);
      assert.equal(summary?.changedServices, 1);

      const refused = yield* Effect.result(
        service.mutate({
          type: "start",
          commandId: command("external-done-start"),
          id: item.id,
          specRevision: recorded.specRevision,
          deliveryRevision: recorded.delivery!.scope.revision,
          participants: [{ ...participant }],
        }),
      );
      assert.equal(refused._tag, "Failure");
      if (refused._tag === "Failure") {
        assert.equal(refused.failure.code, "invalid_state");
        assert.equal(refused.failure.message, "The external issue is already completed.");
      }
      assert.equal((yield* service.get(item.id)).executions.length, 0);

      const executionId = WorkItemExecutionId.make("residual-mcm");
      const seeded: WorkItem = {
        ...recorded,
        executions: [
          {
            id: executionId,
            workItemId: item.id,
            threadId: ThreadId.make("residual-mcm-thread"),
            runId: null,
            assignment: "Create MCM plan",
            prompt: "Create MCM plan",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            workspaceStrategy: { type: "root" },
            specRevision: recorded.specRevision,
            deliveryRevision: recorded.delivery!.scope.revision,
            specSnapshot: {
              description: recorded.description,
              constraints: recorded.constraints,
              acceptanceCriteria: recorded.acceptanceCriteria,
            },
            status: "queued",
            summary: "",
            artifacts: [],
            submitted: false,
            stopRequested: false,
            error: null,
            createdAt: now,
            updatedAt: now,
          },
        ],
        version: recorded.version + 1,
      };
      const encodeItem = Schema.encodeEffect(Schema.fromJsonString(WorkItem));
      yield* sql`UPDATE work_items SET item_json = ${yield* encodeItem(seeded)}, active_count = 1 WHERE id = ${item.id}`;
      yield* sql`INSERT INTO work_item_outbox (execution_id, work_item_id, effect_type, command_id) VALUES (${executionId}, ${item.id}, 'launch', 'work-item:residual-mcm:launch')`;
      yield* service.drain();
      const afterDrain = yield* service.get(item.id);
      assert.equal(afterDrain.executions[0]?.status, "cancelled");
      assert.equal(afterDrain.executions[0]?.error, "The external issue is already completed.");
      assert.equal(test.launched.length, 0);
      const outbox = yield* sql<{
        found: number;
      }>`SELECT 1 AS found FROM work_item_outbox WHERE execution_id = ${executionId}`;
      assert.equal(outbox.length, 0);
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

const autoCloseDeliveryItem = (
  service: WorkItems.WorkItemService["Service"],
  suffix: string,
  issueId = "1",
) =>
  Effect.gen(function* () {
    const { item } = yield* create(service, suffix);
    const linked = yield* service.mutate({
      type: "link_issue",
      commandId: command(`${suffix}-link`),
      id: item.id,
      expectedVersion: item.version,
      issue: {
        provider: "github",
        repository: "acme/app",
        id: issueId,
        url: `https://github.com/acme/app/issues/${issueId}`,
      },
    });
    const pr = "https://github.com/acme/app/pull/1";
    const scoped = yield* service.mutate({
      type: "delivery_scope",
      commandId: command(`${suffix}-scope`),
      id: item.id,
      expectedVersion: linked.item.version,
      requiredPullRequests: [pr],
      changedServices: [],
    });
    const confirmed = yield* service.mutate({
      type: "confirm_scope",
      commandId: command(`${suffix}-confirm`),
      id: item.id,
      expectedVersion: scoped.item.version,
      scopeRevision: scoped.item.delivery!.scope.revision,
    });
    const closed = yield* service.recordDelivery(item.id, confirmed.item.version, {
      ...confirmed.item.delivery!,
      syncedRevision: confirmed.item.delivery!.scope.revision,
      externalStateCategory: "done",
      evidence: {
        ...confirmed.item.delivery!.evidence,
        pullRequests: [{ url: pr, merged: true }],
      },
    });
    return { item, pr, closed };
  });

it.effect(
  "closes delivery work items as done without faking acceptance and rolls back anomalies",
  () => {
    const test = setup();
    return Effect.gen(function* () {
      const service = yield* WorkItems.WorkItemService;
      const { item, pr, closed } = yield* autoCloseDeliveryItem(service, "auto-close");
      assert.equal(closed.status, "done");
      assert.equal(closed.acceptedAt, null);

      const anomaly = yield* service.recordDelivery(item.id, closed.version, {
        ...closed.delivery!,
        evidence: {
          ...closed.delivery!.evidence,
          anomaly: "Deployment rolled back",
        },
      });
      assert.equal(anomaly.status, "in_progress");
      assert.equal(anomaly.acceptedAt, null);

      const recovered = yield* service.recordDelivery(item.id, anomaly.version, {
        ...anomaly.delivery!,
        evidence: { ...anomaly.delivery!.evidence, anomaly: null },
      });
      assert.equal(recovered.status, "done");

      const reopened = yield* service.recordDelivery(item.id, recovered.version, {
        ...recovered.delivery!,
        syncedRevision: undefined,
        externalStateCategory: "todo",
        scope: { ...recovered.delivery!.scope, confirmedRevision: null },
        evidence: {
          ...recovered.delivery!.evidence,
          pullRequests: [{ url: pr, merged: false }],
        },
      });
      assert.equal(reopened.status, "in_progress");
      assert.equal(reopened.acceptedAt, null);
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect(
  "rolls back automatically closed items on delivery commands and allows a later start",
  () => {
    const test = setup();
    return Effect.gen(function* () {
      const service = yield* WorkItems.WorkItemService;
      const sql = yield* SqlClient.SqlClient;

      const scoped = yield* autoCloseDeliveryItem(service, "cmd-scope", "2");
      const afterScope = yield* service.mutate({
        type: "delivery_scope",
        commandId: command("cmd-scope-change"),
        id: scoped.item.id,
        expectedVersion: scoped.closed.version,
        requiredPullRequests: ["https://github.com/acme/app/pull/2"],
        changedServices: [],
      });
      assert.equal(afterScope.item.status, "in_progress");
      const startedAfterScope = yield* service.mutate({
        type: "start",
        commandId: command("cmd-scope-start"),
        id: scoped.item.id,
        specRevision: afterScope.item.specRevision,
        participants: [{ ...participant }],
      });
      assert.equal(startedAfterScope.item.executions.length, 1);

      const exception = yield* autoCloseDeliveryItem(service, "cmd-exception", "3");
      const afterException = yield* service.mutate({
        type: "delivery_exception",
        commandId: command("cmd-exception-report"),
        id: exception.item.id,
        expectedVersion: exception.closed.version,
        reason: "Deployment rolled back",
      });
      assert.equal(afterException.item.status, "in_progress");
      assert.ok(afterException.item.delivery?.evidence.anomaly);
      const startedAfterException = yield* service.mutate({
        type: "start",
        commandId: command("cmd-exception-start"),
        id: exception.item.id,
        specRevision: afterException.item.specRevision,
        participants: [{ ...participant }],
      });
      assert.equal(startedAfterException.item.executions.length, 1);

      const reopen = yield* autoCloseDeliveryItem(service, "cmd-reopen", "4");
      const encodeItem = Schema.encodeEffect(Schema.fromJsonString(WorkItem));
      const seeded: WorkItem = {
        ...reopen.closed,
        version: reopen.closed.version + 1,
        delivery: {
          ...reopen.closed.delivery!,
          evidence: {
            ...reopen.closed.delivery!.evidence,
            anomaly: "The external issue was reopened.",
          },
        },
      };
      yield* sql`UPDATE work_items SET item_json = ${yield* encodeItem(seeded)} WHERE id = ${seeded.id}`;
      const afterReopen = yield* service.mutate({
        type: "reopen_delivery",
        commandId: command("cmd-reopen-delivery"),
        id: seeded.id,
        expectedVersion: seeded.version,
        state: "open",
      });
      assert.equal(afterReopen.item.status, "in_progress");
      const startedAfterReopen = yield* service.mutate({
        type: "start",
        commandId: command("cmd-reopen-start"),
        id: seeded.id,
        specRevision: afterReopen.item.specRevision,
        participants: [{ ...participant }],
      });
      assert.equal(startedAfterReopen.item.executions.length, 1);
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

const encodeWorkItemForTest = Schema.encodeEffect(Schema.fromJsonString(WorkItem));

const createMeituanDelivery = (
  service: WorkItems.WorkItemService["Service"],
  suffix: string,
  options: {
    readonly sources?: WorkItem["sources"];
    readonly merged?: boolean;
    readonly issueId?: string;
    readonly planIds?: ReadonlyArray<string>;
  } = {},
) =>
  Effect.gen(function* () {
    const created = yield* service.mutate({
      type: "create",
      commandId: command(`${suffix}-create`),
      projectId,
      title: "Deliver Meituan requirement",
      description: "Ship it",
      constraints: [],
      acceptanceCriteria: [],
      priority: "P1",
      sources: options.sources ?? [],
    });
    const issueId = options.issueId ?? "1";
    const linked = yield* service.mutate({
      type: "link_issue",
      commandId: command(`${suffix}-link`),
      id: created.item.id,
      expectedVersion: created.item.version,
      issue: {
        provider: "meituan",
        repository: "123",
        id: issueId,
        url: `https://mep.sankuai.com/app/ones/space/123/workItem/requirement/detail/${issueId}`,
      },
    });
    const pr = "https://github.com/acme/app/pull/1";
    const scoped = yield* service.mutate({
      type: "delivery_scope",
      commandId: command(`${suffix}-scope`),
      id: created.item.id,
      expectedVersion: linked.item.version,
      requiredPullRequests: [pr],
      changedServices: [{ appkey: "acme.api", target: "prod", revision: pr }],
    });
    const confirmed = yield* service.mutate({
      type: "confirm_scope",
      commandId: command(`${suffix}-confirm`),
      id: created.item.id,
      expectedVersion: scoped.item.version,
      scopeRevision: scoped.item.delivery!.scope.revision,
    });
    const delivered = yield* service.recordDelivery(created.item.id, confirmed.item.version, {
      ...confirmed.item.delivery!,
      evidence: {
        ...confirmed.item.delivery!.evidence,
        pullRequests: [{ url: pr, merged: options.merged ?? true }],
        planIds: [...(options.planIds ?? [])],
      },
    });
    return { item: delivered, pr, revision: delivered.delivery!.scope.revision };
  });

const createGithubDelivery = (
  service: WorkItems.WorkItemService["Service"],
  suffix: string,
  issueId = "1",
) =>
  Effect.gen(function* () {
    const created = yield* create(service, suffix);
    const linked = yield* service.mutate({
      type: "link_issue",
      commandId: command(`${suffix}-link`),
      id: created.item.id,
      expectedVersion: created.item.version,
      issue: {
        provider: "github",
        repository: "acme/app",
        id: issueId,
        url: `https://github.com/acme/app/issues/${issueId}`,
      },
    });
    const pr = "https://github.com/acme/app/pull/1";
    const scoped = yield* service.mutate({
      type: "delivery_scope",
      commandId: command(`${suffix}-scope`),
      id: created.item.id,
      expectedVersion: linked.item.version,
      requiredPullRequests: [pr],
      changedServices: [],
    });
    const confirmed = yield* service.mutate({
      type: "confirm_scope",
      commandId: command(`${suffix}-confirm`),
      id: created.item.id,
      expectedVersion: scoped.item.version,
      scopeRevision: scoped.item.delivery!.scope.revision,
    });
    const delivered = yield* service.recordDelivery(created.item.id, confirmed.item.version, {
      ...confirmed.item.delivery!,
      evidence: {
        ...confirmed.item.delivery!.evidence,
        pullRequests: [{ url: pr, merged: true }],
      },
    });
    return { item: delivered, pr, revision: delivered.delivery!.scope.revision };
  });

it.effect("validates skip_release and requires the owner client", () => {
  const test = setup(
    undefined,
    undefined,
    ServerSettings.layerTest({ meituanIntegrationEnabled: true }),
  );
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const expectRejected = (
      effect: Effect.Effect<unknown, { readonly message: string; readonly code: string }>,
      message: string,
      code = "invalid_state",
    ) =>
      Effect.gen(function* () {
        const result = yield* Effect.result(effect);
        assert.equal(result._tag, "Failure");
        if (result._tag === "Failure") {
          assert.equal(result.failure.message, message);
          assert.equal(result.failure.code, code);
        }
      });

    const github = yield* createGithubDelivery(service, "skip-github", "1");
    yield* expectRejected(
      service.mutate({
        type: "skip_release",
        commandId: command("skip-github-cmd"),
        id: github.item.id,
        expectedVersion: github.item.version,
        scopeRevision: github.revision,
      }),
      "Skipping release is only available for ONES deliveries.",
    );

    const created = yield* create(service, "skip-unconfirmed");
    const unconfirmedLinked = yield* service.mutate({
      type: "link_issue",
      commandId: command("skip-unconfirmed-link"),
      id: created.item.id,
      expectedVersion: created.item.version,
      issue: {
        provider: "meituan",
        repository: "123",
        id: "2",
        url: "https://mep.sankuai.com/app/ones/space/123/workItem/requirement/detail/2",
      },
    });
    const unconfirmedScoped = yield* service.mutate({
      type: "delivery_scope",
      commandId: command("skip-unconfirmed-scope"),
      id: created.item.id,
      expectedVersion: unconfirmedLinked.item.version,
      requiredPullRequests: ["https://github.com/acme/app/pull/1"],
      changedServices: [
        {
          appkey: "acme.api",
          target: "prod",
          revision: "https://github.com/acme/app/pull/1",
        },
      ],
    });
    yield* expectRejected(
      service.mutate({
        type: "skip_release",
        commandId: command("skip-unconfirmed-cmd"),
        id: created.item.id,
        expectedVersion: unconfirmedScoped.item.version,
        scopeRevision: unconfirmedScoped.item.delivery!.scope.revision,
      }),
      "Confirm the current delivery scope first.",
    );

    const unmerged = yield* createMeituanDelivery(service, "skip-unmerged", {
      issueId: "3",
      merged: false,
    });
    yield* expectRejected(
      service.mutate({
        type: "skip_release",
        commandId: command("skip-unmerged-cmd"),
        id: unmerged.item.id,
        expectedVersion: unmerged.item.version,
        scopeRevision: unmerged.revision,
      }),
      "Wait for every required pull request to merge before skipping release.",
    );

    const merged = yield* createMeituanDelivery(service, "skip-merged", { issueId: "4" });
    yield* expectRejected(
      service.mutate({
        type: "skip_release",
        commandId: command("skip-wrong-scope-cmd"),
        id: merged.item.id,
        expectedVersion: merged.item.version,
        scopeRevision: merged.revision + 1,
      }),
      "Skip release for the current delivery scope.",
    );
    yield* expectRejected(
      service.mutate(
        {
          type: "skip_release",
          commandId: command("skip-agent-cmd"),
          id: merged.item.id,
          expectedVersion: merged.item.version,
          scopeRevision: merged.revision,
        },
        ThreadId.make("agent-thread"),
      ),
      "This action requires the task owner's client.",
      "invalid_request",
    );

    const anomalous = yield* service.recordDelivery(merged.item.id, merged.item.version, {
      ...merged.item.delivery!,
      evidence: { ...merged.item.delivery!.evidence, anomaly: "Deployment rolled back" },
    });
    yield* expectRejected(
      service.mutate({
        type: "skip_release",
        commandId: command("skip-anomaly-cmd"),
        id: merged.item.id,
        expectedVersion: anomalous.version,
        scopeRevision: merged.revision,
      }),
      "Resolve the delivery exception first.",
    );

    const anomalousClean = yield* service.recordDelivery(merged.item.id, anomalous.version, {
      ...anomalous.delivery!,
      evidence: { ...anomalous.delivery!.evidence, anomaly: null },
    });
    const skipped = yield* service.mutate({
      type: "skip_release",
      commandId: command("skip-valid-cmd"),
      id: merged.item.id,
      expectedVersion: anomalousClean.version,
      scopeRevision: merged.revision,
    });
    assert.equal(skipped.item.delivery?.releaseSkippedRevision, merged.revision);
    assert.isNull(skipped.item.delivery?.syncError ?? null);
    assert.equal(skipped.item.status, "todo");
    yield* expectRejected(
      service.mutate({
        type: "skip_release",
        commandId: command("skip-repeat-cmd"),
        id: merged.item.id,
        expectedVersion: skipped.item.version,
        scopeRevision: merged.revision,
      }),
      "Release was already skipped for this delivery.",
    );
    yield* expectRejected(
      service.mutate({
        type: "start",
        commandId: command("skip-start-cmd"),
        id: merged.item.id,
        specRevision: skipped.item.specRevision,
        deliveryRevision: merged.revision,
        participants: [{ ...participant }],
      }),
      "Release was skipped for this delivery.",
    );
    const scopedAgain = yield* service.mutate({
      type: "delivery_scope",
      commandId: command("skip-rescope-cmd"),
      id: merged.item.id,
      expectedVersion: skipped.item.version,
      requiredPullRequests: [merged.pr],
      changedServices: [{ appkey: "acme.api", target: "prod", revision: merged.pr }],
    });
    assert.isUndefined(scopedAgain.item.delivery?.releaseSkippedRevision);
    assert.equal(scopedAgain.item.delivery?.scope.revision, merged.revision + 1);

    const done = yield* createMeituanDelivery(service, "skip-done", { issueId: "5" });
    const closed = yield* service.recordDelivery(done.item.id, done.item.version, {
      ...done.item.delivery!,
      syncedRevision: done.revision,
      externalStateCategory: "done",
    });
    assert.equal(closed.status, "done");
    yield* expectRejected(
      service.mutate({
        type: "skip_release",
        commandId: command("skip-done-cmd"),
        id: done.item.id,
        expectedVersion: closed.version,
        scopeRevision: done.revision,
      }),
      "This task is already complete.",
    );
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect.each([
  {
    label: "meituanIntegrationEnabled=false",
    overrides: { meituanIntegrationEnabled: false },
  },
  {
    label: "meituanRequirementsEnabled=false",
    overrides: { meituanIntegrationEnabled: true, meituanRequirementsEnabled: false },
  },
] as const)(
  "rejects skip_release when the Meituan requirements integration is disabled ($label)",
  ({ label, overrides }) => {
    const test = setup(undefined, undefined, ServerSettings.layerTest(overrides));
    return Effect.gen(function* () {
      const service = yield* WorkItems.WorkItemService;
      const merged = yield* createMeituanDelivery(service, `skip-disabled-${label}`, {
        issueId: "9",
      });
      const result = yield* Effect.result(
        service.mutate({
          type: "skip_release",
          commandId: command(`skip-disabled-cmd-${label}`),
          id: merged.item.id,
          expectedVersion: merged.item.version,
          scopeRevision: merged.revision,
        }),
      );
      assert.equal(result._tag, "Failure");
      if (result._tag === "Failure") {
        assert.equal(result.failure.code, "invalid_state");
        assert.equal(result.failure.message, "Enable the Meituan requirements integration first.");
      }
      const current = yield* service.get(merged.item.id);
      assert.isUndefined(current.delivery?.releaseSkippedRevision);
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect(
  "skip_release stops active MCM runs, cancels queued launches, and reports delivery summaries",
  () => {
    const test = setup(
      undefined,
      undefined,
      ServerSettings.layerTest({ meituanIntegrationEnabled: true }),
    );
    return Effect.gen(function* () {
      const service = yield* WorkItems.WorkItemService;
      const sql = yield* SqlClient.SqlClient;
      const merged = yield* createMeituanDelivery(service, "skip-active", { issueId: "1" });
      yield* service.mutate({
        type: "start",
        commandId: command("skip-active-start"),
        id: merged.item.id,
        specRevision: merged.item.specRevision,
        deliveryRevision: merged.revision,
        participants: [{ ...participant, assignment: "Create MCM plan" }],
      });
      yield* service.drain();
      const execution = (yield* service.get(merged.item.id)).executions[0]!;
      const before = (yield* service.list({ projectId, id: merged.item.id })).items[0]!
        .deliverySummary;
      assert.equal(before?.progress, "awaiting_plan");
      assert.equal(before?.activeMcmThreadId, execution.threadId);
      assert.isUndefined(before?.releaseSkipped);

      const current = yield* service.get(merged.item.id);
      const skipped = yield* service.mutate({
        type: "skip_release",
        commandId: command("skip-active-cmd"),
        id: merged.item.id,
        expectedVersion: current.version,
        scopeRevision: merged.revision,
      });
      assert.equal(skipped.item.executions[0]?.status, "stopping");
      assert.isTrue(skipped.item.executions[0]?.stopRequested);
      assert.equal(skipped.item.status, "in_progress");
      const afterSkip = (yield* service.list({ projectId, id: merged.item.id })).items[0]!
        .deliverySummary;
      assert.equal(afterSkip?.progress, "delivery_complete");
      assert.equal(afterSkip?.releaseSkipped, true);
      assert.equal(afterSkip?.synced, false);

      yield* service.drain();
      assert.ok(test.stopped.includes(execution.threadId));
      const drained = yield* service.get(merged.item.id);
      assert.equal(drained.executions[0]?.status, "cancelled");
      assert.equal(
        (yield* sql<{
          found: number;
        }>`SELECT 1 AS found FROM work_item_outbox WHERE execution_id = ${execution.id}`).length,
        0,
      );
      const afterDrain = (yield* service.list({ projectId, id: merged.item.id })).items[0]!
        .deliverySummary;
      assert.isUndefined(afterDrain?.activeMcmThreadId);

      const launchedBeforeQueued = test.launched.length;
      const queued = yield* createMeituanDelivery(service, "skip-queued", { issueId: "2" });
      const marked = yield* service.mutate({
        type: "skip_release",
        commandId: command("skip-queued-cmd"),
        id: queued.item.id,
        expectedVersion: queued.item.version,
        scopeRevision: queued.revision,
      });
      const executionId = WorkItemExecutionId.make("queued-mcm");
      const seeded: WorkItem = {
        ...marked.item,
        version: marked.item.version + 1,
        executions: [
          {
            id: executionId,
            workItemId: queued.item.id,
            threadId: ThreadId.make("queued-mcm-thread"),
            runId: null,
            assignment: "Create MCM plan",
            prompt: "Create MCM plan",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            workspaceStrategy: { type: "root" },
            specRevision: marked.item.specRevision,
            deliveryRevision: queued.revision,
            specSnapshot: {
              description: marked.item.description,
              constraints: marked.item.constraints,
              acceptanceCriteria: marked.item.acceptanceCriteria,
            },
            status: "queued",
            summary: "",
            artifacts: [],
            submitted: false,
            stopRequested: false,
            error: null,
            createdAt: now,
            updatedAt: now,
          },
        ],
      };
      yield* sql`UPDATE work_items SET item_json = ${yield* encodeWorkItemForTest(seeded)}, active_count = 1 WHERE id = ${queued.item.id}`;
      yield* sql`INSERT INTO work_item_outbox (execution_id, work_item_id, effect_type, command_id) VALUES (${executionId}, ${queued.item.id}, 'launch', 'work-item:queued-mcm:launch')`;
      yield* service.drain();
      const queuedAfter = yield* service.get(queued.item.id);
      assert.equal(queuedAfter.executions[0]?.status, "cancelled");
      assert.equal(queuedAfter.executions[0]?.error, "Release was skipped for this delivery.");
      assert.equal(test.launched.length, launchedBeforeQueued);
      assert.equal(
        (yield* sql<{
          found: number;
        }>`SELECT 1 AS found FROM work_item_outbox WHERE execution_id = ${executionId}`).length,
        0,
      );
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

const meituanAutomationSetup = () => {
  const test = setup(
    undefined,
    undefined,
    ServerSettings.layerTest({ meituanIntegrationEnabled: true }),
    [proposalProvider],
  );
  return {
    test,
    layer: DeliveryAutomation.layer.pipe(
      Layer.provide(test.dependencies),
      Layer.provide(
        Layer.succeed(Issues.IssueService, {} as unknown as Issues.IssueService["Service"]),
      ),
      Layer.provideMerge(test.layer),
    ),
  };
};

it.effect("creates MCM plans explicitly and reuses active and completed sessions", () => {
  const { test, layer } = meituanAutomationSetup();
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const automation = yield* DeliveryAutomation.DeliveryAutomationService;
    const sourceId = ThreadId.make("mcm-source");
    test.projections.set(sourceId, projection(sourceId));
    const merged = yield* createMeituanDelivery(service, "mcm-create", {
      issueId: "1",
      sources: [{ threadId: sourceId, title: "Source" }],
    });
    const withError = yield* service.recordDelivery(merged.item.id, merged.item.version, {
      ...merged.item.delivery!,
      syncError: "Could not synchronize delivery: MCM plan missing.",
    });

    const first = yield* automation.createMcmPlan({ id: merged.item.id });
    assert.isFalse(first.reused);
    assert.equal(first.item.delivery?.syncError, null);
    assert.equal(first.item.executions.length, 1);
    const execution = first.item.executions[0]!;
    assert.equal(execution.deliveryRevision, merged.revision);
    assert.isTrue(execution.assignment.includes("Use the mcm-cli skill"));
    assert.isTrue(execution.assignment.includes(merged.item.delivery!.issue.url));
    assert.isTrue(execution.assignment.includes(merged.item.id));
    assert.equal(execution.interactionMode, "default");
    assert.deepEqual(execution.workspaceStrategy, { type: "root" });

    const reusedActive = yield* automation.createMcmPlan({ id: merged.item.id });
    assert.isTrue(reusedActive.reused);
    assert.equal(reusedActive.threadId, execution.threadId);
    assert.equal(reusedActive.item.executions.length, 1);

    yield* service.drain();
    test.projections.set(execution.threadId, projection(execution.threadId));
    const current = yield* service.get(merged.item.id);
    const completed: WorkItem = {
      ...current,
      version: current.version + 1,
      executions: current.executions.map((entry) =>
        entry.id === execution.id ? { ...entry, status: "completed" as const } : entry,
      ),
    };
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE work_items SET item_json = ${yield* encodeWorkItemForTest(completed)} WHERE id = ${completed.id}`;
    const reusedCompleted = yield* automation.createMcmPlan({ id: merged.item.id });
    assert.isTrue(reusedCompleted.reused);
    assert.equal(reusedCompleted.threadId, execution.threadId);
    assert.equal(reusedCompleted.item.executions.length, 1);
    assert.equal(
      withError.delivery?.syncError,
      "Could not synchronize delivery: MCM plan missing.",
    );
  }).pipe(Effect.provide(layer), Effect.scoped);
});

it.effect("retries MCM plans after failed, cancelled, or deleted-thread sessions", () => {
  const { test, layer } = meituanAutomationSetup();
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const automation = yield* DeliveryAutomation.DeliveryAutomationService;
    const sql = yield* SqlClient.SqlClient;
    const merged = yield* createMeituanDelivery(service, "mcm-retry", {
      issueId: "1",
      planIds: ["123"],
    });
    const first = yield* automation.createMcmPlan({ id: merged.item.id });
    const firstExecution = first.item.executions[0]!;
    yield* service.drain();

    const setLatestStatus = (status: "failed" | "cancelled" | "completed") =>
      Effect.gen(function* () {
        const current = yield* service.get(merged.item.id);
        const latest = current.executions.at(-1)!;
        const next: WorkItem = {
          ...current,
          version: current.version + 1,
          executions: current.executions.map((entry) =>
            entry.id === latest.id ? { ...entry, status } : entry,
          ),
        };
        yield* sql`UPDATE work_items SET item_json = ${yield* encodeWorkItemForTest(next)} WHERE id = ${next.id}`;
        return { latest, next };
      });

    const { latest: failed } = yield* setLatestStatus("failed");
    const retried = yield* automation.createMcmPlan({ id: merged.item.id });
    assert.isFalse(retried.reused);
    assert.equal(retried.item.executions.length, 2);
    assert.equal(retried.item.executions.at(-1)?.deliveryRevision, merged.revision);
    const action = yield* sql<{
      payload_json: string;
    }>`SELECT payload_json FROM work_item_delivery_actions WHERE work_item_id = ${merged.item.id} AND scope_revision = ${merged.revision} AND kind = 'create_mcm'`;
    assert.equal(action.length, 1);
    assert.equal(
      JSON.parse(action[0]!.payload_json).commandId,
      `delivery:mcm:${merged.item.id}:${merged.revision}:retry:${failed.id}`,
    );
    yield* service.drain();

    const { latest: cancelled } = yield* setLatestStatus("cancelled");
    const retriedAgain = yield* automation.createMcmPlan({ id: merged.item.id });
    assert.isFalse(retriedAgain.reused);
    assert.equal(retriedAgain.item.executions.length, 3);
    const secondAction = yield* sql<{
      payload_json: string;
    }>`SELECT payload_json FROM work_item_delivery_actions WHERE work_item_id = ${merged.item.id} AND scope_revision = ${merged.revision} AND kind = 'create_mcm'`;
    assert.equal(secondAction.length, 1);
    assert.equal(
      JSON.parse(secondAction[0]!.payload_json).commandId,
      `delivery:mcm:${merged.item.id}:${merged.revision}:retry:${cancelled.id}`,
    );
    yield* service.drain();

    const { latest: completed } = yield* setLatestStatus("completed");
    test.projections.delete(completed.threadId);
    const retriedDeleted = yield* automation.createMcmPlan({ id: merged.item.id });
    assert.isFalse(retriedDeleted.reused);
    assert.equal(retriedDeleted.item.executions.length, 4);
    assert.equal(
      JSON.parse(
        (yield* sql<{
          payload_json: string;
        }>`SELECT payload_json FROM work_item_delivery_actions WHERE work_item_id = ${merged.item.id} AND scope_revision = ${merged.revision} AND kind = 'create_mcm'`)[0]!
          .payload_json,
      ).commandId,
      `delivery:mcm:${merged.item.id}:${merged.revision}:retry:${completed.id}`,
    );
    assert.equal(retriedDeleted.threadId, retriedDeleted.item.executions.at(-1)?.threadId);
    assert.notEqual(retriedDeleted.threadId, firstExecution.threadId);
  }).pipe(Effect.provide(layer), Effect.scoped);
});

it.effect(
  "uses the fallback bot model when no live source thread exists and replays interrupted actions",
  () => {
    const { layer } = meituanAutomationSetup();
    return Effect.gen(function* () {
      const service = yield* WorkItems.WorkItemService;
      const automation = yield* DeliveryAutomation.DeliveryAutomationService;
      const sql = yield* SqlClient.SqlClient;
      const merged = yield* createMeituanDelivery(service, "mcm-fallback", { issueId: "1" });
      const created = yield* automation.createMcmPlan({ id: merged.item.id });
      assert.isFalse(created.reused);
      const execution = created.item.executions[0]!;
      assert.equal(execution.modelSelection.instanceId, modelSelection.instanceId);
      assert.equal(execution.modelSelection.model, modelSelection.model);
      assert.equal(execution.runtimeMode, "approval-required");
      assert.deepEqual(execution.workspaceStrategy, { type: "root" });

      const replayTarget = yield* createMeituanDelivery(service, "mcm-replay", { issueId: "2" });
      const saved = {
        type: "start",
        commandId: `delivery:mcm:${replayTarget.item.id}:${replayTarget.revision}`,
        id: replayTarget.item.id,
        specRevision: replayTarget.item.specRevision,
        deliveryRevision: replayTarget.revision,
        participants: [
          {
            assignment: "Replay the saved MCM assignment",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            workspaceStrategy: { type: "root" },
          },
        ],
      };
      yield* sql`INSERT INTO work_item_delivery_actions (work_item_id, scope_revision, kind, payload_json) VALUES (${replayTarget.item.id}, ${replayTarget.revision}, 'create_mcm', ${JSON.stringify(saved)})`;
      const replayed = yield* automation.createMcmPlan({ id: replayTarget.item.id });
      assert.isFalse(replayed.reused);
      assert.equal(replayed.item.executions.length, 1);
      assert.equal(replayed.item.executions[0]?.assignment, "Replay the saved MCM assignment");
      const row = yield* sql<{
        payload_json: string;
      }>`SELECT payload_json FROM work_item_delivery_actions WHERE work_item_id = ${replayTarget.item.id} AND scope_revision = ${replayTarget.revision} AND kind = 'create_mcm'`;
      assert.equal(JSON.parse(row[0]!.payload_json).commandId, saved.commandId);
    }).pipe(Effect.provide(layer), Effect.scoped);
  },
);

it.effect("replays an interrupted MCM plan action at the current spec revision", () => {
  const { layer } = meituanAutomationSetup();
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const automation = yield* DeliveryAutomation.DeliveryAutomationService;
    const sql = yield* SqlClient.SqlClient;
    const merged = yield* createMeituanDelivery(service, "mcm-spec-drift", { issueId: "2" });
    const saved = {
      type: "start",
      commandId: `delivery:mcm:${merged.item.id}:${merged.revision}`,
      id: merged.item.id,
      specRevision: merged.item.specRevision,
      deliveryRevision: merged.revision,
      participants: [
        {
          assignment: "Replay at the current spec revision",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: { type: "root" },
        },
      ],
    };
    yield* sql`INSERT INTO work_item_delivery_actions (work_item_id, scope_revision, kind, payload_json) VALUES (${merged.item.id}, ${merged.revision}, 'create_mcm', ${JSON.stringify(saved)})`;
    const current = yield* service.get(merged.item.id);
    const updated = yield* service.mutate({
      type: "update",
      commandId: command("mcm-spec-drift-update"),
      id: current.id,
      expectedVersion: current.version,
      title: current.title,
      description: "Revised requirements",
      constraints: current.constraints,
      acceptanceCriteria: current.acceptanceCriteria,
      priority: current.priority,
      sources: current.sources,
    });
    assert.equal(updated.item.specRevision, saved.specRevision + 1);

    const replayed = yield* automation.createMcmPlan({ id: merged.item.id });
    assert.isFalse(replayed.reused);
    assert.equal(replayed.item.executions.length, 1);
    assert.equal(replayed.item.executions[0]?.specRevision, updated.item.specRevision);
    assert.equal(replayed.item.executions[0]?.assignment, "Replay at the current spec revision");
    const row = yield* sql<{
      payload_json: string;
    }>`SELECT payload_json FROM work_item_delivery_actions WHERE work_item_id = ${merged.item.id} AND scope_revision = ${merged.revision} AND kind = 'create_mcm'`;
    assert.equal(JSON.parse(row[0]!.payload_json).specRevision, updated.item.specRevision);
  }).pipe(Effect.provide(layer), Effect.scoped);
});

it.effect("rejects creating MCM plans outside eligible Meituan delivery states", () => {
  const { layer } = meituanAutomationSetup();
  return Effect.gen(function* () {
    const service = yield* WorkItems.WorkItemService;
    const automation = yield* DeliveryAutomation.DeliveryAutomationService;
    const expectRejected = (id: WorkItem["id"], message: string, code = "invalid_state") =>
      Effect.gen(function* () {
        const result = yield* Effect.result(automation.createMcmPlan({ id }));
        assert.equal(result._tag, "Failure");
        if (result._tag === "Failure") {
          assert.equal(result.failure.message, message);
          assert.equal(result.failure.code, code);
        }
      });

    const unmerged = yield* createMeituanDelivery(service, "mcm-unmerged", {
      issueId: "1",
      merged: false,
    });
    yield* expectRejected(
      unmerged.item.id,
      "Wait for every required pull request to merge before creating an MCM plan.",
    );

    const github = yield* createGithubDelivery(service, "mcm-github", "2");
    yield* expectRejected(
      github.item.id,
      "Creating an MCM plan is only available for ONES deliveries.",
    );

    const skipped = yield* createMeituanDelivery(service, "mcm-skipped", { issueId: "3" });
    const skippedItem = yield* service.mutate({
      type: "skip_release",
      commandId: command("mcm-skipped-cmd"),
      id: skipped.item.id,
      expectedVersion: skipped.item.version,
      scopeRevision: skipped.revision,
    });
    yield* expectRejected(skippedItem.item.id, "This delivery is already complete.");

    const done = yield* createMeituanDelivery(service, "mcm-done", { issueId: "4" });
    yield* service.recordDelivery(done.item.id, done.item.version, {
      ...done.item.delivery!,
      syncedRevision: done.revision,
      externalStateCategory: "done",
    });
    yield* expectRejected(done.item.id, "This task is already complete.");

    const missing = yield* Effect.result(
      automation.createMcmPlan({ id: WorkItemId.make("missing-item") }),
    );
    assert.equal(missing._tag, "Failure");
    if (missing._tag === "Failure") assert.equal(missing.failure.code, "not_found");
  }).pipe(Effect.provide(layer), Effect.scoped);
});
