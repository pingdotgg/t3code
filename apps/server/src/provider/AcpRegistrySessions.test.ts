import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import {
  defaultProviderContinuationIdentity,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import { fromRunner } from "@t3tools/provider-core/server/textGenerationOperations";
import { assert, it } from "@effect/vitest";
import {
  AcpRegistryOperationError,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type ServerProvider,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as AgentSessionImporter from "../project/AgentSessionImporter.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import { makeMcpTestBaseLayer } from "../../testkit/McpToolkitSupport.ts";
import * as AcpRegistrySessions from "./AcpRegistrySessions.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";

const acpDriver = ProviderDriverKind.make("acpRegistry");
const acpInstanceId = ProviderInstanceId.make("acp-test");
const acpProjectId = ProjectId.make("project:acp");

const makeTestAcpProvider = (): ServerProvider => ({
  instanceId: acpInstanceId,
  driver: acpDriver,
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-10-23T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
  nativeSessions: { canList: true, canLoad: true, canResume: true, canDelete: true },
});

const makeAcpInstance = (
  acpSessionManagement: NonNullable<ProviderInstance["acpSessionManagement"]>,
): ProviderInstance => {
  const provider = makeTestAcpProvider();
  return {
    instanceId: acpInstanceId,
    driverKind: acpDriver,
    continuationIdentity: defaultProviderContinuationIdentity({
      driverKind: acpDriver,
      instanceId: acpInstanceId,
    }),
    displayName: "ACP Test",
    enabled: true,
    snapshot: {
      resolveMaintenance: () =>
        Effect.succeed(
          makeManualOnlyProviderMaintenanceCapabilities({
            provider: acpDriver,
            packageName: null,
          }),
        ),
      getSnapshot: Effect.succeed(provider),
      refresh: Effect.succeed(provider),
      streamChanges: Stream.empty,
      applyUsageLimits: () => Effect.void,
    },
    orchestrationAdapter: {
      instanceId: acpInstanceId,
      driver: acpDriver,
      getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: () => Effect.die("session opening is not exercised by AcpRegistrySessions"),
    },
    textGeneration: fromRunner("acp-test", () =>
      Effect.die("text generation is not exercised by AcpRegistrySessions"),
    ),
    acpSessionManagement,
  };
};

const seedAcpThread = Effect.fn("test.seedAcpThread")(function* (
  sessionId: string,
  options: {
    readonly imported: boolean;
    readonly ran: boolean;
    readonly nativeId?: string;
    readonly archived?: boolean;
    readonly updatedAt?: string;
  },
) {
  const sink = yield* EventSink.EventSinkV2;
  const now = DateTime.makeUnsafe(options.updatedAt ?? "2026-10-23T00:00:00.000Z");
  const threadId =
    options.nativeId === undefined
      ? AcpRegistrySessions.importedThreadId({
          driver: acpDriver,
          instanceId: acpInstanceId,
          sessionId,
        })
      : ThreadId.make(sessionId);
  const events: Array<OrchestrationV2DomainEvent> = [
    {
      id: EventId.make(`${sessionId}:created`),
      type: "thread.created",
      threadId,
      providerInstanceId: acpInstanceId,
      occurredAt: now,
      payload: {
        id: threadId,
        createdBy: "user",
        creationSource: "web",
        projectId: acpProjectId,
        title: sessionId,
        providerInstanceId: acpInstanceId,
        modelSelection: { instanceId: acpInstanceId, model: "default" },
        runtimeMode: "approval-required",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: options.archived ? now : null,
        deletedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        ...(options.imported ? { historyOrigin: "v1_import" as const } : {}),
      },
    },
  ];
  if (options.nativeId !== undefined) {
    events.push({
      id: EventId.make(`${sessionId}:provider-thread`),
      type: "provider-thread.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: ProviderThreadId.make(`${sessionId}:pt`),
        appThreadId: threadId,
        ownerNodeId: null,
        driver: acpDriver,
        providerInstanceId: acpInstanceId,
        providerSessionId: null,
        nativeThreadRef: { driver: acpDriver, nativeId: options.nativeId, strength: "strong" },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        pendingBackgroundTasks: [],
      },
    });
  }
  if (options.ran) {
    const runId = RunId.make(`${sessionId}:run`);
    events.push({
      id: EventId.make(`${sessionId}:run`),
      type: "run.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId: acpInstanceId,
        modelSelection: { instanceId: acpInstanceId, model: "default" },
        providerThreadId: null,
        userMessageId: MessageId.make(`${sessionId}:prompt`),
        rootNodeId: null,
        activeAttemptId: null,
        status: "completed",
        requestedAt: now,
        startedAt: now,
        completedAt: now,
        checkpointId: null,
        contextHandoffId: null,
      },
    });
  }
  yield* sink.write({ events });
  return threadId;
});

