/* oxlint-disable react/immutability, react/memo-dependencies, react/refs, shadcn/no-unknown-classes, t3code/no-manual-memo, t3code/no-unreasoned-state-sync, t3code/no-untranslated-copy -- fork-only workspace-shell stays isolated from upstream i18n and UI rules */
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
  readThreadShell,
  scopedThreadKey,
  scopeThreadRef,
  selectActiveRightPanelSurface,
  ThreadId,
  useRightPanelStore,
  useShownThreadRouteTarget,
  useWorkspaceActions,
  type DraftId,
  type EnvironmentId,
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
  consumePendingFocusAgentThread,
  readSavedLayoutThreadKeys,
  registerActiveDockFocusHandler,
  useWorkspaceActiveAgentStore,
} from "./workspaceActiveAgent";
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
    const parsed = JSON.parse(raw) as SerializedDockview;
    if (parsed?.panels && typeof parsed.panels === "object") {
      for (const panel of Object.values(parsed.panels)) {
        if (panel && typeof panel === "object") {
          if (panel.contentComponent === "preview") {
            panel.renderer = "always";
          } else if ("renderer" in panel) {
            delete panel.renderer;
          }
        }
      }
    }
    return parsed;
  } catch {
    return null;
  }
}

function extractLayoutThreadKeys(api: DockviewApi): ReadonlyArray<string> {
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const panel of api.panels) {
    const p = panel.params as Partial<DockPaneParams> | undefined;
    if (
      (p?.kind === "agent" || p?.kind === "side-chat") &&
      p.environmentId &&
      p.threadId &&
      !p.draftId
    ) {
      const key = scopedThreadKey(scopeThreadRef(p.environmentId, p.threadId));
      if (!seen.has(key)) {
        seen.add(key);
        keys.push(key);
      }
    }
  }
  return keys;
}

function extractLayoutTerminalIds(api: DockviewApi): ReadonlyArray<string> {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const panel of api.panels) {
    const p = panel.params as Partial<DockPaneParams> | undefined;
    if (p?.kind === "terminal") {
      const termId = p.terminalId ?? `term-${panel.id}`;
      if (!seen.has(termId)) {
        seen.add(termId);
        ids.push(termId);
      }
    }
  }
  return ids;
}

