import type { BotTrackedWorker, BotTrigger } from "@t3tools/contracts";

/** Triggers switched on, which is what the autonomy summary counts as active. */
export function countEnabledBotTriggers(triggers: ReadonlyArray<BotTrigger>): number {
  return triggers.filter((trigger) => trigger.enabled).length;
}

/** Workers still doing something: running, or waiting on a person to answer. */
export function countActiveBotWorkers(workers: ReadonlyArray<BotTrackedWorker>): number {
  return workers.filter(
    (worker) => worker.state === "running" || worker.state === "waiting_approval",
  ).length;
}
