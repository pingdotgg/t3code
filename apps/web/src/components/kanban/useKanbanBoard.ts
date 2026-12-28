/* oxlint-disable effecttsgo/crypto-random-uuid, t3code/no-manual-memo, t3code/no-untranslated-copy -- Custom fork Kanban feature. */
import { useCallback, useEffect, useState } from "react";

import {
  createEmptyBoard,
  KANBAN_API_PREFIX,
  KANBAN_STORAGE_KEY,
  normalizeAgentKey,
  normalizeProjectKey,
  resolveAgentColor,
  type KanbanBoardState,
  type KanbanPriority,
  type KanbanProjectSummary,
  type KanbanStatus,
  type KanbanTicket,
} from "./kanban.types";

export interface KanbanMeta {
  readonly projectKey: string;
  readonly boardFilePath: string;
  readonly projectsDir?: string | undefined;
  readonly cliScriptPath: string;
}

export interface CreateTicketInput {
  readonly title: string;
  readonly description?: string;
  readonly status?: KanbanStatus;
  readonly agent?: string;
  readonly priority?: KanbanPriority;
  readonly tags?: ReadonlyArray<string>;
  readonly note?: string;
  readonly threadId?: string;
  readonly environmentId?: string;
}

export interface UpdateTicketInput {
  readonly title?: string;
  readonly description?: string;
  readonly status?: KanbanStatus;
  readonly agent?: string;
  readonly priority?: KanbanPriority;
  readonly tags?: ReadonlyArray<string>;
  readonly note?: string;
}

export type KanbanSyncMode = "connecting" | "live" | "local";

function resolveApiBase(): string {
  if (typeof window === "undefined") return KANBAN_API_PREFIX;
  if (window.location.protocol === "http:" || window.location.protocol === "https:") {
    return KANBAN_API_PREFIX;
  }
  const devPort = (import.meta.env.VITE_KANBAN_DEV_PORT as string | undefined)?.trim() || "5733";
  return `http://127.0.0.1:${devPort}${KANBAN_API_PREFIX}`;
}

function localStorageKeyForProject(projectKey: string): string {
  return `${KANBAN_STORAGE_KEY}:${normalizeProjectKey(projectKey)}`;
}

function readLocalBoard(projectKey: string): KanbanBoardState {
  const key = normalizeProjectKey(projectKey);
  try {
    const raw = window.localStorage.getItem(localStorageKeyForProject(key));
    if (!raw) return createEmptyBoard(key);
    const parsed = JSON.parse(raw) as Partial<KanbanBoardState>;
    return {
      version: 1,
      projectKey: key,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
      agents: parsed.agents && typeof parsed.agents === "object" ? parsed.agents : {},
      tickets: Array.isArray(parsed.tickets) ? parsed.tickets : [],
    };
  } catch {
    return createEmptyBoard(key);
  }
}

function writeLocalBoard(projectKey: string, board: KanbanBoardState): void {
  try {
    window.localStorage.setItem(localStorageKeyForProject(projectKey), JSON.stringify(board));
  } catch {
    // Ignore storage quota errors in fallback mode.
  }
}

