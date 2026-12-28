// oxlint-disable effecttsgo/node-builtin-import -- Vite's Connect middleware runs outside the Effect runtime.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import type * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { Plugin } from "vite-plus";

const API_PREFIX = "/__t3_kanban";
const VALID_STATUSES = new Set([
  "todo",
  "awaiting_user",
  "in_progress",
  "in_test",
  "tested",
  "code_reviewed",
  "ready_to_deploy",
  "done",
]);
const VALID_PRIORITIES = new Set(["low", "medium", "high", "urgent"]);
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

function normalizeAgentKey(agent: string): string {
  return agent.trim().toLowerCase() || "unassigned";
}

function normalizeProjectKey(project: string | null | undefined): string {
  const cleaned = (project ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return cleaned || "default";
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

function defaultKanbanDir(): string {
  const t3Home = process.env.T3CODE_HOME?.trim() || NodePath.join(NodeOS.homedir(), ".t3");
  return NodePath.join(t3Home, "kanban");
}

function projectsDir(baseDir: string): string {
  return NodePath.join(baseDir, "projects");
}

function boardFilePathForProject(baseDir: string, projectKey: string): string {
  return NodePath.join(projectsDir(baseDir), `${normalizeProjectKey(projectKey)}.json`);
}

function emptyBoard(projectKey: string): BoardState {
  return {
    version: 1,
    projectKey: normalizeProjectKey(projectKey),
    updatedAt: new Date().toISOString(),
    agents: {},
    tickets: [],
  };
}

function readBoard(baseDir: string, rawProjectKey: string): BoardState {
  const projectKey = normalizeProjectKey(rawProjectKey);
  const filePath = boardFilePathForProject(baseDir, projectKey);
  try {
    const raw = NodeFS.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<BoardState>;
    return {
      version: 1,
      projectKey,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
      agents: parsed.agents && typeof parsed.agents === "object" ? parsed.agents : {},
      tickets: Array.isArray(parsed.tickets) ? parsed.tickets : [],
    };
  } catch {
    return emptyBoard(projectKey);
  }
}

function writeBoardAtomic(baseDir: string, rawProjectKey: string, board: BoardState): BoardState {
  const projectKey = normalizeProjectKey(rawProjectKey);
  const filePath = boardFilePathForProject(baseDir, projectKey);
  const dir = NodePath.dirname(filePath);
  NodeFS.mkdirSync(dir, { recursive: true });
  const next: BoardState = {
    ...board,
    version: 1,
    projectKey,
    updatedAt: new Date().toISOString(),
  };
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  NodeFS.writeFileSync(tempPath, JSON.stringify(next, null, 2) + "\n", "utf8");
  NodeFS.renameSync(tempPath, filePath);
  return next;
}

function migrateLegacyBoardIfPresent(baseDir: string): void {
  const legacyPath = NodePath.join(baseDir, "board.json");
  const defaultPath = boardFilePathForProject(baseDir, "default");
  if (!NodeFS.existsSync(legacyPath) || NodeFS.existsSync(defaultPath)) return;
  try {
    const raw = NodeFS.readFileSync(legacyPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<BoardState>;
    if (!Array.isArray(parsed.tickets) || parsed.tickets.length === 0) return;
    writeBoardAtomic(baseDir, "default", {
      version: 1,
      projectKey: "default",
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
      agents: parsed.agents && typeof parsed.agents === "object" ? parsed.agents : {},
      tickets: parsed.tickets,
    });
  } catch {
    // Skip unreadable legacy file.
  }
}

function listProjects(
  baseDir: string,
): Array<{ key: string; ticketCount: number; updatedAt: string }> {
  const dir = projectsDir(baseDir);
  if (!NodeFS.existsSync(dir)) return [];
  const entries: Array<{ key: string; ticketCount: number; updatedAt: string }> = [];
  for (const file of NodeFS.readdirSync(dir)) {
    if (!file.endsWith(".json")) continue;
    const key = file.slice(0, -5);
    const board = readBoard(baseDir, key);
    entries.push({ key, ticketCount: board.tickets.length, updatedAt: board.updatedAt });
  }
  entries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return entries;
}

function setCorsHeaders(res: NodeHttp.ServerResponse): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, PUT, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Cache-Control", "no-store");
}

function sendJson(res: NodeHttp.ServerResponse, status: number, payload: unknown): void {
  setCorsHeaders(res);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req: NodeHttp.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8").trim();
        resolve(text ? (JSON.parse(text) as Record<string, unknown>) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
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

export function kanbanApiPlugin(baseDir = defaultKanbanDir()): Plugin {
  return {
    name: "t3code:kanban-api",
    apply: "serve",
    configureServer(server) {
      const clients = new Set<NodeHttp.ServerResponse>();
      const lastSerializedByProject = new Map<string, string>();
      const dir = projectsDir(baseDir);
      NodeFS.mkdirSync(dir, { recursive: true });
      migrateLegacyBoardIfPresent(baseDir);

      const broadcast = (projectKey: string, board: BoardState) => {
        const key = normalizeProjectKey(projectKey);
        const serialized = JSON.stringify({ projectKey: key, board });
        if (lastSerializedByProject.get(key) === serialized) return;
        lastSerializedByProject.set(key, serialized);
        const frame = `event: board\ndata: ${serialized}\n\n`;
        for (const client of clients) {
          client.write(frame);
        }
      };

      const broadcastProjects = () => {
        const frame = `event: projects\ndata: ${JSON.stringify(listProjects(baseDir))}\n\n`;
        for (const client of clients) {
          client.write(frame);
        }
      };

      let watcher: NodeFS.FSWatcher | undefined;
      try {
        watcher = NodeFS.watch(dir, (_event, filename) => {
          if (!filename || !filename.endsWith(".json")) return;
          const projectKey = normalizeProjectKey(filename.slice(0, -5));
          const filePath = boardFilePathForProject(baseDir, projectKey);
          if (!NodeFS.existsSync(filePath)) {
            broadcastProjects();
            return;
          }
          broadcast(projectKey, readBoard(baseDir, projectKey));
          broadcastProjects();
        });
      } catch {
        // File watching is best-effort; SSE heartbeat still keeps the stream alive.
      }
      server.httpServer?.once("close", () => {
        watcher?.close();
        for (const client of clients) {
          client.end();
        }
        clients.clear();
      });

      server.middlewares.use((req, res, next) => {
        const rawUrl = req.url ?? "/";
        if (!rawUrl.startsWith(API_PREFIX)) {
          next();
          return;
        }
        void (async () => {
          const parsedUrl = new URL(rawUrl, "http://127.0.0.1");
          const pathOnly = parsedUrl.pathname.slice(API_PREFIX.length) || "/";
          const projectKey = normalizeProjectKey(parsedUrl.searchParams.get("project"));
          const method = req.method ?? "GET";

          if (method === "OPTIONS") {
            setCorsHeaders(res);
            res.writeHead(204);
            res.end();
            return;
          }

          try {
            if (method === "GET" && pathOnly === "/events") {
              setCorsHeaders(res);
              res.writeHead(200, {
                "Content-Type": "text/event-stream; charset=utf-8",
                Connection: "keep-alive",
                "Cache-Control": "no-store, no-transform",
              });
              const initialBoard = readBoard(baseDir, projectKey);
              const payload = JSON.stringify({ projectKey, board: initialBoard });
              lastSerializedByProject.set(projectKey, payload);
              res.write(`event: board\ndata: ${payload}\n\n`);
              res.write(`event: projects\ndata: ${JSON.stringify(listProjects(baseDir))}\n\n`);
              clients.add(res);
              const heartbeat = setInterval(() => {
                res.write(": ping\n\n");
              }, 15_000);
              req.on("close", () => {
                clearInterval(heartbeat);
                clients.delete(res);
              });
              return;
            }

            if (method === "GET" && pathOnly === "/projects") {
              sendJson(res, 200, { projects: listProjects(baseDir) });
              return;
            }

            if (method === "GET" && pathOnly === "/board") {
              sendJson(res, 200, readBoard(baseDir, projectKey));
              return;
            }

            if (method === "GET" && pathOnly === "/meta") {
              const cliPath = NodePath.resolve(
                server.config.root,
                "..",
                "..",
                "scripts",
                "kanban.ts",
              );
              sendJson(res, 200, {
                projectKey,
                boardFilePath: boardFilePathForProject(baseDir, projectKey),
                projectsDir: dir,
                cliScriptPath: cliPath,
              });
              return;
            }

            if (method === "PUT" && pathOnly === "/board") {
              const body = await readJsonBody(req);
              const saved = writeBoardAtomic(baseDir, projectKey, {
                version: 1,
                projectKey,
                updatedAt: new Date().toISOString(),
                agents:
                  body.agents && typeof body.agents === "object"
                    ? (body.agents as Record<string, AgentConfig>)
                    : {},
                tickets: Array.isArray(body.tickets) ? (body.tickets as Ticket[]) : [],
              });
              broadcast(projectKey, saved);
              broadcastProjects();
              sendJson(res, 200, saved);
              return;
            }

            if (method === "POST" && pathOnly === "/tickets") {
              const body = await readJsonBody(req);
              const targetProject = normalizeProjectKey(
                typeof body.project === "string" ? body.project : projectKey,
              );
              const title = typeof body.title === "string" ? body.title.trim() : "";
              if (!title) {
                sendJson(res, 400, { error: "title is required" });
                return;
              }
              const status =
                typeof body.status === "string" && VALID_STATUSES.has(body.status)
                  ? body.status
                  : "todo";
              const priority =
                typeof body.priority === "string" && VALID_PRIORITIES.has(body.priority)
                  ? body.priority
                  : "medium";
              const board = readBoard(baseDir, targetProject);
              const agent = ensureAgent(
                board,
                typeof body.agent === "string" ? body.agent : "unassigned",
              );
              const now = new Date().toISOString();
              const tags = Array.isArray(body.tags)
                ? body.tags.filter(
                    (tag): tag is string => typeof tag === "string" && tag.trim().length > 0,
                  )
                : [];
              const noteText = typeof body.note === "string" ? body.note.trim() : "";
              const ticket: Ticket = {
                id:
                  typeof body.id === "string" && body.id.trim()
                    ? body.id.trim()
                    : nextTicketId(board),
                title,
                description: typeof body.description === "string" ? body.description : "",
                status,
                agent,
                priority,
                ...(typeof body.threadId === "string" && body.threadId.trim()
                  ? { threadId: body.threadId.trim() }
                  : {}),
                ...(typeof body.environmentId === "string" && body.environmentId.trim()
                  ? { environmentId: body.environmentId.trim() }
                  : {}),
                tags,
                notes: noteText
                  ? [{ id: NodeCrypto.randomUUID(), agent, text: noteText, createdAt: now }]
                  : [],
                createdAt: now,
                updatedAt: now,
              };
              board.tickets.push(ticket);
              const saved = writeBoardAtomic(baseDir, targetProject, board);
              broadcast(targetProject, saved);
              broadcastProjects();
              sendJson(res, 201, { ticket, board: saved });
              return;
            }

            const ticketMatch = /^\/tickets\/([^/]+)$/.exec(pathOnly);
            if (ticketMatch && method === "PATCH") {
              const id = decodeURIComponent(ticketMatch[1]!);
              const body = await readJsonBody(req);
              const targetProject = normalizeProjectKey(
                typeof body.project === "string" ? body.project : projectKey,
              );
              const board = readBoard(baseDir, targetProject);
              const ticket = board.tickets.find((item) => item.id === id);
              if (!ticket) {
                sendJson(res, 404, {
                  error: `Ticket not found: ${id} (project: ${targetProject})`,
                });
                return;
              }
              if (typeof body.title === "string" && body.title.trim()) {
                ticket.title = body.title.trim();
              }
              if (typeof body.description === "string") {
                ticket.description = body.description;
              }
              if (typeof body.status === "string") {
                if (!VALID_STATUSES.has(body.status)) {
                  sendJson(res, 400, { error: `Invalid status: ${body.status}` });
                  return;
                }
                ticket.status = body.status;
              }
              if (typeof body.priority === "string" && VALID_PRIORITIES.has(body.priority)) {
                ticket.priority = body.priority;
              }
              if (typeof body.agent === "string" && body.agent.trim()) {
                ticket.agent = ensureAgent(board, body.agent);
              }
              if (typeof body.threadId === "string") {
                ticket.threadId = body.threadId.trim() || undefined;
              }
              if (typeof body.environmentId === "string") {
                ticket.environmentId = body.environmentId.trim() || undefined;
              }
              if (Array.isArray(body.tags)) {
                ticket.tags = body.tags.filter(
                  (tag): tag is string => typeof tag === "string" && tag.trim().length > 0,
                );
              }
              if (typeof body.note === "string" && body.note.trim()) {
                ticket.notes.push({
                  id: NodeCrypto.randomUUID(),
                  agent:
                    typeof body.agent === "string" && body.agent.trim()
                      ? body.agent.trim()
                      : ticket.agent,
                  text: body.note.trim(),
                  createdAt: new Date().toISOString(),
                });
              }
              ticket.updatedAt = new Date().toISOString();
              const saved = writeBoardAtomic(baseDir, targetProject, board);
              broadcast(targetProject, saved);
              broadcastProjects();
              sendJson(res, 200, { ticket, board: saved });
              return;
            }

            if (ticketMatch && method === "DELETE") {
              const id = decodeURIComponent(ticketMatch[1]!);
              const board = readBoard(baseDir, projectKey);
              const index = board.tickets.findIndex((item) => item.id === id);
              if (index === -1) {
                sendJson(res, 404, { error: `Ticket not found: ${id} (project: ${projectKey})` });
                return;
              }
              const [removed] = board.tickets.splice(index, 1);
              const saved = writeBoardAtomic(baseDir, projectKey, board);
              broadcast(projectKey, saved);
              broadcastProjects();
              sendJson(res, 200, { removed, board: saved });
              return;
            }

            if (method === "POST" && pathOnly === "/agents") {
              const body = await readJsonBody(req);
              const targetProject = normalizeProjectKey(
                typeof body.project === "string" ? body.project : projectKey,
              );
              const name = typeof body.name === "string" ? body.name.trim() : "";
              const color = typeof body.color === "string" ? body.color.trim() : "";
              if (!name || !/^#[0-9a-fA-F]{6}$/.test(color)) {
                sendJson(res, 400, { error: "name and hex color (#RRGGBB) are required" });
                return;
              }
              const board = readBoard(baseDir, targetProject);
              const key = normalizeAgentKey(name);
              board.agents[key] = { name, color };
              const saved = writeBoardAtomic(baseDir, targetProject, board);
              broadcast(targetProject, saved);
              sendJson(res, 200, { agent: saved.agents[key], board: saved });
              return;
            }

            sendJson(res, 404, { error: "Not found" });
          } catch (error) {
            sendJson(res, 500, {
              error: error instanceof Error ? error.message : "Internal kanban API error",
            });
          }
        })();
      });
    },
  };
}
