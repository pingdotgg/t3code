/* oxlint-disable effecttsgo/global-console, effecttsgo/global-date, effecttsgo/node-builtin-import -- Standalone zero-dependency Node CLI for agents. */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const VALID_STATUSES = [
  "todo",
  "awaiting_user",
  "in_progress",
  "in_test",
  "tested",
  "code_reviewed",
  "ready_to_deploy",
  "done",
] as const;
const VALID_PRIORITIES = ["low", "medium", "high", "urgent"] as const;
const COLOR_PALETTE = [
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
const DEFAULT_AGENT_COLORS: Record<string, string> = {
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

interface AgentConfig {
  name: string;
  color: string;
}

interface TicketNote {
  id: string;
  agent: string;
  text: string;
  createdAt: string;
}

interface Ticket {
  id: string;
  title: string;
  description: string;
  status: string;
  agent: string;
  priority: string;
  threadId?: string | undefined;
  environmentId?: string | undefined;
  tags: string[];
  notes: TicketNote[];
  createdAt: string;
  updatedAt: string;
}

interface BoardState {
  version: 1;
  projectKey: string;
  updatedAt: string;
  agents: Record<string, AgentConfig>;
  tickets: Ticket[];
}

function getBaseDir(): string {
  const t3Home = process.env.T3CODE_HOME?.trim() || NodePath.join(NodeOS.homedir(), ".t3");
  return NodePath.join(t3Home, "kanban");
}

function getProjectsDir(): string {
  return NodePath.join(getBaseDir(), "projects");
}

function normalizeProjectKey(project: string | undefined): string {
  const cleaned = (project ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return cleaned || "default";
}

function getBoardPath(projectKey: string): string {
  return NodePath.join(getProjectsDir(), `${normalizeProjectKey(projectKey)}.json`);
}

function normalizeAgentKey(agent: string): string {
  return agent.trim().toLowerCase() || "unassigned";
}

function hashString(value: string): number {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function ensureAgent(board: BoardState, rawName: string): string {
  const name = rawName.trim() || "unassigned";
  const key = normalizeAgentKey(name);
  if (!board.agents[key]) {
    const color =
      DEFAULT_AGENT_COLORS[key] ??
      (key === "unassigned" ? "#64748b" : COLOR_PALETTE[hashString(key) % COLOR_PALETTE.length]!);
    board.agents[key] = { name, color };
  }
  return name;
}

function readBoard(projectKey: string): BoardState {
  const key = normalizeProjectKey(projectKey);
  const filePath = getBoardPath(key);
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(filePath, "utf8")) as Partial<BoardState>;
    return {
      version: 1,
      projectKey: key,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
      agents: parsed.agents && typeof parsed.agents === "object" ? parsed.agents : {},
      tickets: Array.isArray(parsed.tickets) ? parsed.tickets : [],
    };
  } catch {
    return {
      version: 1,
      projectKey: key,
      updatedAt: new Date().toISOString(),
      agents: {},
      tickets: [],
    };
  }
}

function writeBoard(projectKey: string, board: BoardState): void {
  const key = normalizeProjectKey(projectKey);
  const filePath = getBoardPath(key);
  NodeFS.mkdirSync(NodePath.dirname(filePath), { recursive: true });
  board.projectKey = key;
  board.updatedAt = new Date().toISOString();
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  NodeFS.writeFileSync(tempPath, JSON.stringify(board, null, 2) + "\n", "utf8");
  NodeFS.renameSync(tempPath, filePath);
}

function nextTicketId(board: BoardState): string {
  let max = 0;
  for (const ticket of board.tickets) {
    const match = /^T-(\d+)$/.exec(ticket.id);
    if (match) {
      const n = Number(match[1]);
      if (n > max) max = n;
    }
  }
  return `T-${String(max + 1).padStart(3, "0")}`;
}

function parseFlags(args: string[]): { positional: string[]; flags: Record<string, string> } {
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq !== -1) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const key = token.slice(2);
        const value = args[i + 1];
        if (value !== undefined && !value.startsWith("--")) {
          flags[key] = value;
          i += 1;
        } else {
          flags[key] = "true";
        }
      }
    } else {
      positional.push(token);
    }
  }
  return { positional, flags };
}

function resolveProjectKey(explicitProject: string | undefined): string {
  if (explicitProject?.trim()) return normalizeProjectKey(explicitProject);
  return normalizeProjectKey(NodePath.basename(process.cwd()));
}

