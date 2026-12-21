import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  type ReactNode,
} from "react";
import {
  DockviewReact,
  type DockviewApi,
  type DockviewReadyEvent,
  type SerializedDockview,
} from "dockview-react";

import { cn } from "../lib/utils";
import "./dockviewTheme.css";
import {
  createStandaloneWorkspaceDraft,
  ensureWorkspaceDraftSession,
  isElectron,
  scopedThreadKey,
  scopeThreadRef,
  selectActiveRightPanelSurface,
  ThreadId,
  useRightPanelStore,
  type DraftId,
  type ScopedThreadRef,
  type WorktreeWorkspace,
} from "./t3Adapter";
import { useWorkspaceRegistryStore } from "./workspaceRegistryStore";
import {
  buildWorkspaceLayoutKey,
  consumePendingTransferredPanels,
  queueTransferredPanel,
  registerActiveDockMoveHandler,
  useWorkspaceDockTransferStore,
} from "./workspaceDockTransfer";
import {
  createGroupRightHeaderActions,
  createWorkspaceWatermark,
  DOCK_COMPONENTS,
  DOCK_TAB_COMPONENTS,
  WorkspaceDockTab,
  type DockPaneKind,
  type DockPaneParams,
} from "./WorkspaceDockPanes";

const DOCK_STORAGE_PREFIX = "t3code:workspace-shell:dockview:v1:";

function loadSavedLayout(workspaceKey: string): SerializedDockview | null {
  try {
    const raw = window.localStorage.getItem(DOCK_STORAGE_PREFIX + workspaceKey);
    if (!raw) return null;
    return JSON.parse(raw) as SerializedDockview;
  } catch {
    return null;
  }
}

function saveLayout(workspaceKey: string, api: DockviewApi): void {
  try {
    const json = api.toJSON();
    // Strip non-serializable callback functions and one-shot commands before persisting.
    for (const panel of Object.values(json.panels)) {
      if (panel.params && typeof panel.params === "object") {
        const {
          onOpenFile: _f,
          onOpenDiff: _d,
          onOpenTerminal: _t,
          initialCommand: _ic,
          ...serializable
        } = panel.params as Record<string, unknown>;
        panel.params = serializable;
      }
    }
    window.localStorage.setItem(
      DOCK_STORAGE_PREFIX + workspaceKey,
      JSON.stringify(json),
    );
  } catch {
    // Ignore storage quota / serialization errors.
  }
}

function shortId(): string {
  return Math.random().toString(36).slice(2, 7);
}

function fileBasename(relativePath: string): string {
  const parts = relativePath.split(/[\\/]/);
  return parts[parts.length - 1] || relativePath;
}

export interface WorkspaceDockController {
  openTab: (
    kind: Exclude<DockPaneKind, "file" | "file-diff">,
    options?: {
      groupId?: string;
      direction?: "right" | "below" | "within";
      title?: string;
      initialCommand?: string;
      initialPrompt?: string | null;
      api?: DockviewApi;
    },
  ) => void;
  openFileTab: (relativePath: string, groupId?: string) => void;
  openFileDiffTab: (relativePath: string, groupId?: string) => void;
  focusAgentThread: (threadId: ThreadId, title: string) => void;
}

const WorkspaceDockControllerContext =
  createContext<WorkspaceDockController | null>(null);

export function useWorkspaceDockController(): WorkspaceDockController | null {
  return useContext(WorkspaceDockControllerContext);
}

