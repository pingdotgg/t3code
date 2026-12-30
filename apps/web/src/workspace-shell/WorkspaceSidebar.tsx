/* oxlint-disable shadcn/no-arbitrary-values, shadcn/no-raw-colors, t3code/no-manual-memo, t3code/no-native-title-tooltip, t3code/no-untranslated-copy -- fork-only workspace-shell stays isolated from upstream i18n and UI rules */
import { useMemo, useState } from "react";
import {
  AlertCircleIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  FolderGit2Icon,
  FolderPlusIcon,
  GitBranchIcon,
  GitBranchPlusIcon,
  HistoryIcon,
  InboxIcon,
  LayersIcon,
  Loader2Icon,
  MessageSquareIcon,
  MessageSquarePlusIcon,
  PencilIcon,
  SearchIcon,
  TerminalSquareIcon,
  Trash2Icon,
} from "lucide-react";

import { cn } from "../lib/utils";
import { CreateWorktreeDialog } from "./CreateWorktreeDialog";
import {
  ClassicSidebarFooter,
  isElectron,
  openAddProjectDialog,
  settleWorkspaceThread,
  settleWorkspaceThreadsByKeys,
  T3Menu,
  T3MenuItem,
  T3MenuPopup,
  T3MenuSeparator,
  useActiveWorkspaceSelection,
  useRunningSubprocessTerminals,
  useWorkspaceActions,
  useWorkspaceGroups,
  type ProjectWorkspaceGroup,
  type WorkspaceThreadItem,
  type WorktreeWorkspace,
} from "./t3Adapter";
import { setShellUiMode } from "./uiModeStore";
import {
  buildWorkspaceLayoutKey,
  clearPendingTransferredPanels,
  dropDraggedTabOnSubWorkspace,
  useWorkspaceDockTransferStore,
} from "./workspaceDockTransfer";
import {
  requestFocusAgentThread,
  resolveSubWorkspaceTerminalIds,
  resolveSubWorkspaceThreadKeys,
  useWorkspaceActiveAgentStore,
} from "./workspaceActiveAgent";
import { useWorkspaceRegistryStore, type PersistedSubWorkspace } from "./workspaceRegistryStore";

type SidebarContextMenuState =
  | {
      readonly kind: "worktree";
      readonly x: number;
      readonly y: number;
      readonly workspace: WorktreeWorkspace;
    }
  | {
      readonly kind: "sub";
      readonly x: number;
      readonly y: number;
      readonly workspace: WorktreeWorkspace;
      readonly sub: PersistedSubWorkspace;
    }
  | {
      readonly kind: "thread";
      readonly x: number;
      readonly y: number;
      readonly workspace: WorktreeWorkspace;
      readonly thread: WorkspaceThreadItem;
      readonly subs: ReadonlyArray<PersistedSubWorkspace>;
    };

