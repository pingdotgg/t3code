import type { SocietyAgent, SocietyMessage, SocietyProject } from "./entities.ts";
import type { MemoryTreeView } from "./memory.ts";
import type { BridgeProviderModels, RoleModelSelection, RoleModelsConfig } from "./models.ts";
import type { SocietyNotification } from "./notifications.ts";
import type { SocietyProcess } from "./processes.ts";
import type { PromptInfo } from "./prompts.ts";
import type { PrState, Todo } from "./todos.ts";

/**
 * The whole society state as the bridge hands it to the desktop, in one snapshot; after that,
 * {@link SocietyEvent}s are applied on top in `seq` order.
 */
export interface SocietyStateSnapshot {
  master: SocietyAgent | null;
  projects: SocietyProject[];
  agents: SocietyAgent[];
  notifications: SocietyNotification[];
  todos: Todo[];
  /** How many finished to-dos there are in all, so a client holding only some of them counts the rest. */
  doneTotal: number;
  /** Messages the breaker is holding back. */
  heldMessages: SocietyMessage[];
  processes: SocietyProcess[];
  prompts: PromptInfo[];
  roleModels: RoleModelsConfig;
  defaultModel: RoleModelSelection | null;
  availableModels: BridgeProviderModels[];
  /** T3 threads with requests still waiting on a person. */
  pendingRequestThreadIds: string[];
  /** Each agent's pull request while live, by agent id (or T3 thread id). */
  prStates: Record<string, { url: string; state: PrState }>;
  /** How each agent's last finished turn ended, by agent id (or T3 thread id). */
  lastTurnStatuses: Record<string, "completed" | "failed" | "interrupted">;
}

/** The kinds of change the bridge streams after the snapshot. */
export const SOCIETY_EVENT_TYPES = [
  "snapshot",
  "agent.updated",
  "agent.removed",
  "project.updated",
  "message.updated",
  "notification.created",
  "notification.updated",
  "todo.updated",
  "todo.removed",
  "process.updated",
  "prompt.updated",
  "role_models.updated",
  "pr.updated",
  "turn.completed",
  "memory.updated",
] as const;
export type SocietyEventType = (typeof SOCIETY_EVENT_TYPES)[number];

/**
 * One change on the stream. `payload` is the row the event is about (a `SocietyAgent`, a `Todo`,
 * a `SocietyNotification`, ...), or the event's own shape for `snapshot` and `role_models.updated`.
 */
export interface SocietyEvent {
  seq: number;
  type: SocietyEventType;
  ts: string;
  payload: unknown;
}

/** Re-exported for convenience: a memory tree view arrives in `memory.updated` payloads. */
export type SocietyMemoryView = MemoryTreeView;
