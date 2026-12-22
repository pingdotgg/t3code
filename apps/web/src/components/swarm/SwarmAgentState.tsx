import type { SwarmAgentState as AgentState } from "@t3tools/client-runtime/swarm";
import { msg, useMessages } from "gt-react";

import { cn } from "~/lib/utils";

const STATES = {
  approval: [msg("Needs your approval"), "font-medium text-info-foreground"],
  input: [msg("Needs your answer"), "font-medium text-info-foreground"],
  working: [msg({ context: "agent status" })`Working`, "text-success-foreground"],
  waiting: [msg({ context: "agent status" })`Idle`, "text-secondary-label"],
  failed: [msg({ context: "agent status" })`Failed`, "text-destructive-foreground"],
  stopped: [msg({ context: "agent status" })`Stopped`, "text-secondary-label"],
  finished: [msg({ context: "agent status" })`Finished`, "text-secondary-label"],
} as const;

export function SwarmAgentStateLabel({ state }: { state: AgentState }) {
  const m = useMessages();
  const [label, className] = STATES[state];
  return <span className={cn("whitespace-nowrap", className)}>{m(label)}</span>;
}

/** Whether an agent in this state is at rest, which its bug shows by sleeping. */
export const isResting = (state: AgentState) =>
  state === "waiting" || state === "stopped" || state === "finished";
