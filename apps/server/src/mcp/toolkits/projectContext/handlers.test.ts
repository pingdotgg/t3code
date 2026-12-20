import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  NonNegativeInt,
  ProjectId,
  ProjectMemoryId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type CoordinatorRolloverTriggerInput,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as CoordinatorRolloverService from "../../../orchestration-v2/CoordinatorRolloverService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { runMigrations } from "../../../persistence/Migrations.ts";
import * as ProjectContextService from "../../../project/ProjectContextService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as ProjectContextHandlers from "./handlers.ts";
import { ProjectContextToolkit } from "./tools.ts";

const ENV_ID = EnvironmentId.make("env-local");
const PROJECT_ID = ProjectId.make("project-ctx");
const COORD_THREAD_ID = ThreadId.make("thread-coord");
const WORKER_THREAD_ID = ThreadId.make("thread-worker");

const makeDependencies = () => {
  const db = Layer.effectDiscard(runMigrations()).pipe(
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  );
  const projectContext = ProjectContextService.layer.pipe(
    Layer.provide(db),
    Layer.provide(NodeCrypto.layer),
  );
  const threads = Layer.succeed(ThreadManagementService.ThreadManagementService, {
    getThreadShell: (threadId: ThreadId) =>
      Effect.succeed(
        threadId === COORD_THREAD_ID
          ? {
              ...McpToolAccessTestkit.liveThreadShell(COORD_THREAD_ID),
              projectId: PROJECT_ID,
              title: "[Coordinator] Demo",
              providerInstanceId: ProviderInstanceId.make("antigravity-coordinator"),
              modelSelection: {
                instanceId: ProviderInstanceId.make("antigravity-coordinator"),
                model: "gemini-4-neon",
              },
            }
          : {
              ...McpToolAccessTestkit.liveThreadShell(WORKER_THREAD_ID),
              projectId: PROJECT_ID,
              title: "Worker Task",
              lineage: {
                rootThreadId: COORD_THREAD_ID,
                parentThreadId: COORD_THREAD_ID,
                relationshipToParent: "subagent" as const,
              },
            },
      ),
  } as unknown as ThreadManagementService.ThreadManagementService["Service"]);
  return Layer.mergeAll(projectContext, threads);
};

