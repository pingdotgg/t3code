/* oxlint-disable no-restricted-imports, shadcn/no-arbitrary-values, shadcn/no-raw-colors, t3code/no-native-title-tooltip, t3code/no-sparkles-icon, t3code/no-unreasoned-state-sync, t3code/no-untranslated-copy, unicorn/no-useless-fallback-in-spread -- fork-only workspace-shell stays isolated from upstream i18n and UI rules */
import { useEffect, useState, useTransition } from "react";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import {
  CheckIcon,
  Code2Icon,
  CpuIcon,
  FileDiffIcon,
  FilesIcon,
  GaugeIcon,
  GitBranchIcon,
  GitCommitHorizontalIcon,
  GitPullRequestIcon,
  Globe2Icon,
  Loader2Icon,
  MessagesSquareIcon,
  PencilIcon,
  PinIcon,
  PlayIcon,
  PlusIcon,
  ServerIcon,
  SlidersHorizontalIcon,
  SparklesIcon,
  TerminalSquareIcon,
  UploadIcon,
} from "lucide-react";

import { cn } from "../lib/utils";
import {
  DEFAULT_TERMINAL_ID,
  deriveLocalBranchNameFromRemoteRef,
  editorRequestForScript,
  EMPTY_PROJECT_SCRIPT_INPUT,
  runTerminalCommandInTab,
  sanitizeNewRefName,
  scopeThreadRef,
  shouldIncludeBranchPickerItem,
  T3BranchPicker,
  T3BranchPickerRefItem,
  T3ComboboxItem,
  T3ComboboxTrigger,
  T3ContextWindow,
  T3MachineLoad,
  T3ProjectScriptEditorDialog,
  T3ScriptIcon,
  T3UsageLimits,
  trimAsciiWhitespace,
  useOpenWorkspaceInEditor,
  usePaginatedBranches,
  useRightPanelStore,
  useThreadContextWindow,
  useWorkspaceActions,
  useWorkspaceEnvironmentInfo,
  useWorkspaceGitActions,
  useWorkspaceScripts,
  useWorkspaceVcsStatus,
  type ProjectScriptEditorRequest,
  type ProjectScriptSubmit,
  type ScopedThreadRef,
  type WorkspaceScriptEntry,
  type WorktreeWorkspace,
} from "./t3Adapter";
import { useWorkspaceDockController } from "./WorkspaceDockLayout";
import { useWorkspaceActiveAgentStore } from "./workspaceActiveAgent";

export const CLOSE_WORKSPACE_POPOVERS_EVENT = "t3-ws-close-popovers";

export function dispatchCloseWorkspacePopovers(source?: string): void {
  window.dispatchEvent(new CustomEvent(CLOSE_WORKSPACE_POPOVERS_EVENT, { detail: { source } }));
}

type StatusPopover = "git" | "scripts" | "context" | "usage" | "load" | "customize" | null;

type StatusBarItemKey =
  | "environment"
  | "git"
  | "changes"
  | "scripts"
  | "pr"
  | "context"
  | "editor"
  | "limits"
  | "load"
  | "launchers";

const STATUS_BAR_ITEMS: ReadonlyArray<{
  readonly key: StatusBarItemKey;
  readonly label: string;
}> = [
  { key: "environment", label: "Environment" },
  { key: "git", label: "Branch & Git" },
  { key: "changes", label: "Changes" },
  { key: "scripts", label: "Actions / Scripts" },
  { key: "pr", label: "Pull Request" },
  { key: "context", label: "Context Window" },
  { key: "editor", label: "Open in Editor" },
  { key: "limits", label: "Usage Limits" },
  { key: "load", label: "Machine Load" },
  { key: "launchers", label: "Quick Tab Icons" },
];

interface StatusBarPrefsState {
  readonly visible: Record<StatusBarItemKey, boolean>;
  readonly pinnedActionsByProject: Record<string, ReadonlyArray<string>>;
  toggleItem: (key: StatusBarItemKey) => void;
  togglePinnedAction: (projectKey: string, actionKey: string) => void;
}

const EMPTY_PINNED_ACTIONS: ReadonlyArray<string> = [];

function getActionPinKey(entry: WorkspaceScriptEntry): string {
  return entry.fromFile ? `file:${entry.name.trim().toLowerCase()}` : entry.id;
}

