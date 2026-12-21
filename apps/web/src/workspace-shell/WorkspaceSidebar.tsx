import { useMemo, useState } from "react";
import {
  AlertCircleIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  FolderGit2Icon,
  FolderPlusIcon,
  GitBranchIcon,
  GitBranchPlusIcon,
  LayersIcon,
  Loader2Icon,
  PencilIcon,
  PlusIcon,
  SearchIcon,
  Trash2Icon,
} from "lucide-react";

import { cn } from "../lib/utils";
import { CreateWorktreeDialog } from "./CreateWorktreeDialog";
import {
  ClassicSidebarFooter,
  isElectron,
  openAddProjectDialog,
  useActiveWorkspaceSelection,
  useWorkspaceActions,
  useWorkspaceGroups,
  type ProjectWorkspaceGroup,
  type WorktreeWorkspace,
} from "./t3Adapter";
import { setShellUiMode } from "./uiModeStore";
import {
  buildWorkspaceLayoutKey,
  clearPendingTransferredPanels,
  dropDraggedTabOnSubWorkspace,
  useWorkspaceDockTransferStore,
} from "./workspaceDockTransfer";
import { useWorkspaceRegistryStore } from "./workspaceRegistryStore";

export function WorkspaceSidebar() {
  const groups = useWorkspaceGroups();
  const { activeWorkspace } = useActiveWorkspaceSelection(groups);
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
  const collapsedProjectKeys = useWorkspaceRegistryStore(
    (s) => s.collapsedProjectKeys,
  );
  const toggleProjectCollapsed = useWorkspaceRegistryStore(
    (s) => s.toggleProjectCollapsed,
  );

  const subWorkspacesByWorktreeKey = useWorkspaceRegistryStore(
    (s) => s.subWorkspacesByWorktreeKey,
  );
  const activeSubWorkspaceByWorktreeKey = useWorkspaceRegistryStore(
    (s) => s.activeSubWorkspaceByWorktreeKey,
  );
  const addSubWorkspace = useWorkspaceRegistryStore((s) => s.addSubWorkspace);
  const renameSubWorkspace = useWorkspaceRegistryStore(
    (s) => s.renameSubWorkspace,
  );
  const removeSubWorkspace = useWorkspaceRegistryStore(
    (s) => s.removeSubWorkspace,
  );
  const setActiveSubWorkspace = useWorkspaceRegistryStore(
    (s) => s.setActiveSubWorkspace,
  );
  const draggingDockTab = useWorkspaceDockTransferStore((s) => s.draggingTab);

  const [query, setQuery] = useState("");
  const [createDialogProject, setCreateDialogProject] =
    useState<ProjectWorkspaceGroup | null>(null);
  const [addingSubForKey, setAddingSubForKey] = useState<string | null>(null);
  const [newSubName, setNewSubName] = useState("");
  const [renamingSub, setRenamingSub] = useState<{
    worktreeKey: string;
    subId: string;
  } | null>(null);
  const [renameSubDraft, setRenameSubDraft] = useState("");
  const [draggedProjectKey, setDraggedProjectKey] = useState<string | null>(
    null,
  );
  const [projectDropTarget, setProjectDropTarget] = useState<{
    key: string;
    edge: "before" | "after";
  } | null>(null);
  const [tabDropTarget, setTabDropTarget] = useState<{
    worktreeKey: string;
    subId: string | null;
  } | null>(null);

  const normalizedQuery = query.trim().toLowerCase();

  const filteredGroups = useMemo<ReadonlyArray<ProjectWorkspaceGroup>>(() => {
    if (!normalizedQuery) return groups;
    const result: ProjectWorkspaceGroup[] = [];
    for (const group of groups) {
      const projectMatches = group.projectName
        .toLowerCase()
        .includes(normalizedQuery);
      const matchingWorkspaces = projectMatches
        ? group.workspaces
        : group.workspaces.filter((ws) => {
            const subs = subWorkspacesByWorktreeKey?.[ws.key] ?? [];
            return (
              ws.label.toLowerCase().includes(normalizedQuery) ||
              (ws.branch?.toLowerCase().includes(normalizedQuery) ?? false) ||
              (ws.linkedIssue?.displayKey
                .toLowerCase()
                .includes(normalizedQuery) ??
                false) ||
              (ws.linkedIssue?.title.toLowerCase().includes(normalizedQuery) ??
                false) ||
              subs.some((s) => s.name.toLowerCase().includes(normalizedQuery))
            );
          });
      if (matchingWorkspaces.length > 0) {
        result.push({ ...group, workspaces: matchingWorkspaces });
      }
    }
    return result;
  }, [groups, normalizedQuery, subWorkspacesByWorktreeKey]);

  const selectWorkspace = (ws: WorktreeWorkspace, subId: string | null = null) => {
    setActiveSubWorkspace(ws.key, subId);
    const firstThread = ws.threads[0];
    if (firstThread) {
      openThread(firstThread.ref);
    } else {
      createThreadInWorkspace(ws);
    }
  };

  const commitAddSubWorkspace = (ws: WorktreeWorkspace) => {
    const trimmed = newSubName.trim();
    setAddingSubForKey(null);
    setNewSubName("");
    if (!trimmed) return;
    const subId = addSubWorkspace(ws.key, trimmed);
    selectWorkspace(ws, subId);
  };

  const commitRenameSubWorkspace = () => {
    if (renamingSub && renameSubDraft.trim()) {
      renameSubWorkspace(
        renamingSub.worktreeKey,
        renamingSub.subId,
        renameSubDraft.trim(),
      );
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
      (edge === "after" && toIdx === fromIdx - 1) ||
      (edge === "before" && toIdx === fromIdx + 1)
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

  const canAcceptTabDrop = (worktreeKey: string, subId: string | null): boolean =>
    draggingDockTab !== null &&
    draggingDockTab.worktreeKey === worktreeKey &&
    draggingDockTab.sourceSubId !== subId;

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

      {/* Filter input + Add project */}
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
          onClick={openAddProjectDialog}
          title="Add project"
          className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-md border border-border/60 bg-background/50 px-2 text-xs font-medium text-muted-foreground transition hover:bg-accent hover:text-foreground"
        >
          <FolderPlusIcon className="size-3.5" />
          <span>Add</span>
        </button>
      </div>

      {/* Repo -> Worktree Workspaces (+ optional sub-workspaces per worktree) */}
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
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
              }
            }}
          >
            {filteredGroups.map((group) => {
              const isCollapsed = Boolean(collapsedProjectKeys?.[group.key]);
              const isCreating = creatingProjectKey === group.key;
              const canDragReorder = normalizedQuery.length === 0;
              const dropEdge =
                projectDropTarget?.key === group.key
                  ? projectDropTarget.edge
                  : null;
              return (
                <div
                  key={group.key}
                  onDragOver={(e) => {
                    if (!canDragReorder || !draggedProjectKey) return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect = "move";
                    const rect = e.currentTarget.getBoundingClientRect();
                    const edge: "before" | "after" =
                      e.clientY < rect.top + rect.height / 2
                        ? "before"
                        : "after";
                    if (isProjectDropNoOp(draggedProjectKey, group.key, edge)) {
                      if (projectDropTarget !== null) {
                        setProjectDropTarget(null);
                      }
                      return;
                    }
                    if (
                      projectDropTarget?.key !== group.key ||
                      projectDropTarget.edge !== edge
                    ) {
                      setProjectDropTarget({ key: group.key, edge });
                    }
                  }}
                  onDrop={(e) => {
                    if (!canDragReorder || !draggedProjectKey) return;
                    e.preventDefault();
                    const rect = e.currentTarget.getBoundingClientRect();
                    const edge: "before" | "after" =
                      e.clientY < rect.top + rect.height / 2
                        ? "before"
                        : "after";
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
                    className={cn(
                      "group flex items-center justify-between gap-1 rounded-md px-1.5 py-1 hover:bg-accent/50",
                      canDragReorder && "cursor-grab active:cursor-grabbing",
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => toggleProjectCollapsed(group.key)}
                      className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left"
                    >
                      {isCollapsed ? (
                        <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
                      ) : (
                        <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
                      )}
                      <FolderGit2Icon className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="truncate text-xs font-semibold text-foreground/90">
                        {group.projectName}
                      </span>
                    </button>
                    <button
                      type="button"
                      disabled={isCreating}
                      onClick={() => setCreateDialogProject(group)}
                      title={`New Git worktree workspace in ${group.projectName}`}
                      aria-label={`New Git worktree workspace in ${group.projectName}`}
                      className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground opacity-80 transition hover:bg-accent hover:text-foreground disabled:opacity-50 group-hover:opacity-100"
                    >
                      {isCreating ? (
                        <Loader2Icon className="size-3.5 animate-spin" />
                      ) : (
                        <GitBranchPlusIcon className="size-3.5" />
                      )}
                    </button>
                  </div>

                  {/* Worktree workspace rows */}
                  {!isCollapsed && (
                    <div className="ml-2 flex flex-col gap-0.5 border-l border-border/50 pl-2">
                      {group.workspaces.map((ws) => {
                        const isWorkspaceSelected =
                          activeWorkspace?.key === ws.key;
                        const activeSubId =
                          activeSubWorkspaceByWorktreeKey?.[ws.key] ?? null;
                        const isRootSelected =
                          isWorkspaceSelected && activeSubId === null;
                        const isRemoving = removingWorkspaceKey === ws.key;
                        const showBranchSubtitle =
                          Boolean(ws.branch) && ws.branch !== ws.label;
                        const subs = subWorkspacesByWorktreeKey?.[ws.key] ?? [];
                        const isAddingSub = addingSubForKey === ws.key;
                        const canDropTabOnRoot = canAcceptTabDrop(ws.key, null);
                        const isRootTabDropHovered =
                          canDropTabOnRoot &&
                          tabDropTarget?.worktreeKey === ws.key &&
                          tabDropTarget.subId === null;

                        return (
                          <div key={ws.key} className="flex flex-col">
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
                                  !e.currentTarget.contains(
                                    e.relatedTarget as Node | null,
                                  ) &&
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
                              className={cn(
                                "group/ws flex items-center gap-1.5 rounded-md px-2 py-1.5 text-xs transition",
                                isRootSelected
                                  ? "bg-accent font-medium text-accent-foreground"
                                  : "text-foreground/80 hover:bg-accent/50",
                                isRootTabDropHovered
                                  ? "bg-primary/15 text-foreground ring-1 ring-primary"
                                  : canDropTabOnRoot &&
                                    "ring-1 ring-primary/35",
                              )}
                            >
                              <button
                                type="button"
                                onClick={() => selectWorkspace(ws, null)}
                                className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
                                title={ws.worktreePath ?? ws.projectCwd}
                              >
                                <GitBranchIcon
                                  className={cn(
                                    "size-3.5 shrink-0",
                                    ws.kind === "worktree"
                                      ? "text-emerald-500"
                                      : "text-muted-foreground",
                                  )}
                                />
                                <span className="flex min-w-0 flex-1 flex-col">
                                  <span className="truncate">{ws.label}</span>
                                  {showBranchSubtitle && (
                                    <span className="truncate font-mono text-[10px] font-normal text-muted-foreground">
                                      {ws.branch}
                                    </span>
                                  )}
                                </span>
                              </button>

                              {/* Status & actions */}
                              <div className="flex shrink-0 items-center gap-1">
                                {ws.activeCount > 0 && (
                                  <span
                                    title={`${ws.activeCount} running`}
                                    className="size-2 animate-pulse rounded-full bg-emerald-500"
                                  />
                                )}
                                {ws.needsAttentionCount > 0 && (
                                  <span
                                    title={`${ws.needsAttentionCount} waiting for input`}
                                    className="text-amber-500"
                                  >
                                    <AlertCircleIcon className="size-3" />
                                  </span>
                                )}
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
                                    setAddingSubForKey(ws.key);
                                    setNewSubName("");
                                  }}
                                  title={`New sub-workspace in ${ws.label}`}
                                  aria-label={`New sub-workspace in ${ws.label}`}
                                  className="hidden cursor-pointer rounded p-0.5 text-muted-foreground hover:bg-background hover:text-foreground group-hover/ws:inline-flex"
                                >
                                  <PlusIcon className="size-3" />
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

                            {/* Sub-workspaces nested under this worktree */}
                            {(subs.length > 0 || isAddingSub) && (
                              <div className="ml-4 mt-0.5 flex flex-col gap-0.5 border-l border-border/40 pl-2">
                                {subs.map((sub) => {
                                  const isSubSelected =
                                    isWorkspaceSelected &&
                                    activeSubId === sub.id;
                                  const isEditing =
                                    renamingSub?.worktreeKey === ws.key &&
                                    renamingSub.subId === sub.id;
                                  const canDropTabOnSub = canAcceptTabDrop(
                                    ws.key,
                                    sub.id,
                                  );
                                  const isSubTabDropHovered =
                                    canDropTabOnSub &&
                                    tabDropTarget?.worktreeKey === ws.key &&
                                    tabDropTarget.subId === sub.id;

                                  return (
                                    <div
                                      key={sub.id}
                                      onDragOver={(e) => {
                                        if (!canDropTabOnSub) return;
                                        e.preventDefault();
                                        e.stopPropagation();
                                        e.dataTransfer.dropEffect = "move";
                                        if (
                                          tabDropTarget?.worktreeKey !==
                                            ws.key ||
                                          tabDropTarget.subId !== sub.id
                                        ) {
                                          setTabDropTarget({
                                            worktreeKey: ws.key,
                                            subId: sub.id,
                                          });
                                        }
                                      }}
                                      onDragLeave={(e) => {
                                        if (
                                          !e.currentTarget.contains(
                                            e.relatedTarget as Node | null,
                                          ) &&
                                          tabDropTarget?.worktreeKey ===
                                            ws.key &&
                                          tabDropTarget.subId === sub.id
                                        ) {
                                          setTabDropTarget(null);
                                        }
                                      }}
                                      onDrop={(e) => {
                                        if (!canDropTabOnSub) return;
                                        e.preventDefault();
                                        e.stopPropagation();
                                        setTabDropTarget(null);
                                        dropDraggedTabOnSubWorkspace(
                                          ws.key,
                                          sub.id,
                                        );
                                      }}
                                      className={cn(
                                        "group/sub flex items-center gap-1.5 rounded px-1.5 py-1 text-[11px] transition",
                                        isSubSelected
                                          ? "bg-accent font-medium text-accent-foreground"
                                          : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                                        isSubTabDropHovered
                                          ? "bg-primary/15 text-foreground ring-1 ring-primary"
                                          : canDropTabOnSub &&
                                            "ring-1 ring-primary/35",
                                      )}
                                    >
                                      {isEditing ? (
                                        <input
                                          type="text"
                                          autoFocus
                                          value={renameSubDraft}
                                          onChange={(e) =>
                                            setRenameSubDraft(e.target.value)
                                          }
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
                                          onClick={() =>
                                            selectWorkspace(ws, sub.id)
                                          }
                                          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left"
                                        >
                                          <LayersIcon className="size-3 shrink-0 opacity-70" />
                                          <span className="truncate">
                                            {sub.name}
                                          </span>
                                        </button>
                                      )}

                                      {!isEditing && (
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
                                              clearPendingTransferredPanels(
                                                buildWorkspaceLayoutKey(
                                                  ws.key,
                                                  sub.id,
                                                ),
                                              );
                                              removeSubWorkspace(
                                                ws.key,
                                                sub.id,
                                              );
                                            }}
                                            title={`Remove sub-workspace ${sub.name}`}
                                            className="cursor-pointer rounded p-0.5 text-muted-foreground hover:bg-destructive/15 hover:text-destructive"
                                          >
                                            <Trash2Icon className="size-2.5" />
                                          </button>
                                        </div>
                                      )}
                                    </div>
                                  );
                                })}

                                {isAddingSub && (
                                  <div className="flex items-center gap-1.5 px-1.5 py-1">
                                    <LayersIcon className="size-3 shrink-0 text-primary" />
                                    <input
                                      type="text"
                                      autoFocus
                                      value={newSubName}
                                      onChange={(e) =>
                                        setNewSubName(e.target.value)
                                      }
                                      placeholder="Sub-workspace name..."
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

      {/* Create Worktree Workspace modal */}
      <CreateWorktreeDialog
        project={createDialogProject}
        isCreating={
          createDialogProject !== null &&
          creatingProjectKey === createDialogProject.key
        }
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
