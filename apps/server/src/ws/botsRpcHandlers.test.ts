import { assert, describe, it } from "@effect/vitest";
import {
  BOT_WS_METHODS,
  BotId,
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskId,
  type BotRoutineSummary,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { makeBotsWsHandlers, type BotsWsHandlerDeps } from "./botsRpcHandlers.ts";

const now = "2026-11-29T00:00:00.000Z";

const sampleRoutine: BotRoutineSummary = {
  botId: BotId.make("bot-1"),
  scheduledTaskId: ScheduledTaskId.make("task-1"),
  playbookSlug: null,
  task: {
    id: ScheduledTaskId.make("task-1"),
    title: "Webhook routine",
    prompt: "Run checks.",
    enabled: true,
    schedule: { type: "webhook", signature: null },
    projectId: ProjectId.make("proj-1"),
    threadId: null,
    workspaceStrategy: { type: "root" },
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5",
    },
    runtimeMode: "approval-required",
    interactionMode: "default",
    sendMode: "queue",
    createdBy: "user",
    creationSource: "server",
    createdAt: now,
    updatedAt: now,
    nextRunAt: null,
    lastRunAt: null,
    lastRunStatus: "never",
    lastRunError: null,
    runCount: 0,
    webhook: {
      path: "/api/webhooks/scheduled-tasks/secret-token-value",
      url: null,
      hasSecret: false,
    },
  },
};

const makeStubDeps = (canViewRoutineWebhooks: boolean): BotsWsHandlerDeps => ({
  botService: {
    listRoutines: () => Effect.succeed([sampleRoutine]),
  } as unknown as BotsWsHandlerDeps["botService"],
  botStore: {} as BotsWsHandlerDeps["botStore"],
  botMemory: {} as BotsWsHandlerDeps["botMemory"],
  botHandoffs: {} as BotsWsHandlerDeps["botHandoffs"],
  botConnectedApps: {} as BotsWsHandlerDeps["botConnectedApps"],
  botEventRouter: {} as BotsWsHandlerDeps["botEventRouter"],
  canViewRoutineWebhooks,
});

describe("botsRpcHandlers", () => {
  it.effect("withholds routine webhook credentials from read-scoped sessions", () =>
    Effect.gen(function* () {
      const handlers = makeBotsWsHandlers(makeStubDeps(false));
      const result = yield* handlers[BOT_WS_METHODS.botsRoutinesList]({
        botId: sampleRoutine.botId,
      });
      assert.equal(result.routines.length, 1);
      assert.equal(result.routines[0]?.task.title, "Webhook routine");
      assert.isUndefined(result.routines[0]?.task.webhook);
    }),
  );

  it.effect("exposes routine webhook details to operate-scoped sessions", () =>
    Effect.gen(function* () {
      const handlers = makeBotsWsHandlers(makeStubDeps(true));
      const result = yield* handlers[BOT_WS_METHODS.botsRoutinesList]({
        botId: sampleRoutine.botId,
      });
      assert.equal(result.routines.length, 1);
      assert.equal(
        result.routines[0]?.task.webhook?.path,
        "/api/webhooks/scheduled-tasks/secret-token-value",
      );
    }),
  );
});