function saveLayout(workspaceKey: string, api: DockviewApi): void {
  try {
    const activeAgentStore = useWorkspaceActiveAgentStore.getState();
    activeAgentStore.setLayoutThreadKeys(workspaceKey, extractLayoutThreadKeys(api));
    activeAgentStore.setLayoutTerminalIds(workspaceKey, extractLayoutTerminalIds(api));
    const json = api.toJSON();
    // Strip non-serializable callback functions and one-shot commands before persisting.
    for (const panel of Object.values(json.panels)) {
      if (panel.params && typeof panel.params === "object") {
        const {
          onOpenFile: _f,
          onOpenFileDiff: _fd,
          onOpenDiff: _d,
          onOpenTerminal: _t,
          initialCommand: _ic,
          ...serializable
        } = panel.params as Record<string, unknown>;
        panel.params = serializable;
      }
    }
    window.localStorage.setItem(DOCK_STORAGE_PREFIX + workspaceKey, JSON.stringify(json));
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

const WorkspaceDockControllerContext = createContext<WorkspaceDockController | null>(null);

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
    workspace ? (s.activeSubWorkspaceByWorktreeKey?.[workspace.key] ?? null) : null,
  );
  const layoutKey = workspace ? buildWorkspaceLayoutKey(workspace.key, activeSubId) : null;

  const apiRef = useRef<DockviewApi | null>(null);
  const layoutDisposableRef = useRef<{ dispose: () => void } | null>(null);
  const workspaceRef = useRef<WorktreeWorkspace | null>(workspace);
  workspaceRef.current = workspace;
  const layoutKeyRef = useRef<string | null>(layoutKey);
  layoutKeyRef.current = layoutKey;
  const activeSubIdRef = useRef<string | null>(activeSubId);
  activeSubIdRef.current = activeSubId;

  const { openThread } = useWorkspaceActions();
  const openThreadRef = useRef(openThread);
  openThreadRef.current = openThread;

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
      const syncActiveAgentFromPanel = (panel: (typeof api.panels)[number] | undefined) => {
        const ws = workspaceRef.current;
        if (!ws || !panel) return;
        const p = panel.params as Partial<DockPaneParams> | undefined;
        if ((p?.kind === "agent" || p?.kind === "side-chat") && p.environmentId && p.threadId) {
          useWorkspaceActiveAgentStore.getState().setActiveAgent(ws.key, {
            panelId: panel.id,
            environmentId: p.environmentId,
            threadId: p.threadId,
            ...(p.draftId ? { draftId: p.draftId } : {}),
          });
        }
      };
      const watchPanelTitle = (panel: (typeof api.panels)[number]) => {
        disposables.push(panel.api.onDidTitleChange(persistNow));
      };
      for (const panel of api.panels) {
        watchPanelTitle(panel);
      }
      disposables.push(api.onDidAddPanel(watchPanelTitle));
      disposables.push(api.onDidRemovePanel(persistNow));
      disposables.push(api.onDidLayoutChange(persistNow));
      disposables.push(
        api.onDidActivePanelChange((event) => syncActiveAgentFromPanel(event.panel)),
      );
      disposables.push(
        api.onWillDragPanel((event) => {
          const ws = workspaceRef.current;
          if (!ws) return;
          const p = event.panel.params as Partial<DockPaneParams> | undefined;
          const canMoveToClassic = Boolean(
            (p?.kind === "agent" || p?.kind === "side-chat") &&
            p.environmentId &&
            p.threadId &&
            !p.draftId,
          );
          useWorkspaceDockTransferStore.getState().setDraggingTab({
            worktreeKey: ws.key,
            sourceSubId: activeSubIdRef.current,
            panelId: event.panel.id,
            title: event.panel.title ?? event.panel.id,
            canMoveToClassic,
          });
        }),
      );
      syncActiveAgentFromPanel(api.activePanel);
      layoutDisposableRef.current = {
        dispose: () => {
          for (const d of disposables) d.dispose();
        },
      };
    }
  }, []);

  const resolveWorkspaceThreadContext = useCallback(
    (ws: WorktreeWorkspace): { threadId: ThreadId; draftId?: DraftId } => {
      // Prefer the currently active / most-recently-focused Agent tab in this workspace
      // so File/Diff/Terminal tabs bind to the chat the user is actually working in.
      const activeAgent = useWorkspaceActiveAgentStore.getState().activeAgentByWorktreeKey[ws.key];
      if (activeAgent) {
        return {
          threadId: activeAgent.threadId,
          ...(activeAgent.draftId ? { draftId: activeAgent.draftId } : {}),
        };
      }

      const api = apiRef.current;
      if (api) {
        for (const panel of api.panels) {
          const params = panel.params as Partial<DockPaneParams> | undefined;
          if ((params?.kind === "agent" || params?.kind === "side-chat") && params.threadId) {
            return {
              threadId: params.threadId,
              ...(params.draftId ? { draftId: params.draftId } : {}),
            };
          }
        }
      }

      const existingServer = ws.threads[0]?.id;
      if (existingServer) return { threadId: existingServer };

      // Otherwise create a real draft bound to this worktree so DiffPanel / PreviewPanel resolve cwd
      const draft = createStandaloneWorkspaceDraft(ws);
      return { threadId: draft.threadId, draftId: draft.draftId };
    },
    [],
  );

  const attachCallbacks = useCallback(
    (
      base: Omit<DockPaneParams, "onOpenFile" | "onOpenFileDiff" | "onOpenDiff" | "onOpenTerminal">,
      openFile: (relativePath: string) => void,
      openFileDiff: (relativePath: string) => void,
      openTab: (
        kind: Exclude<DockPaneKind, "file" | "file-diff">,
        options?: { initialCommand?: string },
      ) => void,
    ): DockPaneParams => ({
      ...base,
      onOpenFile: openFile,
      onOpenFileDiff: openFileDiff,
      onOpenDiff: () => openTab("diff"),
      onOpenTerminal: (initialCommand?: string) =>
        openTab("terminal", initialCommand ? { initialCommand } : undefined),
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
          (p) => openFileDiffTab(p, groupId),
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
            (p) => openFileDiffTab(p, options?.groupId),
            (k, opts) => openTab(k, opts),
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
              ...(options?.initialCommand ? { initialCommand: options.initialCommand } : {}),
            },
            (p) => openFileTab(p, options?.groupId),
            (p) => openFileDiffTab(p, options?.groupId),
            (k, opts) => openTab(k, opts),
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
        ...(kind === "preview" ? { renderer: "always" as const } : {}),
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
          (p) => openFileDiffTab(p, options?.groupId),
          (k, opts) => openTab(k, opts),
        ),
        ...(position ? { position } : {}),
      });
    },
    [attachCallbacks, openFileDiffTab, openFileTab, registerLiveApi, resolveWorkspaceThreadContext],
  );

  const focusAgentThread = useCallback(
    (
      threadId: ThreadId,
      title: string,
      options?: {
        readonly environmentId?: EnvironmentId;
        readonly kind?: "agent" | "side-chat";
      },
    ) => {
      const api = apiRef.current;
      const ws = workspaceRef.current;
      if (!api || !ws) return;

      const targetEnvironmentId = options?.environmentId ?? ws.environmentId;
      const existing = api.panels.find((panel) => {
        const p = panel.params as Partial<DockPaneParams> | undefined;
        return (
          (p?.kind === "agent" || p?.kind === "side-chat") &&
          p.threadId === threadId &&
          p.environmentId === targetEnvironmentId
        );
      });
      if (existing) {
        existing.api.setActive();
        return;
      }

      const shell = readThreadShell(scopeThreadRef(targetEnvironmentId, threadId));
      const paneKind = options?.kind ?? (shell?.lineage.sideChat ? "side-chat" : "agent");
      const id = `${paneKind}:server:${threadId}`;
      const existingById = api.getPanel(id);
      if (existingById) {
        existingById.api.setActive();
        return;
      }

      const resolvedTitle = title.trim() || shell?.title?.trim() || "Agent";
      const resolvedWorktreePath = shell?.worktreePath ?? ws.worktreePath;
      api.addPanel<DockPaneParams>({
        id,
        component: paneKind,
        title: resolvedTitle,
        params: attachCallbacks(
          {
            kind: paneKind,
            environmentId: targetEnvironmentId,
            projectId: shell?.projectId ?? ws.projectId,
            projectName: ws.projectName,
            cwd: ws.projectCwd,
            worktreePath: resolvedWorktreePath,
            branch: shell?.branch ?? ws.branch,
            workspaceKind: resolvedWorktreePath ? "worktree" : ws.kind,
            threadId,
          },
          (p) => openFileTab(p),
          (p) => openFileDiffTab(p),
          (k, opts) => openTab(k, opts),
        ),
      });
    },
    [attachCallbacks, openFileDiffTab, openFileTab, openTab],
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

      // Ejecting an agent/side-chat tab to Classic closes it from this workspace without
      // settling the thread and opens it in the top-level Classic view.
      if (targetSubId === null) {
        if (
          (rawParams.kind !== "agent" && rawParams.kind !== "side-chat") ||
          !rawParams.environmentId ||
          !rawParams.threadId ||
          rawParams.draftId
        ) {
          return false;
        }
        const ejectedRef = scopeThreadRef(rawParams.environmentId, rawParams.threadId);
        panel.api.close();
        useWorkspaceRegistryStore.getState().setActiveSubWorkspace(ws.key, null);
        openThreadRef.current(ejectedRef);
        return true;
      }

      const {
        onOpenFile: _f,
        onOpenFileDiff: _fd,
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
      if (
        (rawParams.kind === "agent" || rawParams.kind === "side-chat") &&
        rawParams.environmentId &&
        rawParams.threadId &&
        !rawParams.draftId
      ) {
        const movedKey = scopedThreadKey(
          scopeThreadRef(rawParams.environmentId, rawParams.threadId),
        );
        const store = useWorkspaceActiveAgentStore.getState();
        const existing =
          store.layoutThreadKeysByLayoutKey[targetLayoutKey] ??
          readSavedLayoutThreadKeys(targetLayoutKey);
        if (!existing.includes(movedKey)) {
          store.setLayoutThreadKeys(targetLayoutKey, [...existing, movedKey]);
        }
      }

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
              onOpenFileDiff: (fp: string) => openFileDiffTab(fp),
              onOpenDiff: () => openTab("diff"),
              onOpenTerminal: (initialCommand?: string) =>
                openTab("terminal", initialCommand ? { initialCommand } : undefined),
            });
          }
          restored = api.panels.length > 0;
        } catch {
          restored = false;
        }
      }

      const pendingPanels = consumePendingTransferredPanels(key);
      const pendingFocus = consumePendingFocusAgentThread(key);

      if (!restored && pendingPanels.length === 0 && !pendingFocus) {
        // Brand new workspace: seed with a ready-to-use Agent draft.
        openTab("agent", { api });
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
            ...(transferred.component === "preview" ? { renderer: "always" as const } : {}),
            title: transferred.title,
            params: attachCallbacks(
              {
                ...restParams,
                threadId: healed.threadId,
                ...(healed.draftId ? { draftId: healed.draftId } : {}),
              },
              (fp) => openFileTab(fp),
              (fp) => openFileDiffTab(fp),
              (k, opts) => openTab(k, opts),
            ),
          });
        }
        saveLayout(key, api);
      }

      if (pendingFocus) {
        const existingPanel = api.panels.find((panel) => {
          const p = panel.params as Partial<DockPaneParams> | undefined;
          return (
            (p?.kind === "agent" || p?.kind === "side-chat") && p.threadId === pendingFocus.threadId
          );
        });
        if (existingPanel) {
          existingPanel.api.setActive();
        } else {
          focusAgentThread(pendingFocus.threadId, pendingFocus.title);
        }
      }

      // Sync layout thread/terminal membership and initial active agent target immediately.
      const activeAgentStore = useWorkspaceActiveAgentStore.getState();
      activeAgentStore.setLayoutThreadKeys(key, extractLayoutThreadKeys(api));
      activeAgentStore.setLayoutTerminalIds(key, extractLayoutTerminalIds(api));
      const initialActive = api.activePanel;
      const initialParams = initialActive?.params as Partial<DockPaneParams> | undefined;
      if (
        initialActive &&
        (initialParams?.kind === "agent" || initialParams?.kind === "side-chat") &&
        initialParams.environmentId &&
        initialParams.threadId
      ) {
        useWorkspaceActiveAgentStore.getState().setActiveAgent(ws.key, {
          panelId: initialActive.id,
          environmentId: initialParams.environmentId,
          threadId: initialParams.threadId,
          ...(initialParams.draftId ? { draftId: initialParams.draftId } : {}),
        });
      }
    },
    [attachCallbacks, focusAgentThread, openFileDiffTab, openFileTab, openTab, registerLiveApi],
  );

  // Intercept upstream rightPanelStore openFile() / openThread() calls (e.g. clicking a file in
  // DiffPanel, or clicking a subagent / side chat in SubagentsPanel or ChatView details) so they
  // open as real Dockview tabs instead of an inline side-panel hidden by embedded ChatView.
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
          let currentRef: ScopedThreadRef | null = scopeThreadRef(p.environmentId, p.threadId);
          while (currentRef) {
            const key = scopedThreadKey(currentRef);
            if (candidateRefs.has(key)) break;
            candidateRefs.set(key, currentRef);
            const parentThreadId: ThreadId | null =
              readThreadShell(currentRef)?.lineage.parentThreadId ?? null;
            currentRef = parentThreadId ? scopeThreadRef(p.environmentId, parentThreadId) : null;
          }
        }
      }

      for (const ref of candidateRefs.values()) {
        const surface = selectActiveRightPanelSurface(state.byThreadKey, ref);
        if (surface?.kind === "file") {
          useRightPanelStore.getState().closeSurface(ref, surface.id);
          useRightPanelStore.getState().close(ref);
          const openTabForFile = surface.tabMode === "diff" ? openFileDiffTab : openFileTab;
          openTabForFile(surface.relativePath);
          break;
        }
        if (surface?.kind === "thread") {
          useRightPanelStore.getState().closeSurface(ref, surface.id);
          useRightPanelStore.getState().close(ref);
          const targetRef = scopeThreadRef(ref.environmentId, surface.threadId);
          const targetShell = readThreadShell(targetRef);
          focusAgentThread(surface.threadId, targetShell?.title?.trim() || "Subagent", {
            environmentId: ref.environmentId,
            kind: targetShell?.lineage.sideChat ? "side-chat" : "agent",
          });
          break;
        }
      }
    };

    return useRightPanelStore.subscribe(checkAndRedirect);
  }, [focusAgentThread, openFileDiffTab, openFileTab]);

  // Also open/focus a Dockview tab when upstream UI navigates directly to a subagent/side-chat
  // thread (e.g. "Open in main view" in SubagentsPanel, Cmd/Ctrl-click, or "Open parent").
  const { shownTarget } = useShownThreadRouteTarget();
  const prevRouteThreadKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const nextRef = shownTarget?.kind === "server" ? shownTarget.threadRef : null;
    const nextKey = nextRef ? scopedThreadKey(nextRef) : null;
    const prevKey = prevRouteThreadKeyRef.current;
    prevRouteThreadKeyRef.current = nextKey;
    if (!nextRef || nextKey === prevKey) return;
    const shell = readThreadShell(nextRef);
    if (!shell) return;
    if (shell.lineage.parentThreadId !== null) {
      focusAgentThread(nextRef.threadId, shell.title?.trim() || "Subagent", {
        environmentId: nextRef.environmentId,
        kind: shell.lineage.sideChat ? "side-chat" : "agent",
      });
      return;
    }
    const existingPanel = apiRef.current?.panels.find((panel) => {
      const p = panel.params as Partial<DockPaneParams> | undefined;
      return (
        (p?.kind === "agent" || p?.kind === "side-chat") &&
        p.environmentId === nextRef.environmentId &&
        p.threadId === nextRef.threadId
      );
    });
    if (existingPanel) {
      existingPanel.api.setActive();
    }
  }, [focusAgentThread, shownTarget]);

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
    const unregisterFocus = registerActiveDockFocusHandler(
      buildWorkspaceLayoutKey(workspace.key, activeSubId),
      focusAgentThread,
    );
    const clearDrag = () => {
      if (useWorkspaceDockTransferStore.getState().draggingTab !== null) {
        useWorkspaceDockTransferStore.getState().setDraggingTab(null);
      }
    };
    window.addEventListener("dragend", clearDrag);
    return () => {
      unregister();
      unregisterFocus();
      window.removeEventListener("dragend", clearDrag);
      clearDrag();
    };
  }, [workspace, activeSubId, focusAgentThread, movePanelToSubWorkspace]);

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
