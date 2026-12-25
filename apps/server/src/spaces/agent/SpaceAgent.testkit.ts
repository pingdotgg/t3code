import { MessageId, ProjectId, RunId, ThreadId } from "@t2code/contracts/baseSchemas";
import type { ModelSelection } from "@t2code/contracts/modelSelection";
import type { OrchestrationMessageContext } from "@t2code/contracts/composerContext";
import type { OrchestrationV2Run } from "@t2code/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t2code/contracts/providerInstance";
import type { Project } from "@t2code/contracts/project";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { idleThreadProjection, liveThreadShell } from "../../mcp/McpToolAccess.testkit.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as Project_ from "../../project/ProjectService.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import { environmentId } from "../service/Spaces.testkit.ts";
import * as SpaceAgent from "./SpaceAgentService.ts";

export const projectId = ProjectId.make("project:ask");
export const existingId = ThreadId.make("existing-thread");
const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const runFor = (id: string, status: OrchestrationV2Run["status"], messageId: string) =>
  ({
    id: RunId.make(id),
    threadId: existingId,
    ordinal: 1,
    providerInstanceId: "codex" as ProviderInstanceId,
    modelSelection: { instanceId: "codex" as ProviderInstanceId, model: "gpt-5" },
    providerThreadId: null,
    userMessageId: MessageId.make(messageId),
    rootNodeId: null,
    activeAttemptId: null,
    status,
    requestedAt: now,
    startedAt: null,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  }) satisfies OrchestrationV2Run;
const project = {
  id: projectId,
  title: "Ask",
  workspaceRoot: "/tmp/ask",
  defaultModelSelection: { instanceId: "codex" as ProviderInstanceId, model: "gpt-5" },
  scripts: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  deletedAt: null,
} satisfies Project;

export interface Sent {
  readonly commandId: string;
  readonly messageId: string;
  readonly threadId: string;
  readonly text: string;
  readonly title?: string;
  readonly mode?: string;
  readonly modelSelection?: ModelSelection;
  readonly context: OrchestrationMessageContext | undefined;
  readonly createdBy: string;
  readonly creationSource: string;
}

export const harness = Effect.fn("SpaceAgentTest.harness")(function* (
  options: {
    readonly archived?: boolean;
    readonly missing?: boolean;
    readonly allocatedRunIds?: boolean;
  } = {},
) {
  const sends = yield* Ref.make<ReadonlyArray<Sent>>([]);
  const launches = yield* Ref.make<ReadonlyArray<Sent>>([]);
  const shell = {
    ...liveThreadShell(existingId, { activeRunId: null }),
    projectId,
    archivedAt: options.archived ? now : null,
  };
  const layer = Layer.mergeAll(
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: () => Effect.succeed(options.missing ? null : shell),
      sendToThread: (input) =>
        Ref.update(sends, (all) => [
          ...all,
          {
            commandId: input.commandId,
            messageId: input.messageId,
            threadId: input.threadId,
            text: input.text,
            mode: input.mode,
            context: input.context,
            createdBy: input.createdBy,
            creationSource: input.creationSource,
          },
        ]).pipe(
          Effect.map(() => {
            const run = runFor("run-sent", "queued", input.messageId);
            return {
              run,
              dispatch: { sequence: 1, storedEvents: [] },
              projection: { ...idleThreadProjection(shell), runs: [run] },
              message: {
                id: input.messageId,
                threadId: input.threadId,
                runId: run.id,
                nodeId: null,
                role: "user" as const,
                text: input.text,
                attachments: [],
                streaming: false,
                createdAt: now,
                updatedAt: now,
                createdBy: input.createdBy,
                creationSource: input.creationSource,
              },
              turnItem: null,
              delivery: "queued" as const,
            };
          }),
        ),
    }),
    Layer.mock(ThreadLaunch.ThreadLaunchService)({
      launch: (input) =>
        Ref.update(launches, (all) => [
          ...all,
          {
            commandId: input.commandId,
            messageId: input.initialMessage?.messageId ?? "none",
            threadId: input.threadId ?? existingId,
            text: input.initialMessage?.text ?? "",
            title: input.title,
            modelSelection: input.modelSelection,
            context: input.initialMessage?.context,
            createdBy: input.createdBy,
            creationSource: input.creationSource,
          },
        ]).pipe(
          Effect.map(() => ({
            threadId: input.threadId ?? existingId,
            resumed: false,
            projection: {
              ...idleThreadProjection(shell),
              runs: [
                runFor(
                  options.allocatedRunIds
                    ? `run:thread:${encodeURIComponent(input.threadId ?? existingId)}:ordinal:1`
                    : "run-new",
                  "preparing",
                  input.initialMessage?.messageId ?? "none",
                ),
              ],
            },
          })),
        ),
    }),
    Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.empty }),
    Layer.mock(Project_.ProjectService)({ getById: () => Effect.succeedSome(project) }),
    Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(environmentId),
    }),
  );
  const service = yield* SpaceAgent.make.pipe(Effect.provide(layer));
  return { service, sends, launches };
});
