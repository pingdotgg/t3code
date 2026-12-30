/* oxlint-disable no-restricted-imports, react/exhaustive-effect-dependencies, react/refs, react/set-state-in-effect, react/void-use-memo, shadcn/no-arbitrary-values, shadcn/no-raw-colors, shadcn/no-unknown-classes, t3code/no-manual-memo, t3code/no-native-title-tooltip, t3code/no-unreasoned-state-sync, t3code/no-untranslated-copy -- fork-only workspace-shell stays isolated from upstream i18n and UI rules */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type {
  DockviewApi,
  IDockviewHeaderActionsProps,
  IDockviewPanelHeaderProps,
  IDockviewPanelProps,
  IWatermarkPanelProps,
} from "dockview-react";
import {
  BotIcon,
  Columns2Icon,
  FileDiffIcon,
  FilesIcon,
  FileTextIcon,
  GaugeIcon,
  GitBranchIcon,
  GitPullRequestIcon,
  Globe2Icon,
  LayersIcon,
  Link2Icon,
  Loader2Icon,
  Maximize2Icon,
  MessageSquareMoreIcon,
  MessagesSquareIcon,
  Minimize2Icon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  Rows3Icon,
  SmartphoneIcon,
  TerminalSquareIcon,
  XIcon,
} from "lucide-react";

import { cn } from "../lib/utils";
import {
  CLOSE_WORKSPACE_POPOVERS_EVENT,
  dispatchCloseWorkspacePopovers,
} from "./WorkspaceStatusBar";
import {
  buildWorkspaceLayoutKey,
  moveActivePanelToSubWorkspace,
  useWorkspaceDockTransferStore,
} from "./workspaceDockTransfer";
import {
  resolveActiveAgentComposerTarget,
  useWorkspaceActiveAgentStore,
} from "./workspaceActiveAgent";
import { useWorkspaceRegistryStore, type PersistedSubWorkspace } from "./workspaceRegistryStore";
import { WorkspaceTurnChangedFiles } from "./WorkspaceTurnChangedFiles";
import {
  BackgroundThreadContext,
  closeWorkspacePreviewTab,
  closeWorkspaceTerminalTab,
  ensureWorkspaceDraftSession,
  getDiffLineStat,
  HiddenThreadContext,
  isElectron,
  loadSingleFileDiffContents,
  openWorkspacePreviewTab,
  parseDiffFromFile,
  PREFERRED_HIGHLIGHTER,
  runTerminalCommandInTab,
  scopedThreadKey,
  scopeThreadRef,
  settleWorkspaceThread,
  T3ChatView,
  T3ContextWindow,
  T3DevicePanel,
  T3DiffPanel,
  T3FileBrowserPanel,
  T3FilePreviewPanel,
  T3PreviewPanel,
  T3PullRequestDetailPanel,
  T3StyledDiffCodeView,
  T3TerminalViewport,
  T3ThreadPullRequestsPanel,
  T3ThreadSubagentsPanel,
  ThreadId,
  useDiffThemeName,
  usePrimaryKeybindings,
  usePromotedDraftRef,
  useQuietThreadShell,
  useRenderedAppearance,
  useThreadContextWindow,
  useThreadPreviewState,
  useWorkspaceThreadStatus,
  type DraftId,
  type EnvironmentId,
  type ProjectId,
  type RightPanelSurface,
  type ScopedThreadRef,
  type SingleFileDiffData,
  type TurnDiffSummary,
} from "./t3Adapter";

export type DockPaneKind =
  | "agent"
  | "side-chat"
  | "preview"
  | "terminal"
  | "files"
  | "file"
  | "file-diff"
  | "diff"
  | "pull-request"
  | "linked-items"
  | "device"
  | "subagents";

export interface DockPaneParams {
  readonly kind: DockPaneKind;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectName: string;
  readonly cwd: string;
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly workspaceKind: "main" | "worktree";
  /** For agent / diff / preview / terminal: real or synthetic threadId */
  readonly threadId: ThreadId;
  /** Present when an agent tab is still a draft */
  readonly draftId?: DraftId;
  /** True once the user manually renames this tab so auto-generated titles won't overwrite it */
  readonly customTitle?: boolean;
  /** Unique terminal ID per terminal tab */
  readonly terminalId?: string;
  /** Unique server/desktop preview tab ID per browser tab */
  readonly previewTabId?: string;
  /** Optional command to execute once when the terminal tab mounts (e.g. project script) */
  readonly initialCommand?: string;
  /** For file tabs */
  readonly relativePath?: string;
  /** Callback to open a file tab in the same Dockview */
  readonly onOpenFile?: (relativePath: string) => void;
  /** Callback to open a single-file diff tab in the same Dockview */
  readonly onOpenFileDiff?: (relativePath: string) => void;
  /** Callback to open a diff tab in the same Dockview */
  readonly onOpenDiff?: () => void;
  /** Callback to open a terminal tab in the same Dockview, optionally running an initial command */
  readonly onOpenTerminal?: (initialCommand?: string) => void;
}

const TIMELINE_SCROLL_AT_END_THRESHOLD_PX = 32;
const VISIBILITY_SCROLL_RESTORE_MAX_FRAMES = 24;