it.effect(
  "lists threads missing native history, repairs on import, and blocks deleting owned sessions",
  () =>
    Effect.gen(function* () {
      const otherProjectId = ProjectId.make("project:acp-other");
      let ownerRoot = "/workspace/acp";
      const repaired: Array<{ threadId: ThreadId; workspaceRoot: string }> = [];
      const deleted: Array<string> = [];
      const session = (sessionId: string) => ({
        sessionId,
        cwd: "/workspace/acp",
        additionalDirectories: [],
        title: null,
        updatedAt: null,
        importedThreadId: null,
      });
      const unsupported = () =>
        Effect.fail(
          new AcpRegistryOperationError({
            reason: "providers_unsupported",
            message: "unsupported",
          }),
        );
      const instance = makeAcpInstance({
        listSessions: ({ cwd }) =>
          Effect.succeed({
            sessions:
              cwd === "/workspace/acp"
                ? [
                    "new",
                    "pending",
                    "complete",
                    "ran",
                    "archived",
                    "owned-session",
                    "cross-project",
                  ].map(session)
                : [],
            nextCursor: null,
            canLoad: true,
            canResume: true,
            canDelete: true,
          }),
        deleteSession: ({ sessionId }) =>
          Effect.sync(() => {
            deleted.push(sessionId);
          }),
        logout: unsupported,
        listProviders: unsupported,
        setProvider: unsupported,
        disableProvider: unsupported,
      });

      const baseLayer = makeMcpTestBaseLayer({ prefix: "t3-acp-sessions-" });
      const depsLayer = Layer.mergeAll(
        AcpRegistryRuntimeCoordinator.layer,
        Layer.succeed(
          ServerRuntimeStartup.ServerRuntimeStartup,
          ServerRuntimeStartup.ServerRuntimeStartup.of({
            awaitCommandReady: Effect.void,
            markHttpListening: Effect.void,
            enqueueCommand: (effect) => effect,
          }),
        ),
        Layer.effect(
          ProjectService.ProjectService,
          Effect.map(ProjectService.ProjectService, (base) =>
            ProjectService.ProjectService.of({
              ...base,
              getById: (id) =>
                Effect.succeedSome({
                  id,
                  title: "ACP",
                  workspaceRoot: id === acpProjectId ? ownerRoot : "/workspace/acp",
                  defaultModelSelection: null,
                  scripts: [],
                  createdAt: "2026-10-23T00:00:00.000Z",
                  updatedAt: "2026-10-23T00:00:00.000Z",
                  deletedAt: null,
                }),
            }),
          ),
        ),
        Layer.effect(
          ProviderInstanceRegistry.ProviderInstanceRegistry,
          Effect.map(ProviderInstanceRegistry.ProviderInstanceRegistry, (base) =>
            ProviderInstanceRegistry.ProviderInstanceRegistry.of({
              ...base,
              getInstance: () => Effect.succeed(instance),
            }),
          ),
        ).pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
        Layer.succeed(
          AgentSessionImporter.AgentSessionImporter,
          AgentSessionImporter.AgentSessionImporter.of({
            importRecentAgentThreads: () => Effect.die("unused"),
            importNativeHistory: ({ threadId, workspaceRoot }) =>
              Effect.sync(() => repaired.push({ threadId, workspaceRoot })).pipe(Effect.as(1)),
          }),
        ),
      ).pipe(Layer.provideMerge(baseLayer));

      const testLayer = AcpRegistrySessions.layer.pipe(Layer.provideMerge(depsLayer));

      yield* Effect.gen(function* () {
        const acpSessions = yield* AcpRegistrySessions.AcpRegistrySessions;
        const pending = yield* seedAcpThread("pending", { imported: false, ran: false });
        const complete = yield* seedAcpThread("complete", { imported: true, ran: false });
        const ran = yield* seedAcpThread("ran", { imported: false, ran: true });
        const archived = yield* seedAcpThread("archived", {
          imported: false,
          ran: false,
          archived: true,
        });
        const owned = yield* seedAcpThread("existing-t3-thread", {
          imported: false,
          ran: true,
          nativeId: "owned-session",
        });
        yield* seedAcpThread("a-stale-owner", {
          imported: false,
          ran: false,
          nativeId: "owned-session",
          updatedAt: "2026-10-22T00:00:00.000Z",
        });
        const crossProject = yield* seedAcpThread("existing-pending-thread", {
          imported: false,
          ran: false,
          nativeId: "cross-project",
        });

        const listed = yield* acpSessions.listSessions({
          instanceId: acpInstanceId,
          projectId: acpProjectId,
        });
        assert.deepEqual(
          listed.sessions.map(({ sessionId, importedThreadId, nativeHistoryPending }) => [
            sessionId,
            importedThreadId,
            nativeHistoryPending,
          ]),
          [
            ["new", null, undefined],
            ["pending", pending, true],
            ["complete", complete, undefined],
            ["ran", ran, undefined],
            ["archived", archived, true],
            ["owned-session", owned, undefined],
            ["cross-project", crossProject, true],
          ],
        );

        const imported = yield* acpSessions.importSession({
          instanceId: acpInstanceId,
          projectId: acpProjectId,
          sessionId: "pending",
        });
        assert.deepEqual(imported, { threadId: pending, imported: true });
        assert.deepEqual(repaired, [{ threadId: pending, workspaceRoot: "/workspace/acp" }]);

        const reopened = yield* acpSessions.importSession({
          instanceId: acpInstanceId,
          projectId: acpProjectId,
          sessionId: "owned-session",
        });
        assert.deepEqual(reopened, { threadId: owned, imported: false });
        assert.deepEqual(repaired, [{ threadId: pending, workspaceRoot: "/workspace/acp" }]);

        const ownershipRefusal = yield* acpSessions
          .deleteSession({
            instanceId: acpInstanceId,
            projectId: acpProjectId,
            sessionId: "owned-session",
          })
          .pipe(Effect.flip);
        assert.strictEqual(ownershipRefusal._tag, "AcpRegistryOperationError");
        assert.include(ownershipRefusal.message, "Delete the imported mncode thread");
        assert.deepEqual(deleted, []);

        const unownedDeletion = yield* acpSessions.deleteSession({
          instanceId: acpInstanceId,
          projectId: acpProjectId,
          sessionId: "new",
        });
        assert.deepEqual(unownedDeletion, { deleted: true });
        assert.deepEqual(deleted, ["new"]);

        // The owner project moved, and a new project now points to the session's original directory.
        ownerRoot = "/workspace/moved";
        const otherListing = yield* acpSessions.listSessions({
          instanceId: acpInstanceId,
          projectId: otherProjectId,
        });
        const pendingElsewhere = otherListing.sessions.find(
          ({ sessionId }) => sessionId === "cross-project",
        );
        assert.strictEqual(pendingElsewhere?.nativeHistoryPending, true);

        const retried = yield* acpSessions.importSession({
          instanceId: acpInstanceId,
          projectId: otherProjectId,
          sessionId: "cross-project",
        });
        assert.strictEqual(retried.imported, true);
        assert.strictEqual(retried.threadId, crossProject);
        assert.deepEqual(repaired, [
          { threadId: pending, workspaceRoot: "/workspace/acp" },
          { threadId: crossProject, workspaceRoot: "/workspace/acp" },
        ]);
      }).pipe(Effect.provide(testLayer));
    }).pipe(Effect.scoped),
);
