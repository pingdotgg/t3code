import { assert, it } from "@effect/vitest";
import { CommandId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { BrokerSandboxResourceId } from "@t3tools/contracts/brokerSandbox";
import { type OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as BrokerSandboxes from "./BrokerSandboxes.ts";
import * as SandboxConversations from "./SandboxConversations.ts";

it.effect.each([false, true])(
  "creates a bound empty thread without exceeding an administrator ceiling: %s",
  (restricted) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("sandbox-thread");
      const projectId = ProjectId.make("sandbox-control-project");
      const providerInstanceId = ProviderInstanceId.make("sandbox-agent");
      const id = BrokerSandboxResourceId.make("owned");
      const requestId = CommandId.make("conversation");
      let bound = false;
      let creates = 0;
      let shell: OrchestrationV2ThreadShell | null = null;
      const dependencies = Layer.mergeAll(
        Layer.mock(BrokerSandboxes.BrokerSandboxes)({
          conversationConfiguration: {
            projectId,
            modelSelection: { instanceId: providerInstanceId, model: "local-model" },
          },
          prepareConversation: () =>
            Effect.sync(() => {
              bound = true;
              return {
                threadId,
                projectId,
                providerInstanceId,
                resourceId: id,
                requestId,
                controlRoot: "/home/user/control",
              };
            }),
        }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: () => Effect.succeed(shell),
          dispatch: (command) =>
            Effect.sync(() => {
              assert.isTrue(bound);
              assert.equal(command.type, "thread.create");
              assert.notProperty(command, "initialMessage");
              assert.propertyVal(command, "worktreePath", null);
              assert.propertyVal(command, "runtimeMode", "full-access");
              shell = liveThreadShell(threadId, { activeRunId: null });
              creates++;
              return { sequence: 1, storedEvents: [] };
            }),
        }),
        Layer.mock(ProjectStore.ProjectStoreV2)({
          get: () =>
            Effect.succeedSome({
              projectId,
              title: "Control",
              workspaceRoot: "/home/user/control",
              defaultModelSelection: null,
              defaultThreadEnvMode: null,
              hasCustomTitle: false,
              autoPull: false,
              faviconPath: null,
              projectIcon: null,
              scripts: [],
              trackedFolders: [],
              pinnedAt: null,
              archivedAt: null,
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
              deletedAt: null,
            }),
        }),
        ServerSettings.layerTest(
          {},
          restricted
            ? {
                organization: "Example",
                lockedSettings: [],
                limits: { maxRuntimeMode: "approval-required" },
              }
            : undefined,
        ),
      );
      yield* Effect.gen(function* () {
        const service = yield* SandboxConversations.SandboxConversations;
        if (restricted) {
          assert.equal(
            (yield* service.start({ id, requestId }).pipe(Effect.flip)).category,
            "unsupported-mode",
          );
          assert.isFalse(bound);
          assert.equal(creates, 0);
        } else {
          assert.deepEqual(yield* service.start({ id, requestId }), { threadId, projectId });
          assert.deepEqual(yield* service.start({ id, requestId }), { threadId, projectId });
          assert.equal(creates, 1);
        }
      }).pipe(Effect.provide(SandboxConversations.layer.pipe(Layer.provide(dependencies))));
    }),
);