export function AgentDockPane({ api, params }: IDockviewPanelProps<DockPaneParams>) {
  const promoted = usePromotedDraftRef(params.draftId ?? null);
  const worktreeKey = useWorkspaceDockTransferStore((s) => s.activeContext?.worktreeKey ?? null);
  const activeAgentPanelId = useWorkspaceActiveAgentStore((s) =>
    worktreeKey ? (s.activeAgentByWorktreeKey[worktreeKey]?.panelId ?? null) : null,
  );
  const paneRef = useRef<HTMLDivElement | null>(null);
  const [isVisible, setIsVisible] = useState(() => api.isVisible);
  const [hasBeenVisible, setHasBeenVisible] = useState(() => api.isVisible);
  const wasVisibleRef = useRef(api.isVisible);
  const hadMountedChatRef = useRef(false);
  const savedScrollRef = useRef<{ atEnd: boolean; scrollTop: number }>({
    atEnd: true,
    scrollTop: 0,
  });
  const isRestoringScrollRef = useRef(false);

  useEffect(() => {
    const sync = (visible: boolean) => {
      setIsVisible(visible);
      if (visible) setHasBeenVisible(true);
    };
    sync(api.isVisible);
    const disposable = api.onDidVisibilityChange((event) => {
      sync(event.isVisible);
    });
    return () => disposable.dispose();
  }, [api]);

  // Re-hydrate missing draft sessions synchronously if a restored or cleared draft disappeared.
  useMemo(() => {
    if (params.draftId && promoted === null) {
      ensureWorkspaceDraftSession({
        environmentId: params.environmentId,
        projectId: params.projectId,
        worktreePath: params.worktreePath,
        branch: params.branch,
        workspaceKind: params.workspaceKind,
        threadId: params.threadId,
        draftId: params.draftId,
      });
    }
  }, [
    params.draftId,
    params.environmentId,
    params.projectId,
    params.worktreePath,
    params.branch,
    params.workspaceKind,
    params.threadId,
    promoted,
  ]);

  const effectiveThreadRef: ScopedThreadRef = useMemo(
    () => promoted ?? scopeThreadRef(params.environmentId, params.threadId),
    [promoted, params.environmentId, params.threadId],
  );

  // Reset saved scroll target when switching thread identity (e.g. draft promotion).
  useEffect(() => {
    savedScrollRef.current = { atEnd: true, scrollTop: 0 };
  }, [effectiveThreadRef.environmentId, effectiveThreadRef.threadId]);

  // Track the timeline's scroll position while visible so re-attaching under Dockview's
  // `onlyWhenVisible` renderer restores the user's position (defaulting to bottom).
  useEffect(() => {
    const pane = paneRef.current;
    if (!pane || !hasBeenVisible) return;
    const onScrollCapture = (event: Event) => {
      if (isRestoringScrollRef.current) return;
      const target = event.target;
      if (
        !(target instanceof HTMLElement) ||
        !target.classList.contains("messages-timeline-scroll")
      ) {
        return;
      }
      if (!target.isConnected || target.clientHeight <= 0) return;
      const maxScroll = Math.max(0, target.scrollHeight - target.clientHeight);
      const gap = maxScroll - target.scrollTop;
      savedScrollRef.current = {
        atEnd: gap <= TIMELINE_SCROLL_AT_END_THRESHOLD_PX,
        scrollTop: target.scrollTop,
      };
    };
    pane.addEventListener("scroll", onScrollCapture, { capture: true, passive: true });
    return () => {
      pane.removeEventListener("scroll", onScrollCapture, { capture: true });
    };
  }, [hasBeenVisible]);

  // When an already-mounted chat tab transitions from hidden -> visible, Dockview re-attaches
  // its DOM node (which resets scrollTop to 0 in Chromium). Restore to bottom or saved scrollTop.
  useEffect(() => {
    const previouslyVisible = wasVisibleRef.current;
    wasVisibleRef.current = isVisible;
    if (!hasBeenVisible) return;
    if (!hadMountedChatRef.current) {
      hadMountedChatRef.current = true;
      return;
    }
    if (!isVisible || previouslyVisible) return;
    const pane = paneRef.current;
    if (!pane) return;

    let cancelled = false;
    let frameId: number | null = null;
    let frames = 0;
    let stableFrames = 0;
    isRestoringScrollRef.current = true;

    const stop = () => {
      if (cancelled) return;
      cancelled = true;
      isRestoringScrollRef.current = false;
      if (frameId !== null) {
        cancelAnimationFrame(frameId);
        frameId = null;
      }
      pane.removeEventListener("wheel", stop, { capture: true });
      pane.removeEventListener("pointerdown", stop, { capture: true });
      pane.removeEventListener("touchstart", stop, { capture: true });
      pane.removeEventListener("keydown", stop, { capture: true });
    };

    pane.addEventListener("wheel", stop, { capture: true, passive: true });
    pane.addEventListener("pointerdown", stop, { capture: true, passive: true });
    pane.addEventListener("touchstart", stop, { capture: true, passive: true });
    pane.addEventListener("keydown", stop, { capture: true });

    const reconcile = () => {
      if (cancelled) return;
      frames += 1;
      const scrollEl = pane.querySelector<HTMLElement>(".messages-timeline-scroll");
      if (!scrollEl || scrollEl.clientHeight <= 0) {
        if (frames < VISIBILITY_SCROLL_RESTORE_MAX_FRAMES) {
          frameId = requestAnimationFrame(reconcile);
        } else {
          stop();
        }
        return;
      }
      const maxScroll = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
      const target = savedScrollRef.current.atEnd
        ? maxScroll
        : Math.min(savedScrollRef.current.scrollTop, maxScroll);
      if (Math.abs(scrollEl.scrollTop - target) > 1) {
        scrollEl.scrollTop = target;
        stableFrames = 0;
      } else {
        stableFrames += 1;
      }
      if (stableFrames >= 2 || frames >= VISIBILITY_SCROLL_RESTORE_MAX_FRAMES) {
        stop();
      } else {
        frameId = requestAnimationFrame(reconcile);
      }
    };

    frameId = requestAnimationFrame(reconcile);
    return stop;
  }, [isVisible, hasBeenVisible]);

  // Persist promoted server thread onto the panel params so reloads keep the real thread.
  useEffect(() => {
    if (promoted && params.draftId) {
      api.updateParameters({
        threadId: promoted.threadId,
        draftId: undefined,
      });
      if (worktreeKey) {
        const activeSubId =
          useWorkspaceDockTransferStore.getState().activeContext?.activeSubId ?? null;
        const activeAgentStore = useWorkspaceActiveAgentStore.getState();
        activeAgentStore.updateActiveAgentTarget(worktreeKey, api.id, {
          threadId: promoted.threadId,
        });
        activeAgentStore.addLayoutThreadKey(
          buildWorkspaceLayoutKey(worktreeKey, activeSubId),
          scopedThreadKey(promoted),
        );
      }
    }
  }, [api, promoted, params.draftId, worktreeKey]);

  const isStillDraft = Boolean(params.draftId) && promoted === null;

  const claimActiveAgent = useCallback(() => {
    if (!worktreeKey) return;
    useWorkspaceActiveAgentStore.getState().setActiveAgent(worktreeKey, {
      panelId: api.id,
      environmentId: effectiveThreadRef.environmentId,
      threadId: effectiveThreadRef.threadId,
      ...(isStillDraft && params.draftId ? { draftId: params.draftId } : {}),
    });
  }, [
    api.id,
    effectiveThreadRef.environmentId,
    effectiveThreadRef.threadId,
    isStillDraft,
    params.draftId,
    worktreeKey,
  ]);

  useEffect(() => {
    if (isVisible && worktreeKey && activeAgentPanelId === null) {
      claimActiveAgent();
    }
  }, [activeAgentPanelId, claimActiveAgent, isVisible, worktreeKey]);

  useEffect(() => {
    return () => {
      if (worktreeKey) {
        useWorkspaceActiveAgentStore.getState().clearActiveAgentIfPanel(worktreeKey, api.id);
      }
    };
  }, [api.id, worktreeKey]);

  const isFocusedAgentPane =
    isVisible && (activeAgentPanelId === null || activeAgentPanelId === api.id);
  const contextWindow = useThreadContextWindow(
    !hasBeenVisible || isStillDraft ? null : effectiveThreadRef,
  );
  const [ctxOpen, setCtxOpen] = useState(false);

  const onOpenDiffRef = useRef(params.onOpenDiff);
  onOpenDiffRef.current = params.onOpenDiff;
  const onOpenFileDiffRef = useRef(params.onOpenFileDiff);
  onOpenFileDiffRef.current = params.onOpenFileDiff;
  const onOpenTerminalRef = useRef(params.onOpenTerminal);
  onOpenTerminalRef.current = params.onOpenTerminal;

  const renderTurnFooter = useCallback(
    (summary: TurnDiffSummary) => (
      <WorkspaceTurnChangedFiles
        threadRef={effectiveThreadRef}
        summary={summary}
        onOpenDiff={() => onOpenDiffRef.current?.()}
        onOpenFileDiff={(relativePath) => onOpenFileDiffRef.current?.(relativePath)}
      />
    ),
    [effectiveThreadRef],
  );

  const embeddedParentPanel = useMemo(
    () => ({
      hostRef: effectiveThreadRef,
      openToolDiff: () => onOpenDiffRef.current?.(),
      runShellCommand: (command: string) => onOpenTerminalRef.current?.(command),
      renderTurnFooter,
    }),
    [effectiveThreadRef, renderTurnFooter],
  );

  useEffect(() => {
    const onCloseAll = (e: Event) => {
      const detail = (e as CustomEvent<{ source?: string }>).detail;
      if (detail?.source !== `ctx-${params.threadId}`) {
        setCtxOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setCtxOpen(false);
    };
    window.addEventListener(CLOSE_WORKSPACE_POPOVERS_EVENT, onCloseAll);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener(CLOSE_WORKSPACE_POPOVERS_EVENT, onCloseAll);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [params.threadId]);

  const usedPct =
    contextWindow &&
    contextWindow.maxTokens != null &&
    contextWindow.maxTokens > 0 &&
    contextWindow.usedPercentage != null
      ? Math.round(Math.max(0, Math.min(100, contextWindow.usedPercentage)))
      : null;

  return (
    <div
      ref={paneRef}
      onPointerDownCapture={claimActiveAgent}
      onFocusCapture={claimActiveAgent}
      className="t3-dock-chat-pane relative flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-background"
    >
      {/* Per-chat context window badge */}
      {hasBeenVisible && contextWindow && usedPct !== null && (
        <div className="absolute top-2 right-3 z-20">
          <button
            type="button"
            onClick={() =>
              setCtxOpen((v) => {
                const next = !v;
                if (next) dispatchCloseWorkspacePopovers(`ctx-${params.threadId}`);
                return next;
              })
            }
            title="Context window usage for this chat"
            className={cn(
              "inline-flex cursor-pointer items-center gap-1 rounded-md border border-border/60 bg-background/85 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground backdrop-blur transition hover:bg-accent hover:text-foreground",
              usedPct >= 85 && "border-amber-500/50 text-amber-500",
            )}
          >
            <GaugeIcon className="size-3" />
            <span className="tabular-nums">{usedPct}% ctx</span>
          </button>
          {ctxOpen && (
            <>
              <div className="fixed inset-0 z-30" onClick={() => setCtxOpen(false)} />
              <div className="absolute top-full right-0 z-40 mt-1 w-64 rounded-lg border border-border bg-popover p-2 text-popover-foreground shadow-lg">
                <T3ContextWindow usage={contextWindow} />
              </div>
            </>
          )}
        </div>
      )}

      {!hasBeenVisible ? null : (
        <HiddenThreadContext.Provider value={!isVisible}>
          <BackgroundThreadContext.Provider value={!isFocusedAgentPane}>
            {isStillDraft && params.draftId ? (
              <T3ChatView
                key={`draft:${params.draftId}`}
                environmentId={params.environmentId}
                threadId={params.threadId}
                routeKind="draft"
                draftId={params.draftId}
                reserveTitleBarControlInset={false}
              />
            ) : (
              <T3ChatView
                key={`server:${effectiveThreadRef.environmentId}:${effectiveThreadRef.threadId}`}
                environmentId={effectiveThreadRef.environmentId}
                threadId={effectiveThreadRef.threadId}
                routeKind="server"
                reserveTitleBarControlInset={false}
                embedded={embeddedParentPanel}
              />
            )}
          </BackgroundThreadContext.Provider>
        </HiddenThreadContext.Provider>
      )}
    </div>
  );
}

export function TerminalDockPane({ api, params }: IDockviewPanelProps<DockPaneParams>) {
  const keybindings = usePrimaryKeybindings();
  const threadRef = useMemo(
    () => scopeThreadRef(params.environmentId, params.threadId),
    [params.environmentId, params.threadId],
  );
  const terminalId = params.terminalId ?? `term-${api.id}`;
  const ranInitialRef = useRef(false);
  const [isVisible, setIsVisible] = useState(() => api.isVisible);

  useEffect(() => {
    setIsVisible(api.isVisible);
    const disposable = api.onDidVisibilityChange((event) => {
      setIsVisible(event.isVisible);
    });
    return () => disposable.dispose();
  }, [api]);

  useEffect(() => {
    if (!params.initialCommand || ranInitialRef.current) return;
    ranInitialRef.current = true;
    void runTerminalCommandInTab({
      environmentId: params.environmentId,
      threadId: params.threadId,
      terminalId,
      cwd: params.worktreePath ?? params.cwd,
      worktreePath: params.worktreePath,
      command: params.initialCommand,
    });
  }, [
    params.initialCommand,
    params.environmentId,
    params.threadId,
    params.worktreePath,
    params.cwd,
    terminalId,
  ]);

  return (
    <div className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-background">
      <T3TerminalViewport
        advancedTypography={true}
        threadRef={threadRef}
        threadId={params.threadId}
        terminalId={terminalId}
        terminalLabel={api.title ?? "Terminal"}
        cwd={params.worktreePath ?? params.cwd}
        worktreePath={params.worktreePath}
        onSessionExited={() => {
          // Keep the tab open so output remains visible; user can close via tab X.
        }}
        autoFocus={true}
        visible={isVisible}
        keybindings={keybindings}
      />
    </div>
  );
}

export function DiffDockPane({ api, params }: IDockviewPanelProps<DockPaneParams>) {
  const promoted = usePromotedDraftRef(params.draftId ?? null);
  const worktreeKey = useWorkspaceDockTransferStore((s) => s.activeContext?.worktreeKey ?? null);
  const activeAgent = useWorkspaceActiveAgentStore((s) =>
    worktreeKey ? s.activeAgentByWorktreeKey[worktreeKey] : undefined,
  );

  useMemo(() => {
    if (params.draftId && promoted === null) {
      ensureWorkspaceDraftSession({
        environmentId: params.environmentId,
        projectId: params.projectId,
        worktreePath: params.worktreePath,
        branch: params.branch,
        workspaceKind: params.workspaceKind,
        threadId: params.threadId,
        draftId: params.draftId,
      });
    }
  }, [
    params.draftId,
    params.environmentId,
    params.projectId,
    params.worktreePath,
    params.branch,
    params.workspaceKind,
    params.threadId,
    promoted,
  ]);

  const effectiveThreadRef = useMemo(
    () => promoted ?? scopeThreadRef(params.environmentId, params.threadId),
    [promoted, params.environmentId, params.threadId],
  );
  const isStillDraft = Boolean(params.draftId) && promoted === null;
  const composerTarget = useMemo(
    () =>
      resolveActiveAgentComposerTarget(activeAgent, {
        environmentId: effectiveThreadRef.environmentId,
        threadId: effectiveThreadRef.threadId,
        ...(isStillDraft && params.draftId ? { draftId: params.draftId } : {}),
      }),
    [activeAgent, effectiveThreadRef, isStillDraft, params.draftId],
  );

  useEffect(() => {
    if (promoted && params.draftId) {
      api.updateParameters({
        threadId: promoted.threadId,
        draftId: undefined,
      });
    }
  }, [api, promoted, params.draftId]);

  return (
    <div className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-background">
      <T3DiffPanel
        mode="embedded"
        threadRef={composerTarget.draftId ? null : composerTarget.threadRef}
        composerDraftTarget={composerTarget.composerDraftTarget}
        workspaceMutationId={null}
        visible={true}
      />
    </div>
  );
}

export function FilesDockPane({ params }: IDockviewPanelProps<DockPaneParams>) {
  return (
    <div className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-background">
      <T3FileBrowserPanel
        environmentId={params.environmentId}
        cwd={params.worktreePath ?? params.cwd}
        projectName={params.projectName}
        selectedPath={null}
        selectedPathRevealId={0}
        onOpenFile={(relativePath) => params.onOpenFile?.(relativePath)}
        onOpenFilePreview={(relativePath) => params.onOpenFile?.(relativePath)}
        workspaceMutationId={null}
      />
    </div>
  );
}

export function FileDiffDockPane({ params }: IDockviewPanelProps<DockPaneParams>) {
  const effectiveCwd = params.worktreePath ?? params.cwd;
  const relativePath = params.relativePath ?? "";
  const resolvedTheme = useRenderedAppearance();
  const diffThemeName = useDiffThemeName(resolvedTheme);

  const [diffStyle, setDiffStyle] = useState<"split" | "unified">("unified");
  const [expandUnchanged, setExpandUnchanged] = useState(true);
  const [reloadSeq, setReloadSeq] = useState(0);
  const [loading, setLoading] = useState(true);
  const [data, setData] = useState<SingleFileDiffData | null>(null);

  useEffect(() => {
    if (!relativePath) {
      setLoading(false);
      setData(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    void loadSingleFileDiffContents({
      environmentId: params.environmentId,
      cwd: effectiveCwd,
      relativePath,
    })
      .then((res) => {
        if (!cancelled) {
          setData(res);
          setLoading(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setData(null);
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [params.environmentId, effectiveCwd, relativePath, reloadSeq]);

  const fileDiff = useMemo(() => {
    if (!data) return null;
    return parseDiffFromFile(
      { name: data.oldPath, contents: data.oldContents },
      { name: data.newPath, contents: data.newContents },
    );
  }, [data]);

  const lineStat = useMemo(() => (fileDiff ? getDiffLineStat([fileDiff]) : null), [fileDiff]);

  const items = useMemo(
    () =>
      fileDiff
        ? [
            {
              id: `file-diff:${relativePath}`,
              type: "diff" as const,
              fileDiff,
            },
          ]
        : [],
    [fileDiff, relativePath],
  );

  return (
    <div className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-background">
      {/* Compact single-file diff toolbar */}
      <div className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-background/95 px-3 text-xs">
        <div className="flex min-w-0 items-center gap-2">
          <FileDiffIcon className="size-3.5 shrink-0 text-muted-foreground" />
          <span
            className="truncate font-mono text-[11px] font-medium text-foreground"
            title={relativePath}
          >
            {relativePath}
          </span>
          {lineStat && (
            <span className="flex shrink-0 items-center gap-1.5 font-mono text-[11px] tabular-nums">
              {lineStat.additions > 0 && (
                <span className="text-emerald-500">+{lineStat.additions}</span>
              )}
              {lineStat.deletions > 0 && (
                <span className="text-rose-500">-{lineStat.deletions}</span>
              )}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => setExpandUnchanged((v) => !v)}
            title={
              expandUnchanged
                ? "Showing full file diff: click to collapse unchanged lines"
                : "Showing changed hunks: click to expand full file"
            }
            className={cn(
              "inline-flex h-6 cursor-pointer items-center gap-1 rounded px-1.5 text-[11px] transition hover:bg-accent hover:text-foreground",
              expandUnchanged ? "bg-accent/70 text-foreground" : "text-muted-foreground",
            )}
          >
            {expandUnchanged ? (
              <Maximize2Icon className="size-3" />
            ) : (
              <Minimize2Icon className="size-3" />
            )}
            <span>{expandUnchanged ? "Full file" : "Hunks"}</span>
          </button>

          <button
            type="button"
            onClick={() => setDiffStyle((s) => (s === "unified" ? "split" : "unified"))}
            title={diffStyle === "unified" ? "Switch to split diff" : "Switch to unified diff"}
            className="inline-flex size-6 cursor-pointer items-center justify-center rounded text-muted-foreground transition hover:bg-accent hover:text-foreground"
          >
            {diffStyle === "unified" ? (
              <Columns2Icon className="size-3.5" />
            ) : (
              <Rows3Icon className="size-3.5" />
            )}
          </button>

          <button
            type="button"
            onClick={() => setReloadSeq((n) => n + 1)}
            title="Refresh file diff"
            className="inline-flex size-6 cursor-pointer items-center justify-center rounded text-muted-foreground transition hover:bg-accent hover:text-foreground"
          >
            <RefreshCwIcon className="size-3" />
          </button>

          {params.onOpenFile && (
            <button
              type="button"
              onClick={() => params.onOpenFile?.(relativePath)}
              title="Open raw file view"
              className="inline-flex h-6 cursor-pointer items-center gap-1 rounded px-1.5 text-[11px] text-muted-foreground transition hover:bg-accent hover:text-foreground"
            >
              <FileTextIcon className="size-3" />
              <span>File</span>
            </button>
          )}
        </div>
      </div>

      {/* Diff body */}
      <div className="min-h-0 flex-1 overflow-auto">
        {loading ? (
          <div className="flex h-full items-center justify-center gap-2 text-xs text-muted-foreground">
            <Loader2Icon className="size-4 animate-spin" />
            <span>Loading diff for {relativePath}...</span>
          </div>
        ) : !fileDiff ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center text-xs text-muted-foreground">
            <p>No diff found for {relativePath}.</p>
            {params.onOpenFile && (
              <button
                type="button"
                onClick={() => params.onOpenFile?.(relativePath)}
                className="cursor-pointer rounded-md border border-border px-2.5 py-1 text-xs font-medium text-foreground transition hover:bg-accent"
              >
                Open Raw File
              </button>
            )}
          </div>
        ) : (
          <T3StyledDiffCodeView
            items={items}
            options={{
              theme: diffThemeName,
              diffStyle,
              diffIndicators: "bars",
              overflow: "scroll",
              disableFileHeader: true,
              expandUnchanged,
              preferredHighlighter: PREFERRED_HIGHLIGHTER,
            }}
          />
        )}
      </div>
    </div>
  );
}

export function FileDockPane({ params }: IDockviewPanelProps<DockPaneParams>) {
  const keybindings = usePrimaryKeybindings();
  const worktreeKey = useWorkspaceDockTransferStore((s) => s.activeContext?.worktreeKey ?? null);
  const activeAgent = useWorkspaceActiveAgentStore((s) =>
    worktreeKey ? s.activeAgentByWorktreeKey[worktreeKey] : undefined,
  );
  const composerTarget = useMemo(
    () =>
      resolveActiveAgentComposerTarget(activeAgent, {
        environmentId: params.environmentId,
        threadId: params.threadId,
        ...(params.draftId ? { draftId: params.draftId } : {}),
      }),
    [activeAgent, params.draftId, params.environmentId, params.threadId],
  );

  return (
    <div className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-background">
      <T3FilePreviewPanel
        environmentId={params.environmentId}
        cwd={params.worktreePath ?? params.cwd}
        projectName={params.projectName}
        projectId={params.projectId}
        relativePath={params.relativePath ?? null}
        threadRef={composerTarget.threadRef}
        composerDraftTarget={composerTarget.composerDraftTarget}
        keybindings={keybindings}
        availableEditors={[]}
        openInShortcutEnabled={false}
        revealLine={null}
        revealRequestId={0}
        onOpenFile={(relativePath) => params.onOpenFile?.(relativePath)}
        onNavigateFolder={() => {}}
        folderTrail={undefined}
        onPendingChange={() => {}}
        selectedFilePending={false}
        workspaceMutationId={null}
      />
    </div>
  );
}

const pendingPreviewTabByPanelId = new Map<string, Promise<string | null>>();

export function PreviewDockPane({ api, params }: IDockviewPanelProps<DockPaneParams>) {
  const promoted = usePromotedDraftRef(params.draftId ?? null);
  const threadRef = useMemo(
    () => promoted ?? scopeThreadRef(params.environmentId, params.threadId),
    [promoted, params.environmentId, params.threadId],
  );
  const previewState = useThreadPreviewState(threadRef);
  const [previewTabId, setPreviewTabId] = useState<string | null>(params.previewTabId ?? null);
  const [isVisible, setIsVisible] = useState(() => api.isVisible);
  const [failedToCreate, setFailedToCreate] = useState(false);

  useEffect(() => {
    setIsVisible(api.isVisible);
    const disposable = api.onDidVisibilityChange((event) => {
      setIsVisible(event.isVisible);
    });
    return () => disposable.dispose();
  }, [api]);

  useEffect(() => {
    if (promoted && params.draftId) {
      api.updateParameters({
        threadId: promoted.threadId,
        draftId: undefined,
      });
    }
  }, [api, promoted, params.draftId]);

  const isStalePersistedTab =
    previewTabId !== null && previewState.listLoaded && !(previewTabId in previewState.sessions);
  const needsSession = (previewTabId === null || isStalePersistedTab) && !failedToCreate;

  useEffect(() => {
    if (!needsSession) return;
    let cancelled = false;
    const inflightKey = `${api.id}:${threadRef.environmentId}:${threadRef.threadId}`;
    let promise = pendingPreviewTabByPanelId.get(inflightKey);
    if (!promise) {
      promise = openWorkspacePreviewTab(threadRef).finally(() => {
        pendingPreviewTabByPanelId.delete(inflightKey);
      });
      pendingPreviewTabByPanelId.set(inflightKey, promise);
    }
    void promise.then((nextTabId) => {
      if (cancelled) return;
      if (nextTabId) {
        setPreviewTabId(nextTabId);
        api.updateParameters({ previewTabId: nextTabId });
      } else {
        setFailedToCreate(true);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [api, needsSession, threadRef]);

  return (
    <div className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-background">
      {previewTabId ? (
        <T3PreviewPanel
          mode="embedded"
          threadRef={threadRef}
          tabId={previewTabId}
          visible={isVisible}
        />
      ) : failedToCreate ? (
        <T3PreviewPanel mode="embedded" threadRef={threadRef} visible={isVisible} />
      ) : (
        <div className="flex h-full items-center justify-center gap-2 text-xs text-muted-foreground">
          <Loader2Icon className="size-4 animate-spin" />
          <span>Opening browser tab...</span>
        </div>
      )}
    </div>
  );
}

const EMPTY_SHORTCUT_CONTEXT = () => ({
  terminalFocus: false,
  terminalOpen: false,
  previewFocus: false,
  previewOpen: false,
  rightPanelOpen: false,
  editableFocus: false,
  modelPickerOpen: false,
  usagePageOpen: false,
  isWeb: !isElectron,
  isDesktop: isElectron,
});

export function PullRequestDockPane({ params }: IDockviewPanelProps<DockPaneParams>) {
  const promoted = usePromotedDraftRef(params.draftId ?? null);
  const threadRef = useMemo(
    () => promoted ?? scopeThreadRef(params.environmentId, params.threadId),
    [promoted, params.environmentId, params.threadId],
  );
  const shell = useQuietThreadShell(threadRef);
  const pr = shell?.linkedPullRequest ?? shell?.branchPullRequest ?? shell?.pullRequests[0] ?? null;

  return (
    <div className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-background">
      {pr ? (
        <T3PullRequestDetailPanel
          environmentId={threadRef.environmentId}
          shortcutsEnabled={false}
          getShortcutContext={EMPTY_SHORTCUT_CONTEXT}
          threadRef={threadRef}
          reference={{
            projectId: params.projectId,
            ...("host" in pr && pr.host ? { host: pr.host } : {}),
            repository: pr.repository,
            number: pr.number,
          }}
          composerDraftTarget={params.draftId ?? threadRef}
        />
      ) : (
        <T3ThreadPullRequestsPanel threadRef={threadRef} />
      )}
    </div>
  );
}

export function LinkedItemsDockPane({ params }: IDockviewPanelProps<DockPaneParams>) {
  const promoted = usePromotedDraftRef(params.draftId ?? null);
  const threadRef = useMemo(
    () => promoted ?? scopeThreadRef(params.environmentId, params.threadId),
    [promoted, params.environmentId, params.threadId],
  );

  return (
    <div className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-background">
      <T3ThreadPullRequestsPanel threadRef={threadRef} />
    </div>
  );
}

export function DeviceDockPane({ api, params }: IDockviewPanelProps<DockPaneParams>) {
  const promoted = usePromotedDraftRef(params.draftId ?? null);
  const threadRef = useMemo(
    () => promoted ?? scopeThreadRef(params.environmentId, params.threadId),
    [promoted, params.environmentId, params.threadId],
  );
  const surface = useMemo<Extract<RightPanelSurface, { kind: "device" }>>(
    () => ({ id: `device:${api.id}`, kind: "device" }),
    [api.id],
  );

  return (
    <div className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-background">
      <T3DevicePanel
        mode="embedded"
        threadRef={threadRef}
        surface={surface}
        visible={true}
        onDismissSetup={() => api.close()}
      />
    </div>
  );
}

export function SubagentsDockPane({ api, params }: IDockviewPanelProps<DockPaneParams>) {
  const promoted = usePromotedDraftRef(params.draftId ?? null);
  const threadRef = useMemo(
    () => promoted ?? scopeThreadRef(params.environmentId, params.threadId),
    [promoted, params.environmentId, params.threadId],
  );

  useEffect(() => {
    if (promoted && params.draftId) {
      api.updateParameters({
        threadId: promoted.threadId,
        draftId: undefined,
      });
    }
  }, [api, promoted, params.draftId]);

  return (
    <div className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-background">
      <T3ThreadSubagentsPanel threadRef={threadRef} />
    </div>
  );
}

function PaneKindIcon({ kind }: { kind: DockPaneKind }) {
  switch (kind) {
    case "agent":
      return <MessagesSquareIcon className="size-3.5 shrink-0" />;
    case "side-chat":
      return <MessageSquareMoreIcon className="size-3.5 shrink-0" />;
    case "terminal":
      return <TerminalSquareIcon className="size-3.5 shrink-0" />;
    case "file-diff":
    case "diff":
      return <FileDiffIcon className="size-3.5 shrink-0" />;
    case "files":
      return <FilesIcon className="size-3.5 shrink-0" />;
    case "file":
      return <FileTextIcon className="size-3.5 shrink-0" />;
    case "preview":
      return <Globe2Icon className="size-3.5 shrink-0" />;
    case "pull-request":
      return <GitPullRequestIcon className="size-3.5 shrink-0" />;
    case "linked-items":
      return <Link2Icon className="size-3.5 shrink-0" />;
    case "device":
      return <SmartphoneIcon className="size-3.5 shrink-0" />;
    case "subagents":
      return <BotIcon className="size-3.5 shrink-0" />;
  }
}

const EMPTY_SUB_WORKSPACES: ReadonlyArray<PersistedSubWorkspace> = [];
const DEFAULT_AGENT_TAB_TITLES = new Set(["", "Agent", "Side chat", "New thread"]);

function closeDockPanelResources(
  panelId: string,
  params: Partial<DockPaneParams> | undefined,
): void {
  if (!params?.environmentId || !params.threadId) return;
  if (params.kind === "agent" || params.kind === "side-chat") {
    if (!params.draftId) {
      void settleWorkspaceThread({
        environmentId: params.environmentId,
        threadId: params.threadId,
      });
    }
    return;
  }
  if (params.kind === "terminal") {
    const terminalId = params.terminalId ?? `term-${panelId}`;
    void closeWorkspaceTerminalTab({
      environmentId: params.environmentId,
      threadId: params.threadId,
      terminalId,
    });
    return;
  }
  if (params.kind === "preview" && params.previewTabId) {
    void closeWorkspacePreviewTab({
      environmentId: params.environmentId,
      threadId: params.threadId,
      tabId: params.previewTabId,
    });
  }
}

export function WorkspaceDockTab({ api, params }: IDockviewPanelHeaderProps<DockPaneParams>) {
  const activeContext = useWorkspaceDockTransferStore((s) => s.activeContext);
  const subWorkspaces = useWorkspaceRegistryStore((s) =>
    activeContext
      ? (s.subWorkspacesByWorktreeKey?.[activeContext.worktreeKey] ?? EMPTY_SUB_WORKSPACES)
      : EMPTY_SUB_WORKSPACES,
  );
  const isAgentTab = params.kind === "agent" || params.kind === "side-chat";
  const promoted = usePromotedDraftRef(isAgentTab ? (params.draftId ?? null) : null);
  const statusThreadRef = useMemo<ScopedThreadRef | null>(() => {
    if (!isAgentTab) return null;
    if (promoted) return promoted;
    if (params.draftId) return null;
    return scopeThreadRef(params.environmentId, params.threadId);
  }, [isAgentTab, promoted, params.draftId, params.environmentId, params.threadId]);
  const threadStatus = useWorkspaceThreadStatus(statusThreadRef);
  const threadShell = useQuietThreadShell(statusThreadRef);
  const [title, setTitle] = useState(api.title ?? "");
  const [isRenaming, setIsRenaming] = useState(false);
  const [draftTitle, setDraftTitle] = useState("");
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const lastSyncedThreadTitleRef = useRef<string | null>(null);

  useEffect(() => {
    setTitle(api.title ?? "");
    const disposable = api.onDidTitleChange((e) => {
      setTitle(e.title ?? "");
    });
    return () => disposable.dispose();
  }, [api]);

  useEffect(() => {
    if (!isAgentTab || params.customTitle || isRenaming) return;
    const serverTitle = threadShell?.title?.trim() ?? "";
    if (!serverTitle || serverTitle === "New thread") return;

    const currentTitle = (api.title ?? "").trim();
    const canAutoUpdate =
      DEFAULT_AGENT_TAB_TITLES.has(currentTitle) ||
      currentTitle === lastSyncedThreadTitleRef.current ||
      currentTitle === serverTitle;

    if (!canAutoUpdate) return;

    lastSyncedThreadTitleRef.current = serverTitle;
    if (currentTitle !== serverTitle) {
      api.setTitle(serverTitle);
      setTitle(serverTitle);
    }
  }, [api, isAgentTab, isRenaming, params.customTitle, threadShell?.title]);

  useEffect(() => {
    if (!menuPos) return;
    const onCloseAll = (e: Event) => {
      const detail = (e as CustomEvent<{ source?: string }>).detail;
      if (detail?.source !== `tab-menu-${api.id}`) {
        setMenuPos(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuPos(null);
    };
    window.addEventListener(CLOSE_WORKSPACE_POPOVERS_EVENT, onCloseAll);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener(CLOSE_WORKSPACE_POPOVERS_EVENT, onCloseAll);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [api.id, menuPos]);

  useEffect(() => {
    if (isRenaming) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [isRenaming]);

  const startRename = () => {
    setMenuPos(null);
    setDraftTitle(title);
    setIsRenaming(true);
  };

  const commitRename = () => {
    const trimmed = draftTitle.trim();
    if (trimmed && trimmed !== title) {
      api.updateParameters({ customTitle: true });
      api.setTitle(trimmed);
      setTitle(trimmed);
    }
    setIsRenaming(false);
  };

  const cancelRename = () => {
    setIsRenaming(false);
  };

  const closeThis = () => {
    setMenuPos(null);
    if (statusThreadRef) {
      const { draftId: _draftId, ...restParams } = params;
      closeDockPanelResources(api.id, {
        ...restParams,
        environmentId: statusThreadRef.environmentId,
        threadId: statusThreadRef.threadId,
      });
    } else {
      closeDockPanelResources(api.id, params);
    }
    api.close();
  };

  const closeOthers = () => {
    setMenuPos(null);
    const siblings = [...api.group.panels];
    for (const panel of siblings) {
      if (panel.id !== api.id) {
        closeDockPanelResources(panel.id, panel.params as Partial<DockPaneParams> | undefined);
        panel.api.close();
      }
    }
  };

  const closeAll = () => {
    setMenuPos(null);
    const siblings = [...api.group.panels];
    for (const panel of siblings) {
      closeDockPanelResources(panel.id, panel.params as Partial<DockPaneParams> | undefined);
      panel.api.close();
    }
  };

  const moveTargets = useMemo(() => {
    if (!activeContext) return [];
    const targets: Array<{
      readonly id: string | null;
      readonly label: string;
      readonly isRoot: boolean;
    }> = [];
    if (activeContext.activeSubId !== null) {
      targets.push({
        id: null,
        label: activeContext.worktreeLabel,
        isRoot: true,
      });
    }
    for (const sub of subWorkspaces) {
      if (sub.id !== activeContext.activeSubId) {
        targets.push({
          id: sub.id,
          label: sub.name,
          isRoot: false,
        });
      }
    }
    return targets;
  }, [activeContext, subWorkspaces]);

  return (
    <>
      <div
        onMouseDown={(e) => {
          if (e.button === 1) {
            e.preventDefault();
          }
        }}
        onAuxClick={(e) => {
          if (e.button === 1) {
            e.preventDefault();
            e.stopPropagation();
            closeThis();
          }
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          dispatchCloseWorkspacePopovers(`tab-menu-${api.id}`);
          setMenuPos({ x: e.clientX, y: e.clientY });
        }}
        className="t3-dock-tab-pill group/tab flex h-[26px] max-w-44 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs select-none"
      >
        {/* Classic UI behavior: X replaces the tab icon on hover so there's no trailing empty space */}
        <span className="inline-flex size-3.5 shrink-0 items-center justify-center">
          <span className="inline-flex group-hover/tab:hidden">
            <PaneKindIcon kind={params.kind} />
          </span>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              closeThis();
            }}
            title={`Close ${title}`}
            className="hidden size-3.5 cursor-pointer items-center justify-center rounded text-current opacity-80 transition hover:bg-background/30 hover:opacity-100 group-hover/tab:inline-flex"
          >
            <XIcon className="size-3" />
          </button>
        </span>

        {isRenaming ? (
          <input
            ref={inputRef}
            type="text"
            draggable={false}
            value={draftTitle}
            onChange={(e) => setDraftTitle(e.target.value)}
            onMouseDown={(e) => e.stopPropagation()}
            onDragStart={(e) => {
              e.preventDefault();
              e.stopPropagation();
            }}
            onClick={(e) => e.stopPropagation()}
            onBlur={commitRename}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Enter") {
                e.preventDefault();
                commitRename();
              } else if (e.key === "Escape") {
                e.preventDefault();
                cancelRename();
              }
            }}
            className="h-4.5 w-24 rounded border border-ring bg-background px-1 text-xs font-medium text-foreground focus:outline-none"
          />
        ) : (
          <span
            className="truncate font-medium"
            title={threadStatus ? `${title} (${threadStatus.label})` : title}
          >
            {title}
          </span>
        )}

        {!isRenaming && threadStatus && (
          <span
            title={threadStatus.label}
            aria-label={threadStatus.label}
            className={cn(
              "size-2 shrink-0 rounded-full",
              threadStatus.dotClass,
              threadStatus.pulse && "animate-pulse",
            )}
          />
        )}
      </div>

      {menuPos &&
        typeof document !== "undefined" &&
        createPortal(
          <>
            <div
              className="fixed inset-0 z-50"
              onClick={() => setMenuPos(null)}
              onContextMenu={(e) => {
                e.preventDefault();
                setMenuPos(null);
              }}
            />
            <div
              style={{
                left: Math.min(menuPos.x, window.innerWidth - 196),
                top: Math.min(
                  menuPos.y,
                  window.innerHeight -
                    (148 + (moveTargets.length > 0 ? 34 + moveTargets.length * 28 : 0)),
                ),
              }}
              className="fixed z-50 w-46 rounded-md border border-border bg-popover p-1 text-popover-foreground shadow-xl"
            >
              <button
                type="button"
                onClick={startRename}
                className="flex w-full cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-left text-xs transition hover:bg-accent hover:text-accent-foreground"
              >
                <PencilIcon className="size-3.5 text-muted-foreground" />
                <span>Rename</span>
              </button>
              {moveTargets.length > 0 && (
                <>
                  <div className="my-1 h-px bg-border/60" />
                  <div className="px-2 py-1 text-[10px] font-medium tracking-wide text-muted-foreground uppercase">
                    Move to
                  </div>
                  {moveTargets.map((target) => (
                    <button
                      key={target.id ?? "__root__"}
                      type="button"
                      onClick={() => {
                        setMenuPos(null);
                        moveActivePanelToSubWorkspace(api.id, target.id);
                      }}
                      className="flex w-full cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-left text-xs transition hover:bg-accent hover:text-accent-foreground"
                    >
                      {target.isRoot ? (
                        <GitBranchIcon className="size-3.5 shrink-0 text-emerald-500" />
                      ) : (
                        <LayersIcon className="size-3.5 shrink-0 text-muted-foreground" />
                      )}
                      <span className="truncate">{target.label}</span>
                    </button>
                  ))}
                </>
              )}
              <div className="my-1 h-px bg-border/60" />
              <button
                type="button"
                onClick={closeThis}
                className="flex w-full cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-left text-xs transition hover:bg-accent hover:text-accent-foreground"
              >
                <XIcon className="size-3.5 text-muted-foreground" />
                <span>Close</span>
              </button>
              {api.group.panels.length > 1 && (
                <>
                  <button
                    type="button"
                    onClick={closeOthers}
                    className="flex w-full cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-left text-xs transition hover:bg-accent hover:text-accent-foreground"
                  >
                    <span className="w-3.5" />
                    <span>Close others</span>
                  </button>
                  <button
                    type="button"
                    onClick={closeAll}
                    className="flex w-full cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-destructive transition hover:bg-destructive/15"
                  >
                    <span className="w-3.5" />
                    <span>Close all</span>
                  </button>
                </>
              )}
            </div>
          </>,
          document.body,
        )}
    </>
  );
}

export interface GroupAddCallbacks {
  readonly onAddInGroup: (
    kind: Exclude<DockPaneKind, "file" | "file-diff">,
    groupId: string,
    containerApi: DockviewApi,
  ) => void;
  readonly onApiSeen?: (containerApi: DockviewApi) => void;
}

export function createGroupRightHeaderActions(callbacks: GroupAddCallbacks) {
  return function WorkspaceGroupActions({ group, containerApi }: IDockviewHeaderActionsProps) {
    const [open, setOpen] = useState(false);

    useEffect(() => {
      callbacks.onApiSeen?.(containerApi);
    }, [containerApi]);

    useEffect(() => {
      const onCloseAll = (e: Event) => {
        const detail = (e as CustomEvent<{ source?: string }>).detail;
        if (detail?.source !== `group-add-${group.id}`) {
          setOpen(false);
        }
      };
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === "Escape") setOpen(false);
      };
      window.addEventListener(CLOSE_WORKSPACE_POPOVERS_EVENT, onCloseAll);
      window.addEventListener("keydown", onKeyDown);
      return () => {
        window.removeEventListener(CLOSE_WORKSPACE_POPOVERS_EVENT, onCloseAll);
        window.removeEventListener("keydown", onKeyDown);
      };
    }, [group.id]);

    const items: ReadonlyArray<{
      kind: Exclude<DockPaneKind, "file" | "file-diff">;
      label: string;
    }> = [
      { kind: "agent", label: "Agent Chat" },
      { kind: "preview", label: "Browser" },
      { kind: "terminal", label: "Terminal" },
      { kind: "files", label: "Files" },
      { kind: "diff", label: "Diff" },
      { kind: "pull-request", label: "Pull request" },
      { kind: "linked-items", label: "Linked items" },
      { kind: "device", label: "Device" },
      { kind: "subagents", label: "Subagents" },
      { kind: "side-chat", label: "Side chat" },
    ];

    return (
      <div className="relative flex h-full items-center px-1">
        <button
          type="button"
          onClick={() =>
            setOpen((v) => {
              const next = !v;
              if (next) dispatchCloseWorkspacePopovers(`group-add-${group.id}`);
              return next;
            })
          }
          title="Add tab to this pane"
          className="inline-flex size-6 cursor-pointer items-center justify-center rounded text-muted-foreground transition hover:bg-accent hover:text-foreground"
        >
          <PlusIcon className="size-3.5" />
        </button>

        {open && (
          <>
            <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
            <div className="absolute top-full left-0 z-50 mt-1 w-36 rounded-md border border-border bg-popover p-1 text-popover-foreground shadow-lg">
              {items.map((item) => (
                <button
                  key={item.kind}
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    callbacks.onAddInGroup(item.kind, group.id, containerApi);
                  }}
                  className={cn(
                    "flex w-full cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-left text-xs transition hover:bg-accent hover:text-accent-foreground",
                  )}
                >
                  <PaneKindIcon kind={item.kind} />
                  <span>{item.label}</span>
                </button>
              ))}
            </div>
          </>
        )}
      </div>
    );
  };
}

export function createWorkspaceWatermark(callbacks: {
  readonly onAdd: (
    kind: Exclude<DockPaneKind, "file" | "file-diff">,
    containerApi: DockviewApi,
  ) => void;
  readonly onApiSeen?: (containerApi: DockviewApi) => void;
}) {
  const primarySurfaces: ReadonlyArray<{
    kind: Exclude<DockPaneKind, "file" | "file-diff">;
    label: string;
  }> = [
    { kind: "agent", label: "Agent Chat" },
    { kind: "terminal", label: "Terminal" },
    { kind: "diff", label: "Diff" },
    { kind: "files", label: "Files" },
    { kind: "preview", label: "Browser" },
  ];

  const secondarySurfaces: ReadonlyArray<{
    kind: Exclude<DockPaneKind, "file" | "file-diff">;
    label: string;
  }> = [
    { kind: "pull-request", label: "Pull request" },
    { kind: "linked-items", label: "Linked items" },
    { kind: "device", label: "Device" },
    { kind: "subagents", label: "Subagents" },
    { kind: "side-chat", label: "Side chat" },
  ];

  return function WorkspaceEmptyWatermark({ containerApi }: IWatermarkPanelProps) {
    useEffect(() => {
      callbacks.onApiSeen?.(containerApi);
    }, [containerApi]);

    return (
      <div className="flex h-full w-full flex-col bg-background select-none">
        {/* Keep Electron frameless window draggable when all tabs are closed */}
        <div className="t3-dock-empty-drag-strip h-[var(--workspace-topbar-height,36px)] w-full shrink-0" />

        <div className="flex flex-1 flex-col items-center justify-center gap-4 px-6 pb-10">
          <div className="text-center">
            <h2 className="text-sm font-semibold text-foreground">Open a surface</h2>
            <p className="mt-1 text-xs text-muted-foreground">
              Pick a tab to open in this workspace, or use the quick launchers on the bottom bar.
            </p>
          </div>

          <div className="flex flex-wrap items-center justify-center gap-2">
            {primarySurfaces.map((item) => (
              <button
                key={item.kind}
                type="button"
                onClick={() => callbacks.onAdd(item.kind, containerApi)}
                className="inline-flex cursor-pointer items-center gap-2 rounded-lg border border-border/70 bg-card/60 px-3 py-2 text-xs font-medium text-foreground transition hover:border-border hover:bg-accent"
              >
                <PaneKindIcon kind={item.kind} />
                <span>{item.label}</span>
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center justify-center gap-1.5">
            {secondarySurfaces.map((item) => (
              <button
                key={item.kind}
                type="button"
                onClick={() => callbacks.onAdd(item.kind, containerApi)}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1.5 text-[11px] text-muted-foreground transition hover:bg-accent hover:text-foreground"
              >
                <PaneKindIcon kind={item.kind} />
                <span>{item.label}</span>
              </button>
            ))}
          </div>
        </div>
      </div>
    );
  };
}

export const DOCK_COMPONENTS = {
  agent: AgentDockPane,
  "side-chat": AgentDockPane,
  terminal: TerminalDockPane,
  diff: DiffDockPane,
  files: FilesDockPane,
  file: FileDockPane,
  "file-diff": FileDiffDockPane,
  preview: PreviewDockPane,
  "pull-request": PullRequestDockPane,
  "linked-items": LinkedItemsDockPane,
  device: DeviceDockPane,
  subagents: SubagentsDockPane,
};

export const DOCK_TAB_COMPONENTS = {
  default: WorkspaceDockTab,
};
