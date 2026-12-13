import {
  EnvironmentId,
  ProjectId,
  ProjectMemoryId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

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
    }),
  ),
);
