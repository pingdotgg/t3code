import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";

export type AgentRole =
  | "orchestrator"
  | "worker"
  | "reviewer"
  | "tester"
  | "researcher"
  | "designer"
  | "planner";

// `delegate_task` writes the role the caller asked for into the first line of the child's prompt.
const DELEGATED_ROLE = /^Act as the (\w+) sub-agent for this task\.\s*/;

const DELEGATED_ROLES: Readonly<Record<string, AgentRole>> = {
  implementation: "worker",
  research: "researcher",
  review: "reviewer",
  design: "designer",
  test: "tester",
};

const TITLE_ROLES: ReadonlyArray<readonly [AgentRole, RegExp]> = [
  ["worker", /\b(?:implement|fix|repair|build|refactor|(?:add|write|update|create)\b)/i],
  ["reviewer", /\b(?:review|audit|critic|verdict)/i],
  ["tester", /\b(?:tests?|testing|tester|qa|regressions?|verify|verification)\b/i],
  ["researcher", /\b(?:research|explor|investigat|analy[sz]|(?:find|search)\b)/i],
  ["designer", /\bdesign/i],
  ["planner", /\b(?:plan|planner|planning|architect\w*)\b/i],
];

/** The role the caller asked for, else what the agent does, else the first role its title names. */
export function resolveAgentRole(input: {
  readonly prompt: string;
  readonly title: string;
  readonly spawnedAgents: boolean;
}): AgentRole {
  const delegated = DELEGATED_ROLES[DELEGATED_ROLE.exec(input.prompt)?.[1] ?? ""];
  if (delegated) return delegated;
  if (input.spawnedAgents) return "orchestrator";
  let role: AgentRole = "worker";
  let first = Number.POSITIVE_INFINITY;
  for (const [candidate, pattern] of TITLE_ROLES) {
    const index = input.title.search(pattern);
    if (index !== -1 && index < first) {
      role = candidate;
      first = index;
    }
  }
  return role;
}

export function agentTaskText(titleOrPrompt: string): string {
  return formatSubagentDisplayTitle(titleOrPrompt.replace(DELEGATED_ROLE, ""));
}
