import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import {
  defaultProviderContinuationIdentity,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import { fromRunner } from "@t3tools/provider-core/server/textGenerationOperations";
import { assert, it } from "@effect/vitest";
import { AcpRegistryOperationError } from "@t3tools/contracts/acpRegistry";
import {
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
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
import {
  makeProviderThread,
  makeRun,
  makeThread,
  providerThreadUpdatedEvent,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as AcpRegistrySessions from "./AcpRegistrySessions.ts";
import * as ProviderAuthService from "./ProviderAuthService.ts";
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
    readonly disconnected?: boolean;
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
    threadCreatedEvent(
      `${sessionId}:created`,
      makeThread(threadId, now, {
        projectId: acpProjectId,
        title: sessionId,
        providerInstanceId: acpInstanceId,
        modelSelection: { instanceId: acpInstanceId, model: "default" },
        runtimeMode: "approval-required",
        archivedAt: options.archived ? now : null,
        ...(options.disconnected
          ? {
              activeProviderThreadId: ProviderThreadId.make(`${sessionId}:pt`),
              deniedNativeHistoryBinding: ProviderThreadId.make(`${sessionId}:pt`),
            }
          : {}),
        ...(options.imported ? { historyOrigin: "v1_import" } : {}),
      }),
    ),
  ];
  if (options.nativeId !== undefined) {
    events.push(
      providerThreadUpdatedEvent(
        `${sessionId}:provider-thread`,
        makeProviderThread(threadId, ProviderThreadId.make(`${sessionId}:pt`), now, {
          driver: acpDriver,
          providerInstanceId: acpInstanceId,
          nativeThreadRef: { driver: acpDriver, nativeId: options.nativeId, strength: "strong" },
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          pendingBackgroundTasks: [],
        }),
      ),
    );
  }
  if (options.ran) {
    events.push(
      runEvent(
        `${sessionId}:run`,
        "run.updated",
        makeRun(threadId, RunId.make(`${sessionId}:run`), now, {
          providerInstanceId: acpInstanceId,
          modelSelection: { instanceId: acpInstanceId, model: "default" },
          userMessageId: MessageId.make(`${sessionId}:prompt`),
        }),
      ),
    );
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
      const baseInstance = makeAcpInstance({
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

      let readable = false;
      const verified: string[] = [];
      const instance: ProviderInstance = {
        ...baseInstance,
        orchestrationAdapter: {
          ...baseInstance.orchestrationAdapter,
          verifySessionRead: (id, cwd, owner) =>
            Effect.succeed(
              readable &&
                id === "cross-project" &&
                cwd === ownerRoot &&
                owner === "existing-pending-thread",
            ),
        },
      };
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

      const testLayer = AcpRegistrySessions.layer.pipe(
        Layer.provide(
          Layer.effect(
            ProviderAuthService.ProviderAuthService,
            ProviderAuthService.makeWithRelease(
              (_, id) =>
                Effect.sync(() => {
                  verified.push(id);
                }),
              () => Effect.void,
            ),
          ),
        ),
        Layer.provideMerge(depsLayer),
      );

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
          disconnected: true,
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
        assert.include(ownershipRefusal.message, "Delete the imported T3 thread");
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
        assert.strictEqual(pendingElsewhere?.disconnected, true);

        const reconnect = acpSessions.importSession({
          instanceId: acpInstanceId,
          projectId: otherProjectId,
          sessionId: "cross-project",
        });
        assert.strictEqual((yield* Effect.flip(reconnect)).reason, "session_import_failed");
        assert.deepEqual(verified, []);
        readable = true;
        const retried = yield* reconnect;
        assert.deepEqual(verified, ["cross-project"]);
        assert.strictEqual(retried.imported, true);
        assert.strictEqual(retried.threadId, crossProject);
        assert.deepEqual(repaired, [
          { threadId: pending, workspaceRoot: "/workspace/acp" },
          { threadId: crossProject, workspaceRoot: "/workspace/moved" },
        ]);
      }).pipe(Effect.provide(testLayer));
    }).pipe(Effect.scoped),
);
