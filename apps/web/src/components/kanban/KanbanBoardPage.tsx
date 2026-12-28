/* oxlint-disable t3code/no-untranslated-copy, t3code/no-em-dash-copy, t3code/no-outset-state-indicators -- Custom fork Kanban feature. */
import { useAtomValue } from "@effect/atom-react";
import { useNavigate, useSearch } from "@tanstack/react-router";
import {
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CopyIcon,
  FolderKanbanIcon,
  MessageSquareTextIcon,
  PaletteIcon,
  PlusIcon,
  SearchIcon,
  TerminalIcon,
  Trash2Icon,
} from "lucide-react";
import { useState, type CSSProperties, type DragEvent } from "react";

import { isElectron } from "~/env";
import { cn } from "../../lib/utils";
import { environmentProjects } from "../../state/projects";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { SidebarInset } from "../ui/sidebar";
import { Textarea } from "../ui/textarea";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import {
  AGENT_COLOR_PALETTE,
  formatAgentInstructions,
  KANBAN_COLUMNS,
  normalizeAgentKey,
  normalizeProjectKey,
  resolveAgentColor,
  type KanbanPriority,
  type KanbanStatus,
  type KanbanTicket,
} from "./kanban.types";
import { useKanbanBoard } from "./useKanbanBoard";

const PRIORITY_BADGE_VARIANT: Record<KanbanPriority, "secondary" | "info" | "warning" | "error"> = {
  low: "secondary",
  medium: "info",
  high: "warning",
  urgent: "error",
};

const KNOWN_DEFAULT_AGENTS = ["claude", "codex", "cursor", "gemini", "antigravity", "grok"];

