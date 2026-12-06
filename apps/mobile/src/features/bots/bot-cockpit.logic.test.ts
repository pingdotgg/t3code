import {
  BotId,
  BotTriggerId,
  ThreadId,
  type BotTrackedWorker,
  type BotTrackedWorkerState,
  type BotTrigger,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { countActiveBotWorkers, countEnabledBotTriggers } from "./bot-cockpit.logic";

const trigger = (id: string, enabled: boolean): BotTrigger => ({
  id: BotTriggerId.make(id),
  botId: BotId.make("bot-1"),
  name: id,
  kind: "interval",
  enabled,
  prompt: "check the inbox",
  everyMinutes: 30,
  timeOfDay: null,
  weekdays: [],
  webhookKey: null,
  cooldownSeconds: 0,
  lastTriggeredAt: null,
  nextRunAt: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
});

const worker = (workerThreadId: string, state: BotTrackedWorkerState): BotTrackedWorker => ({
  botId: BotId.make("bot-1"),
  workerThreadId: ThreadId.make(workerThreadId),
  projectId: null,
  purpose: workerThreadId,
  state,
  callbackDeliveredAt: null,
  lastSummary: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
});

describe("bot cockpit counts", () => {
  it("counts only switched-on triggers", () => {
    expect(countEnabledBotTriggers([trigger("a", true), trigger("b", false)])).toBe(1);
    expect(countEnabledBotTriggers([])).toBe(0);
  });

  it("counts workers that are running or waiting on a person", () => {
    expect(
      countActiveBotWorkers([
        worker("w1", "running"),
        worker("w2", "waiting_approval"),
        worker("w3", "completed"),
        worker("w4", "failed"),
        worker("w5", "cancelled"),
      ]),
    ).toBe(2);
    expect(countActiveBotWorkers([])).toBe(0);
  });
});