const scopeFor = (threadId: ThreadId, providerInstanceId: ProviderInstanceId) =>
  ({
    environmentId: ENV_ID,
    requestNamespace: `session:${threadId}`,
    thread: {
      threadId,
      providerSessionId: `session:${threadId}`,
      providerInstanceId,
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  }) satisfies McpInvocationContext.McpInvocationScope;

it.effect("appends, updates, and lists project memories with source tracking via MCP", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const env = yield* Layer.build(makeDependencies());
      const dependencies = Layer.succeedContext(env);
      const toolkit = yield* ProjectContextToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectContextHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );

      const coordScope = scopeFor(
        COORD_THREAD_ID,
        ProviderInstanceId.make("antigravity-coordinator"),
      );
      const workerScope = scopeFor(WORKER_THREAD_ID, ProviderInstanceId.make("codex"));

      const createdItems = yield* toolkit
        .handle("t3_project_memory_upsert", {
          category: "decision",
          title: "Keep SQLite storage",
          content: "Project context lives in statev2.sqlite per project.",
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.provideService(McpInvocationContext.McpInvocationContext, coordScope),
          Effect.provide(dependencies),
        );
      const created = createdItems.at(-1);
      expect(created?.isFailure).toBe(false);
      if (!created || created.isFailure || !("id" in created.result)) return;
      expect(created.result.projectId).toBe(PROJECT_ID);
      expect(created.result.source.kind).toBe("coordinator");
      expect(created.result.source.threadId).toBe(COORD_THREAD_ID);
      expect(created.result.revision).toBe(1);

      const updatedItems = yield* toolkit
        .handle("t3_project_memory_upsert", {
          memoryId: created.result.id,
          category: "convention",
          title: "Keep SQLite storage",
          content: "Use Effect services over statev2.sqlite tables.",
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.provideService(McpInvocationContext.McpInvocationContext, workerScope),
          Effect.provide(dependencies),
        );
      const updated = updatedItems.at(-1);
      expect(updated?.isFailure).toBe(false);
      if (!updated || updated.isFailure || !("id" in updated.result)) return;
      expect(updated.result.revision).toBe(2);
      expect(updated.result.source.kind).toBe("coordinator");
      expect(updated.result.updatedBy.kind).toBe("subagent");
      expect(updated.result.updatedBy.threadId).toBe(WORKER_THREAD_ID);

      const listedItems = yield* toolkit
        .handle("t3_project_memory_list", {})
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.provideService(McpInvocationContext.McpInvocationContext, coordScope),
          Effect.provide(dependencies),
        );
      const listed = listedItems.at(-1);
      expect(listed?.isFailure).toBe(false);
      if (!listed || listed.isFailure || !("memories" in listed.result)) return;
      expect(listed.result.memories).toHaveLength(1);
      expect(listed.result.memories[0]?.revision).toBe(2);

      const missingItems = yield* toolkit
        .handle("t3_project_memory_upsert", {
          memoryId: ProjectMemoryId.make("pmem_nonexistent"),
          category: "context",
          title: "Unknown",
          content: "Must fail instead of creating.",
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.provideService(McpInvocationContext.McpInvocationContext, workerScope),
          Effect.provide(dependencies),
        );
      expect(missingItems.at(-1)?.isFailure).toBe(true);

      const remoteEnv = EnvironmentId.make("env-gcp");
      const registeredItems = yield* toolkit
        .handle("t3_project_library_register", {
          kind: "report",
          title: "Cloud benchmark report",
          summary: "Generated on GCP DevBox",
          filePath: "/home/xusen/workspace/report.md",
          artifactEnvironmentId: remoteEnv,
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.provideService(McpInvocationContext.McpInvocationContext, workerScope),
          Effect.provide(dependencies),
        );
      const registered = registeredItems.at(-1);
      expect(registered?.isFailure).toBe(false);
      if (!registered || registered.isFailure || !("origin" in registered.result)) return;
      expect(registered.result.origin).toBe("agent_registered");
      expect(registered.result.environmentId).toBe(remoteEnv);
      expect(registered.result.threadId).toBe(WORKER_THREAD_ID);

      const libraryListedItems = yield* toolkit
        .handle("t3_project_library_list", { kind: "report" })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.provideService(McpInvocationContext.McpInvocationContext, coordScope),
          Effect.provide(dependencies),
        );
      const libraryListed = libraryListedItems.at(-1);
      expect(libraryListed?.isFailure).toBe(false);
      if (!libraryListed || libraryListed.isFailure || !("items" in libraryListed.result)) return;
      expect(libraryListed.result.items).toHaveLength(1);
      expect(libraryListed.result.items[0]?.environmentId).toBe(remoteEnv);

      // L2 on-demand batch read via t3_project_context_read (including cross-project isolation).
      const projectContextService = yield* ProjectContextService.ProjectContextService.pipe(
        Effect.provide(dependencies),
      );
      yield* projectContextService.setInstructions({
        projectId: PROJECT_ID,
        instructions: "Always run targeted tests.",
      });
      const foreignProject = ProjectId.make("project-foreign");
      const foreignMemory = yield* projectContextService.upsertMemory({
        projectId: foreignProject,
        category: "decision",
        title: "Foreign secret",
        content: "MUST_NOT_LEAK",
        actor: { kind: "user" },
      });

      const readItems = yield* toolkit
        .handle("t3_project_context_read", {
          memoryIds: [created.result.id, foreignMemory.id, ProjectMemoryId.make("pmem_unknown")],
          libraryItemIds: [registered.result.id],
          includeInstructions: true,
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.provideService(McpInvocationContext.McpInvocationContext, workerScope),
          Effect.provide(dependencies),
        );
      const readRes = readItems.at(-1);
      expect(readRes?.isFailure).toBe(false);
      if (!readRes || readRes.isFailure || !("missingIds" in readRes.result)) return;
      expect(readRes.result.projectId).toBe(PROJECT_ID);
      expect(readRes.result.instructions).toBe("Always run targeted tests.");
      expect(readRes.result.memories.map((m) => m.id)).toEqual([created.result.id]);
      expect(readRes.result.memories[0]?.hitCount).toBe(1);
      expect(readRes.result.memories[0]?.lastUsedAt).not.toBeNull();
      expect(readRes.result.memories[0]?.revision).toBe(2);
      expect(readRes.result.libraryItems.map((i) => i.id)).toEqual([registered.result.id]);
      expect(readRes.result.missingIds).toEqual([foreignMemory.id, "pmem_unknown"]);

      // Archived memories are strictly excluded from L2 context reads as well.
      const archivedForRead = yield* projectContextService.upsertMemory({
        projectId: PROJECT_ID,
        category: "context",
        title: "Old temporary note",
        content: "ARCHIVED_MUST_NOT_RETURN_IN_L2",
        actor: { kind: "user" },
      });
      yield* projectContextService.setMemoryStatus({
        projectId: PROJECT_ID,
        memoryId: archivedForRead.id,
        status: "archived",
        actor: { kind: "user" },
      });
      const readArchivedItems = yield* toolkit
        .handle("t3_project_context_read", {
          memoryIds: [archivedForRead.id],
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.provideService(McpInvocationContext.McpInvocationContext, workerScope),
          Effect.provide(dependencies),
        );
      const readArchivedRes = readArchivedItems.at(-1);
      expect(readArchivedRes?.isFailure).toBe(false);
      if (readArchivedRes && !readArchivedRes.isFailure && "missingIds" in readArchivedRes.result) {
        expect(readArchivedRes.result.memories).toEqual([]);
        expect(readArchivedRes.result.missingIds).toEqual([archivedForRead.id]);
      }

      // Empty read request fails cleanly with invalid_request.
      const emptyReadItems = yield* toolkit
        .handle("t3_project_context_read", {})
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.provideService(McpInvocationContext.McpInvocationContext, workerScope),
          Effect.provide(dependencies),
        );
      const emptyRead = emptyReadItems.at(-1);
      expect(emptyRead?.isFailure).toBe(true);
      if (emptyRead?.isFailure) {
        expect("code" in emptyRead.result ? emptyRead.result.code : undefined).toBe(
          "invalid_request",
        );
      }

      // Pinning via t3_project_memory_upsert works and updates pinned flag.
      const pinnedItems = yield* toolkit
        .handle("t3_project_memory_upsert", {
          memoryId: created.result.id,
          category: "convention",
          title: "Keep SQLite storage",
          content: "Use Effect services over statev2.sqlite tables.",
          pinned: true,
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.provideService(McpInvocationContext.McpInvocationContext, coordScope),
          Effect.provide(dependencies),
        );
      const pinned = pinnedItems.at(-1);
      expect(pinned?.isFailure).toBe(false);
      if (!pinned || pinned.isFailure || !("pinned" in pinned.result)) return;
      expect(pinned.result.pinned).toBe(true);
      expect(pinned.result.revision).toBe(3);
    }),
  ),
);

it.effect(
  "enforces target-thread mode ceiling and link ownership before arming coordinator rollover",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fullAccessCoordId = ThreadId.make("thread-coord-full");
        const localSupervisedCoordId = ThreadId.make("thread-coord-local-supervised");
        const linkACoordId = ThreadId.make("thread-coord-link-a");
        const linkBCoordId = ThreadId.make("thread-coord-link-b");
        const deletedCoordId = ThreadId.make("thread-coord-deleted");
        const supervisedWorkerId = ThreadId.make("thread-worker-supervised");

        const linkAOrigin = {
          sessionId: "link-session-a",
          label: "Remote A",
          access: "approval-required" as const,
        };
        const linkBOrigin = {
          sessionId: "link-session-b",
          label: "Remote B",
          access: "approval-required" as const,
        };

        const shells = new Map([
          [
            fullAccessCoordId,
            {
              ...McpToolAccessTestkit.liveThreadShell(fullAccessCoordId, {
                runtimeMode: "full-access",
                interactionMode: "default",
              }),
              projectId: PROJECT_ID,
              title: "[Coordinator] Full",
            },
          ],
          [
            localSupervisedCoordId,
            {
              ...McpToolAccessTestkit.liveThreadShell(localSupervisedCoordId, {
                runtimeMode: "approval-required",
                interactionMode: "default",
              }),
              projectId: PROJECT_ID,
              title: "[Coordinator] Local Supervised",
            },
          ],
          [
            linkACoordId,
            {
              ...McpToolAccessTestkit.liveThreadShell(linkACoordId, {
                runtimeMode: "approval-required",
                interactionMode: "default",
              }),
              projectId: PROJECT_ID,
              title: "[Coordinator] Link A",
              linkOrigin: linkAOrigin,
            },
          ],
          [
            linkBCoordId,
            {
              ...McpToolAccessTestkit.liveThreadShell(linkBCoordId, {
                runtimeMode: "approval-required",
                interactionMode: "default",
              }),
              projectId: PROJECT_ID,
              title: "[Coordinator] Link B",
              linkOrigin: linkBOrigin,
            },
          ],
          [
            deletedCoordId,
            {
              ...McpToolAccessTestkit.liveThreadShell(deletedCoordId, {
                runtimeMode: "approval-required",
                interactionMode: "default",
              }),
              projectId: PROJECT_ID,
              title: "[Coordinator] Deleted",
              deletedAt: DateTime.makeUnsafe("2026-12-15T00:00:00.000Z"),
            },
          ],
          [
            supervisedWorkerId,
            {
              ...McpToolAccessTestkit.liveThreadShell(supervisedWorkerId, {
                runtimeMode: "approval-required",
                interactionMode: "default",
              }),
              projectId: PROJECT_ID,
              title: "Worker Supervised",
            },
          ],
        ]);

        const triggerCalls: Array<CoordinatorRolloverTriggerInput> = [];
        const db = Layer.effectDiscard(runMigrations()).pipe(
          Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
        );
        const projectContext = ProjectContextService.layer.pipe(
          Layer.provide(db),
          Layer.provide(NodeCrypto.layer),
        );
        const threads = Layer.succeed(ThreadManagementService.ThreadManagementService, {
          getThreadShell: (threadId: ThreadId) => Effect.succeed(shells.get(threadId) ?? null),
        } as unknown as ThreadManagementService.ThreadManagementService["Service"]);
        const rollover = Layer.succeed(CoordinatorRolloverService.CoordinatorRolloverService, {
          triggerRollover: (input: CoordinatorRolloverTriggerInput) =>
            Effect.sync(() => {
              triggerCalls.push(input);
              return {
                summaryRefreshed: input.refreshSummary ?? true,
                status: {
                  threadId: input.threadId,
                  projectId: PROJECT_ID,
                  isCoordinator: true,
                  driver: ProviderDriverKind.make("codex"),
                  usedTokens: NonNegativeInt.make(10_000),
                  maxTokens: null,
                  usedRatio: null,
                  tokenUsageEstimated: false,
                  cachedInputTokens: null,
                  inputTokens: null,
                  cacheHitRatio: null,
                  cacheState: "warm" as const,
                  cacheExpiresAt: null,
                  cacheTtlMs: null,
                  lastTurnCompletedAt: null,
                  hasRollingSummary: true,
                  summaryUpdatedAt: null,
                  summarySource: "deterministic" as const,
                  lastSummarizedRunOrdinal: NonNegativeInt.make(1),
                  pendingManualRollover: input.armed ?? true,
                  blockedByBackgroundWork: false,
                  rolloverRecommended: input.armed ?? true,
                  rolloverReason: (input.armed ?? true) ? ("manual" as const) : null,
                  estimatedSeedTokens: null,
                  effectiveSettings: DEFAULT_SERVER_SETTINGS.coordinatorRollover,
                },
              };
            }),
        } as unknown as CoordinatorRolloverService.CoordinatorRolloverService["Service"]);

        const env = yield* Layer.build(Layer.mergeAll(projectContext, threads, rollover));
        const dependencies = Layer.succeedContext(env);
        const toolkit = yield* ProjectContextToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(ProjectContextHandlers.layer).pipe(
              Layer.provide(dependencies),
            ),
          ),
        );

        const callRollover = (
          scope: McpInvocationContext.McpInvocationScope,
          input: { readonly threadId?: ThreadId; readonly armed?: boolean },
        ) =>
          toolkit.handle("t3_coordinator_rollover", input).pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((items) => items.at(-1)),
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            Effect.provide(dependencies),
          );

        const narrowerClientScope: McpInvocationContext.McpInvocationScope = {
          environmentId: ENV_ID,
          requestNamespace: "client:narrow",
          thread: undefined,
          client: {
            sessionId: "client-narrow",
            label: "Narrow Client",
            access: "approval-required",
            linked: false,
          },
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        const linkedAClientScope: McpInvocationContext.McpInvocationScope = {
          environmentId: ENV_ID,
          requestNamespace: "client:link-a",
          thread: undefined,
          client: {
            sessionId: linkAOrigin.sessionId,
            label: linkAOrigin.label,
            access: "approval-required",
            linked: true,
          },
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        const supervisedWorkerScope = scopeFor(
          supervisedWorkerId,
          ProviderInstanceId.make("codex"),
        );
        const fullAccessSelfScope = scopeFor(fullAccessCoordId, ProviderInstanceId.make("codex"));

        // 1. Narrower MCP client cannot arm rollover on a full-access Coordinator thread.
        const narrowRes = yield* callRollover(narrowerClientScope, {
          threadId: fullAccessCoordId,
          armed: true,
        });
        expect(narrowRes?.isFailure).toBe(true);
        if (narrowRes?.isFailure) {
          expect("code" in narrowRes.result ? narrowRes.result.code : undefined).toBe(
            "runtime_mode_escalation_denied",
          );
        }

        // 2. Narrower thread caller cannot disarm rollover on a full-access Coordinator thread.
        const workerRes = yield* callRollover(supervisedWorkerScope, {
          threadId: fullAccessCoordId,
          armed: false,
        });
        expect(workerRes?.isFailure).toBe(true);
        if (workerRes?.isFailure) {
          expect("code" in workerRes.result ? workerRes.result.code : undefined).toBe(
            "runtime_mode_escalation_denied",
          );
        }

        // 3. Fenced linked caller cannot arm rollover on a local thread or another link's thread.
        const crossLocalRes = yield* callRollover(linkedAClientScope, {
          threadId: localSupervisedCoordId,
          armed: true,
        });
        expect(crossLocalRes?.isFailure).toBe(true);
        if (crossLocalRes?.isFailure) {
          expect("code" in crossLocalRes.result ? crossLocalRes.result.code : undefined).toBe(
            "capability_denied",
          );
        }

        const crossLinkRes = yield* callRollover(linkedAClientScope, {
          threadId: linkBCoordId,
          armed: true,
        });
        expect(crossLinkRes?.isFailure).toBe(true);
        if (crossLinkRes?.isFailure) {
          expect("code" in crossLinkRes.result ? crossLinkRes.result.code : undefined).toBe(
            "capability_denied",
          );
        }

        // 4. Deleted target thread is rejected before calling triggerRollover.
        const deletedRes = yield* callRollover(narrowerClientScope, {
          threadId: deletedCoordId,
          armed: true,
        });
        expect(deletedRes?.isFailure).toBe(true);
        if (deletedRes?.isFailure) {
          expect("code" in deletedRes.result ? deletedRes.result.code : undefined).toBe(
            "thread_not_found",
          );
        }

        expect(triggerCalls).toHaveLength(0);

        // 5. Fenced linked caller CAN arm rollover on a Coordinator thread owned by the same link.
        const sameLinkRes = yield* callRollover(linkedAClientScope, {
          threadId: linkACoordId,
          armed: true,
        });
        expect(sameLinkRes?.isFailure).toBe(false);

        // 6. Full-access Coordinator thread CAN arm rollover on itself without passing threadId.
        const selfRes = yield* callRollover(fullAccessSelfScope, { armed: true });
        expect(selfRes?.isFailure).toBe(false);

        expect(triggerCalls.map((call) => call.threadId)).toEqual([
          linkACoordId,
          fullAccessCoordId,
        ]);
      }),
    ),
);