export function WorkspaceDockProvider({
  workspace,
  children,
}: {
  workspace: WorktreeWorkspace | null;
  children: ReactNode;
}) {
  const activeSubId = useWorkspaceRegistryStore((s) =>
    workspace
      ? (s.activeSubWorkspaceByWorktreeKey?.[workspace.key] ?? null)
      : null,
  );
  const layoutKey = workspace
    ? buildWorkspaceLayoutKey(workspace.key, activeSubId)
    : null;

  const apiRef = useRef<DockviewApi | null>(null);
  const layoutDisposableRef = useRef<{ dispose: () => void } | null>(null);
  const workspaceRef = useRef<WorktreeWorkspace | null>(workspace);
  workspaceRef.current = workspace;
  const layoutKeyRef = useRef<string | null>(layoutKey);
  layoutKeyRef.current = layoutKey;
  const activeSubIdRef = useRef<string | null>(activeSubId);
  activeSubIdRef.current = activeSubId;

  const terminalCounterRef = useRef(1);

  const registerLiveApi = useCallback((api: DockviewApi) => {
    if (apiRef.current !== api) {
      apiRef.current = api;
      layoutDisposableRef.current?.dispose();
      const disposables: Array<{ dispose: () => void }> = [];
      const persistNow = () => {
        const key = layoutKeyRef.current;
        if (key) saveLayout(key, api);
      };
      const watchPanelTitle = (panel: (typeof api.panels)[number]) => {
        disposables.push(panel.api.onDidTitleChange(persistNow));
      };
      for (const panel of api.panels) {
        watchPanelTitle(panel);
      }
      disposables.push(api.onDidAddPanel(watchPanelTitle));
      disposables.push(api.onDidLayoutChange(persistNow));
      disposables.push(
        api.onWillDragPanel((event) => {
          const ws = workspaceRef.current;
          if (!ws) return;
          useWorkspaceDockTransferStore.getState().setDraggingTab({
            worktreeKey: ws.key,
            sourceSubId: activeSubIdRef.current,
            panelId: event.panel.id,
            title: event.panel.title ?? event.panel.id,
          });
        }),
      );
      layoutDisposableRef.current = {
        dispose: () => {
          for (const d of disposables) d.dispose();
        },
      };
    }
  }, []);

  const resolveWorkspaceThreadContext = useCallback(
    (ws: WorktreeWorkspace): { threadId: ThreadId; draftId?: DraftId } => {
      const existingServer = ws.threads[0]?.id;
      if (existingServer) return { threadId: existingServer };

      // Reuse an existing draft panel in this Dockview if one is open
      const api = apiRef.current;
      if (api) {
        for (const panel of api.panels) {
          const params = panel.params as Partial<DockPaneParams> | undefined;
          if (params?.draftId && params?.threadId) {
            return { threadId: params.threadId, draftId: params.draftId };
          }
        }
      }

      // Otherwise create a real draft bound to this worktree so DiffPanel / PreviewPanel resolve cwd
      const draft = createStandaloneWorkspaceDraft(ws);
      return { threadId: draft.threadId, draftId: draft.draftId };
    },
    [],
  );

  const attachCallbacks = useCallback(
    (
      base: Omit<DockPaneParams, "onOpenFile" | "onOpenDiff" | "onOpenTerminal">,
      openFile: (relativePath: string) => void,
      openTab: (kind: Exclude<DockPaneKind, "file" | "file-diff">) => void,
    ): DockPaneParams => ({
      ...base,
      onOpenFile: openFile,
      onOpenDiff: () => openTab("diff"),
      onOpenTerminal: () => openTab("terminal"),
    }),
    [],
  );

  const openFileTab = useCallback(
    (relativePath: string, groupId?: string) => {
      const api = apiRef.current;
      const ws = workspaceRef.current;
      if (!api || !ws) return;

      const id = `file:${relativePath}`;
      const existing = api.getPanel(id);
      if (existing) {
        existing.api.setActive();
        return;
      }

      const ctx = resolveWorkspaceThreadContext(ws);
      const params: DockPaneParams = {
        kind: "file",
        environmentId: ws.environmentId,
        projectId: ws.projectId,
        projectName: ws.projectName,
        cwd: ws.projectCwd,
        worktreePath: ws.worktreePath,
        branch: ws.branch,
        workspaceKind: ws.kind,
        threadId: ctx.threadId,
        ...(ctx.draftId ? { draftId: ctx.draftId } : {}),
        relativePath,
        onOpenFile: (nextPath) => openFileTab(nextPath, groupId),
      };

      api.addPanel<DockPaneParams>({
        id,
        component: "file",
        title: fileBasename(relativePath),
        params,
        ...(groupId ? { position: { referenceGroup: groupId } } : {}),
      });
    },
    [resolveWorkspaceThreadContext],
  );

  const openFileDiffTab = useCallback(
    (relativePath: string, groupId?: string) => {
      const api = apiRef.current;
      const ws = workspaceRef.current;
      if (!api || !ws) return;

      const id = `file-diff:${relativePath}`;
      const existing = api.getPanel(id);
      if (existing) {
        existing.api.setActive();
        return;
      }

      const ctx = resolveWorkspaceThreadContext(ws);
      api.addPanel<DockPaneParams>({
        id,
        component: "file-diff",
        title: fileBasename(relativePath),
        params: attachCallbacks(
          {
            kind: "file-diff",
            environmentId: ws.environmentId,
            projectId: ws.projectId,
            projectName: ws.projectName,
            cwd: ws.projectCwd,
            worktreePath: ws.worktreePath,
            branch: ws.branch,
            workspaceKind: ws.kind,
            threadId: ctx.threadId,
            ...(ctx.draftId ? { draftId: ctx.draftId } : {}),
            relativePath,
          },
          (p) => openFileTab(p, groupId),
          () => {},
        ),
        ...(groupId ? { position: { referenceGroup: groupId } } : {}),
      });
    },
    [attachCallbacks, openFileTab, resolveWorkspaceThreadContext],
  );

  const openTab = useCallback(
    (
      kind: Exclude<DockPaneKind, "file" | "file-diff">,
      options?: {
        groupId?: string;
        direction?: "right" | "below" | "within";
        title?: string;
        initialCommand?: string;
        initialPrompt?: string | null;
        api?: DockviewApi;
      },
    ) => {
      if (options?.api) {
        registerLiveApi(options.api);
      }
      const api = options?.api ?? apiRef.current;
      const ws = workspaceRef.current;
      if (!api || !ws) return;

      const position = options?.groupId
        ? {
            referenceGroup: options.groupId,
            ...(options.direction && options.direction !== "within"
              ? { direction: options.direction }
              : {}),
          }
        : options?.direction && options.direction !== "within" && api.activeGroup
          ? { referenceGroup: api.activeGroup.id, direction: options.direction }
          : undefined;

      if (kind === "agent" || kind === "side-chat") {
        const draft = createStandaloneWorkspaceDraft(ws, options?.initialPrompt);
        const id = `${kind}:draft:${draft.draftId}`;
        api.addPanel<DockPaneParams>({
          id,
          component: kind,
          title: options?.title ?? (kind === "side-chat" ? "Side chat" : "Agent"),
          params: attachCallbacks(
            {
              kind,
              environmentId: ws.environmentId,
              projectId: ws.projectId,
              projectName: ws.projectName,
              cwd: ws.projectCwd,
              worktreePath: ws.worktreePath,
              branch: ws.branch,
              workspaceKind: ws.kind,
              threadId: draft.threadId,
              draftId: draft.draftId,
            },
            (p) => openFileTab(p, options?.groupId),
            (k) => openTab(k),
          ),
          ...(position ? { position } : {}),
        });
        return;
      }

      if (kind === "terminal") {
        const ctx = resolveWorkspaceThreadContext(ws);
        const n = terminalCounterRef.current++;
        const uniqueTermId = `term-ws-${shortId()}`;
        const id = `terminal:${uniqueTermId}`;
        api.addPanel<DockPaneParams>({
          id,
          component: "terminal",
          title: options?.title ?? (n === 1 ? "Terminal" : `Terminal ${n}`),
          params: attachCallbacks(
            {
              kind: "terminal",
              environmentId: ws.environmentId,
              projectId: ws.projectId,
              projectName: ws.projectName,
              cwd: ws.projectCwd,
              worktreePath: ws.worktreePath,
              branch: ws.branch,
              workspaceKind: ws.kind,
              threadId: ctx.threadId,
              ...(ctx.draftId ? { draftId: ctx.draftId } : {}),
              terminalId: uniqueTermId,
              ...(options?.initialCommand
                ? { initialCommand: options.initialCommand }
                : {}),
            },
            (p) => openFileTab(p, options?.groupId),
            (k) => openTab(k),
          ),
          ...(position ? { position } : {}),
        });
        return;
      }

      // diff | files | preview — if opening without explicit groupId and one already exists for diff, focus it
      if (kind === "diff" && !options?.groupId) {
        const existingDiff = api.panels.find(
          (p) => (p.params as Partial<DockPaneParams> | undefined)?.kind === "diff",
        );
        if (existingDiff) {
          existingDiff.api.setActive();
          return;
        }
      }

      const ctx = resolveWorkspaceThreadContext(ws);
      const titleMap: Record<
        "diff" | "files" | "preview" | "pull-request" | "linked-items" | "device" | "subagents",
        string
      > = {
        diff: "Diff",
        files: "Files",
        preview: "Browser",
        "pull-request": "Pull request",
        "linked-items": "Linked items",
        device: "Device",
        subagents: "Subagents",
      };
      const id = `${kind}:${shortId()}`;
      api.addPanel<DockPaneParams>({
        id,
        component: kind,
        title: options?.title ?? titleMap[kind],
        params: attachCallbacks(
          {
            kind,
            environmentId: ws.environmentId,
            projectId: ws.projectId,
            projectName: ws.projectName,
            cwd: ws.projectCwd,
            worktreePath: ws.worktreePath,
            branch: ws.branch,
            workspaceKind: ws.kind,
            threadId: ctx.threadId,
            ...(ctx.draftId ? { draftId: ctx.draftId } : {}),
          },
          (p) => openFileTab(p, options?.groupId),
          (k) => openTab(k),
        ),
        ...(position ? { position } : {}),
      });
    },
    [attachCallbacks, openFileTab, registerLiveApi, resolveWorkspaceThreadContext],
  );

  const focusAgentThread = useCallback(
    (threadId: ThreadId, title: string) => {
      const api = apiRef.current;
      const ws = workspaceRef.current;
      if (!api || !ws) return;

      const id = `agent:server:${threadId}`;
      const existing = api.getPanel(id);
      if (existing) {
        existing.api.setActive();
        return;
      }

      api.addPanel<DockPaneParams>({
        id,
        component: "agent",
        title: title || "Agent",
        params: attachCallbacks(
          {
            kind: "agent",
            environmentId: ws.environmentId,
            projectId: ws.projectId,
            projectName: ws.projectName,
            cwd: ws.projectCwd,
            worktreePath: ws.worktreePath,
            branch: ws.branch,
            workspaceKind: ws.kind,
            threadId,
          },
          (p) => openFileTab(p),
          (k) => openTab(k),
        ),
      });
    },
    [attachCallbacks, openFileTab, openTab],
  );

  const movePanelToSubWorkspace = useCallback(
    (panelId: string, targetSubId: string | null): boolean => {
      const api = apiRef.current;
      const ws = workspaceRef.current;
      if (!api || !ws) return false;
      if (activeSubIdRef.current === targetSubId) return false;

      const panel = api.getPanel(panelId);
      if (!panel) return false;

      const rawParams = panel.params as Partial<DockPaneParams> | undefined;
      if (!rawParams?.kind) return false;

      const {
        onOpenFile: _f,
        onOpenDiff: _d,
        onOpenTerminal: _t,
        initialCommand: _ic,
        ...serializableParams
      } = rawParams as DockPaneParams;

      const targetLayoutKey = buildWorkspaceLayoutKey(ws.key, targetSubId);
      queueTransferredPanel(targetLayoutKey, {
        id: panel.id,
        component: rawParams.kind,
        title: panel.title ?? panel.id,
        params: serializableParams,
      });

      panel.api.close();
      return true;
    },
    [],
  );

  const controller = useMemo<WorkspaceDockController>(
    () => ({ openTab, openFileTab, openFileDiffTab, focusAgentThread }),
    [openTab, openFileTab, openFileDiffTab, focusAgentThread],
  );

  const rightHeaderActions = useMemo(
    () =>
      createGroupRightHeaderActions({
        onAddInGroup: (kind, groupId, containerApi) =>
          openTab(kind, { groupId, api: containerApi }),
        onApiSeen: registerLiveApi,
      }),
    [openTab, registerLiveApi],
  );

  const watermarkComponent = useMemo(
    () =>
      createWorkspaceWatermark({
        onAdd: (kind, containerApi) => openTab(kind, { api: containerApi }),
        onApiSeen: registerLiveApi,
      }),
    [openTab, registerLiveApi],
  );

  const handleReady = useCallback(
    (event: DockviewReadyEvent) => {
      const api = event.api;
      registerLiveApi(api);
      const ws = workspaceRef.current;
      const key = layoutKeyRef.current;
      if (!ws || !key) return;

      const saved = loadSavedLayout(key);
      let restored = false;
      if (saved && Object.keys(saved.panels ?? {}).length > 0) {
        try {
          api.fromJSON(saved);
          // Re-hydrate callbacks and ensure restored draft/thread sessions still exist in store
          for (const panel of api.panels) {
            const p = panel.params as Partial<DockPaneParams> | undefined;
            let healed: { threadId?: ThreadId; draftId?: DraftId | undefined } = {};
            if (p?.environmentId && p?.projectId && p?.threadId) {
              const ensured = ensureWorkspaceDraftSession({
                environmentId: p.environmentId,
                projectId: p.projectId,
                worktreePath: p.worktreePath ?? ws.worktreePath,
                branch: p.branch ?? ws.branch,
                workspaceKind: p.workspaceKind ?? ws.kind,
                threadId: p.threadId,
                ...(p.draftId ? { draftId: p.draftId } : {}),
              });
              healed = {
                threadId: ensured.threadId,
                draftId: ensured.draftId,
              };
            }
            panel.api.updateParameters({
              ...healed,
              onOpenFile: (fp: string) => openFileTab(fp),
              onOpenDiff: () => openTab("diff"),
              onOpenTerminal: () => openTab("terminal"),
            });
          }
          restored = api.panels.length > 0;
        } catch {
          restored = false;
        }
      }

      const pendingPanels = consumePendingTransferredPanels(key);

      if (!restored && pendingPanels.length === 0) {
        if (!activeSubIdRef.current && ws.threads.length > 0) {
          for (const thread of ws.threads.slice(0, 4)) {
            api.addPanel<DockPaneParams>({
              id: `agent:server:${thread.id}`,
              component: "agent",
              title: thread.title,
              params: attachCallbacks(
                {
                  kind: "agent",
                  environmentId: ws.environmentId,
                  projectId: ws.projectId,
                  projectName: ws.projectName,
                  cwd: ws.projectCwd,
                  worktreePath: ws.worktreePath,
                  branch: ws.branch,
                  workspaceKind: ws.kind,
                  threadId: thread.id,
                },
                (p) => openFileTab(p),
                (k) => openTab(k),
              ),
            });
          }
        } else {
          // Brand new worktree / sub-workspace: seed with a ready-to-use Agent draft
          // (carrying any pending issue prompt from the Create Worktree modal)
          const initialPrompt = !activeSubIdRef.current
            ? useWorkspaceRegistryStore
                .getState()
                .consumePendingInitialPrompt(ws.key)
            : null;
          openTab("agent", { api, initialPrompt });
        }
      }

      if (pendingPanels.length > 0) {
        for (const transferred of pendingPanels) {
          const existing = api.getPanel(transferred.id);
          if (existing) {
            existing.api.setActive();
            continue;
          }
          const p = transferred.params;
          let healed: { threadId: ThreadId; draftId?: DraftId } = {
            threadId: p.threadId,
            ...(p.draftId ? { draftId: p.draftId } : {}),
          };
          if (p.environmentId && p.projectId && p.threadId) {
            const ensured = ensureWorkspaceDraftSession({
              environmentId: p.environmentId,
              projectId: p.projectId,
              worktreePath: p.worktreePath ?? ws.worktreePath,
              branch: p.branch ?? ws.branch,
              workspaceKind: p.workspaceKind ?? ws.kind,
              threadId: p.threadId,
              ...(p.draftId ? { draftId: p.draftId } : {}),
            });
            healed = {
              threadId: ensured.threadId,
              ...(ensured.draftId ? { draftId: ensured.draftId } : {}),
            };
          }
          const { draftId: _oldDraftId, ...restParams } = p;
          api.addPanel<DockPaneParams>({
            id: transferred.id,
            component: transferred.component,
            title: transferred.title,
            params: attachCallbacks(
              {
                ...restParams,
                threadId: healed.threadId,
                ...(healed.draftId ? { draftId: healed.draftId } : {}),
              },
              (fp) => openFileTab(fp),
              (k) => openTab(k),
            ),
          });
        }
        saveLayout(key, api);
      }
    },
    [attachCallbacks, openFileTab, openTab, registerLiveApi],
  );

  // Intercept upstream rightPanelStore.openFile() calls (e.g. clicking a file in DiffPanel)
  // so files open as a real Dockview tab instead of an inline side-panel inside ChatView.
  useEffect(() => {
    const checkAndRedirect = (state: ReturnType<typeof useRightPanelStore.getState>) => {
      const ws = workspaceRef.current;
      const api = apiRef.current;
      if (!ws || !api) return;

      const candidateRefs = new Map<string, ScopedThreadRef>();
      for (const thread of ws.threads) {
        candidateRefs.set(thread.key, thread.ref);
      }
      for (const panel of api.panels) {
        const p = panel.params as Partial<DockPaneParams> | undefined;
        if (p?.environmentId && p?.threadId) {
          const ref = scopeThreadRef(p.environmentId, p.threadId);
          candidateRefs.set(scopedThreadKey(ref), ref);
        }
      }

      for (const ref of candidateRefs.values()) {
        const surface = selectActiveRightPanelSurface(state.byThreadKey, ref);
        if (surface?.kind === "file") {
          useRightPanelStore.getState().close(ref);
          openFileDiffTab(surface.relativePath);
          break;
        }
      }
    };

    return useRightPanelStore.subscribe(checkAndRedirect);
  }, [openFileDiffTab]);

  // Sync active dock context and move handler for sidebar drops and tab context menus.
  useEffect(() => {
    if (!workspace) {
      useWorkspaceDockTransferStore.getState().setActiveContext(null);
      return;
    }
    useWorkspaceDockTransferStore.getState().setActiveContext({
      worktreeKey: workspace.key,
      worktreeLabel: workspace.label,
      activeSubId,
    });
    const unregister = registerActiveDockMoveHandler(
      workspace.key,
      activeSubId,
      movePanelToSubWorkspace,
    );
    const clearDrag = () => {
      if (useWorkspaceDockTransferStore.getState().draggingTab !== null) {
        useWorkspaceDockTransferStore.getState().setDraggingTab(null);
      }
    };
    window.addEventListener("dragend", clearDrag);
    return () => {
      unregister();
      window.removeEventListener("dragend", clearDrag);
      clearDrag();
    };
  }, [workspace, activeSubId, movePanelToSubWorkspace]);

  // Dispose layout listener only when WorkspaceDockProvider itself unmounts.
  useEffect(() => {
    return () => {
      layoutDisposableRef.current?.dispose();
      layoutDisposableRef.current = null;
      apiRef.current = null;
    };
  }, []);

  return (
    <WorkspaceDockControllerContext.Provider value={controller}>
      {workspace && layoutKey ? (
        <div
          className={cn(
            "t3-dockview-root relative flex min-h-0 min-w-0 flex-1 overflow-hidden",
            isElectron && "t3-dockview-electron",
          )}
        >
          <DockviewReact
            key={layoutKey}
            className="t3-dockview-theme h-full w-full"
            components={DOCK_COMPONENTS}
            tabComponents={DOCK_TAB_COMPONENTS}
            defaultTabComponent={WorkspaceDockTab}
            rightHeaderActionsComponent={rightHeaderActions}
            watermarkComponent={watermarkComponent}
            onReady={handleReady}
          />
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 items-center justify-center text-xs text-muted-foreground">
          Select or create a worktree workspace in the sidebar.
        </div>
      )}
      {children}
    </WorkspaceDockControllerContext.Provider>
  );
}
