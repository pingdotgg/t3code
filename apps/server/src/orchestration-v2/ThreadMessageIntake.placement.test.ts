// Placement-profile intake (fork patch placement-profiles). These cases stub the thread
// records placement reads, so this file stays on the legacy mock allowlist.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { CommandId, MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { OrchestratorDispatchError } from "./Orchestrator.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";

const dispatchCommand = (command: OrchestrationV2Command, sender = { managesProviders: true }) =>
  ThreadMessageIntake.dispatchCommand(command, sender);

const layerIntakeTest = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-placement-intake-",
}).pipe(
  Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(ProviderRegistry.layerEmpty),
);

const layerFailingDispatchHandler =
  (captured: OrchestrationV2ServerCommand[]) => (command: OrchestrationV2ServerCommand) => {
    captured.push(command);
    return Effect.fail(
      new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Stop after intake",
      }),
    );
  };

it.effect.each([
  {
    name: "its own account follows the thread",
    model: "claude-david/claude-opus-5-5",
    kept: false,
  },
  {
    name: "another account of the profile stays a pick",
    model: "claude-1/claude-opus-5-5",
    kept: true,
  },
])("a queued message in a profile thread on $name", ({ model, kept }) =>
  Effect.gen(function* () {
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const provider: ServerProvider = {
      instanceId,
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-09-13T00:00:00.000Z",
      models: ["claude-david/claude-opus-5-5", "claude-1/claude-opus-5-5"].map((slug) => ({
        slug,
        name: slug,
        isCustom: false,
        capabilities: null,
      })),
      slashCommands: [],
      skills: [],
    };
    const own = { instanceId, model: "claude-david/claude-opus-5-5" };
    const captured: OrchestrationV2ServerCommand[] = [];
    yield* dispatchCommand({
      type: "message.dispatch",
      commandId: CommandId.make("send-queued"),
      threadId: ThreadId.make("thread-profile"),
      messageId: MessageId.make("message-queued"),
      modelSelection: { instanceId, model },
      text: "next",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            dispatch: layerFailingDispatchHandler(captured),
            // No shell: the thread counts as active, so it keeps its account.
            getThreadShell: () => Effect.succeed(null as never),
            getThreadRecords: () =>
              Effect.succeed({
                thread: {
                  id: ThreadId.make("thread-profile"),
                  projectId: ProjectId.make("project-profile"),
                  modelSelection: own,
                  tags: ["placement:coding"],
                },
              } as never),
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([provider]),
          }),
          ServerSettings.layerTest({
            placementProfiles: {
              coding: {
                label: "Coding",
                entries: [
                  { selection: own, enabled: true },
                  { selection: { instanceId, model: "claude-1/claude-opus-5-5" }, enabled: true },
                ],
              },
            },
          }),
        ),
      ),
      Effect.result,
    );
    const sent = captured.find((command) => command.type === "message.dispatch");
    if (kept) {
      expect(sent).toMatchObject({ modelSelection: { instanceId, model } });
    } else {
      // Without a copy of the account it runs wherever placement has moved the thread.
      expect(sent).not.toHaveProperty("modelSelection");
    }
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect.each([
  { name: "compacts on the account it leaves", usedTokens: 150_000, compacts: true },
  { name: "sends as is with a small context", usedTokens: 20_000, compacts: false },
])("a send placement moves off an idle thread's account $name", ({ usedTokens, compacts }) =>
  Effect.gen(function* () {
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const provider: ServerProvider = {
      instanceId,
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-09-13T00:00:00.000Z",
      models: ["claude-alex/claude-opus-5-5", "claude-david/claude-opus-5-5"].map((slug) => ({
        slug,
        name: slug,
        isCustom: false,
        capabilities: null,
      })),
      slashCommands: [{ name: "compact" }],
      skills: [],
    };
    const alex = { instanceId, model: "claude-alex/claude-opus-5-5" };
    const david = { instanceId, model: "claude-david/claude-opus-5-5" };
    const threadId = ThreadId.make("thread-switch");
    const providerThreadId = "provider-thread-switch";
    const latestRun = {
      id: RunId.make("run-latest"),
      ordinal: 2,
      status: "completed",
      providerThreadId,
      userMessageId: MessageId.make("message-latest"),
      startedAt: "2026-09-13T00:00:00.000Z",
      completedAt: "2026-09-13T00:05:00.000Z",
    };
    const captured: OrchestrationV2ServerCommand[] = [];
    yield* dispatchCommand({
      type: "message.dispatch",
      commandId: CommandId.make("send-after-idle"),
      threadId,
      messageId: MessageId.make("message-after-idle"),
      modelSelection: alex,
      text: "next",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            dispatch: (command) =>
              command.commandId.endsWith(":placement-switch-compact")
                ? Effect.sync(() => {
                    captured.push(command);
                    return {} as never;
                  })
                : layerFailingDispatchHandler(captured)(command),
            hasReceipt: () => Effect.succeed(false),
            getThreadShell: () =>
              Effect.succeed({ latestRunCompletedAt: latestRun.completedAt } as never),
            getThreadRecords: () =>
              Effect.succeed({
                thread: {
                  id: threadId,
                  projectId: ProjectId.make("project-switch"),
                  modelSelection: alex,
                  activeProviderThreadId: providerThreadId,
                  tags: ["placement:coding"],
                },
                runs: [latestRun],
                providerTurns: [{ providerThreadId, tokenUsage: { usedTokens } }],
              } as never),
            getMessagesById: () =>
              Effect.succeed(
                new Map([
                  [
                    latestRun.userMessageId,
                    { id: latestRun.userMessageId, role: "user", text: "work", attachments: [] },
                  ],
                ]) as never,
              ),
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([provider]),
          }),
          ServerSettings.layerTest({
            placementProfiles: {
              coding: {
                label: "Coding",
                entries: [
                  // Alex takes no new work, so the send moves to David.
                  { selection: alex, enabled: false },
                  { selection: david, enabled: true },
                ],
              },
            },
          }),
        ),
      ),
      Effect.result,
    );
    const sends = captured.filter((command) => command.type === "message.dispatch");
    const message = sends.find((command) => command.messageId === "message-after-idle");
    expect(message).toMatchObject({ modelSelection: david });
    if (compacts) {
      expect(sends[0]).toMatchObject({
        text: "/compact",
        modelSelection: alex,
        dispatchMode: { type: "start_immediately" },
      });
      expect(message).toMatchObject({ dispatchMode: { type: "queue_after_active" } });
    } else {
      expect(sends).toHaveLength(1);
      expect(message).toMatchObject({ dispatchMode: { type: "start_immediately" } });
    }
  }).pipe(Effect.provide(layerIntakeTest)),
);
