import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import { ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as AgentSessionImporter from "../project/AgentSessionImporter.ts";
import * as AgentSessionScanner from "../project/AgentSessionScanner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as AcpRegistrySessions from "../provider/AcpRegistrySessions.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ContextAgentConversationImport from "./ContextAgentConversationImport.ts";

const projectId = ProjectId.make("project-1");
const instanceId = ProviderInstanceId.make("contextAgent");
const ownedThreadId = ThreadId.make("thread-owned");

const thread = (
  sessionId: string,
  worktree: AgentSessionScanner.AgentSessionContextAgentThread["worktree"],
): AgentSessionScanner.AgentSessionContextAgentThread => ({
  instanceId,
  conversation: {
    sessionId,
    title: `Conversation ${sessionId}`,
    folder: worktree?.path ?? "/work/app",
    worktree,
    createdAt: "2026-12-01T00:00:00.000Z",
    runtimeMode: "auto",
  },
  worktree,
});

describe("ContextAgentConversationImport", () => {
  it.effect(
    "binds each conversation no thread holds to a new thread, and fills histories after",
    () =>
      Effect.gen(function* () {
        const launches: Array<ThreadLaunchService.ThreadLaunchInput> = [];
        const histories: Array<ThreadId> = [];
        const historiesDone = yield* Deferred.make<void>();
        const layer = ContextAgentConversationImport.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(AgentSessionScanner.AgentSessionScanner)({
                contextAgentThreads: (root) =>
                  Effect.succeed(
                    root === "/work/app"
                      ? [
                          thread("owned", null),
                          thread("fresh", null),
                          thread("in-worktree", { path: "/work/app-wt", branch: "feature" }),
                        ]
                      : [],
                  ),
              }),
              Layer.mock(AgentSessionImporter.AgentSessionImporter)({
                importNativeHistory: ({ threadId }) =>
                  Effect.sync(() => histories.push(threadId)).pipe(
                    Effect.flatMap((count) =>
                      count === 2 ? Deferred.succeed(historiesDone, undefined) : Effect.void,
                    ),
                    Effect.as(0),
                  ),
              }),
              Layer.mock(ProjectService.ProjectService)({
                getById: () => Effect.succeedSome({ workspaceRoot: "/work/app" } as never),
              }),
              Layer.mock(AcpRegistrySessions.AcpRegistrySessions)({
                findOwner: ({ sessionId }) =>
                  Effect.succeed(sessionId === "owned" ? ownedThreadId : null),
              }),
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                // The owning thread already has its history.
                getThreadShell: () =>
                  Effect.succeed({ historyOrigin: null, latestRunId: "run-1" } as never),
              }),
              Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                launch: (input) =>
                  Effect.sync(
                    () => ({ threadId: ThreadId.make(`thread-${launches.push(input)}`) }) as never,
                  ),
              }),
              Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({
                enqueueCommand: (effect) => effect,
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([]),
              }),
              ServerSettings.layerTest(),
              NodeCrypto.layer,
            ),
          ),
        );

        const result = yield* Effect.gen(function* () {
          const service = yield* ContextAgentConversationImport.ContextAgentConversationImport;
          return yield* service.importInto({ projectId });
        }).pipe(Effect.provide(layer));

        expect(result).toEqual({ importedCount: 2, skippedCount: 0 });
        expect(
          launches.map((launch) => ({
            title: launch.title,
            model: launch.modelSelection.model,
            runtimeMode: launch.runtimeMode,
            workspaceStrategy: launch.workspaceStrategy,
            nativeId: launch.importedNativeThread?.ref.nativeId,
          })),
        ).toEqual([
          {
            title: "Conversation fresh",
            model: "default",
            runtimeMode: "auto",
            workspaceStrategy: { type: "root" },
            nativeId: "fresh",
          },
          {
            title: "Conversation in-worktree",
            model: "default",
            runtimeMode: "auto",
            workspaceStrategy: { type: "existing_worktree", worktreePath: "/work/app-wt" },
            nativeId: "in-worktree",
          },
        ]);
        // The owned conversation keeps its thread; only the new threads load their history.
        yield* Deferred.await(historiesDone);
        expect([...histories].sort()).toEqual([
          ThreadId.make("thread-1"),
          ThreadId.make("thread-2"),
        ]);
      }),
  );
});