function usage(): void {
  console.log(`T3 Code Kanban CLI (projects dir: ${getProjectsDir()})

Every project has its own board file (<project>.json).
If --project is omitted, the current directory name is used (${resolveProjectKey(undefined)}).

Usage:
  node scripts/kanban.ts projects
  node scripts/kanban.ts list [--project <name>] [--status <status>] [--agent <agent>] [--json]
  node scripts/kanban.ts create --title "<title>" --agent "<agent>" [--project <name>] [--status <status>] [--priority <low|medium|high|urgent>] [--description "<desc>"] [--tags "a,b"] [--thread-id "<id>"] [--note "<note>"]
  node scripts/kanban.ts move <ticket-id> <todo|awaiting_user|in_progress|in_test|tested|code_reviewed|ready_to_deploy|done> [--project <name>] [--agent "<agent>"] [--note "<note>"]
  node scripts/kanban.ts update <ticket-id> [--project <name>] [--title "<title>"] [--status <status>] [--agent "<agent>"] [--priority <priority>] [--description "<desc>"] [--tags "a,b"] [--note "<note>"]
  node scripts/kanban.ts delete <ticket-id> [--project <name>]
  node scripts/kanban.ts color <agent> <#RRGGBB> [--project <name>]
  node scripts/kanban.ts agents [--project <name>]
`);
}

