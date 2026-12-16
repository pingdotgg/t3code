import {
  isDelegatedAppThread,
  type AgentSlotSettings,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts";

export type SlotThread = Pick<OrchestrationV2AppThread, "lineage" | "delegatedFrom">;

/** Whether this thread's runs are governed by the environment's arsenal. */
export const threadUsesAgentSlots = (settings: AgentSlotSettings, thread: SlotThread): boolean =>
  settings.enabled && (settings.scope === "all" || isDelegatedAppThread(thread));

export type SlotAdmission =
  | { readonly action: "start" }
  | { readonly action: "queue" }
  | { readonly action: "refuse"; readonly reason: "queue-full" };

/**
 * Decides what a run that wants to start now does. `reserved` counts starts this server admitted
 * but has not committed yet, so two threads cannot both take the last slot.
 */
export function admitAgentRun(input: {
  readonly settings: AgentSlotSettings;
  readonly applies: boolean;
  readonly active: number;
  readonly reserved: number;
  readonly queued: number;
  /** A delegated completion wake must always queue: the parent waits on it. */
  readonly mustQueue: boolean;
}): SlotAdmission {
  if (!input.applies) return { action: "start" };
  if (input.active + input.reserved < input.settings.slots) return { action: "start" };
  return input.queued < input.settings.queueLength || input.mustQueue
    ? { action: "queue" }
    : { action: "refuse", reason: "queue-full" };
}

/** How many waiting runs the environment can still admit into free slots. */
export function freeAgentSlots(input: {
  readonly settings: AgentSlotSettings;
  readonly active: number;
  readonly reserved: number;
}): number {
  if (!input.settings.enabled) return 0;
  return Math.max(0, input.settings.slots - input.active - input.reserved);
}