function nextTicketId(board: KanbanBoardState): string {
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

export function useKanbanBoard(rawProjectKey: string) {
  const projectKey = normalizeProjectKey(rawProjectKey);
  const [board, setBoard] = useState<KanbanBoardState>(() => createEmptyBoard(projectKey));
  const [diskProjects, setDiskProjects] = useState<ReadonlyArray<KanbanProjectSummary>>([]);
  const [syncMode, setSyncMode] = useState<KanbanSyncMode>("connecting");
  const [meta, setMeta] = useState<KanbanMeta | null>(null);
  const [error, setError] = useState<string | null>(null);

  const apiBase = resolveApiBase();
  const projectQuery = `?project=${encodeURIComponent(projectKey)}`;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Synchronize per-project board state with the local Vite Kanban SSE stream and file API.
  useEffect(() => {
    let cancelled = false;
    let isLive = false;
    let source: EventSource | null = null;

    const applyBoard = (next: KanbanBoardState) => {
      if (cancelled) return;
      setBoard(next);
      writeLocalBoard(projectKey, next);
    };

    const fallbackLocal = () => {
      if (cancelled) return;
      setSyncMode("local");
      setBoard(readLocalBoard(projectKey));
    };

    void fetch(`${apiBase}/meta${projectQuery}`)
      .then(async (res) => {
        if (!res.ok) return;
        const data = (await res.json()) as KanbanMeta;
        if (!cancelled) setMeta(data);
      })
      .catch(() => {
        // Optional metadata; ignored when running without dev server.
      });

    void fetch(`${apiBase}/projects`)
      .then(async (res) => {
        if (!res.ok) return;
        const data = (await res.json()) as { projects?: KanbanProjectSummary[] };
        if (!cancelled && Array.isArray(data.projects)) {
          setDiskProjects(data.projects);
        }
      })
      .catch(() => {
        // Optional project summary list.
      });

    void fetch(`${apiBase}/board${projectQuery}`)
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as KanbanBoardState;
        applyBoard(data);
        if (cancelled) return;
        isLive = true;
        setSyncMode("live");
        setError(null);
      })
      .catch(() => {
        fallbackLocal();
      });

    try {
      source = new EventSource(`${apiBase}/events${projectQuery}`);
      source.addEventListener("board", (event) => {
        try {
          const payload = JSON.parse((event as MessageEvent<string>).data) as {
            projectKey?: string;
            board?: KanbanBoardState;
          };
          if (payload.projectKey && normalizeProjectKey(payload.projectKey) !== projectKey) {
            return;
          }
          const next = payload.board ?? (payload as unknown as KanbanBoardState);
          applyBoard(next);
          isLive = true;
          setSyncMode("live");
          setError(null);
        } catch {
          // Ignore malformed event payloads.
        }
      });
      source.addEventListener("projects", (event) => {
        try {
          const list = JSON.parse((event as MessageEvent<string>).data) as KanbanProjectSummary[];
          if (!cancelled && Array.isArray(list)) {
            setDiskProjects(list);
          }
        } catch {
          // Ignore malformed event payloads.
        }
      });
      source.onerror = () => {
        if (!cancelled && !isLive) {
          fallbackLocal();
        }
      };
    } catch {
      fallbackLocal();
    }

    return () => {
      cancelled = true;
      source?.close();
    };
  }, [apiBase, projectKey, projectQuery]);

  const createTicket = useCallback(
    async (input: CreateTicketInput): Promise<KanbanTicket | null> => {
      const title = input.title.trim();
      if (!title) return null;
      const agent = input.agent?.trim() || "unassigned";
      if (syncMode === "live") {
        try {
          const res = await fetch(`${apiBase}/tickets${projectQuery}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ...input, project: projectKey, title, agent }),
          });
          if (!res.ok) {
            const payload = (await res.json().catch(() => ({}))) as { error?: string };
            setError(payload.error ?? `Failed to create ticket (HTTP ${res.status})`);
            return null;
          }
          const data = (await res.json()) as { ticket: KanbanTicket; board: KanbanBoardState };
          setBoard(data.board);
          writeLocalBoard(projectKey, data.board);
          setError(null);
          return data.ticket;
        } catch (err) {
          setError(err instanceof Error ? err.message : "Failed to create ticket");
          return null;
        }
      }

      const now = new Date().toISOString();
      const key = normalizeAgentKey(agent);
      const nextAgents = board.agents[key]
        ? board.agents
        : {
            ...board.agents,
            [key]: { name: agent, color: resolveAgentColor(agent, board.agents) },
          };
      const ticket: KanbanTicket = {
        id: nextTicketId(board),
        title,
        description: input.description ?? "",
        status: input.status ?? "todo",
        agent,
        priority: input.priority ?? "medium",
        ...(input.threadId ? { threadId: input.threadId } : {}),
        ...(input.environmentId ? { environmentId: input.environmentId } : {}),
        tags: input.tags ?? [],
        notes: input.note?.trim()
          ? [{ id: crypto.randomUUID(), agent, text: input.note.trim(), createdAt: now }]
          : [],
        createdAt: now,
        updatedAt: now,
      };
      const nextBoard: KanbanBoardState = {
        version: 1,
        projectKey,
        updatedAt: now,
        agents: nextAgents,
        tickets: [...board.tickets, ticket],
      };
      setBoard(nextBoard);
      writeLocalBoard(projectKey, nextBoard);
      return ticket;
    },
    [apiBase, board, projectKey, projectQuery, syncMode],
  );

  const updateTicket = useCallback(
    async (id: string, input: UpdateTicketInput): Promise<void> => {
      if (syncMode === "live") {
        try {
          const res = await fetch(`${apiBase}/tickets/${encodeURIComponent(id)}${projectQuery}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ...input, project: projectKey }),
          });
          if (!res.ok) {
            const payload = (await res.json().catch(() => ({}))) as { error?: string };
            setError(payload.error ?? `Failed to update ticket (HTTP ${res.status})`);
            return;
          }
          const data = (await res.json()) as { board: KanbanBoardState };
          setBoard(data.board);
          writeLocalBoard(projectKey, data.board);
          setError(null);
        } catch (err) {
          setError(err instanceof Error ? err.message : "Failed to update ticket");
        }
        return;
      }

      const now = new Date().toISOString();
      const nextAgents = { ...board.agents };
      if (input.agent?.trim()) {
        const key = normalizeAgentKey(input.agent);
        if (!nextAgents[key]) {
          nextAgents[key] = {
            name: input.agent.trim(),
            color: resolveAgentColor(input.agent, nextAgents),
          };
        }
      }
      const nextBoard: KanbanBoardState = {
        version: 1,
        projectKey,
        updatedAt: now,
        agents: nextAgents,
        tickets: board.tickets.map((ticket) => {
          if (ticket.id !== id) return ticket;
          const nextAgent = input.agent?.trim() || ticket.agent;
          return {
            ...ticket,
            ...(input.title?.trim() ? { title: input.title.trim() } : {}),
            ...(input.description !== undefined ? { description: input.description } : {}),
            ...(input.status !== undefined ? { status: input.status } : {}),
            ...(input.priority !== undefined ? { priority: input.priority } : {}),
            ...(input.tags !== undefined ? { tags: input.tags } : {}),
            agent: nextAgent,
            notes: input.note?.trim()
              ? [
                  ...ticket.notes,
                  {
                    id: crypto.randomUUID(),
                    agent: nextAgent,
                    text: input.note.trim(),
                    createdAt: now,
                  },
                ]
              : ticket.notes,
            updatedAt: now,
          };
        }),
      };
      setBoard(nextBoard);
      writeLocalBoard(projectKey, nextBoard);
    },
    [apiBase, board, projectKey, projectQuery, syncMode],
  );

  const moveTicket = useCallback(
    async (id: string, status: KanbanStatus, note?: string): Promise<void> => {
      await updateTicket(id, note ? { status, note } : { status });
    },
    [updateTicket],
  );

  const deleteTicket = useCallback(
    async (id: string): Promise<void> => {
      if (syncMode === "live") {
        try {
          const res = await fetch(`${apiBase}/tickets/${encodeURIComponent(id)}${projectQuery}`, {
            method: "DELETE",
          });
          if (!res.ok) {
            const payload = (await res.json().catch(() => ({}))) as { error?: string };
            setError(payload.error ?? `Failed to delete ticket (HTTP ${res.status})`);
            return;
          }
          const data = (await res.json()) as { board: KanbanBoardState };
          setBoard(data.board);
          writeLocalBoard(projectKey, data.board);
          setError(null);
        } catch (err) {
          setError(err instanceof Error ? err.message : "Failed to delete ticket");
        }
        return;
      }

      const nextBoard: KanbanBoardState = {
        ...board,
        projectKey,
        updatedAt: new Date().toISOString(),
        tickets: board.tickets.filter((t) => t.id !== id),
      };
      setBoard(nextBoard);
      writeLocalBoard(projectKey, nextBoard);
    },
    [apiBase, board, projectKey, projectQuery, syncMode],
  );

  const setAgentColor = useCallback(
    async (name: string, color: string): Promise<void> => {
      const trimmed = name.trim();
      if (!trimmed || !/^#[0-9a-fA-F]{6}$/.test(color)) return;
      if (syncMode === "live") {
        try {
          const res = await fetch(`${apiBase}/agents${projectQuery}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ project: projectKey, name: trimmed, color }),
          });
          if (!res.ok) return;
          const data = (await res.json()) as { board: KanbanBoardState };
          setBoard(data.board);
          writeLocalBoard(projectKey, data.board);
        } catch {
          // Keep current state on network failure.
        }
        return;
      }

      const nextBoard: KanbanBoardState = {
        ...board,
        projectKey,
        updatedAt: new Date().toISOString(),
        agents: {
          ...board.agents,
          [normalizeAgentKey(trimmed)]: { name: trimmed, color },
        },
      };
      setBoard(nextBoard);
      writeLocalBoard(projectKey, nextBoard);
    },
    [apiBase, board, projectKey, projectQuery, syncMode],
  );

  return {
    projectKey,
    board,
    diskProjects,
    syncMode,
    meta,
    error,
    createTicket,
    updateTicket,
    moveTicket,
    deleteTicket,
    setAgentColor,
  };
}