function main(): void {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === "help" || command === "--help" || command === "-h") {
    usage();
    return;
  }

  const { positional, flags } = parseFlags(rest);

  if (command === "projects") {
    const dir = getProjectsDir();
    if (!NodeFS.existsSync(dir)) {
      console.log("No project boards yet.");
      return;
    }
    const files = NodeFS.readdirSync(dir).filter((f) => f.endsWith(".json"));
    if (files.length === 0) {
      console.log("No project boards yet.");
      return;
    }
    for (const file of files.sort()) {
      const key = file.slice(0, -5);
      const b = readBoard(key);
      console.log(`${key}  (${b.tickets.length} tickets)`);
    }
    return;
  }

  const projectKey = resolveProjectKey(flags.project);
  const board = readBoard(projectKey);

  if (command === "list") {
    let tickets = board.tickets;
    if (flags.status) tickets = tickets.filter((t) => t.status === flags.status);
    if (flags.agent) {
      const target = normalizeAgentKey(flags.agent);
      tickets = tickets.filter((t) => normalizeAgentKey(t.agent) === target);
    }
    if (flags.json === "true") {
      console.log(JSON.stringify(tickets, null, 2));
      return;
    }
    if (tickets.length === 0) {
      console.log(`No tickets found in project "${projectKey}".`);
      return;
    }
    for (const t of tickets) {
      console.log(`[${projectKey}] ${t.id}  [${t.status.toUpperCase()}]  (${t.agent})  ${t.title}`);
    }
    return;
  }

  if (command === "agents") {
    const entries = Object.values(board.agents);
    if (entries.length === 0) {
      console.log(`No agents registered yet in project "${projectKey}".`);
      return;
    }
    for (const a of entries) {
      console.log(`${a.name}  ${a.color}`);
    }
    return;
  }

  if (command === "color") {
    const [name, color] = positional;
    if (!name || !color || !/^#[0-9a-fA-F]{6}$/.test(color)) {
      console.error("Usage: node scripts/kanban.ts color <agent> <#RRGGBB> [--project <name>]");
      process.exit(1);
    }
    board.agents[normalizeAgentKey(name)] = { name: name.trim(), color };
    writeBoard(projectKey, board);
    console.log(`Updated color for ${name} -> ${color} in project "${projectKey}"`);
    return;
  }

  if (command === "create") {
    const title = flags.title?.trim() || positional.join(" ").trim();
    if (!title) {
      console.error("Error: --title is required.");
      process.exit(1);
    }
    const status = flags.status ?? "todo";
    if (!VALID_STATUSES.includes(status as (typeof VALID_STATUSES)[number])) {
      console.error(`Error: invalid status "${status}". Use: ${VALID_STATUSES.join(", ")}`);
      process.exit(1);
    }
    const priority = flags.priority ?? "medium";
    if (!VALID_PRIORITIES.includes(priority as (typeof VALID_PRIORITIES)[number])) {
      console.error(`Error: invalid priority "${priority}". Use: ${VALID_PRIORITIES.join(", ")}`);
      process.exit(1);
    }
    const agent = ensureAgent(board, flags.agent ?? "unassigned");
    const now = new Date().toISOString();
    const ticket: Ticket = {
      id: flags.id?.trim() || nextTicketId(board),
      title,
      description: flags.description ?? "",
      status,
      agent,
      priority,
      ...(flags["thread-id"] ? { threadId: flags["thread-id"] } : {}),
      ...(flags["env-id"] ? { environmentId: flags["env-id"] } : {}),
      tags: flags.tags
        ? flags.tags
            .split(",")
            .map((t) => t.trim())
            .filter(Boolean)
        : [],
      notes: flags.note
        ? [{ id: NodeCrypto.randomUUID(), agent, text: flags.note.trim(), createdAt: now }]
        : [],
      createdAt: now,
      updatedAt: now,
    };
    board.tickets.push(ticket);
    writeBoard(projectKey, board);
    console.log(JSON.stringify({ project: projectKey, ...ticket }, null, 2));
    return;
  }

  if (command === "move") {
    const [id, status] = positional;
    if (!id || !status) {
      console.error(
        "Usage: node scripts/kanban.ts move <ticket-id> <status> [--project <name>] [--agent ...] [--note ...]",
      );
      process.exit(1);
    }
    if (!VALID_STATUSES.includes(status as (typeof VALID_STATUSES)[number])) {
      console.error(`Error: invalid status "${status}". Use: ${VALID_STATUSES.join(", ")}`);
      process.exit(1);
    }
    const ticket = board.tickets.find((t) => t.id === id);
    if (!ticket) {
      console.error(`Error: ticket not found: ${id} (project: ${projectKey})`);
      process.exit(1);
    }
    const actingAgent = flags.agent ? ensureAgent(board, flags.agent) : ticket.agent;
    ticket.status = status;
    if (flags.agent) ticket.agent = actingAgent;
    if (flags.note) {
      ticket.notes.push({
        id: NodeCrypto.randomUUID(),
        agent: actingAgent,
        text: flags.note.trim(),
        createdAt: new Date().toISOString(),
      });
    }
    ticket.updatedAt = new Date().toISOString();
    writeBoard(projectKey, board);
    console.log(JSON.stringify({ project: projectKey, ...ticket }, null, 2));
    return;
  }

  if (command === "update") {
    const [id] = positional;
    if (!id) {
      console.error(
        "Usage: node scripts/kanban.ts update <ticket-id> [--project <name>] [--title ...] [--status ...] [--agent ...] [--note ...]",
      );
      process.exit(1);
    }
    const ticket = board.tickets.find((t) => t.id === id);
    if (!ticket) {
      console.error(`Error: ticket not found: ${id} (project: ${projectKey})`);
      process.exit(1);
    }
    if (flags.title?.trim()) ticket.title = flags.title.trim();
    if (flags.description !== undefined) ticket.description = flags.description;
    if (flags.status !== undefined) {
      if (!VALID_STATUSES.includes(flags.status as (typeof VALID_STATUSES)[number])) {
        console.error(`Error: invalid status "${flags.status}". Use: ${VALID_STATUSES.join(", ")}`);
        process.exit(1);
      }
      ticket.status = flags.status;
    }
    if (flags.priority !== undefined) {
      if (!VALID_PRIORITIES.includes(flags.priority as (typeof VALID_PRIORITIES)[number])) {
        console.error(
          `Error: invalid priority "${flags.priority}". Use: ${VALID_PRIORITIES.join(", ")}`,
        );
        process.exit(1);
      }
      ticket.priority = flags.priority;
    }
    const actingAgent = flags.agent ? ensureAgent(board, flags.agent) : ticket.agent;
    if (flags.agent) ticket.agent = actingAgent;
    if (flags.tags !== undefined) {
      ticket.tags = flags.tags
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean);
    }
    if (flags.note) {
      ticket.notes.push({
        id: NodeCrypto.randomUUID(),
        agent: actingAgent,
        text: flags.note.trim(),
        createdAt: new Date().toISOString(),
      });
    }
    ticket.updatedAt = new Date().toISOString();
    writeBoard(projectKey, board);
    console.log(JSON.stringify({ project: projectKey, ...ticket }, null, 2));
    return;
  }

  if (command === "delete") {
    const [id] = positional;
    if (!id) {
      console.error("Usage: node scripts/kanban.ts delete <ticket-id> [--project <name>]");
      process.exit(1);
    }
    const index = board.tickets.findIndex((t) => t.id === id);
    if (index === -1) {
      console.error(`Error: ticket not found: ${id} (project: ${projectKey})`);
      process.exit(1);
    }
    const [removed] = board.tickets.splice(index, 1);
    writeBoard(projectKey, board);
    console.log(`Deleted ${removed!.id} from project "${projectKey}": ${removed!.title}`);
    return;
  }

  console.error(`Unknown command: ${command}`);
  usage();
  process.exit(1);
}

main();