const useStatusBarPrefsStore = create<StatusBarPrefsState>()(
  persist(
    (set) => ({
      visible: {
        environment: true,
        git: true,
        changes: true,
        scripts: true,
        pr: true,
        context: true,
        editor: true,
        limits: true,
        load: true,
        launchers: true,
      },
      pinnedActionsByProject: {},
      toggleItem: (key) =>
        set((state) => ({
          visible: {
            ...state.visible,
            [key]: !(state.visible[key] ?? true),
          },
        })),
      togglePinnedAction: (projectKey, actionKey) =>
        set((state) => {
          const current = state.pinnedActionsByProject?.[projectKey] ?? [];
          const exists = current.includes(actionKey);
          const next = exists ? current.filter((k) => k !== actionKey) : [...current, actionKey];
          return {
            pinnedActionsByProject: {
              ...(state.pinnedActionsByProject ?? {}),
              [projectKey]: next,
            },
          };
        }),
    }),
    {
      name: "t3code:workspace-shell:status-bar-prefs:v1",
    },
  ),
);

function WorkspaceBranchSelector({
  workspace,
  branchLabel,
  onBranchPickerOpen,
}: {
  workspace: WorktreeWorkspace;
  branchLabel: string;
  onBranchPickerOpen: () => void;
}) {
  const cwd = workspace.worktreePath ?? workspace.projectCwd;
  const { refreshBranches, switchBranch, createBranch } = useWorkspaceGitActions(workspace);

  const [open, setOpen] = useState(false);
  const [branchQuery, setBranchQuery] = useState("");
  const [isPending, startTransition] = useTransition();

  const trimmedQuery = trimAsciiWhitespace(branchQuery);
  const sanitizedQuery = sanitizeNewRefName(trimmedQuery);
  const branchRefState = usePaginatedBranches({
    environmentId: workspace.environmentId,
    cwd: open ? cwd : null,
    query: sanitizedQuery,
  });

  const refs = branchRefState.refs;
  const branchByName = new Map(refs.map((r) => [r.name, r] as const));
  const normalizedQuery = trimmedQuery.toLowerCase();
  const hasExactMatch = branchByName.has(sanitizedQuery);
  const createBranchItemValue =
    trimmedQuery.length > 0 && !hasExactMatch ? `__create_new_branch__:${trimmedQuery}` : null;

  const items = [
    ...refs.map((r) => r.name),
    ...(createBranchItemValue ? [createBranchItemValue] : []),
  ];
  const filteredItems =
    normalizedQuery.length === 0
      ? items
      : items.filter((itemValue) =>
          shouldIncludeBranchPickerItem({
            itemValue,
            normalizedQuery,
            createBranchItemValue,
            checkoutPullRequestItemValue: null,
          }),
        );

  const hasNextPage =
    branchRefState.data?.nextCursor !== null && branchRefState.data?.nextCursor !== undefined;
  const totalCount = branchRefState.data?.totalCount ?? 0;
  const statusText = hasNextPage ? `Showing ${refs.length} of ${totalCount} refs` : null;

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (nextOpen) {
      onBranchPickerOpen();
      void refreshBranches();
    } else {
      setBranchQuery("");
    }
  };

  const handleSelectItem = (itemValue: string) => {
    if (itemValue === createBranchItemValue) {
      const name = sanitizeNewRefName(trimmedQuery);
      if (!name || isPending) return;
      handleOpenChange(false);
      startTransition(async () => {
        await createBranch(name);
        branchRefState.refresh();
      });
      return;
    }

    const ref = branchByName.get(itemValue);
    if (!ref || isPending) return;
    handleOpenChange(false);
    if (ref.current) return;

    startTransition(async () => {
      const target = ref.isRemote ? ref.name : ref.name;
      await switchBranch(target);
      branchRefState.refresh();
    });
  };

  const renderItem = (itemValue: string, index: number) => {
    if (createBranchItemValue && itemValue === createBranchItemValue) {
      return (
        <T3ComboboxItem
          hideIndicator
          key={itemValue}
          index={index}
          value={itemValue}
          onClick={() => handleSelectItem(itemValue)}
        >
          <span className="truncate">Create new ref &quot;{sanitizedQuery}&quot;</span>
        </T3ComboboxItem>
      );
    }

    const ref = branchByName.get(itemValue);
    if (!ref) return null;

    const displayHint = ref.isRemote
      ? deriveLocalBranchNameFromRemoteRef(ref.name, ref.remoteName)
      : ref.name;

    return (
      <T3BranchPickerRefItem
        branch={ref}
        projectCwd={workspace.projectCwd}
        index={index}
        value={itemValue}
        disabled={isPending}
        onClick={() => handleSelectItem(itemValue)}
        onContextMenu={(e) => {
          e.preventDefault();
          void navigator.clipboard?.writeText(displayHint);
        }}
      />
    );
  };

  return (
    <T3BranchPicker
      items={items}
      filteredItems={filteredItems}
      open={open}
      onOpenChange={handleOpenChange}
      onSelectItem={handleSelectItem}
      value={branchLabel}
      query={branchQuery}
      onQueryChange={setBranchQuery}
      hasNextPage={hasNextPage}
      isFetchingNextPage={branchRefState.isFetchingNextPage}
      onLoadNext={branchRefState.loadNext}
      statusText={statusText}
      isLoadingRefs={branchRefState.isLoadingFirstPage}
      renderItem={renderItem}
      getItemType={(item) => (item === createBranchItemValue ? "create-branch" : "branch")}
      popupProps={{
        align: "start",
        side: "top",
        className: "flex w-80 flex-col",
      }}
    >
      <T3ComboboxTrigger
        render={
          <button
            type="button"
            disabled={isPending}
            title={`${cwd} (click to switch or create branch)`}
            aria-label={`Branch: ${branchLabel}`}
            className="inline-flex max-w-64 cursor-pointer items-center gap-1.5 rounded px-1.5 py-0.5 transition hover:bg-accent hover:text-foreground disabled:opacity-60"
          />
        }
      >
        <span className="max-w-24 truncate font-medium text-foreground/85">
          {workspace.projectName}
        </span>
        <span className="text-muted-foreground/40">/</span>
        {isPending ? (
          <Loader2Icon className="size-3 shrink-0 animate-spin text-primary" />
        ) : (
          <GitBranchIcon
            className={cn(
              "size-3 shrink-0",
              workspace.kind === "worktree" ? "text-emerald-500" : "text-muted-foreground",
            )}
          />
        )}
        <span className="truncate text-foreground/90">{branchLabel}</span>
        {workspace.kind === "worktree" && (
          <span className="rounded bg-emerald-500/15 px-1 py-px text-[10px] font-medium text-emerald-500">
            wt
          </span>
        )}
      </T3ComboboxTrigger>
    </T3BranchPicker>
  );
}

