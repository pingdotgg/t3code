/**
 * The core rows of the society, field for field in snake_case so the store maps rows to these
 * types without renaming. Timestamps are ISO 8601 strings.
 */

export type AgentKind = "master" | "project" | "specialist";

/** What an agent is doing, as the board shows it. */
export type AgentActivity = "idle" | "working" | "waiting" | "error" | "settled";

export interface SocietyAgent {
  id: string;
  t3_thread_id: string;
  address: string;
  kind: AgentKind;
  parent_id: string | null;
  t3_project_id: string | null;
  brief: string;
  notify_owner: boolean;
  plan_todo_id: string | null;
  title: string;
  activity: AgentActivity;
  settled: boolean;
  created_at: string;
  updated_at: string;
}

/** A compact view of an agent for lists: who it is, who owns it and what it is doing. */
export interface SocietyAgentSummary {
  id: string;
  t3_thread_id: string;
  address: string;
  kind: AgentKind;
  title: string;
  /** The parent's address, or null for the master. */
  parent: string | null;
  /** The project's slug, or null when it belongs to none. */
  project: string | null;
  t3_project_id: string | null;
  activity: AgentActivity;
  settled: boolean;
}

/** Who merges a task's pull request: the project agent (default) or the human. */
export type MergeBy = "project-agent" | "human";

export interface SocietyProject {
  t3_project_id: string;
  slug: string;
  name: string;
  root_path: string;
  project_agent_id: string | null;
  merge_by: MergeBy;
  /** Path to a prompt that replaces the project prompt for this project, or null. */
  project_prompt: string | null;
  /** Whether starting a to-do in this project creates a project agent automatically. */
  auto_agent: boolean;
  created_at: string;
  updated_at: string;
}

export type MessageState = "queued" | "sending" | "delivered" | "held" | "failed" | "cancelled";

/** `steer`: slip into the running turn; `queue`: deliver when the turn ends. */
export type MessageDelivery = "steer" | "queue";

export interface SocietyMessage {
  id: string;
  /** The sender's address, or `human`. */
  from: string;
  /** The recipient's address, or `human`. */
  to: string;
  body: string;
  reply_to: string | null;
  state: MessageState;
  delivery: MessageDelivery;
  created_at: string;
  delivered_at: string | null;
}

export interface SocietyWatch {
  id: string;
  watcher_id: string;
  target_id: string;
  created_at: string;
  /** Set when the target next went idle; a watch fires once. */
  fired_at: string | null;
}

export type BreakerMode = "hold" | "notify" | "off";

export interface BreakerConfig {
  mode: BreakerMode;
  maxMessages: number;
  windowMs: number;
}
