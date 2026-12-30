/**
 * Processes an agent or the society left running, as the Processes view lists them.
 */

export type ProcessKind = "terminal" | "command" | "subagent" | "detached";

export type ProcessStatus = "running" | "idle" | "stopping" | "exited";

export interface SocietyProcess {
  id: string;
  kind: ProcessKind;
  label: string;
  command: string;
  cwd: string | null;
  t3_project_id: string | null;
  project_slug: string | null;
  t3_thread_id: string | null;
  agent_address: string | null;
  pid: number | null;
  status: ProcessStatus;
  started_at: string;
  can_stop: boolean;
}
