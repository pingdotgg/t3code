/* oxlint-disable t3code/no-untranslated-copy, t3code/no-em-dash-copy -- Custom fork Kanban feature. */
export type KanbanStatus =
  | "todo"
  | "awaiting_user"
  | "in_progress"
  | "in_test"
  | "tested"
  | "code_reviewed"
  | "ready_to_deploy"
  | "done";

export interface KanbanColumnDefinition {
  readonly id: KanbanStatus;
  readonly label: string;
  readonly description: string;
}

export const KANBAN_COLUMNS: ReadonlyArray<KanbanColumnDefinition> = [
  { id: "todo", label: "TO DO", description: "Queued tasks waiting to be picked up" },
  {
    id: "awaiting_user",
    label: "AWAITING USER",
    description: "Waiting for user input, review, or decision",
  },
  { id: "in_progress", label: "IN PROGRESS", description: "Actively being implemented" },
  { id: "in_test", label: "IN TEST", description: "Under verification or testing" },
  { id: "tested", label: "TESTED", description: "Verified and ready to finalize" },
  {
    id: "code_reviewed",
    label: "CODE REVIEWED",
    description: "Approved by code-reviewer; ready for release",
  },
  {
    id: "ready_to_deploy",
    label: "READY TO DEPLOY",
    description: "Approved and ready for release or deployment",
  },
  { id: "done", label: "DONE", description: "Completed tasks" },
];

export const KANBAN_STATUS_IDS: ReadonlySet<KanbanStatus> = new Set(
  KANBAN_COLUMNS.map((col) => col.id),
);

export type KanbanPriority = "low" | "medium" | "high" | "urgent";

export interface KanbanTicketNote {
  readonly id: string;
  readonly agent: string;
  readonly text: string;
  readonly createdAt: string;
}

export interface KanbanTicket {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly status: KanbanStatus;
  readonly agent: string;
  readonly priority: KanbanPriority;
  readonly threadId?: string | undefined;
  readonly environmentId?: string | undefined;
  readonly tags: ReadonlyArray<string>;
  readonly notes: ReadonlyArray<KanbanTicketNote>;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface KanbanAgentConfig {
  readonly name: string;
  readonly color: string;
}

export interface KanbanBoardState {
  readonly version: 1;
  readonly projectKey?: string | undefined;
  readonly updatedAt: string;
  readonly agents: Readonly<Record<string, KanbanAgentConfig>>;
  readonly tickets: ReadonlyArray<KanbanTicket>;
}

export interface KanbanProjectSummary {
  readonly key: string;
  readonly ticketCount: number;
  readonly updatedAt: string;
}

export const AGENT_COLOR_PALETTE: ReadonlyArray<string> = [
  "#e11d48",
  "#2563eb",
  "#059669",
  "#d97706",
  "#7c3aed",
  "#0891b2",
  "#ea580c",
  "#db2777",
  "#4f46e5",
  "#65a30d",
  "#0d9488",
  "#9333ea",
];

export const DEFAULT_AGENT_COLORS: Readonly<Record<string, string>> = {
  claude: "#d97706",
  "claude code": "#d97706",
  codex: "#2563eb",
  cursor: "#7c3aed",
  grok: "#e11d48",
  antigravity: "#0891b2",
  gemini: "#059669",
  opencode: "#ea580c",
  kiro: "#9333ea",
  pi: "#db2777",
  copilot: "#4f46e5",
  "github copilot": "#4f46e5",
  "replay (dev)": "#0d9488",
};

export function normalizeAgentKey(agent: string): string {
  return agent.trim().toLowerCase() || "unassigned";
}

export function hashString(value: string): number {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export function resolveAgentColor(
  agent: string,
  agents: Readonly<Record<string, KanbanAgentConfig>>,
): string {
  const key = normalizeAgentKey(agent);
  const configured = agents[key];
  if (configured?.color) return configured.color;
  const preset = DEFAULT_AGENT_COLORS[key];
  if (preset) return preset;
  if (key === "unassigned") return "#64748b";
  return AGENT_COLOR_PALETTE[hashString(key) % AGENT_COLOR_PALETTE.length]!;
}

export function isKanbanStatus(value: unknown): value is KanbanStatus {
  return typeof value === "string" && KANBAN_STATUS_IDS.has(value as KanbanStatus);
}

export function normalizeProjectKey(project: string): string {
  const cleaned = project
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return cleaned || "default";
}

export function createEmptyBoard(projectKey = "default"): KanbanBoardState {
  return {
    version: 1,
    projectKey,
    updatedAt: new Date().toISOString(),
    agents: {},
    tickets: [],
  };
}

export const KANBAN_STORAGE_KEY = "t3code:kanban:board:v1";
export const KANBAN_API_PREFIX = "/__t3_kanban";

export function formatAgentInstructions(cliScriptPath: string, projectKey = "default"): string {
  const escaped = cliScriptPath.replaceAll("\\", "\\\\");
  const projectFlag = ` --project "${projectKey}"`;
  return [
    `## Kanban Board Tracking — Project: ${projectKey} (Required)`,
    "",
    `You MUST track every task you create or handle on the "${projectKey}" Kanban board.`,
    'Allowed statuses: `todo` ("TO DO"), `awaiting_user` ("AWAITING USER"), `in_progress` ("IN PROGRESS"), `in_test` ("IN TEST"), `tested` ("TESTED"), `code_reviewed` ("CODE REVIEWED"), `ready_to_deploy` ("READY TO DEPLOY"), `done` ("DONE").',
    "Always pass your own agent name with `--agent` so the ticket gets your unique color on the board.",
    "",
    "Commands:",
    `- Create a task before starting: \`node "${escaped}" create${projectFlag} --title "<short title>" --agent "<your-agent-name>" --status todo --description "<details>"\``,
    `- Move to AWAITING USER when blocked on user input/approval: \`node "${escaped}" move${projectFlag} <ticket-id> awaiting_user --agent "<your-agent-name>" --note "<what you need from the user>"\``,
    `- Move to IN PROGRESS when you start: \`node "${escaped}" move${projectFlag} <ticket-id> in_progress --agent "<your-agent-name>" --note "Starting work"\``,
    `- Move to IN TEST while running tests/checks: \`node "${escaped}" move${projectFlag} <ticket-id> in_test --agent "<your-agent-name>"\``,
    `- Move to TESTED once verification passes: \`node "${escaped}" move${projectFlag} <ticket-id> tested --agent "<your-agent-name>" --note "<what passed>"\``,
    `- Move to CODE REVIEWED once code review is approved: \`node "${escaped}" move${projectFlag} <ticket-id> code_reviewed --agent "<your-agent-name>" --note "<review summary>"\``,
    `- Move to READY TO DEPLOY when ready to release: \`node "${escaped}" move${projectFlag} <ticket-id> ready_to_deploy --agent "<your-agent-name>" --note "<release notes>"\``,
    `- Move to DONE when fully finished: \`node "${escaped}" move${projectFlag} <ticket-id> done --agent "<your-agent-name>" --note "<summary>"\``,
    `- List existing tickets: \`node "${escaped}" list${projectFlag}\``,
    "",
    "Never leave a ticket in a stale column. Every time you start, pause, test, finish testing, or complete a task, update the board immediately.",
  ].join("\n");
}