export function WorkspaceSidebar() {
  const groups = useWorkspaceGroups();
  const { activeWorkspace, activeThreadKey } = useActiveWorkspaceSelection(groups);
  const {
    openThread,
    createWorktreeWorkspace,
    addExistingWorktreeWorkspace,
    removeWorktreeWorkspace,
    createThreadInWorkspace,
    creatingProjectKey,
    removingWorkspaceKey,
  } = useWorkspaceActions();

  const reorderProjects = useWorkspaceRegistryStore((s) => s.reorderProjects);
  const collapsedProjectKeys = useWorkspaceRegistryStore((s) => s.collapsedProjectKeys);
  const toggleProjectCollapsed = useWorkspaceRegistryStore((s) => s.toggleProjectCollapsed);
  const collapsedWorktreeKeys = useWorkspaceRegistryStore((s) => s.collapsedWorktreeKeys);
  const toggleWorktreeCollapsed = useWorkspaceRegistryStore((s) => s.toggleWorktreeCollapsed);

  const subWorkspacesByWorktreeKey = useWorkspaceRegistryStore((s) => s.subWorkspacesByWorktreeKey);
  const activeSubWorkspaceByWorktreeKey = useWorkspaceRegistryStore(
    (s) => s.activeSubWorkspaceByWorktreeKey,
  );
  const addSubWorkspace = useWorkspaceRegistryStore((s) => s.addSubWorkspace);
  const renameSubWorkspace = useWorkspaceRegistryStore((s) => s.renameSubWorkspace);
  const removeSubWorkspace = useWorkspaceRegistryStore((s) => s.removeSubWorkspace);
  const reorderSubWorkspaces = useWorkspaceRegistryStore((s) => s.reorderSubWorkspaces);
  const threadOrderByWorktreeKey = useWorkspaceRegistryStore((s) => s.threadOrderByWorktreeKey);
  const reorderStandaloneThreads = useWorkspaceRegistryStore((s) => s.reorderStandaloneThreads);
  const setActiveSubWorkspace = useWorkspaceRegistryStore((s) => s.setActiveSubWorkspace);
  const setSelectedWorkspaceKey = useWorkspaceRegistryStore((s) => s.setSelectedWorkspaceKey);
  const draggingDockTab = useWorkspaceDockTransferStore((s) => s.draggingTab);
  const layoutThreadKeysByLayoutKey = useWorkspaceActiveAgentStore(
    (s) => s.layoutThreadKeysByLayoutKey,
  );
  const layoutTerminalIdsByLayoutKey = useWorkspaceActiveAgentStore(
    (s) => s.layoutTerminalIdsByLayoutKey,
  );
  const clearLayoutThreadKeys = useWorkspaceActiveAgentStore((s) => s.clearLayoutThreadKeys);
  const environmentIds = useMemo(
    () => Array.from(new Set(groups.map((g) => g.ref.environmentId))),
    [groups],
  );
  const runningTerminals = useRunningSubprocessTerminals(environmentIds);

  const [query, setQuery] = useState("");
  const [createDialogProject, setCreateDialogProject] = useState<ProjectWorkspaceGroup | null>(
    null,
  );
  const [addingSubForKey, setAddingSubForKey] = useState<string | null>(null);
  const [newSubName, setNewSubName] = useState("");
  const [renamingSub, setRenamingSub] = useState<{
    worktreeKey: string;
    subId: string;
  } | null>(null);
  const [renameSubDraft, setRenameSubDraft] = useState("");
  const [draggedProjectKey, setDraggedProjectKey] = useState<string | null>(null);
  const [projectDropTarget, setProjectDropTarget] = useState<{
    key: string;
    edge: "before" | "after";
  } | null>(null);
  const [tabDropTarget, setTabDropTarget] = useState<{
    worktreeKey: string;
    subId: string | null;
  } | null>(null);
  const [draggedSub, setDraggedSub] = useState<{
    worktreeKey: string;
    subId: string;
  } | null>(null);
  const [subDropTarget, setSubDropTarget] = useState<{
    worktreeKey: string;
    subId: string;
    edge: "before" | "after";
  } | null>(null);
  const [draggedThread, setDraggedThread] = useState<{
    worktreeKey: string;
    threadKey: string;
  } | null>(null);
  const [threadDropTarget, setThreadDropTarget] = useState<{
    worktreeKey: string;
    threadKey: string;
    edge: "before" | "after";
  } | null>(null);
  const [threadIntoSubTarget, setThreadIntoSubTarget] = useState<{
    worktreeKey: string;
    subId: string;
  } | null>(null);
  const [showSettled, setShowSettled] = useState(false);
  const [contextMenu, setContextMenu] = useState<SidebarContextMenuState | null>(null);

  const normalizedQuery = query.trim().toLowerCase();

  const filteredGroups = useMemo<ReadonlyArray<ProjectWorkspaceGroup>>(() => {
    if (!normalizedQuery) return groups;
    const result: ProjectWorkspaceGroup[] = [];
    for (const group of groups) {
      const projectMatches = group.projectName.toLowerCase().includes(normalizedQuery);
      const matchingWorkspaces = projectMatches
        ? group.workspaces
        : group.workspaces.filter((ws) => {
            const subs = subWorkspacesByWorktreeKey?.[ws.key] ?? [];
            return (
              ws.label.toLowerCase().includes(normalizedQuery) ||
              (ws.branch?.toLowerCase().includes(normalizedQuery) ?? false) ||
              (ws.linkedIssue?.displayKey.toLowerCase().includes(normalizedQuery) ?? false) ||
              (ws.linkedIssue?.title.toLowerCase().includes(normalizedQuery) ?? false) ||
              subs.some((s) => s.name.toLowerCase().includes(normalizedQuery)) ||
              ws.threads.some((t) => t.title.toLowerCase().includes(normalizedQuery))
            );
          });
      if (matchingWorkspaces.length > 0) {
        result.push({ ...group, workspaces: matchingWorkspaces });
      }
    }
    return result;
  }, [groups, normalizedQuery, subWorkspacesByWorktreeKey]);

  const pickPriorityWorkspaceThread = (ws: WorktreeWorkspace, subId: string) => {
    const keys = resolveSubWorkspaceThreadKeys(ws.key, subId, layoutThreadKeysByLayoutKey);
    if (keys.length === 0) return null;
    const keySet = new Set(keys);
    const candidates = ws.threads.filter((t) => keySet.has(t.key));
    return (
      candidates.find((t) => t.needsAttention) ??
      candidates.find((t) => t.hasFailed) ??
      candidates.find((t) => t.hasUnseenCompletion) ??
      null
    );
  };

  const selectDockWorkspace = (
    ws: WorktreeWorkspace,
    subId: string,
    explicitTarget?: {
      readonly id: WorktreeWorkspace["threads"][number]["id"];
      readonly title: string;
    },
  ) => {
    setSelectedWorkspaceKey(ws.key);
    setActiveSubWorkspace(ws.key, subId);
    const priority = explicitTarget ?? pickPriorityWorkspaceThread(ws, subId);
    if (priority) {
      requestFocusAgentThread(ws.key, subId, priority.id, priority.title);
    }
    const firstThread = ws.threads[0];
    if (firstThread) {
      openThread(firstThread.ref);
    } else {
      createThreadInWorkspace(ws);
    }
  };

  const selectStandaloneThread = (ws: WorktreeWorkspace, thread: WorkspaceThreadItem) => {
    setSelectedWorkspaceKey(ws.key);
    setActiveSubWorkspace(ws.key, null);
    openThread(thread.ref);
  };

  const startNewStandaloneChat = (ws: WorktreeWorkspace) => {
    setSelectedWorkspaceKey(ws.key);
    setActiveSubWorkspace(ws.key, null);
    createThreadInWorkspace(ws);
  };

  const promoteThreadToWorkspace = (ws: WorktreeWorkspace, thread: WorkspaceThreadItem) => {
    const rawName = thread.title.trim();
    const workspaceName =
      rawName.length > 0 && rawName !== "New thread" ? rawName.slice(0, 40) : "Workspace";
    const subId = addSubWorkspace(ws.key, workspaceName);
    selectDockWorkspace(ws, subId, { id: thread.id, title: thread.title });
  };

  const commitAddSubWorkspace = (ws: WorktreeWorkspace) => {
    const trimmed = newSubName.trim();
    setAddingSubForKey(null);
    setNewSubName("");
    if (!trimmed) return;
    const subId = addSubWorkspace(ws.key, trimmed);
    selectDockWorkspace(ws, subId);
  };

  const commitRenameSubWorkspace = () => {
    if (renamingSub && renameSubDraft.trim()) {
      renameSubWorkspace(renamingSub.worktreeKey, renamingSub.subId, renameSubDraft.trim());
    }
    setRenamingSub(null);
    setRenameSubDraft("");
  };

  const isProjectDropNoOp = (
    sourceKey: string,
    targetKey: string,
    edge: "before" | "after",
  ): boolean => {
    if (sourceKey === targetKey) return true;
    const fromIdx = groups.findIndex((g) => g.key === sourceKey);
    const toIdx = groups.findIndex((g) => g.key === targetKey);
    if (fromIdx === -1 || toIdx === -1) return true;
    return (
      (edge === "after" && toIdx === fromIdx - 1) || (edge === "before" && toIdx === fromIdx + 1)
    );
  };

  const handleProjectDrop = (targetKey: string, edge: "before" | "after") => {
    if (!draggedProjectKey || isProjectDropNoOp(draggedProjectKey, targetKey, edge)) {
      setDraggedProjectKey(null);
      setProjectDropTarget(null);
      return;
    }
    const keys = groups.map((g) => g.key);
    const fromIdx = keys.indexOf(draggedProjectKey);
    const toIdx = keys.indexOf(targetKey);
    if (fromIdx !== -1 && toIdx !== -1) {
      const next = [...keys];
      const [moved] = next.splice(fromIdx, 1);
      if (moved) {
        let insertIdx = edge === "before" ? toIdx : toIdx + 1;
        if (fromIdx < insertIdx) {
          insertIdx -= 1;
        }
        next.splice(insertIdx, 0, moved);
        reorderProjects(next);
      }
    }
    setDraggedProjectKey(null);
    setProjectDropTarget(null);
  };

  const reorderListKeys = (
    keys: ReadonlyArray<string>,
    sourceKey: string,
    targetKey: string,
    edge: "before" | "after",
  ): ReadonlyArray<string> | null => {
    if (sourceKey === targetKey) return null;
    const fromIdx = keys.indexOf(sourceKey);
    const toIdx = keys.indexOf(targetKey);
    if (fromIdx === -1 || toIdx === -1) return null;
    if (
      (edge === "after" && toIdx === fromIdx - 1) ||
      (edge === "before" && toIdx === fromIdx + 1)
    ) {
      return null;
    }
    const next = [...keys];
    const [moved] = next.splice(fromIdx, 1);
    if (!moved) return null;
    let insertIdx = edge === "before" ? toIdx : toIdx + 1;
    if (fromIdx < insertIdx) {
      insertIdx -= 1;
    }
    next.splice(insertIdx, 0, moved);
    return next;
  };

  const canAcceptTabDrop = (worktreeKey: string, subId: string | null): boolean =>
    draggingDockTab !== null &&
    draggingDockTab.worktreeKey === worktreeKey &&
    draggingDockTab.sourceSubId !== subId &&
    (subId !== null || draggingDockTab.canMoveToClassic);

  return (
    <div className="flex h-full min-h-0 flex-col bg-sidebar text-sidebar-foreground select-none">
      {/* Top header — keeps top-left clear for macOS window controls & native SidebarTrigger */}
      <div className="flex h-[var(--workspace-topbar-height)] shrink-0 items-center justify-end gap-2 border-b border-border/60 pr-3">
        <button
          type="button"
          onClick={() => setShellUiMode("classic")}
          title="Switch back to Classic T3 Code UI (Ctrl+Shift+O)"
          className="shrink-0 cursor-pointer rounded-md border border-border/70 bg-background/60 px-2 py-1 text-[11px] font-medium text-muted-foreground transition hover:bg-accent hover:text-foreground"
        >
          Classic UI
        </button>
      </div>

      {/* Filter input + Settled toggle + Add project */}
      <div className="flex items-center gap-1.5 px-2.5 py-2">
        <div className="relative flex min-w-0 flex-1 items-center">
          <SearchIcon className="pointer-events-none absolute left-2.5 size-3.5 text-muted-foreground" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter repos, worktrees..."
            className="h-7 w-full rounded-md border border-border/60 bg-background/50 pl-8 pr-2.5 text-xs text-foreground placeholder:text-muted-foreground/70 focus:border-ring focus:outline-none"
          />
        </div>
        <button
          type="button"
          aria-pressed={showSettled}
          onClick={() => setShowSettled((prev) => !prev)}
          title={showSettled ? "Hide settled chats" : "Show settled chats"}
          aria-label={showSettled ? "Hide settled chats" : "Show settled chats"}
          className={cn(
            "inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md border transition",
            showSettled
              ? "border-primary/50 bg-primary/15 text-primary hover:bg-primary/20"
              : "border-border/60 bg-background/50 text-muted-foreground hover:bg-accent hover:text-foreground",
          )}
        >
          <HistoryIcon className="size-3.5" />
        </button>
        <button
          type="button"
          onClick={openAddProjectDialog}
          title="Add project"
          className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-md border border-border/60 bg-background/50 px-2 text-xs font-medium text-muted-foreground transition hover:bg-accent hover:text-foreground"
        >
          <FolderPlusIcon className="size-3.5" />
          <span>Add</span>
        </button>
      </div>

      {/* Repo -> Worktree Workspaces (+ optional sub-workspaces per worktree) */}
      <div className="min-h-0 flex-1 overflow-y-auto px-2.5 pb-3">
        {filteredGroups.length === 0 ? (
          <div className="px-3 py-8 text-center text-xs text-muted-foreground">
            {groups.length === 0
              ? "No projects loaded yet. Add a project in T3 Code to see its worktrees here."
              : "No matching worktrees."}
          </div>
        ) : (
          <div
            className="flex flex-col gap-3"
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                setProjectDropTarget(null);
                setTabDropTarget(null);
                setSubDropTarget(null);
                setThreadDropTarget(null);
                setThreadIntoSubTarget(null);
              }
            }}
          >
            {filteredGroups.map((group) => {
              const isCollapsed = Boolean(collapsedProjectKeys?.[group.key]);
              const isCreating = creatingProjectKey === group.key;
              const canDragReorder = normalizedQuery.length === 0;
              const dropEdge = projectDropTarget?.key === group.key ? projectDropTarget.edge : null;
              const flatNoProjectWs =
                group.projectName === "No project" &&
                group.workspaces.length === 1 &&
                group.workspaces[0]?.kind === "main"
                  ? group.workspaces[0]
                  : null;
              const flatNoProjectHasChildren = flatNoProjectWs
                ? (subWorkspacesByWorktreeKey?.[flatNoProjectWs.key]?.length ?? 0) > 0 ||
                  flatNoProjectWs.threads.some((t) => !t.isSettled || showSettled)
                : false;
              return (
                <div
                  key={group.key}
                  onDragOver={(e) => {
                    if (!canDragReorder || !draggedProjectKey) return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect = "move";
                    const rect = e.currentTarget.getBoundingClientRect();
                    const edge: "before" | "after" =
                      e.clientY < rect.top + rect.height / 2 ? "before" : "after";
                    if (isProjectDropNoOp(draggedProjectKey, group.key, edge)) {
                      if (projectDropTarget !== null) {
                        setProjectDropTarget(null);
                      }
                      return;
                    }
                    if (projectDropTarget?.key !== group.key || projectDropTarget.edge !== edge) {
                      setProjectDropTarget({ key: group.key, edge });
                    }
                  }}
                  onDrop={(e) => {
                    if (!canDragReorder || !draggedProjectKey) return;
                    e.preventDefault();
                    const rect = e.currentTarget.getBoundingClientRect();
                    const edge: "before" | "after" =
                      e.clientY < rect.top + rect.height / 2 ? "before" : "after";
                    handleProjectDrop(group.key, edge);
                  }}
                  className={cn(
                    "relative flex flex-col gap-0.5 rounded-md transition-opacity",
                    draggedProjectKey === group.key && "opacity-45",
                  )}
                >
                  {dropEdge !== null && (
                    <div
                      className={cn(
                        "pointer-events-none absolute inset-x-1 z-10 h-0.5 rounded-full bg-primary",
                        dropEdge === "before" ? "-top-1.5" : "-bottom-1.5",
                      )}
                    />
                  )}
                  {/* Project / Repo header (drag to reorder) */}
                  <div
                    draggable={canDragReorder}
                    onDragStart={(e) => {
                      if (!canDragReorder) return;
                      e.dataTransfer.effectAllowed = "move";
                      e.dataTransfer.setData("text/plain", group.key);
                      setDraggedProjectKey(group.key);
                    }}
                    onDragEnd={() => {
                      setDraggedProjectKey(null);
                      setProjectDropTarget(null);
                    }}
                    onContextMenu={
                      flatNoProjectWs
                        ? (e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            setContextMenu({
                              kind: "worktree",
                              x: e.clientX,
                              y: e.clientY,
                              workspace: flatNoProjectWs,
                            });
                          }
                        : undefined
                    }
                    className={cn(
                      "group/proj flex items-center justify-between gap-1 rounded-md px-2 py-1 transition hover:bg-accent/50",
                      canDragReorder && "cursor-grab active:cursor-grabbing",
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        if (flatNoProjectWs && !flatNoProjectHasChildren) {
                          startNewStandaloneChat(flatNoProjectWs);
                        } else {
                          toggleProjectCollapsed(group.key);
                        }
                      }}
                      className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left"
                    >
                      <span className="inline-flex size-3.5 shrink-0 items-center justify-center text-muted-foreground">
                        {flatNoProjectWs ? (
                          flatNoProjectHasChildren ? (
                            isCollapsed ? (
                              <ChevronRightIcon className="size-3.5" />
                            ) : (
                              <>
                                <InboxIcon className="size-3.5 group-hover/proj:hidden" />
                                <ChevronDownIcon className="hidden size-3.5 group-hover/proj:block" />
                              </>
                            )
                          ) : (
                            <InboxIcon className="size-3.5" />
                          )
                        ) : isCollapsed ? (
                          <ChevronRightIcon className="size-3.5" />
                        ) : (
                          <>
                            <FolderGit2Icon className="size-3.5 group-hover/proj:hidden" />
                            <ChevronDownIcon className="hidden size-3.5 group-hover/proj:block" />
                          </>
                        )}
                      </span>
                      <span className="truncate text-[11px] font-medium text-muted-foreground transition-colors group-hover/proj:text-foreground">
                        {group.projectName}
                      </span>
                    </button>
                    {flatNoProjectWs ? (
                      <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover/proj:opacity-100 focus-within:opacity-100">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            startNewStandaloneChat(flatNoProjectWs);
                          }}
                          title="New chat"
                          aria-label="New chat"
                          className="inline-flex size-5 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
                        >
                          <MessageSquarePlusIcon className="size-3" />
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setAddingSubForKey(flatNoProjectWs.key);
                            setNewSubName("");
                          }}
                          title="New workspace"
                          aria-label="New workspace"
                          className="inline-flex size-5 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
                        >
                          <LayersIcon className="size-3" />
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        disabled={isCreating}
                        onClick={() => setCreateDialogProject(group)}
                        title={`New Git worktree workspace in ${group.projectName}`}
                        aria-label={`New Git worktree workspace in ${group.projectName}`}
                        className={cn(
                          "inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground transition-opacity hover:bg-accent hover:text-foreground disabled:opacity-50",
                          isCreating
                            ? "opacity-100"
                            : "opacity-0 group-hover/proj:opacity-100 focus-visible:opacity-100",
                        )}
                      >
                        {isCreating ? (
                          <Loader2Icon className="size-3.5 animate-spin" />
                        ) : (
                          <GitBranchPlusIcon className="size-3.5" />
                        )}
                      </button>
                    )}
                  </div>

                  {/* Worktree rows with nested named Workspaces + standalone Classic threads */}
                  {!isCollapsed && (
                    <div className="flex flex-col gap-0.5">
                      {group.workspaces.map((ws) => {
                        const isWorkspaceSelected = activeWorkspace?.key === ws.key;
                        const activeSubId = activeSubWorkspaceByWorktreeKey?.[ws.key] ?? null;
                        const isRemoving = removingWorkspaceKey === ws.key;
                        const showBranchSubtitle = Boolean(ws.branch) && ws.branch !== ws.label;
                        const subs = subWorkspacesByWorktreeKey?.[ws.key] ?? [];
                        const isAddingSub = addingSubForKey === ws.key;
                        const canDropTabOnRoot = canAcceptTabDrop(ws.key, null);
                        const isRootTabDropHovered =
                          canDropTabOnRoot &&
                          tabDropTarget?.worktreeKey === ws.key &&
                          tabDropTarget.subId === null;

                        const workspaceOwnedThreadKeys = new Set<string>();
                        const subThreadKeysBySubId = new Map<string, ReadonlySet<string>>();
                        const workspaceOwnedTerminalIds = new Set<string>();
                        const subTerminalIdsBySubId = new Map<string, ReadonlySet<string>>();
                        for (const sub of subs) {
                          const keys = new Set(
                            resolveSubWorkspaceThreadKeys(
                              ws.key,
                              sub.id,
                              layoutThreadKeysByLayoutKey,
                            ),
                          );
                          subThreadKeysBySubId.set(sub.id, keys);
                          for (const k of keys) {
                            workspaceOwnedThreadKeys.add(k);
                          }
                          const termIds = new Set(
                            resolveSubWorkspaceTerminalIds(
                              ws.key,
                              sub.id,
                              layoutTerminalIdsByLayoutKey,
                            ),
                          );
                          subTerminalIdsBySubId.set(sub.id, termIds);
                          for (const tid of termIds) {
                            workspaceOwnedTerminalIds.add(tid);
                          }
                        }

                        const standaloneThreads = ws.threads.filter(
                          (t) => !workspaceOwnedThreadKeys.has(t.key),
                        );
                        const savedThreadOrder = threadOrderByWorktreeKey?.[ws.key];
                        const rawStandaloneActive = standaloneThreads.filter((t) => !t.isSettled);
                        const standaloneActive =
                          savedThreadOrder && savedThreadOrder.length > 0
                            ? (() => {
                                const orderIdx = new Map(
                                  savedThreadOrder.map((k, idx) => [k, idx]),
                                );
                                // New threads not yet in savedThreadOrder stay at the top in
                                // their natural recency order; ordered threads follow in saved order.
                                const unordered = rawStandaloneActive.filter(
                                  (t) => !orderIdx.has(t.key),
                                );
                                const ordered = rawStandaloneActive
                                  .filter((t) => orderIdx.has(t.key))
                                  .toSorted(
                                    (a, b) =>
                                      (orderIdx.get(a.key) ?? 0) - (orderIdx.get(b.key) ?? 0),
                                  );
                                return [...unordered, ...ordered];
                              })()
                            : rawStandaloneActive;
                        const visibleStandaloneSettled = standaloneThreads.filter((t) => {
                          if (!t.isSettled) return false;
                          if (showSettled) return true;
                          if (
                            normalizedQuery.length > 0 &&
                            t.title.toLowerCase().includes(normalizedQuery)
                          ) {
                            return true;
                          }
                          return (
                            isWorkspaceSelected && activeSubId === null && activeThreadKey === t.key
                          );
                        });
                        const hasSelectedStandalone =
                          isWorkspaceSelected &&
                          activeSubId === null &&
                          activeThreadKey !== null &&
                          standaloneThreads.some((t) => t.key === activeThreadKey);
                        const isRootDraftSelected =
                          isWorkspaceSelected && activeSubId === null && !hasSelectedStandalone;
                        const hasNestedItems =
                          subs.length > 0 ||
                          isAddingSub ||
                          standaloneActive.length > 0 ||
                          visibleStandaloneSettled.length > 0;
                        const isWorktreeCollapsed =
                          hasNestedItems &&
                          Boolean(collapsedWorktreeKeys?.[ws.key]) &&
                          normalizedQuery.length === 0 &&
                          !isAddingSub;

                        // When collapsed, summarize status across all unsettled threads in the
                        // worktree (both standalone and named workspaces) so nothing is missed.
                        const statusSource = isWorktreeCollapsed
                          ? ws.threads.filter((t) => !t.isSettled)
                          : standaloneActive;
                        let rootActiveCount = 0;
                        let rootCompletedCount = 0;
                        let rootFailedCount = 0;
                        let rootNeedsAttentionCount = 0;
                        for (const t of statusSource) {
                          if (t.isWorking) rootActiveCount += 1;
                          if (t.hasUnseenCompletion) rootCompletedCount += 1;
                          if (t.hasFailed) rootFailedCount += 1;
                          if (t.needsAttention) rootNeedsAttentionCount += 1;
                        }

                        const wsThreadKeySet = new Set(ws.threads.map((t) => t.key));
                        const visibleStandaloneKeySet = new Set([
                          ...standaloneActive.map((t) => t.key),
                          ...visibleStandaloneSettled.map((t) => t.key),
                        ]);
                        let rootRunningTerminalCount = 0;
                        for (const term of runningTerminals) {
                          if (term.environmentId !== ws.environmentId) continue;
                          const ownedBySub = workspaceOwnedTerminalIds.has(term.terminalId);
                          const matchesWs =
                            ownedBySub ||
                            wsThreadKeySet.has(term.threadKey) ||
                            (ws.kind === "worktree"
                              ? term.worktreePath === ws.worktreePath
                              : term.worktreePath === null && term.cwd === ws.projectCwd);
                          if (!matchesWs) continue;
                          if (isWorktreeCollapsed) {
                            rootRunningTerminalCount += 1;
                          } else if (!ownedBySub && !visibleStandaloneKeySet.has(term.threadKey)) {
                            rootRunningTerminalCount += 1;
                          }
                        }

                        const isFlattened = flatNoProjectWs?.key === ws.key;
                        const nestedRowPadClass = isFlattened ? "pl-5 pr-2" : "pl-8 pr-2";

                        return (
                          <div key={ws.key} className="flex flex-col">
                            {!isFlattened && (
                              <div
                                onDragOver={(e) => {
                                  if (!canDropTabOnRoot) return;
                                  e.preventDefault();
                                  e.stopPropagation();
                                  e.dataTransfer.dropEffect = "move";
                                  if (
                                    tabDropTarget?.worktreeKey !== ws.key ||
                                    tabDropTarget.subId !== null
                                  ) {
                                    setTabDropTarget({
                                      worktreeKey: ws.key,
                                      subId: null,
                                    });
                                  }
                                }}
                                onDragLeave={(e) => {
                                  if (
                                    !e.currentTarget.contains(e.relatedTarget as Node | null) &&
                                    tabDropTarget?.worktreeKey === ws.key &&
                                    tabDropTarget.subId === null
                                  ) {
                                    setTabDropTarget(null);
                                  }
                                }}
                                onDrop={(e) => {
                                  if (!canDropTabOnRoot) return;
                                  e.preventDefault();
                                  e.stopPropagation();
                                  setTabDropTarget(null);
                                  dropDraggedTabOnSubWorkspace(ws.key, null);
                                }}
                                onContextMenu={(e) => {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  setContextMenu({
                                    kind: "worktree",
                                    x: e.clientX,
                                    y: e.clientY,
                                    workspace: ws,
                                  });
                                }}
                                className={cn(
                                  "group/ws flex items-center gap-1.5 rounded-md py-1 pl-5 pr-2 text-xs transition",
                                  isRootDraftSelected
                                    ? "bg-accent font-medium text-accent-foreground"
                                    : "text-foreground/90 hover:bg-accent/50",
                                  isRootTabDropHovered
                                    ? "bg-primary/15 text-foreground ring-1 ring-primary"
                                    : canDropTabOnRoot && "ring-1 ring-primary/35",
                                )}
                              >
                                <button
                                  type="button"
                                  onClick={() => {
                                    if (hasNestedItems) {
                                      toggleWorktreeCollapsed(ws.key);
                                    } else {
                                      startNewStandaloneChat(ws);
                                    }
                                  }}
                                  className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left"
                                  title={ws.worktreePath ?? ws.projectCwd}
                                >
                                  <span className="inline-flex size-3.5 shrink-0 items-center justify-center text-muted-foreground">
                                    {hasNestedItems ? (
                                      isWorktreeCollapsed ? (
                                        <ChevronRightIcon className="size-3.5" />
                                      ) : (
                                        <>
                                          <GitBranchIcon
                                            className={cn(
                                              "size-3.5 group-hover/ws:hidden",
                                              ws.kind === "worktree"
                                                ? "text-emerald-500"
                                                : "text-muted-foreground",
                                            )}
                                          />
                                          <ChevronDownIcon className="hidden size-3.5 group-hover/ws:block" />
                                        </>
                                      )
                                    ) : (
                                      <GitBranchIcon
                                        className={cn(
                                          "size-3.5",
                                          ws.kind === "worktree"
                                            ? "text-emerald-500"
                                            : "text-muted-foreground",
                                        )}
                                      />
                                    )}
                                  </span>
                                  <span className="flex min-w-0 flex-1 flex-col">
                                    <span className="truncate font-medium">{ws.label}</span>
                                    {showBranchSubtitle && (
                                      <span className="truncate font-mono text-[10px] font-normal text-muted-foreground">
                                        {ws.branch}
                                      </span>
                                    )}
                                  </span>
                                </button>

                                {/* Status & actions */}
                                <div className="flex shrink-0 items-center gap-1">
                                  <div className="flex shrink-0 items-center gap-1 group-hover/ws:hidden">
                                    {rootRunningTerminalCount > 0 && (
                                      <span
                                        title={`${rootRunningTerminalCount} running terminal ${rootRunningTerminalCount === 1 ? "command" : "commands"}`}
                                        aria-label={`${rootRunningTerminalCount} running terminal ${rootRunningTerminalCount === 1 ? "command" : "commands"}`}
                                        className="inline-flex shrink-0 items-center gap-0.5 text-[10px] font-medium text-emerald-500/90 tabular-nums"
                                      >
                                        <TerminalSquareIcon className="size-3" />
                                        {rootRunningTerminalCount > 1 ? (
                                          <span>{rootRunningTerminalCount}</span>
                                        ) : null}
                                      </span>
                                    )}
                                    {rootActiveCount > 0 && (
                                      <span
                                        title={`${rootActiveCount} running`}
                                        aria-label={`${rootActiveCount} running`}
                                        className="size-2 animate-pulse rounded-full bg-sky-500"
                                      />
                                    )}
                                    {rootCompletedCount > 0 && (
                                      <span
                                        title={`${rootCompletedCount} finished`}
                                        aria-label={`${rootCompletedCount} finished`}
                                        className={cn(
                                          "inline-flex items-center justify-center rounded-full bg-emerald-500 text-white",
                                          rootCompletedCount > 1
                                            ? "h-3.5 min-w-3.5 px-1 text-[9px] font-semibold tabular-nums"
                                            : "size-2",
                                        )}
                                      >
                                        {rootCompletedCount > 1 ? rootCompletedCount : null}
                                      </span>
                                    )}
                                    {rootFailedCount > 0 && (
                                      <span
                                        title={`${rootFailedCount} failed`}
                                        aria-label={`${rootFailedCount} failed`}
                                        className="size-2 rounded-full bg-red-500"
                                      />
                                    )}
                                    {rootNeedsAttentionCount > 0 && (
                                      <span
                                        title={`${rootNeedsAttentionCount} waiting for input`}
                                        aria-label={`${rootNeedsAttentionCount} waiting for input`}
                                        className="text-amber-500"
                                      >
                                        <AlertCircleIcon className="size-3" />
                                      </span>
                                    )}
                                  </div>
                                  {ws.linkedIssue && (
                                    <a
                                      href={ws.linkedIssue.url}
                                      target="_blank"
                                      rel="noreferrer"
                                      onClick={(e) => e.stopPropagation()}
                                      title={`${ws.linkedIssue.displayKey}: ${ws.linkedIssue.title}`}
                                      className="rounded bg-primary/12 px-1 py-0.5 font-mono text-[10px] text-primary hover:bg-primary/20"
                                    >
                                      {ws.linkedIssue.displayKey}
                                    </a>
                                  )}
                                  {ws.pullRequestNumber !== null && (
                                    <span className="rounded bg-muted px-1 py-0.5 text-[10px] text-muted-foreground">
                                      #{ws.pullRequestNumber}
                                    </span>
                                  )}
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      startNewStandaloneChat(ws);
                                    }}
                                    title={`New chat in ${ws.label}`}
                                    aria-label={`New chat in ${ws.label}`}
                                    className="hidden cursor-pointer rounded p-0.5 text-muted-foreground hover:bg-background hover:text-foreground group-hover/ws:inline-flex"
                                  >
                                    <MessageSquarePlusIcon className="size-3" />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setAddingSubForKey(ws.key);
                                      setNewSubName("");
                                    }}
                                    title={`New workspace in ${ws.label}`}
                                    aria-label={`New workspace in ${ws.label}`}
                                    className="hidden cursor-pointer rounded p-0.5 text-muted-foreground hover:bg-background hover:text-foreground group-hover/ws:inline-flex"
                                  >
                                    <LayersIcon className="size-3" />
                                  </button>
                                  {ws.kind === "worktree" && (
                                    <button
                                      type="button"
                                      disabled={isRemoving}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        void removeWorktreeWorkspace(ws);
                                      }}
                                      title={`Remove worktree ${ws.label}`}
                                      className="hidden cursor-pointer rounded p-0.5 text-muted-foreground hover:bg-destructive/15 hover:text-destructive disabled:opacity-50 group-hover/ws:inline-flex"
                                    >
                                      {isRemoving ? (
                                        <Loader2Icon className="size-3 animate-spin" />
                                      ) : (
                                        <Trash2Icon className="size-3" />
                                      )}
                                    </button>
                                  )}
                                </div>
                              </div>
                            )}

                            {/* Named Workspaces + Standalone Classic threads nested under this worktree */}
                            {hasNestedItems && (isFlattened || !isWorktreeCollapsed) && (
                              <div className="flex flex-col gap-0.5">
                                {subs.map((sub) => {
                                  const isSubSelected =
                                    isWorkspaceSelected && activeSubId === sub.id;
                                  const isEditing =
                                    renamingSub?.worktreeKey === ws.key &&
                                    renamingSub.subId === sub.id;
                                  const canDropTabOnSub = canAcceptTabDrop(ws.key, sub.id);
                                  const isSubTabDropHovered =
                                    canDropTabOnSub &&
                                    tabDropTarget?.worktreeKey === ws.key &&
                                    tabDropTarget.subId === sub.id;
                                  const isThreadIntoSubHovered =
                                    draggedThread?.worktreeKey === ws.key &&
                                    threadIntoSubTarget?.worktreeKey === ws.key &&
                                    threadIntoSubTarget.subId === sub.id;
                                  const subReorderEdge =
                                    subDropTarget?.worktreeKey === ws.key &&
                                    subDropTarget.subId === sub.id
                                      ? subDropTarget.edge
                                      : null;
                                  const isSubDragging =
                                    draggedSub?.worktreeKey === ws.key &&
                                    draggedSub.subId === sub.id;
                                  const subThreadKeySet =
                                    subThreadKeysBySubId.get(sub.id) ?? new Set<string>();
                                  const subTerminalIdSet =
                                    subTerminalIdsBySubId.get(sub.id) ?? new Set<string>();
                                  let subRunningTerminalCount = 0;
                                  if (subTerminalIdSet.size > 0 && runningTerminals.length > 0) {
                                    for (const term of runningTerminals) {
                                      if (
                                        term.environmentId === ws.environmentId &&
                                        subTerminalIdSet.has(term.terminalId)
                                      ) {
                                        subRunningTerminalCount += 1;
                                      }
                                    }
                                  }
                                  let subActiveCount = 0;
                                  let subCompletedCount = 0;
                                  let subFailedCount = 0;
                                  let subNeedsAttentionCount = 0;
                                  if (subThreadKeySet.size > 0) {
                                    for (const t of ws.threads) {
                                      if (!subThreadKeySet.has(t.key)) continue;
                                      if (t.isWorking) subActiveCount += 1;
                                      if (t.hasUnseenCompletion) subCompletedCount += 1;
                                      if (t.hasFailed) subFailedCount += 1;
                                      if (t.needsAttention) subNeedsAttentionCount += 1;
                                    }
                                  }

                                  return (
                                    <div
                                      key={sub.id}
                                      draggable={canDragReorder && !isEditing}
                                      onDragStart={(e) => {
                                        if (!canDragReorder || isEditing) return;
                                        e.stopPropagation();
                                        e.dataTransfer.effectAllowed = "move";
                                        e.dataTransfer.setData("text/plain", sub.id);
                                        setDraggedSub({ worktreeKey: ws.key, subId: sub.id });
                                      }}
                                      onDragEnd={() => {
                                        setDraggedSub(null);
                                        setSubDropTarget(null);
                                      }}
                                      onDragOver={(e) => {
                                        if (canDropTabOnSub) {
                                          e.preventDefault();
                                          e.stopPropagation();
                                          e.dataTransfer.dropEffect = "move";
                                          if (
                                            tabDropTarget?.worktreeKey !== ws.key ||
                                            tabDropTarget.subId !== sub.id
                                          ) {
                                            setTabDropTarget({
                                              worktreeKey: ws.key,
                                              subId: sub.id,
                                            });
                                          }
                                          return;
                                        }
                                        if (draggedThread && draggedThread.worktreeKey === ws.key) {
                                          e.preventDefault();
                                          e.stopPropagation();
                                          e.dataTransfer.dropEffect = "move";
                                          setThreadDropTarget(null);
                                          if (
                                            threadIntoSubTarget?.worktreeKey !== ws.key ||
                                            threadIntoSubTarget.subId !== sub.id
                                          ) {
                                            setThreadIntoSubTarget({
                                              worktreeKey: ws.key,
                                              subId: sub.id,
                                            });
                                          }
                                          return;
                                        }
                                        if (
                                          canDragReorder &&
                                          draggedSub &&
                                          draggedSub.worktreeKey === ws.key
                                        ) {
                                          e.preventDefault();
                                          e.stopPropagation();
                                          e.dataTransfer.dropEffect = "move";
                                          const rect = e.currentTarget.getBoundingClientRect();
                                          const edge: "before" | "after" =
                                            e.clientY < rect.top + rect.height / 2
                                              ? "before"
                                              : "after";
                                          const nextOrder = reorderListKeys(
                                            subs.map((s) => s.id),
                                            draggedSub.subId,
                                            sub.id,
                                            edge,
                                          );
                                          if (!nextOrder) {
                                            if (subDropTarget !== null) setSubDropTarget(null);
                                            return;
                                          }
                                          if (
                                            subDropTarget?.worktreeKey !== ws.key ||
                                            subDropTarget.subId !== sub.id ||
                                            subDropTarget.edge !== edge
                                          ) {
                                            setSubDropTarget({
                                              worktreeKey: ws.key,
                                              subId: sub.id,
                                              edge,
                                            });
                                          }
                                        }
                                      }}
                                      onDragLeave={(e) => {
                                        if (
                                          !e.currentTarget.contains(e.relatedTarget as Node | null)
                                        ) {
                                          if (
                                            tabDropTarget?.worktreeKey === ws.key &&
                                            tabDropTarget.subId === sub.id
                                          ) {
                                            setTabDropTarget(null);
                                          }
                                          if (
                                            threadIntoSubTarget?.worktreeKey === ws.key &&
                                            threadIntoSubTarget.subId === sub.id
                                          ) {
                                            setThreadIntoSubTarget(null);
                                          }
                                          if (
                                            subDropTarget?.worktreeKey === ws.key &&
                                            subDropTarget.subId === sub.id
                                          ) {
                                            setSubDropTarget(null);
                                          }
                                        }
                                      }}
                                      onDrop={(e) => {
                                        if (canDropTabOnSub) {
                                          e.preventDefault();
                                          e.stopPropagation();
                                          setTabDropTarget(null);
                                          dropDraggedTabOnSubWorkspace(ws.key, sub.id);
                                          return;
                                        }
                                        if (draggedThread && draggedThread.worktreeKey === ws.key) {
                                          e.preventDefault();
                                          e.stopPropagation();
                                          const moved = standaloneActive.find(
                                            (t) => t.key === draggedThread.threadKey,
                                          );
                                          setDraggedThread(null);
                                          setThreadDropTarget(null);
                                          setThreadIntoSubTarget(null);
                                          if (moved) {
                                            selectDockWorkspace(ws, sub.id, {
                                              id: moved.id,
                                              title: moved.title,
                                            });
                                          }
                                          return;
                                        }
                                        if (
                                          canDragReorder &&
                                          draggedSub &&
                                          draggedSub.worktreeKey === ws.key
                                        ) {
                                          e.preventDefault();
                                          e.stopPropagation();
                                          const rect = e.currentTarget.getBoundingClientRect();
                                          const edge: "before" | "after" =
                                            e.clientY < rect.top + rect.height / 2
                                              ? "before"
                                              : "after";
                                          const nextOrder = reorderListKeys(
                                            subs.map((s) => s.id),
                                            draggedSub.subId,
                                            sub.id,
                                            edge,
                                          );
                                          if (nextOrder) {
                                            reorderSubWorkspaces(ws.key, nextOrder);
                                          }
                                          setDraggedSub(null);
                                          setSubDropTarget(null);
                                        }
                                      }}
                                      onContextMenu={(e) => {
                                        e.preventDefault();
                                        e.stopPropagation();
                                        setContextMenu({
                                          kind: "sub",
                                          x: e.clientX,
                                          y: e.clientY,
                                          workspace: ws,
                                          sub,
                                        });
                                      }}
                                      className={cn(
                                        "group/sub relative flex items-center gap-1.5 rounded-md py-1 text-xs transition",
                                        nestedRowPadClass,
                                        isSubSelected
                                          ? "bg-accent font-medium text-accent-foreground"
                                          : "text-foreground/85 hover:bg-accent/50 hover:text-foreground",
                                        isSubDragging && "opacity-45",
                                        isSubTabDropHovered || isThreadIntoSubHovered
                                          ? "bg-primary/15 text-foreground ring-1 ring-primary"
                                          : (canDropTabOnSub ||
                                              draggedThread?.worktreeKey === ws.key) &&
                                              "ring-1 ring-primary/35",
                                      )}
                                    >
                                      {subReorderEdge !== null && (
                                        <div
                                          className={cn(
                                            "pointer-events-none absolute inset-x-1 z-10 h-0.5 rounded-full bg-primary",
                                            subReorderEdge === "before"
                                              ? "-top-0.5"
                                              : "-bottom-0.5",
                                          )}
                                        />
                                      )}
                                      {isEditing ? (
                                        <input
                                          type="text"
                                          autoFocus
                                          value={renameSubDraft}
                                          onChange={(e) => setRenameSubDraft(e.target.value)}
                                          onBlur={commitRenameSubWorkspace}
                                          onKeyDown={(e) => {
                                            if (e.key === "Enter") {
                                              e.preventDefault();
                                              commitRenameSubWorkspace();
                                            } else if (e.key === "Escape") {
                                              setRenamingSub(null);
                                            }
                                          }}
                                          className="h-5 min-w-0 flex-1 rounded border border-ring bg-background px-1.5 text-[11px] text-foreground focus:outline-none"
                                        />
                                      ) : (
                                        <button
                                          type="button"
                                          onClick={() => selectDockWorkspace(ws, sub.id)}
                                          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left"
                                        >
                                          <LayersIcon className="size-3 shrink-0 text-primary/80" />
                                          <span className="truncate">{sub.name}</span>
                                        </button>
                                      )}

                                      {!isEditing && (
                                        <div className="flex shrink-0 items-center gap-1">
                                          <div className="flex shrink-0 items-center gap-1 group-hover/sub:hidden">
                                            {subRunningTerminalCount > 0 && (
                                              <span
                                                title={`${subRunningTerminalCount} running terminal ${subRunningTerminalCount === 1 ? "command" : "commands"}`}
                                                aria-label={`${subRunningTerminalCount} running terminal ${subRunningTerminalCount === 1 ? "command" : "commands"}`}
                                                className="inline-flex shrink-0 items-center gap-0.5 text-[10px] font-medium text-emerald-500/90 tabular-nums"
                                              >
                                                <TerminalSquareIcon className="size-3" />
                                                {subRunningTerminalCount > 1 ? (
                                                  <span>{subRunningTerminalCount}</span>
                                                ) : null}
                                              </span>
                                            )}
                                            {subActiveCount > 0 && (
                                              <span
                                                title={`${subActiveCount} running`}
                                                aria-label={`${subActiveCount} running`}
                                                className="size-1.5 animate-pulse rounded-full bg-sky-500"
                                              />
                                            )}
                                            {subCompletedCount > 0 && (
                                              <span
                                                title={`${subCompletedCount} finished`}
                                                aria-label={`${subCompletedCount} finished`}
                                                className="size-1.5 rounded-full bg-emerald-500"
                                              />
                                            )}
                                            {subFailedCount > 0 && (
                                              <span
                                                title={`${subFailedCount} failed`}
                                                aria-label={`${subFailedCount} failed`}
                                                className="size-1.5 rounded-full bg-red-500"
                                              />
                                            )}
                                            {subNeedsAttentionCount > 0 && (
                                              <span
                                                title={`${subNeedsAttentionCount} waiting for input`}
                                                aria-label={`${subNeedsAttentionCount} waiting for input`}
                                                className="text-amber-500"
                                              >
                                                <AlertCircleIcon className="size-2.5" />
                                              </span>
                                            )}
                                          </div>
                                          <div className="hidden shrink-0 items-center gap-0.5 group-hover/sub:flex">
                                            <button
                                              type="button"
                                              onClick={(e) => {
                                                e.stopPropagation();
                                                setRenamingSub({
                                                  worktreeKey: ws.key,
                                                  subId: sub.id,
                                                });
                                                setRenameSubDraft(sub.name);
                                              }}
                                              title={`Rename ${sub.name}`}
                                              className="cursor-pointer rounded p-0.5 text-muted-foreground hover:bg-background hover:text-foreground"
                                            >
                                              <PencilIcon className="size-2.5" />
                                            </button>
                                            <button
                                              type="button"
                                              onClick={(e) => {
                                                e.stopPropagation();
                                                const subLayoutKey = buildWorkspaceLayoutKey(
                                                  ws.key,
                                                  sub.id,
                                                );
                                                const subThreadKeys = resolveSubWorkspaceThreadKeys(
                                                  ws.key,
                                                  sub.id,
                                                  layoutThreadKeysByLayoutKey,
                                                );
                                                void settleWorkspaceThreadsByKeys(subThreadKeys);
                                                clearPendingTransferredPanels(subLayoutKey);
                                                clearLayoutThreadKeys(subLayoutKey);
                                                removeSubWorkspace(ws.key, sub.id);
                                              }}
                                              title={`Remove workspace ${sub.name}`}
                                              className="cursor-pointer rounded p-0.5 text-muted-foreground hover:bg-destructive/15 hover:text-destructive"
                                            >
                                              <Trash2Icon className="size-2.5" />
                                            </button>
                                          </div>
                                        </div>
                                      )}
                                    </div>
                                  );
                                })}

                                {isAddingSub && (
                                  <div
                                    className={cn(
                                      "flex items-center gap-1.5 py-1",
                                      nestedRowPadClass,
                                    )}
                                  >
                                    <LayersIcon className="size-3 shrink-0 text-primary" />
                                    <input
                                      type="text"
                                      autoFocus
                                      value={newSubName}
                                      onChange={(e) => setNewSubName(e.target.value)}
                                      placeholder="Workspace name..."
                                      onBlur={() => commitAddSubWorkspace(ws)}
                                      onKeyDown={(e) => {
                                        if (e.key === "Enter") {
                                          e.preventDefault();
                                          commitAddSubWorkspace(ws);
                                        } else if (e.key === "Escape") {
                                          setAddingSubForKey(null);
                                          setNewSubName("");
                                        }
                                      }}
                                      className="h-5 min-w-0 flex-1 rounded border border-ring bg-background px-1.5 text-[11px] text-foreground placeholder:text-muted-foreground/70 focus:outline-none"
                                    />
                                  </div>
                                )}

                                {/* Standalone active threads (Classic view) */}
                                {standaloneActive.map((thread) => {
                                  const isThreadSelected =
                                    isWorkspaceSelected &&
                                    activeSubId === null &&
                                    activeThreadKey === thread.key;
                                  const isThreadDragging =
                                    draggedThread?.worktreeKey === ws.key &&
                                    draggedThread.threadKey === thread.key;
                                  const threadReorderEdge =
                                    threadDropTarget?.worktreeKey === ws.key &&
                                    threadDropTarget.threadKey === thread.key
                                      ? threadDropTarget.edge
                                      : null;
                                  let threadRunningTerminalCount = 0;
                                  for (const term of runningTerminals) {
                                    if (
                                      term.threadKey === thread.key &&
                                      !workspaceOwnedTerminalIds.has(term.terminalId)
                                    ) {
                                      threadRunningTerminalCount += 1;
                                    }
                                  }
                                  return (
                                    <div
                                      key={thread.key}
                                      draggable={canDragReorder}
                                      onDragStart={(e) => {
                                        if (!canDragReorder) return;
                                        e.stopPropagation();
                                        e.dataTransfer.effectAllowed = "move";
                                        e.dataTransfer.setData("text/plain", thread.key);
                                        setDraggedThread({
                                          worktreeKey: ws.key,
                                          threadKey: thread.key,
                                        });
                                      }}
                                      onDragEnd={() => {
                                        setDraggedThread(null);
                                        setThreadDropTarget(null);
                                        setThreadIntoSubTarget(null);
                                      }}
                                      onDragOver={(e) => {
                                        if (
                                          !canDragReorder ||
                                          !draggedThread ||
                                          draggedThread.worktreeKey !== ws.key
                                        ) {
                                          return;
                                        }
                                        e.preventDefault();
                                        e.stopPropagation();
                                        e.dataTransfer.dropEffect = "move";
                                        const rect = e.currentTarget.getBoundingClientRect();
                                        const edge: "before" | "after" =
                                          e.clientY < rect.top + rect.height / 2
                                            ? "before"
                                            : "after";
                                        const nextOrder = reorderListKeys(
                                          standaloneActive.map((t) => t.key),
                                          draggedThread.threadKey,
                                          thread.key,
                                          edge,
                                        );
                                        if (!nextOrder) {
                                          if (threadDropTarget !== null) setThreadDropTarget(null);
                                          return;
                                        }
                                        if (
                                          threadDropTarget?.worktreeKey !== ws.key ||
                                          threadDropTarget.threadKey !== thread.key ||
                                          threadDropTarget.edge !== edge
                                        ) {
                                          setThreadDropTarget({
                                            worktreeKey: ws.key,
                                            threadKey: thread.key,
                                            edge,
                                          });
                                        }
                                      }}
                                      onDragLeave={(e) => {
                                        if (
                                          !e.currentTarget.contains(
                                            e.relatedTarget as Node | null,
                                          ) &&
                                          threadDropTarget?.worktreeKey === ws.key &&
                                          threadDropTarget.threadKey === thread.key
                                        ) {
                                          setThreadDropTarget(null);
                                        }
                                      }}
                                      onDrop={(e) => {
                                        if (
                                          !canDragReorder ||
                                          !draggedThread ||
                                          draggedThread.worktreeKey !== ws.key
                                        ) {
                                          return;
                                        }
                                        e.preventDefault();
                                        e.stopPropagation();
                                        const rect = e.currentTarget.getBoundingClientRect();
                                        const edge: "before" | "after" =
                                          e.clientY < rect.top + rect.height / 2
                                            ? "before"
                                            : "after";
                                        const nextOrder = reorderListKeys(
                                          standaloneActive.map((t) => t.key),
                                          draggedThread.threadKey,
                                          thread.key,
                                          edge,
                                        );
                                        if (nextOrder) {
                                          reorderStandaloneThreads(ws.key, nextOrder);
                                        }
                                        setDraggedThread(null);
                                        setThreadDropTarget(null);
                                      }}
                                      onContextMenu={(e) => {
                                        e.preventDefault();
                                        e.stopPropagation();
                                        setContextMenu({
                                          kind: "thread",
                                          x: e.clientX,
                                          y: e.clientY,
                                          workspace: ws,
                                          thread,
                                          subs,
                                        });
                                      }}
                                      className={cn(
                                        "group/thread relative flex items-center gap-1.5 rounded-md py-1 text-xs transition",
                                        nestedRowPadClass,
                                        isThreadSelected
                                          ? "bg-accent font-medium text-accent-foreground"
                                          : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                                        isThreadDragging && "opacity-45",
                                      )}
                                    >
                                      {threadReorderEdge !== null && (
                                        <div
                                          className={cn(
                                            "pointer-events-none absolute inset-x-1 z-10 h-0.5 rounded-full bg-primary",
                                            threadReorderEdge === "before"
                                              ? "-top-0.5"
                                              : "-bottom-0.5",
                                          )}
                                        />
                                      )}
                                      <button
                                        type="button"
                                        onClick={() => selectStandaloneThread(ws, thread)}
                                        title={thread.title}
                                        className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left"
                                      >
                                        {thread.status ? (
                                          <span className="inline-flex size-3 shrink-0 items-center justify-center">
                                            <span
                                              title={thread.status.label}
                                              className={cn(
                                                "size-1.5 rounded-full",
                                                thread.status.dotClass,
                                                thread.status.pulse && "animate-pulse",
                                              )}
                                            />
                                          </span>
                                        ) : (
                                          <MessageSquareIcon className="size-3 shrink-0 opacity-60" />
                                        )}
                                        <span className="truncate">{thread.title}</span>
                                      </button>
                                      {threadRunningTerminalCount > 0 && (
                                        <span
                                          title={`${threadRunningTerminalCount} running terminal ${threadRunningTerminalCount === 1 ? "command" : "commands"}`}
                                          aria-label={`${threadRunningTerminalCount} running terminal ${threadRunningTerminalCount === 1 ? "command" : "commands"}`}
                                          className="inline-flex shrink-0 items-center gap-0.5 text-[10px] font-medium text-emerald-500/90 tabular-nums group-hover/thread:hidden"
                                        >
                                          <TerminalSquareIcon className="size-3" />
                                          {threadRunningTerminalCount > 1 ? (
                                            <span>{threadRunningTerminalCount}</span>
                                          ) : null}
                                        </span>
                                      )}
                                      <div className="hidden shrink-0 items-center gap-0.5 group-hover/thread:flex">
                                        <button
                                          type="button"
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            promoteThreadToWorkspace(ws, thread);
                                          }}
                                          title="Open in new workspace"
                                          aria-label={`Open ${thread.title} in new workspace`}
                                          className="cursor-pointer rounded p-0.5 text-muted-foreground hover:bg-background hover:text-foreground"
                                        >
                                          <LayersIcon className="size-2.5" />
                                        </button>
                                        <button
                                          type="button"
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            void settleWorkspaceThread(thread.ref);
                                          }}
                                          title="Settle chat"
                                          aria-label={`Settle ${thread.title}`}
                                          className="cursor-pointer rounded p-0.5 text-muted-foreground hover:bg-background hover:text-foreground"
                                        >
                                          <CheckIcon className="size-2.5" />
                                        </button>
                                      </div>
                                    </div>
                                  );
                                })}

                                {/* Settled standalone threads (shown when History toggle is active, matching search, or currently open) */}
                                {visibleStandaloneSettled.map((thread) => {
                                  const isThreadSelected =
                                    isWorkspaceSelected &&
                                    activeSubId === null &&
                                    activeThreadKey === thread.key;
                                  let threadRunningTerminalCount = 0;
                                  for (const term of runningTerminals) {
                                    if (
                                      term.threadKey === thread.key &&
                                      !workspaceOwnedTerminalIds.has(term.terminalId)
                                    ) {
                                      threadRunningTerminalCount += 1;
                                    }
                                  }
                                  return (
                                    <div
                                      key={thread.key}
                                      onContextMenu={(e) => {
                                        e.preventDefault();
                                        e.stopPropagation();
                                        setContextMenu({
                                          kind: "thread",
                                          x: e.clientX,
                                          y: e.clientY,
                                          workspace: ws,
                                          thread,
                                          subs,
                                        });
                                      }}
                                      className={cn(
                                        "group/thread flex items-center gap-1.5 rounded-md py-1 text-xs transition",
                                        nestedRowPadClass,
                                        isThreadSelected
                                          ? "bg-accent font-medium text-accent-foreground"
                                          : "text-muted-foreground/65 hover:bg-accent/50 hover:text-foreground",
                                      )}
                                    >
                                      <button
                                        type="button"
                                        onClick={() => selectStandaloneThread(ws, thread)}
                                        title={`${thread.title} (settled)`}
                                        className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left"
                                      >
                                        <HistoryIcon className="size-3 shrink-0 opacity-50" />
                                        <span className="truncate">{thread.title}</span>
                                      </button>
                                      {threadRunningTerminalCount > 0 && (
                                        <span
                                          title={`${threadRunningTerminalCount} running terminal ${threadRunningTerminalCount === 1 ? "command" : "commands"}`}
                                          aria-label={`${threadRunningTerminalCount} running terminal ${threadRunningTerminalCount === 1 ? "command" : "commands"}`}
                                          className="inline-flex shrink-0 items-center gap-0.5 text-[10px] font-medium text-emerald-500/90 tabular-nums group-hover/thread:hidden"
                                        >
                                          <TerminalSquareIcon className="size-3" />
                                          {threadRunningTerminalCount > 1 ? (
                                            <span>{threadRunningTerminalCount}</span>
                                          ) : null}
                                        </span>
                                      )}
                                      <div className="hidden shrink-0 items-center gap-0.5 group-hover/thread:flex">
                                        <button
                                          type="button"
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            promoteThreadToWorkspace(ws, thread);
                                          }}
                                          title="Open in new workspace"
                                          aria-label={`Open ${thread.title} in new workspace`}
                                          className="cursor-pointer rounded p-0.5 text-muted-foreground hover:bg-background hover:text-foreground"
                                        >
                                          <LayersIcon className="size-2.5" />
                                        </button>
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Native Classic UI sidebar footer */}
      <ClassicSidebarFooter isElectron={isElectron} />

      {/* Sidebar item right-click context menu */}
      <T3Menu
        open={contextMenu !== null}
        onOpenChange={(open) => {
          if (!open) setContextMenu(null);
        }}
      >
        <T3MenuPopup
          anchor={
            contextMenu
              ? {
                  getBoundingClientRect: () => new DOMRect(contextMenu.x, contextMenu.y, 0, 0),
                }
              : undefined
          }
          align="start"
          side="bottom"
        >
          {contextMenu?.kind === "worktree" && (
            <>
              <T3MenuItem
                onClick={() => {
                  const ws = contextMenu.workspace;
                  setContextMenu(null);
                  startNewStandaloneChat(ws);
                }}
              >
                <MessageSquarePlusIcon />
                New chat
              </T3MenuItem>
              <T3MenuItem
                onClick={() => {
                  const ws = contextMenu.workspace;
                  setContextMenu(null);
                  setAddingSubForKey(ws.key);
                  setNewSubName("");
                }}
              >
                <LayersIcon />
                New workspace
              </T3MenuItem>
              {contextMenu.workspace.kind === "worktree" && (
                <>
                  <T3MenuSeparator />
                  <T3MenuItem
                    variant="destructive"
                    onClick={() => {
                      const ws = contextMenu.workspace;
                      setContextMenu(null);
                      void removeWorktreeWorkspace(ws);
                    }}
                  >
                    <Trash2Icon />
                    Remove worktree
                  </T3MenuItem>
                </>
              )}
            </>
          )}
          {contextMenu?.kind === "sub" && (
            <>
              <T3MenuItem
                onClick={() => {
                  const { workspace, sub } = contextMenu;
                  setContextMenu(null);
                  setRenamingSub({ worktreeKey: workspace.key, subId: sub.id });
                  setRenameSubDraft(sub.name);
                }}
              >
                <PencilIcon />
                Rename
              </T3MenuItem>
              <T3MenuSeparator />
              <T3MenuItem
                variant="destructive"
                onClick={() => {
                  const { workspace, sub } = contextMenu;
                  setContextMenu(null);
                  const subLayoutKey = buildWorkspaceLayoutKey(workspace.key, sub.id);
                  const subThreadKeys = resolveSubWorkspaceThreadKeys(
                    workspace.key,
                    sub.id,
                    layoutThreadKeysByLayoutKey,
                  );
                  void settleWorkspaceThreadsByKeys(subThreadKeys);
                  clearPendingTransferredPanels(subLayoutKey);
                  clearLayoutThreadKeys(subLayoutKey);
                  removeSubWorkspace(workspace.key, sub.id);
                }}
              >
                <Trash2Icon />
                Remove workspace
              </T3MenuItem>
            </>
          )}
          {contextMenu?.kind === "thread" && (
            <>
              <T3MenuItem
                onClick={() => {
                  const { workspace, thread } = contextMenu;
                  setContextMenu(null);
                  promoteThreadToWorkspace(workspace, thread);
                }}
              >
                <LayersIcon />
                Open in new workspace
              </T3MenuItem>
              {contextMenu.subs.map((sub) => (
                <T3MenuItem
                  key={sub.id}
                  onClick={() => {
                    const { workspace, thread } = contextMenu;
                    setContextMenu(null);
                    selectDockWorkspace(workspace, sub.id, {
                      id: thread.id,
                      title: thread.title,
                    });
                  }}
                >
                  <LayersIcon />
                  Move to {sub.name}
                </T3MenuItem>
              ))}
              {!contextMenu.thread.isSettled && (
                <>
                  <T3MenuSeparator />
                  <T3MenuItem
                    onClick={() => {
                      const { thread } = contextMenu;
                      setContextMenu(null);
                      void settleWorkspaceThread(thread.ref);
                    }}
                  >
                    <CheckIcon />
                    Settle chat
                  </T3MenuItem>
                </>
              )}
            </>
          )}
        </T3MenuPopup>
      </T3Menu>

      {/* Create Worktree Workspace modal */}
      <CreateWorktreeDialog
        project={createDialogProject}
        isCreating={createDialogProject !== null && creatingProjectKey === createDialogProject.key}
        onClose={() => setCreateDialogProject(null)}
        onSubmit={async (payload) => {
          if (!createDialogProject) return false;
          return createWorktreeWorkspace(createDialogProject.ref, payload);
        }}
        onAddExisting={async (payload) => {
          if (!createDialogProject) return false;
          return addExistingWorktreeWorkspace(createDialogProject.ref, payload);
        }}
      />
    </div>
  );
}