export function WorkspaceStatusBar({
  workspace,
  standaloneThreadRef = null,
}: {
  workspace: WorktreeWorkspace | null;
  standaloneThreadRef?: ScopedThreadRef | null;
}) {
  const dock = useWorkspaceDockController();
  const activeDockAgent = useWorkspaceActiveAgentStore((s) =>
    workspace ? (s.activeAgentByWorktreeKey[workspace.key] ?? null) : null,
  );
  const contextThreadRef: ScopedThreadRef | null = dock
    ? activeDockAgent && !activeDockAgent.draftId
      ? scopeThreadRef(activeDockAgent.environmentId, activeDockAgent.threadId)
      : null
    : standaloneThreadRef;
  const contextWindow = useThreadContextWindow(contextThreadRef);
  const contextUsedPct =
    contextWindow &&
    contextWindow.maxTokens != null &&
    contextWindow.maxTokens > 0 &&
    contextWindow.usedPercentage != null
      ? Math.round(Math.max(0, Math.min(100, contextWindow.usedPercentage)))
      : null;
  const vcsStatus = useWorkspaceVcsStatus(workspace);
  const { canOpenInEditor, openWorkspace } = useOpenWorkspaceInEditor(workspace);
  const envInfo = useWorkspaceEnvironmentInfo(workspace);
  const { scripts, projectScripts, keybindings, addScript, updateScript, deleteScript } =
    useWorkspaceScripts(workspace);
  const { actionState, runStackedAction } = useWorkspaceGitActions(workspace);
  const { openRoute, createThreadInWorkspace } = useWorkspaceActions();

  const openSurface = (
    kind: "agent" | "terminal" | "diff" | "files" | "preview",
    options?: { readonly title?: string; readonly initialCommand?: string },
  ) => {
    if (dock) {
      dock.openTab(kind, options);
      return;
    }
    if (kind === "agent") {
      if (workspace) createThreadInWorkspace(workspace);
      return;
    }
    if (!standaloneThreadRef) return;
    const rp = useRightPanelStore.getState();
    if (kind === "terminal") {
      rp.openTerminal(standaloneThreadRef, DEFAULT_TERMINAL_ID);
      if (options?.initialCommand && workspace) {
        const cwd = workspace.worktreePath ?? workspace.projectCwd;
        void runTerminalCommandInTab({
          environmentId: standaloneThreadRef.environmentId,
          threadId: standaloneThreadRef.threadId,
          terminalId: DEFAULT_TERMINAL_ID,
          cwd,
          worktreePath: workspace.worktreePath,
          command: options.initialCommand,
        });
      }
      return;
    }
    rp.open(standaloneThreadRef, kind);
  };

  const visible = useStatusBarPrefsStore((s) => s.visible);
  const toggleItem = useStatusBarPrefsStore((s) => s.toggleItem);
  const projectKey = workspace ? `${workspace.environmentId}:${workspace.projectId}` : "";
  const pinnedActionKeys = useStatusBarPrefsStore((s) =>
    projectKey
      ? (s.pinnedActionsByProject?.[projectKey] ?? EMPTY_PINNED_ACTIONS)
      : EMPTY_PINNED_ACTIONS,
  );
  const togglePinnedAction = useStatusBarPrefsStore((s) => s.togglePinnedAction);

  const [openPopover, setOpenPopover] = useState<StatusPopover>(null);
  const [editorRequest, setEditorRequest] = useState<ProjectScriptEditorRequest | null>(null);

  useEffect(() => {
    const onCloseAll = (e: Event) => {
      const detail = (e as CustomEvent<{ source?: string }>).detail;
      if (detail?.source !== "status-bar") {
        setOpenPopover(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpenPopover(null);
      }
    };
    window.addEventListener(CLOSE_WORKSPACE_POPOVERS_EVENT, onCloseAll);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener(CLOSE_WORKSPACE_POPOVERS_EVENT, onCloseAll);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  if (!workspace) {
    return null;
  }

  const branchLabel = vcsStatus?.refName ?? workspace.branch ?? workspace.label;
  const hasChanges = vcsStatus?.hasWorkingTreeChanges === true;
  const prNumber = workspace.pullRequestNumber ?? vcsStatus?.pr?.number ?? null;
  const prUrl = workspace.pullRequestUrl ?? vcsStatus?.pr?.url ?? null;
  const workspaceCwd = workspace.worktreePath ?? workspace.projectCwd;
  const pinnedActionSet = new Set(pinnedActionKeys);
  const pinnedScripts = scripts.filter((s) => pinnedActionSet.has(getActionPinKey(s)));

  const activeProviders = envInfo.providers.filter(
    (p) =>
      p.status !== "disabled" && (p.usageLimits != null || envInfo.usageLimitSources.length > 0),
  );
  const hasAnyReportedLimits =
    activeProviders.some((p) => (p.usageLimits?.windows?.length ?? 0) > 0) ||
    envInfo.usageLimitSources.length > 0;

  const togglePopover = (next: Exclude<StatusPopover, null>) => {
    setOpenPopover((prev) => {
      const target = prev === next ? null : next;
      if (target !== null) {
        dispatchCloseWorkspacePopovers("status-bar");
      }
      return target;
    });
  };

  const openAddActionModal = () => {
    setOpenPopover(null);
    setEditorRequest({
      scriptId: null,
      initial: EMPTY_PROJECT_SCRIPT_INPUT,
    });
  };

  const openEditActionModal = (entry: WorkspaceScriptEntry) => {
    setOpenPopover(null);
    if (entry.projectScript) {
      setEditorRequest(editorRequestForScript(entry.projectScript, keybindings));
      return;
    }
    const fs = entry.fileScript;
    setEditorRequest({
      scriptId: null,
      initial: {
        name: entry.name,
        command: entry.command,
        icon: entry.icon,
        runOnWorktreeCreate: entry.runOnWorktreeCreate,
        waitForSetup: fs?.runOnWorktreeCreate === true && fs.async === false,
        runOnSettle: fs?.runOnSettle ?? false,
        stopOnSettle: fs?.stopOnSettle ?? false,
        keybinding: null,
        previewUrl: fs?.previewUrl ?? null,
        autoOpenPreview: fs?.previewUrl ? (fs.autoOpenPreview ?? false) : false,
      },
    });
  };

  const handleSubmitScript: ProjectScriptSubmit = (
    scriptId,
    input,
    onActionCreated,
    retryingCreation,
  ) =>
    scriptId === null
      ? addScript(input, onActionCreated)
      : updateScript(scriptId, input, retryingCreation);

  return (
    <>
      <footer
        onContextMenu={(e) => {
          e.preventDefault();
          dispatchCloseWorkspacePopovers("status-bar");
          setOpenPopover("customize");
        }}
        className="relative z-30 flex h-7 shrink-0 items-center justify-between gap-2 border-t border-border/70 bg-sidebar/90 px-2.5 text-[11px] text-muted-foreground select-none"
      >
        {/* Backdrop to dismiss open bottom popovers */}
        {openPopover !== null && (
          <div className="fixed inset-0 z-30" onClick={() => setOpenPopover(null)} />
        )}

        {/* Left: Git Actions (icon-only), Environment, Classic Branch Picker, Changes, Actions/Scripts, Pinned Actions, PR */}
        <div className="flex min-w-0 items-center gap-1.5">
          {visible.git && vcsStatus?.isRepo && (
            <div className="relative">
              <button
                type="button"
                onClick={() => togglePopover("git")}
                title="Git commit, push, and PR actions"
                aria-label="Git actions"
                className="inline-flex size-5.5 cursor-pointer items-center justify-center rounded transition hover:bg-accent hover:text-foreground"
              >
                {actionState.isRunning ? (
                  <Loader2Icon className="size-3.5 animate-spin text-primary" />
                ) : (
                  <GitCommitHorizontalIcon className="size-3.5" />
                )}
              </button>

              {openPopover === "git" && (
                <div className="absolute bottom-full left-0 z-40 mb-1.5 w-60 rounded-lg border border-border bg-popover p-2 text-popover-foreground shadow-xl">
                  <div className="mb-1.5 flex items-center justify-between px-1">
                    <span className="text-[11px] font-semibold text-foreground">Git Actions</span>
                    <span className="truncate text-[10px] text-muted-foreground">
                      {branchLabel}
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-1">
                    <button
                      type="button"
                      disabled={actionState.isRunning || !hasChanges}
                      onClick={() => {
                        setOpenPopover(null);
                        void runStackedAction("commit");
                      }}
                      className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-border/70 px-2 py-1 text-xs transition hover:bg-accent disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <GitCommitHorizontalIcon className="size-3.5 shrink-0" />
                      <span>Commit</span>
                    </button>
                    <button
                      type="button"
                      disabled={actionState.isRunning}
                      onClick={() => {
                        setOpenPopover(null);
                        void runStackedAction(hasChanges ? "commit_push" : "push");
                      }}
                      className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-border/70 px-2 py-1 text-xs transition hover:bg-accent disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <UploadIcon className="size-3.5 shrink-0" />
                      <span className="truncate">{hasChanges ? "Commit & Push" : "Push"}</span>
                    </button>
                    <button
                      type="button"
                      disabled={actionState.isRunning}
                      onClick={() => {
                        setOpenPopover(null);
                        void runStackedAction("commit_push_pr");
                      }}
                      className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-border/70 px-2 py-1 text-xs transition hover:bg-accent disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <GitPullRequestIcon className="size-3.5 shrink-0" />
                      <span>Create PR</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setOpenPopover(null);
                        openSurface("diff");
                      }}
                      className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-border/70 px-2 py-1 text-xs transition hover:bg-accent"
                    >
                      <FileDiffIcon className="size-3.5 shrink-0" />
                      <span>Open Diff</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {visible.environment && (
            <span
              className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-muted-foreground"
              title={`Environment: ${envInfo.label}`}
            >
              <ServerIcon className="size-3" />
              <span className="max-w-24 truncate">{envInfo.label}</span>
            </span>
          )}

          {visible.git && (
            <WorkspaceBranchSelector
              workspace={workspace}
              branchLabel={branchLabel}
              onBranchPickerOpen={() => {
                setOpenPopover(null);
                dispatchCloseWorkspacePopovers("status-bar");
              }}
            />
          )}

          {visible.changes && vcsStatus?.isRepo && (
            <button
              type="button"
              onClick={() => openSurface("diff")}
              title={
                hasChanges
                  ? "Working tree has uncommitted changes. Click to open Diff."
                  : "Working tree is clean. Click to open Diff."
              }
              className={cn(
                "inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 transition hover:bg-accent hover:text-foreground",
                hasChanges && "text-amber-500",
              )}
            >
              <span
                className={cn(
                  "size-1.5 rounded-full",
                  hasChanges ? "bg-amber-500" : "bg-emerald-500/70",
                )}
              />
              <span>{hasChanges ? "Changes" : "Clean"}</span>
            </button>
          )}

          {/* Divider between git controls and project actions */}
          {(visible.git || (visible.changes && vcsStatus?.isRepo)) && visible.scripts && (
            <span className="mx-0.5 h-3 w-px shrink-0 bg-border/60" />
          )}

          {/* Actions / Project scripts popover (uses Classic UI ProjectScriptEditorDialog modal) */}
          {visible.scripts && (
            <div className="relative">
              <button
                type="button"
                onClick={() => togglePopover("scripts")}
                title="Run, add, or edit project actions & scripts"
                className="inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 transition hover:bg-accent hover:text-foreground"
              >
                <PlayIcon className="size-3" />
                <span>Actions{scripts.length > 0 ? ` (${scripts.length})` : ""}</span>
              </button>

              {openPopover === "scripts" && (
                <div className="absolute bottom-full left-0 z-40 mb-1.5 w-76 rounded-lg border border-border bg-popover p-2 text-popover-foreground shadow-xl">
                  <div className="mb-1.5 flex items-center justify-between px-1">
                    <span className="text-[11px] font-semibold text-foreground">
                      Project Actions
                    </span>
                    <button
                      type="button"
                      onClick={openAddActionModal}
                      className="inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-primary hover:bg-accent"
                    >
                      <PlusIcon className="size-3" />
                      <span>Add action</span>
                    </button>
                  </div>

                  {scripts.length === 0 ? (
                    <div className="px-2 py-3 text-center text-xs text-muted-foreground">
                      No project actions yet. Click <strong>+ Add action</strong> to create one.
                    </div>
                  ) : (
                    <div className="flex max-h-60 flex-col gap-0.5 overflow-y-auto">
                      {scripts.map((script) => {
                        const pinKey = getActionPinKey(script);
                        const isPinned = pinnedActionSet.has(pinKey);
                        return (
                          <div
                            key={script.id}
                            className="group/sc flex items-center gap-1 rounded px-1.5 py-1 hover:bg-accent"
                          >
                            <button
                              type="button"
                              onClick={() => {
                                setOpenPopover(null);
                                openSurface("terminal", {
                                  title: script.name,
                                  initialCommand: script.command,
                                });
                              }}
                              className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
                            >
                              <T3ScriptIcon
                                icon={script.icon}
                                className="size-3.5 shrink-0 text-muted-foreground"
                              />
                              <span className="flex min-w-0 flex-1 flex-col">
                                <span className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                                  <span className="truncate">{script.name}</span>
                                  {script.runOnWorktreeCreate && (
                                    <span className="rounded bg-emerald-500/15 px-1 text-[9px] text-emerald-500">
                                      setup
                                    </span>
                                  )}
                                  {script.fromFile && (
                                    <span className="rounded bg-muted px-1 text-[9px] text-muted-foreground">
                                      t3.json
                                    </span>
                                  )}
                                </span>
                                <span className="truncate font-mono text-[10px] text-muted-foreground">
                                  {script.command}
                                </span>
                              </span>
                            </button>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                togglePinnedAction(projectKey, pinKey);
                              }}
                              title={
                                isPinned
                                  ? `Unpin ${script.name} from bottom bar`
                                  : `Pin ${script.name} to bottom bar`
                              }
                              aria-label={isPinned ? `Unpin ${script.name}` : `Pin ${script.name}`}
                              aria-pressed={isPinned}
                              className={cn(
                                "inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded transition hover:bg-background/80",
                                isPinned
                                  ? "text-primary"
                                  : "text-muted-foreground hover:text-foreground",
                              )}
                            >
                              <PinIcon className={cn("size-3", isPinned && "fill-current")} />
                            </button>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                openEditActionModal(script);
                              }}
                              title={
                                script.fromFile
                                  ? `Edit ${script.name} (saves override to project actions)`
                                  : `Edit ${script.name}`
                              }
                              aria-label={`Edit ${script.name}`}
                              className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground transition hover:bg-background/80 hover:text-foreground"
                            >
                              <PencilIcon className="size-3" />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Pinned quick-run project actions */}
          {visible.scripts &&
            pinnedScripts.map((script) => (
              <button
                key={`pinned:${script.id}`}
                type="button"
                onClick={() =>
                  openSurface("terminal", {
                    title: script.name,
                    initialCommand: script.command,
                  })
                }
                title={`Run "${script.name}": ${script.command}`}
                className="inline-flex max-w-32 shrink-0 cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 transition hover:bg-accent hover:text-foreground"
              >
                <T3ScriptIcon icon={script.icon} className="size-3 shrink-0" />
                <span className="truncate">{script.name}</span>
              </button>
            ))}

          {visible.pr && prNumber !== null && (
            <a
              href={prUrl ?? "#"}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition hover:bg-accent hover:text-foreground"
              title={`Open Pull Request #${prNumber}`}
            >
              <GitPullRequestIcon className="size-3 text-sky-500" />
              <span>#{prNumber}</span>
            </a>
          )}
        </div>

        {/* Right: Running count, Usage limits, Machine load, Tab launchers, Customize */}
        <div className="flex shrink-0 items-center gap-1">
          {workspace.activeCount > 0 && (
            <span
              className="mr-1 inline-flex items-center gap-1 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-500"
              title={`${workspace.activeCount} running`}
            >
              <SparklesIcon className="size-2.5 animate-pulse" />
              <span>{workspace.activeCount}</span>
            </span>
          )}

          {/* Usage limits popover (icon-only) */}
          {visible.limits && (
            <div className="relative">
              <button
                type="button"
                onClick={() => togglePopover("usage")}
                title="Provider usage limits"
                aria-label="Provider usage limits"
                className="inline-flex size-5.5 cursor-pointer items-center justify-center rounded transition hover:bg-accent hover:text-foreground"
              >
                <GaugeIcon className="size-3.5" />
              </button>
              {openPopover === "usage" && (
                <div className="absolute right-0 bottom-full z-40 mb-1.5 w-72 rounded-lg border border-border bg-popover p-2.5 text-popover-foreground shadow-xl">
                  {hasAnyReportedLimits && activeProviders.length > 0 ? (
                    <div className="flex flex-col gap-2">
                      {activeProviders.map((provider) => (
                        <T3UsageLimits
                          key={provider.instanceId}
                          environmentId={workspace.environmentId}
                          providerInstanceId={provider.instanceId}
                          model={null}
                          sources={envInfo.usageLimitSources}
                          cwd={workspaceCwd}
                        />
                      ))}
                    </div>
                  ) : (
                    <div className="flex flex-col items-center gap-2 py-2 text-center">
                      <p className="text-xs text-muted-foreground">
                        No provider usage limits are currently reported.
                      </p>
                      <button
                        type="button"
                        onClick={() => {
                          setOpenPopover(null);
                          openRoute("/usage");
                        }}
                        className="cursor-pointer rounded-md border border-border px-2.5 py-1 text-xs font-medium text-foreground transition hover:bg-accent"
                      >
                        Open Usage Page
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Context window usage popover (active chat in both Standalone and Workspace modes) */}
          {visible.context !== false && contextWindow && contextUsedPct !== null && (
            <div className="relative">
              <button
                type="button"
                onClick={() => togglePopover("context")}
                title="Context window usage for active chat"
                className={cn(
                  "inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 transition hover:bg-accent hover:text-foreground",
                  contextUsedPct >= 85 && "text-amber-500",
                )}
              >
                <GaugeIcon className="size-3" />
                <span className="tabular-nums">{contextUsedPct}% ctx</span>
              </button>
              {openPopover === "context" && (
                <div className="absolute right-0 bottom-full z-40 mb-1.5 w-64 rounded-lg border border-border bg-popover p-2 text-popover-foreground shadow-xl">
                  <T3ContextWindow usage={contextWindow} />
                </div>
              )}
            </div>
          )}

          {/* Open in Editor (icon-only, between Limits and Machine Load) */}
          {visible.editor && canOpenInEditor && (
            <button
              type="button"
              onClick={openWorkspace}
              title={`Open ${workspaceCwd} in preferred editor`}
              aria-label="Open in preferred editor"
              className="inline-flex size-5.5 cursor-pointer items-center justify-center rounded transition hover:bg-accent hover:text-foreground"
            >
              <Code2Icon className="size-3.5" />
            </button>
          )}

          {/* Machine load popover */}
          {visible.load && (
            <div className="relative">
              <button
                type="button"
                onClick={() => togglePopover("load")}
                title="Host machine load (CPU, memory, disk)"
                className="inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 transition hover:bg-accent hover:text-foreground"
              >
                <CpuIcon className="size-3" />
                {envInfo.hostPressure && envInfo.hostPressure !== "none" && (
                  <span
                    className={cn(
                      "size-1.5 rounded-full",
                      envInfo.hostPressure === "severe" ? "bg-destructive" : "bg-amber-500",
                    )}
                  />
                )}
              </button>
              {openPopover === "load" && (
                <div className="absolute right-0 bottom-full z-40 mb-1.5 w-72 rounded-lg border border-border bg-popover p-2 text-popover-foreground shadow-xl">
                  <T3MachineLoad environmentId={workspace.environmentId} />
                </div>
              )}
            </div>
          )}

          {visible.launchers && (dock || standaloneThreadRef) && (
            <>
              <span className="mx-0.5 h-3 w-px bg-border/60" />
              <button
                type="button"
                onClick={() => openSurface("agent")}
                title={dock ? "New Agent Chat tab" : "New standalone chat"}
                className="inline-flex size-5.5 cursor-pointer items-center justify-center rounded transition hover:bg-accent hover:text-foreground"
              >
                <MessagesSquareIcon className="size-3.5" />
              </button>
              <button
                type="button"
                onClick={() => openSurface("terminal")}
                title={dock ? "New Terminal tab" : "Open Terminal"}
                className="inline-flex size-5.5 cursor-pointer items-center justify-center rounded transition hover:bg-accent hover:text-foreground"
              >
                <TerminalSquareIcon className="size-3.5" />
              </button>
              <button
                type="button"
                onClick={() => openSurface("diff")}
                title={dock ? "Open Diff tab" : "Open Diff"}
                className="inline-flex size-5.5 cursor-pointer items-center justify-center rounded transition hover:bg-accent hover:text-foreground"
              >
                <FileDiffIcon className="size-3.5" />
              </button>
              <button
                type="button"
                onClick={() => openSurface("files")}
                title={dock ? "Open Files explorer tab" : "Open Files"}
                className="inline-flex size-5.5 cursor-pointer items-center justify-center rounded transition hover:bg-accent hover:text-foreground"
              >
                <FilesIcon className="size-3.5" />
              </button>
              <button
                type="button"
                onClick={() => openSurface("preview")}
                title={dock ? "Open Browser Preview tab" : "Open Browser Preview"}
                className="inline-flex size-5.5 cursor-pointer items-center justify-center rounded transition hover:bg-accent hover:text-foreground"
              >
                <Globe2Icon className="size-3.5" />
              </button>
            </>
          )}

          {/* Customize status bar items popover */}
          <div className="relative">
            <button
              type="button"
              onClick={() => togglePopover("customize")}
              title="Customize bottom bar items (or right-click bar)"
              className="inline-flex size-5.5 cursor-pointer items-center justify-center rounded text-muted-foreground/80 transition hover:bg-accent hover:text-foreground"
            >
              <SlidersHorizontalIcon className="size-3" />
            </button>
            {openPopover === "customize" && (
              <div className="absolute right-0 bottom-full z-40 mb-1.5 w-48 rounded-lg border border-border bg-popover p-1.5 text-popover-foreground shadow-xl">
                <div className="mb-1 px-2 py-0.5 text-[10px] font-semibold text-muted-foreground">
                  Bottom Bar Items
                </div>
                {STATUS_BAR_ITEMS.map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    onClick={() => toggleItem(item.key)}
                    className="flex w-full cursor-pointer items-center justify-between gap-2 rounded px-2 py-1 text-left text-xs transition hover:bg-accent"
                  >
                    <span>{item.label}</span>
                    {(visible[item.key] ?? true) && (
                      <CheckIcon className="size-3 shrink-0 text-primary" />
                    )}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      </footer>

      {/* Classic UI Project Script Editor Modal */}
      <T3ProjectScriptEditorDialog
        environmentId={workspace.environmentId}
        request={editorRequest}
        scripts={projectScripts}
        onSubmit={handleSubmitScript}
        onDelete={(scriptId) => void deleteScript(scriptId)}
        onClose={() => setEditorRequest(null)}
      />
    </>
  );
}