function formatRelativeTime(iso: string): string {
  const diffMs = Date.now() - Date.parse(iso);
  if (Number.isNaN(diffMs) || diffMs < 60_000) return "just now";
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

function agentBadgeStyle(color: string): CSSProperties {
  return { "--label": color } as CSSProperties;
}

export function KanbanBoardPage() {
  const search = useSearch({ from: "/_chat/kanban" });
  const navigate = useNavigate();
  const projects = useAtomValue(environmentProjects.projectsAtom);

  const projectOptionsMap = new Map<string, { key: string; label: string; ticketCount: number }>();
  for (const project of projects) {
    const key = normalizeProjectKey(project.title);
    if (!projectOptionsMap.has(key)) {
      projectOptionsMap.set(key, { key, label: project.title, ticketCount: 0 });
    }
  }

  const firstConnectedKey =
    projects.length > 0 ? normalizeProjectKey(projects[0]!.title) : "default";
  const activeProjectKey = normalizeProjectKey(search.project ?? firstConnectedKey);

  const {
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
  } = useKanbanBoard(activeProjectKey);

  for (const summary of diskProjects) {
    const existing = projectOptionsMap.get(summary.key);
    if (existing) {
      existing.ticketCount = summary.ticketCount;
    } else {
      projectOptionsMap.set(summary.key, {
        key: summary.key,
        label: summary.key,
        ticketCount: summary.ticketCount,
      });
    }
  }
  if (!projectOptionsMap.has(activeProjectKey)) {
    projectOptionsMap.set(activeProjectKey, {
      key: activeProjectKey,
      label: activeProjectKey,
      ticketCount: board.tickets.length,
    });
  }
  const projectOptions = Array.from(projectOptionsMap.values()).sort((a, b) =>
    a.label.localeCompare(b.label),
  );
  const activeProjectLabel =
    projectOptions.find((option) => option.key === activeProjectKey)?.label ?? activeProjectKey;

  function handleSelectProject(nextKey: string) {
    void navigate({
      to: "/kanban",
      search: { project: nextKey },
      replace: true,
    });
  }

  const [searchQuery, setSearchQuery] = useState("");
  const [selectedAgentFilter, setSelectedAgentFilter] = useState<string | null>(null);
  const [draggingTicketId, setDraggingTicketId] = useState<string | null>(null);
  const [dropColumnId, setDropColumnId] = useState<KanbanStatus | null>(null);

  const [createOpen, setCreateOpen] = useState(false);
  const [createStatus, setCreateStatus] = useState<KanbanStatus>("todo");
  const [newTitle, setNewTitle] = useState("");
  const [newDescription, setNewDescription] = useState("");
  const [newAgent, setNewAgent] = useState("antigravity");
  const [newPriority, setNewPriority] = useState<KanbanPriority>("medium");
  const [newTags, setNewTags] = useState("");

  const [editingTicketId, setEditingTicketId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editDescription, setEditDescription] = useState("");
  const [editAgent, setEditAgent] = useState("");
  const [editStatus, setEditStatus] = useState<KanbanStatus>("todo");
  const [editPriority, setEditPriority] = useState<KanbanPriority>("medium");
  const [editTags, setEditTags] = useState("");
  const [editNote, setEditNote] = useState("");

  const [rulesOpen, setRulesOpen] = useState(false);
  const [copiedRules, setCopiedRules] = useState(false);
  const [colorPickerAgent, setColorPickerAgent] = useState("");
  const [colorPickerHex, setColorPickerHex] = useState("#0891b2");

  const agentKeysMap = new Map<string, { name: string; color: string; count: number }>();
  for (const [key, cfg] of Object.entries(board.agents)) {
    agentKeysMap.set(key, { name: cfg.name, color: cfg.color, count: 0 });
  }
  for (const ticket of board.tickets) {
    const key = normalizeAgentKey(ticket.agent);
    const existing = agentKeysMap.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      agentKeysMap.set(key, {
        name: ticket.agent,
        color: resolveAgentColor(ticket.agent, board.agents),
        count: 1,
      });
    }
  }
  const registeredAgents = Array.from(agentKeysMap.entries())
    .map(([key, value]) => ({ key, ...value }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

  const query = searchQuery.trim().toLowerCase();
  const filteredTickets = board.tickets.filter((ticket) => {
    if (selectedAgentFilter && normalizeAgentKey(ticket.agent) !== selectedAgentFilter) {
      return false;
    }
    if (!query) return true;
    return (
      ticket.id.toLowerCase().includes(query) ||
      ticket.title.toLowerCase().includes(query) ||
      ticket.description.toLowerCase().includes(query) ||
      ticket.agent.toLowerCase().includes(query) ||
      ticket.tags.some((tag) => tag.toLowerCase().includes(query))
    );
  });

  const editingTicket = editingTicketId
    ? (board.tickets.find((ticket) => ticket.id === editingTicketId) ?? null)
    : null;

  const cliScriptPath = meta?.cliScriptPath ?? "scripts/kanban.ts";
  const agentInstructions = formatAgentInstructions(cliScriptPath, activeProjectKey);

  function openCreateDialog(status: KanbanStatus) {
    setCreateStatus(status);
    setNewTitle("");
    setNewDescription("");
    setNewTags("");
    setNewPriority("medium");
    setCreateOpen(true);
  }

  function openEditDialog(ticket: KanbanTicket) {
    setEditingTicketId(ticket.id);
    setEditTitle(ticket.title);
    setEditDescription(ticket.description);
    setEditAgent(ticket.agent);
    setEditStatus(ticket.status);
    setEditPriority(ticket.priority);
    setEditTags(ticket.tags.join(", "));
    setEditNote("");
  }

  async function handleCreateSubmit() {
    if (!newTitle.trim()) return;
    const tags = newTags
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
    await createTicket({
      title: newTitle,
      description: newDescription,
      status: createStatus,
      agent: newAgent.trim() || "unassigned",
      priority: newPriority,
      tags,
    });
    setCreateOpen(false);
  }

  async function handleEditSave() {
    if (!editingTicket) return;
    const tags = editTags
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
    await updateTicket(editingTicket.id, {
      title: editTitle.trim() || editingTicket.title,
      description: editDescription,
      agent: editAgent.trim() || editingTicket.agent,
      status: editStatus,
      priority: editPriority,
      tags,
      ...(editNote.trim() ? { note: editNote.trim() } : {}),
    });
    setEditingTicketId(null);
  }

  async function handleDeleteEditing() {
    if (!editingTicket) return;
    await deleteTicket(editingTicket.id);
    setEditingTicketId(null);
  }

  function handleDragStart(event: DragEvent<HTMLDivElement>, ticketId: string) {
    setDraggingTicketId(ticketId);
    event.dataTransfer.setData("text/plain", ticketId);
    event.dataTransfer.effectAllowed = "move";
  }

  function handleDragOver(event: DragEvent<HTMLElement>, columnId: KanbanStatus) {
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    if (dropColumnId !== columnId) setDropColumnId(columnId);
  }

  async function handleDrop(event: DragEvent<HTMLElement>, columnId: KanbanStatus) {
    event.preventDefault();
    const ticketId = event.dataTransfer.getData("text/plain") || draggingTicketId;
    setDraggingTicketId(null);
    setDropColumnId(null);
    if (!ticketId) return;
    const ticket = board.tickets.find((item) => item.id === ticketId);
    if (!ticket || ticket.status === columnId) return;
    await moveTicket(ticketId, columnId);
  }

  async function handleCopyRules() {
    try {
      await navigator.clipboard.writeText(agentInstructions);
      setCopiedRules(true);
      window.setTimeout(() => setCopiedRules(false), 2000);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  }

  async function handleSaveAgentColor() {
    const trimmed = colorPickerAgent.trim();
    if (!trimmed) return;
    await setAgentColor(trimmed, colorPickerHex);
    setColorPickerAgent("");
  }

  return (
    <SidebarInset className="flex h-dvh flex-col overflow-hidden">
      <WorkspacePageHeader
        electron={isElectron}
        className="justify-between border-b border-border/60"
      >
        <div className="flex min-w-0 items-center gap-3">
          <WorkspaceBreadcrumb ariaLabel="Kanban Board">
            <WorkspaceBreadcrumbItem>
              <WorkspaceBreadcrumbText>Kanban</WorkspaceBreadcrumbText>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
          <div className="flex items-center gap-1.5">
            <FolderKanbanIcon className="size-3.5 text-muted-foreground" />
            <select
              aria-label="Select project board"
              className="h-7 rounded-md border border-input bg-background px-2 text-xs font-medium text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
              value={activeProjectKey}
              onChange={(event) => handleSelectProject(event.target.value)}
            >
              {projectOptions.map((option) => (
                <option key={option.key} value={option.key}>
                  {option.label} ({option.ticketCount})
                </option>
              ))}
            </select>
          </div>
          <Badge variant={syncMode === "live" ? "success" : "warning"} size="sm">
            {syncMode === "live"
              ? "Live sync"
              : syncMode === "local"
                ? "Browser storage"
                : "Connecting"}
          </Badge>
          <span className="hidden text-xs text-muted-foreground sm:inline">
            {board.tickets.length} {board.tickets.length === 1 ? "ticket" : "tickets"}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => setRulesOpen(true)}>
            <TerminalIcon />
            <span>Agent Rules</span>
          </Button>
          <Button size="sm" onClick={() => openCreateDialog("todo")}>
            <PlusIcon />
            <span>New ticket</span>
          </Button>
        </div>
      </WorkspacePageHeader>

      <div className="flex flex-wrap items-center gap-2 border-b border-border/60 px-5 py-2.5">
        <div className="relative w-56 max-w-full">
          <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <div className="pl-0 [&_input]:pl-8">
            <Input
              aria-label="Filter tickets"
              placeholder="Filter tickets or agents…"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            variant={selectedAgentFilter === null ? "secondary" : "ghost"}
            size="xs"
            onClick={() => setSelectedAgentFilter(null)}
          >
            All agents
          </Button>
          {registeredAgents.map((agent) => {
            const active = selectedAgentFilter === agent.key;
            return (
              <button
                key={agent.key}
                type="button"
                onClick={() => setSelectedAgentFilter(active ? null : agent.key)}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs font-medium transition-colors",
                  active
                    ? "border-foreground/30 bg-accent text-foreground"
                    : "border-border/60 bg-background text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                )}
              >
                <span
                  aria-hidden
                  className="size-2.5 shrink-0 rounded-full"
                  style={{ backgroundColor: agent.color }}
                />
                <span>{agent.name}</span>
                <span className="text-2xs opacity-70">{agent.count}</span>
              </button>
            );
          })}
        </div>

        {error ? <span className="ml-auto text-xs text-destructive">{error}</span> : null}
      </div>

      <div
        data-kanban-board-canvas
        className="min-h-0 flex-1 overflow-x-auto overflow-y-hidden px-4 py-4"
      >
        <div className="flex h-full min-w-max gap-3">
          {KANBAN_COLUMNS.map((column, colIndex) => {
            const columnTickets = filteredTickets
              .filter((ticket) => ticket.status === column.id)
              .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
            const isDropTarget = dropColumnId === column.id;
            const prevStatus = colIndex > 0 ? KANBAN_COLUMNS[colIndex - 1]!.id : null;
            const nextStatus =
              colIndex < KANBAN_COLUMNS.length - 1 ? KANBAN_COLUMNS[colIndex + 1]!.id : null;

            return (
              <section
                key={column.id}
                aria-label={column.label}
                onDragOver={(event) => handleDragOver(event, column.id)}
                onDragLeave={() => {
                  if (dropColumnId === column.id) setDropColumnId(null);
                }}
                onDrop={(event) => void handleDrop(event, column.id)}
                className={cn(
                  "flex min-h-0 w-64 shrink-0 flex-col rounded-lg border bg-muted/30 transition-colors",
                  isDropTarget ? "border-primary bg-primary/5" : "border-border/60",
                )}
              >
                <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3 py-2.5">
                  <div className="flex min-w-0 items-center gap-2">
                    <h2 className="truncate text-xs font-semibold tracking-wider text-foreground">
                      {column.label}
                    </h2>
                    <Badge variant="secondary" size="sm">
                      {columnTickets.length}
                    </Badge>
                  </div>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={`Add ticket to ${column.label}`}
                    onClick={() => openCreateDialog(column.id)}
                  >
                    <PlusIcon />
                  </Button>
                </div>

                <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-2">
                  {columnTickets.length === 0 ? (
                    <div className="flex flex-1 flex-col items-center justify-center rounded-md border border-dashed border-border/60 px-3 py-6 text-center text-xs text-muted-foreground">
                      <span>{column.description}</span>
                    </div>
                  ) : null}

                  {columnTickets.map((ticket) => {
                    const color = resolveAgentColor(ticket.agent, board.agents);
                    const isDragging = draggingTicketId === ticket.id;
                    return (
                      <div
                        key={ticket.id}
                        draggable
                        onDragStart={(event) => handleDragStart(event, ticket.id)}
                        onDragEnd={() => {
                          setDraggingTicketId(null);
                          setDropColumnId(null);
                        }}
                        onClick={() => openEditDialog(ticket)}
                        className={cn(
                          "group relative shrink-0 cursor-pointer overflow-hidden rounded-md border border-border/70 bg-background p-3 shadow-xs transition-colors hover:border-foreground/30",
                          isDragging && "opacity-50",
                        )}
                      >
                        <span
                          aria-hidden
                          className="absolute inset-y-0 left-0 w-1"
                          style={{ backgroundColor: color }}
                        />

                        <div className="pl-1.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono text-2xs text-muted-foreground">
                              {ticket.id}
                            </span>
                            <Badge variant={PRIORITY_BADGE_VARIANT[ticket.priority]} size="sm">
                              {ticket.priority}
                            </Badge>
                          </div>

                          <p className="mt-1.5 break-words text-sm leading-snug font-medium text-foreground">
                            {ticket.title}
                          </p>

                          {ticket.description ? (
                            <p className="mt-1 line-clamp-2 text-xs text-muted-foreground">
                              {ticket.description}
                            </p>
                          ) : null}

                          <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                            <Badge variant="label" size="sm" style={agentBadgeStyle(color)}>
                              <span
                                aria-hidden
                                className="size-2 rounded-full"
                                style={{ backgroundColor: color }}
                              />
                              <span>{ticket.agent}</span>
                            </Badge>
                            {ticket.tags.slice(0, 2).map((tag) => (
                              <Badge key={tag} variant="outline" size="sm">
                                {tag}
                              </Badge>
                            ))}
                          </div>

                          <div className="mt-2 flex items-center justify-between gap-2 text-2xs text-muted-foreground">
                            <div className="flex items-center gap-2">
                              <span>{formatRelativeTime(ticket.updatedAt)}</span>
                              {ticket.notes.length > 0 ? (
                                <span className="inline-flex items-center gap-0.5">
                                  <MessageSquareTextIcon className="size-3" />
                                  {ticket.notes.length}
                                </span>
                              ) : null}
                            </div>

                            <div
                              className="flex items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100"
                              onClick={(event) => event.stopPropagation()}
                            >
                              {prevStatus ? (
                                <Button
                                  variant="ghost"
                                  size="icon-xs"
                                  aria-label="Move to previous column"
                                  onClick={() => void moveTicket(ticket.id, prevStatus)}
                                >
                                  <ChevronLeftIcon />
                                </Button>
                              ) : null}
                              {nextStatus ? (
                                <Button
                                  variant="ghost"
                                  size="icon-xs"
                                  aria-label="Move to next column"
                                  onClick={() => void moveTicket(ticket.id, nextStatus)}
                                >
                                  <ChevronRightIcon />
                                </Button>
                              ) : null}
                            </div>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            );
          })}
        </div>
      </div>

      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>New Kanban ticket ({activeProjectLabel})</DialogTitle>
            <DialogDescription>
              Assign an agent name so the ticket automatically receives that agent&apos;s unique
              color.
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <label className="flex flex-col gap-1 text-xs font-medium">
              Title
              <Input
                autoFocus
                placeholder="Implement feature X"
                value={newTitle}
                onChange={(event) => setNewTitle(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && newTitle.trim()) {
                    void handleCreateSubmit();
                  }
                }}
              />
            </label>

            <label className="flex flex-col gap-1 text-xs font-medium">
              Description
              <Textarea
                placeholder="Optional task details or acceptance criteria"
                rows={3}
                value={newDescription}
                onChange={(event) => setNewDescription(event.target.value)}
              />
            </label>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <label className="flex flex-col gap-1 text-xs font-medium">
                Agent
                <Input
                  list="kanban-agent-suggestions"
                  placeholder="claude"
                  value={newAgent}
                  onChange={(event) => setNewAgent(event.target.value)}
                />
                <datalist id="kanban-agent-suggestions">
                  {Array.from(
                    new Set([...KNOWN_DEFAULT_AGENTS, ...registeredAgents.map((a) => a.name)]),
                  ).map((name) => (
                    <option key={name} value={name} />
                  ))}
                </datalist>
              </label>

              <label className="flex flex-col gap-1 text-xs font-medium">
                Status
                <select
                  className="h-9 rounded-md border border-input bg-background px-2.5 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  value={createStatus}
                  onChange={(event) => setCreateStatus(event.target.value as KanbanStatus)}
                >
                  {KANBAN_COLUMNS.map((col) => (
                    <option key={col.id} value={col.id}>
                      {col.label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="flex flex-col gap-1 text-xs font-medium">
                Priority
                <select
                  className="h-9 rounded-md border border-input bg-background px-2.5 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  value={newPriority}
                  onChange={(event) => setNewPriority(event.target.value as KanbanPriority)}
                >
                  <option value="low">low</option>
                  <option value="medium">medium</option>
                  <option value="high">high</option>
                  <option value="urgent">urgent</option>
                </select>
              </label>
            </div>

            <label className="flex flex-col gap-1 text-xs font-medium">
              Tags (comma-separated)
              <Input
                placeholder="frontend, bugfix"
                value={newTags}
                onChange={(event) => setNewTags(event.target.value)}
              />
            </label>
          </DialogPanel>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCreateOpen(false)}>
              Cancel
            </Button>
            <Button disabled={!newTitle.trim()} onClick={() => void handleCreateSubmit()}>
              Create ticket
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      <Dialog
        open={editingTicket !== null}
        onOpenChange={(open) => !open && setEditingTicketId(null)}
      >
        <DialogPopup>
          {editingTicket ? (
            <>
              <DialogHeader>
                <div className="flex items-center gap-2">
                  <span className="font-mono text-xs text-muted-foreground">
                    {editingTicket.id}
                  </span>
                  <Badge
                    variant="label"
                    size="sm"
                    style={agentBadgeStyle(
                      resolveAgentColor(editAgent || editingTicket.agent, board.agents),
                    )}
                  >
                    <span
                      aria-hidden
                      className="size-2 rounded-full"
                      style={{
                        backgroundColor: resolveAgentColor(
                          editAgent || editingTicket.agent,
                          board.agents,
                        ),
                      }}
                    />
                    <span>{editAgent || editingTicket.agent}</span>
                  </Badge>
                </div>
                <DialogTitle>Edit ticket</DialogTitle>
              </DialogHeader>
              <DialogPanel>
                <label className="flex flex-col gap-1 text-xs font-medium">
                  Title
                  <Input value={editTitle} onChange={(event) => setEditTitle(event.target.value)} />
                </label>

                <label className="flex flex-col gap-1 text-xs font-medium">
                  Description
                  <Textarea
                    rows={3}
                    value={editDescription}
                    onChange={(event) => setEditDescription(event.target.value)}
                  />
                </label>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <label className="flex flex-col gap-1 text-xs font-medium">
                    Agent
                    <Input
                      list="kanban-agent-suggestions"
                      value={editAgent}
                      onChange={(event) => setEditAgent(event.target.value)}
                    />
                  </label>

                  <label className="flex flex-col gap-1 text-xs font-medium">
                    Status
                    <select
                      className="h-9 rounded-md border border-input bg-background px-2.5 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      value={editStatus}
                      onChange={(event) => setEditStatus(event.target.value as KanbanStatus)}
                    >
                      {KANBAN_COLUMNS.map((col) => (
                        <option key={col.id} value={col.id}>
                          {col.label}
                        </option>
                      ))}
                    </select>
                  </label>

                  <label className="flex flex-col gap-1 text-xs font-medium">
                    Priority
                    <select
                      className="h-9 rounded-md border border-input bg-background px-2.5 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      value={editPriority}
                      onChange={(event) => setEditPriority(event.target.value as KanbanPriority)}
                    >
                      <option value="low">low</option>
                      <option value="medium">medium</option>
                      <option value="high">high</option>
                      <option value="urgent">urgent</option>
                    </select>
                  </label>
                </div>

                <label className="flex flex-col gap-1 text-xs font-medium">
                  Tags (comma-separated)
                  <Input value={editTags} onChange={(event) => setEditTags(event.target.value)} />
                </label>

                <label className="flex flex-col gap-1 text-xs font-medium">
                  Add status note
                  <Textarea
                    placeholder="Record progress, test results, or handoff notes"
                    rows={2}
                    value={editNote}
                    onChange={(event) => setEditNote(event.target.value)}
                  />
                </label>

                {editingTicket.notes.length > 0 ? (
                  <div className="space-y-1.5 border-t border-border/60 pt-3">
                    <p className="text-xs font-medium text-muted-foreground">Activity log</p>
                    <div className="max-h-36 space-y-1.5 overflow-y-auto">
                      {[...editingTicket.notes].reverse().map((note) => {
                        const noteColor = resolveAgentColor(note.agent, board.agents);
                        return (
                          <div
                            key={note.id}
                            className="rounded-md border border-border/60 bg-muted/30 px-2.5 py-2 text-xs"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="inline-flex items-center gap-1.5 font-medium">
                                <span
                                  aria-hidden
                                  className="size-2 rounded-full"
                                  style={{ backgroundColor: noteColor }}
                                />
                                {note.agent}
                              </span>
                              <span className="text-2xs text-muted-foreground">
                                {formatRelativeTime(note.createdAt)}
                              </span>
                            </div>
                            <p className="mt-1 whitespace-pre-wrap text-muted-foreground">
                              {note.text}
                            </p>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ) : null}
              </DialogPanel>
              <DialogFooter className="justify-between">
                <Button variant="destructive" onClick={() => void handleDeleteEditing()}>
                  <Trash2Icon />
                  <span>Delete</span>
                </Button>
                <div className="flex items-center gap-2">
                  <Button variant="outline" onClick={() => setEditingTicketId(null)}>
                    Cancel
                  </Button>
                  <Button onClick={() => void handleEditSave()}>Save changes</Button>
                </div>
              </DialogFooter>
            </>
          ) : null}
        </DialogPopup>
      </Dialog>

      <Dialog open={rulesOpen} onOpenChange={setRulesOpen}>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>Agent Setup — {activeProjectLabel}</DialogTitle>
            <DialogDescription>
              Paste these instructions into your T3 Code agent or project rules so every task
              updates the &quot;{activeProjectKey}&quot; board automatically in real time.
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            {meta ? (
              <div className="space-y-1 rounded-md border border-border/60 bg-muted/30 p-3 text-xs">
                <div>
                  <span className="font-medium text-foreground">Board file: </span>
                  <code className="text-muted-foreground">{meta.boardFilePath}</code>
                </div>
                <div>
                  <span className="font-medium text-foreground">CLI script: </span>
                  <code className="text-muted-foreground">{meta.cliScriptPath}</code>
                </div>
              </div>
            ) : null}

            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-foreground">
                  Agent prompt / AGENTS.md rule
                </span>
                <Button variant="outline" size="xs" onClick={() => void handleCopyRules()}>
                  {copiedRules ? <CheckIcon /> : <CopyIcon />}
                  <span>{copiedRules ? "Copied" : "Copy"}</span>
                </Button>
              </div>
              <pre className="max-h-52 overflow-auto rounded-md border border-border/60 bg-muted/40 p-3 font-mono text-2xs leading-relaxed whitespace-pre-wrap text-foreground">
                {agentInstructions}
              </pre>
            </div>

            <div className="space-y-2 border-t border-border/60 pt-3">
              <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                <PaletteIcon className="size-3.5" />
                <span>Customize agent color</span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <div className="min-w-36 flex-1">
                  <Input
                    placeholder="Agent name (e.g. claude)"
                    value={colorPickerAgent}
                    onChange={(event) => setColorPickerAgent(event.target.value)}
                  />
                </div>
                <input
                  type="color"
                  aria-label="Agent color"
                  className="h-9 w-11 cursor-pointer rounded-md border border-input bg-background p-0.5"
                  value={colorPickerHex}
                  onChange={(event) => setColorPickerHex(event.target.value)}
                />
                <Button
                  size="sm"
                  disabled={!colorPickerAgent.trim()}
                  onClick={() => void handleSaveAgentColor()}
                >
                  Save
                </Button>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {AGENT_COLOR_PALETTE.map((hex) => (
                  <button
                    key={hex}
                    type="button"
                    aria-label={`Select color ${hex}`}
                    onClick={() => setColorPickerHex(hex)}
                    className={cn(
                      "size-5 rounded-full border",
                      colorPickerHex === hex
                        ? "border-foreground ring-2 ring-ring"
                        : "border-transparent",
                    )}
                    style={{ backgroundColor: hex }}
                  />
                ))}
              </div>
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button onClick={() => setRulesOpen(false)}>Done</Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </SidebarInset>
  );
}
