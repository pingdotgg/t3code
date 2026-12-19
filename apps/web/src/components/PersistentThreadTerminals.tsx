import {
  AuthTerminalOperateScope,
  threadWorkspaceRoot,
  type EnvironmentId,
  type ResolvedKeybindingsConfig,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { projectScriptCwd, projectScriptRuntimeEnv } from "@t3tools/shared/projectScripts";
import { resolveTerminalSessionLabel } from "@t3tools/shared/terminalLabelsCopy";
import { useMessages } from "gt-react";
import { lazy, memo, Suspense, useEffect } from "react";
import { useComposerDraftStore } from "../composerDraftStore";
import { useStableCallback } from "../hooks/useStableCallback";
import { preloadChunk, trackRequiredChunkLoad } from "../lib/chunkReloadGuard";
import type { TerminalContextSelection } from "../lib/terminalContext";
import { focusActiveDrawerTerminal, focusTerminal } from "../lib/terminalFocus";
import { cn } from "~/lib/utils";
import {
  selectThreadRightPanelState,
  useRightPanelStore,
  type RightPanelSurface,
} from "../rightPanelStore";
import { useProject, useThreadWorkspace } from "../state/entities";
import { useEnvironmentScope } from "../state/session";
import { useKnownTerminalSessions, useTerminalDrawerSessions } from "../state/terminalSessions";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";
import { useThreadTerminalActions } from "./terminal/useThreadTerminalActions";
import { terminalMatchesWorkspace } from "@t3tools/client-runtime/state/terminal";
import { resolveTerminalWorktreePath } from "./ChatView.logic";

const loadThreadTerminalDrawer = () => import("./ThreadTerminalDrawer");

const ThreadTerminalDrawer = lazy(() => trackRequiredChunkLoad(loadThreadTerminalDrawer));

export function preloadThreadTerminalDrawer(): void {
  preloadChunk(loadThreadTerminalDrawer);
}

/** Where a drawer or panel opens new terminals when a script run overrides the thread's own. */
export type PersistentTerminalLaunchContext = {
  readonly cwd: string;
  readonly worktreePath: string | null;
};

function terminalIdListsEqual(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  if (left.length === 0) return true;
  const sortedLeft = left.toSorted((a, b) => a.localeCompare(b));
  const sortedRight = right.toSorted((a, b) => a.localeCompare(b));
  return sortedLeft.every((id, index) => id === sortedRight[index]);
}

/** Server sessions lag terminal.open; reconciling strict subsets would discard new split layouts. */
function serverTerminalIdsStrictSubsetOfClient(
  serverIds: readonly string[],
  clientIds: readonly string[],
): boolean {
  if (serverIds.length >= clientIds.length || clientIds.length === 0) return false;
  const clientSet = new Set(clientIds);
  return serverIds.every((id) => clientSet.has(id));
}

interface TerminalLaunchLocationWithEnv {
  readonly cwd: string;
  readonly worktreePath: string | null;
  readonly runtimeEnv: Record<string, string>;
}

interface PersistentThreadTerminalDrawerProps {
  threadRef: { environmentId: EnvironmentId; threadId: ThreadId };
  threadId: ThreadId;
  active: boolean;
  composerHeight: number;
  launchContext: PersistentTerminalLaunchContext | null;
  onTerminalOpenChange: (open: boolean) => void;
  toggleShortcutLabel: string | undefined;
  splitShortcutLabel: string | undefined;
  splitVerticalShortcutLabel: string | undefined;
  newShortcutLabel: string | undefined;
  closeShortcutLabel: string | undefined;
  keybindings: ResolvedKeybindingsConfig;
  onAddTerminalContext: (selection: TerminalContextSelection) => void;
}

export const PersistentThreadTerminalDrawer = memo(function PersistentThreadTerminalDrawer({
  threadRef,
  threadId,
  active,
  composerHeight,
  launchContext: requestedLaunchContext,
  onTerminalOpenChange,
  toggleShortcutLabel,
  splitShortcutLabel,
  splitVerticalShortcutLabel,
  newShortcutLabel,
  closeShortcutLabel,
  keybindings,
  onAddTerminalContext,
}: PersistentThreadTerminalDrawerProps) {
  const messages = useMessages();
  const canOperateTerminal = useEnvironmentScope(threadRef.environmentId, AuthTerminalOperateScope);
  const terminalActions = useThreadTerminalActions(threadRef);
  const serverWorkspace = useThreadWorkspace(threadRef);
  const draftThread = useComposerDraftStore((store) => store.getDraftThreadByRef(threadRef));
  const projectRef = serverWorkspace
    ? scopeProjectRef(threadRef.environmentId, serverWorkspace.projectId)
    : draftThread
      ? scopeProjectRef(draftThread.environmentId, draftThread.projectId)
      : null;
  const project = useProject(projectRef);
  const thread = serverWorkspace ?? draftThread;
  const projectRoot = project ? threadWorkspaceRoot(thread ?? {}, project.workspaceRoot) : null;
  const launchContext =
    requestedLaunchContext &&
    projectRoot !== null &&
    terminalMatchesWorkspace(requestedLaunchContext.cwd, projectRoot)
      ? requestedLaunchContext
      : null;
  const terminalUiState = useTerminalUiStateStore((state) =>
    selectThreadTerminalUiState(state.terminalUiStateByThreadKey, threadRef),
  );
  const visible = active && terminalUiState.terminalOpen;
  const metadata = useTerminalDrawerSessions(threadRef.environmentId, threadId);
  const knownTerminalSessions = metadata?.sessions;
  const snapshotId = metadata?.snapshotId;
  const panelSurfaces = useRightPanelStore(
    (state) => selectThreadRightPanelState(state.byThreadKey, threadRef).surfaces,
  );
  const panelTerminalIds = new Set(
    panelSurfaces.flatMap((surface) => (surface.kind === "terminal" ? surface.terminalIds : [])),
  );
  const drawerTerminalSessions =
    knownTerminalSessions?.filter((session) => !panelTerminalIds.has(session.target.terminalId)) ??
    [];
  const otherComputerTerminalIds = new Set(
    drawerTerminalSessions.flatMap((session) =>
      projectRoot !== null &&
      session.state.summary &&
      !terminalMatchesWorkspace(session.state.summary.cwd, projectRoot)
        ? [session.target.terminalId]
        : [],
    ),
  );
  const workspaceTerminalSessions = drawerTerminalSessions.filter(
    (session) => !otherComputerTerminalIds.has(session.target.terminalId),
  );
  const workspaceTerminalIds = terminalUiState.terminalIds.filter(
    (id) => !otherComputerTerminalIds.has(id),
  );
  const terminalLabelsById = new Map<string, string>();
  for (const session of workspaceTerminalSessions) {
    terminalLabelsById.set(
      session.target.terminalId,
      resolveTerminalSessionLabel(session.target.terminalId, session.state.summary, messages),
    );
  }
  const terminalLaunchLocationsById = new Map<string, TerminalLaunchLocationWithEnv>();
  for (const session of workspaceTerminalSessions) {
    const summary = session.state.summary;
    if (projectRoot === null || !summary) continue;
    const worktreePathForLaunch =
      launchContext !== null ? launchContext.worktreePath : summary.worktreePath;
    terminalLaunchLocationsById.set(session.target.terminalId, {
      cwd: launchContext?.cwd ?? summary.cwd,
      worktreePath: worktreePathForLaunch,
      runtimeEnv: projectScriptRuntimeEnv({
        project: { cwd: projectRoot },
        worktreePath: worktreePathForLaunch,
      }),
    });
  }
  const serverOrderedTerminalIds = workspaceTerminalSessions.map(
    (session) => session.target.terminalId,
  );
  const storeSetTerminalHeight = useTerminalUiStateStore((state) => state.setTerminalHeight);
  const storeSplitTerminal = useTerminalUiStateStore((state) => state.splitTerminal);
  const storeSplitTerminalVertical = useTerminalUiStateStore(
    (state) => state.splitTerminalVertical,
  );
  const storeNewTerminal = useTerminalUiStateStore((state) => state.newTerminal);
  const storeSetActiveTerminal = useTerminalUiStateStore((state) => state.setActiveTerminal);
  const storeCloseTerminal = useTerminalUiStateStore((state) => state.closeTerminal);
  const reconcileTerminalIds = useTerminalUiStateStore((state) => state.reconcileTerminalIds);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- feeds the server's terminal list into the terminal UI store, which owns how local ids follow it
  useEffect(() => {
    if (terminalIdListsEqual(serverOrderedTerminalIds, terminalUiState.terminalIds)) {
      return;
    }
    if (
      serverTerminalIdsStrictSubsetOfClient(serverOrderedTerminalIds, terminalUiState.terminalIds)
    ) {
      return;
    }
    if (snapshotId === undefined) return;
    reconcileTerminalIds(threadRef, serverOrderedTerminalIds, snapshotId);
  }, [
    reconcileTerminalIds,
    serverOrderedTerminalIds,
    snapshotId,
    terminalUiState.terminalIds,
    threadRef,
  ]);
  const worktreePath = serverWorkspace?.worktreePath ?? draftThread?.worktreePath ?? null;
  const effectiveWorktreePath = launchContext !== null ? launchContext.worktreePath : worktreePath;
  const cwd =
    launchContext?.cwd ??
    (projectRoot !== null
      ? projectScriptCwd({
          project: { cwd: projectRoot },
          worktreePath: effectiveWorktreePath,
        })
      : null);
  const runtimeEnv =
    projectRoot !== null
      ? projectScriptRuntimeEnv({
          project: { cwd: projectRoot },
          worktreePath: effectiveWorktreePath,
        })
      : {};

  const setTerminalHeight = (height: number) => {
    storeSetTerminalHeight(threadRef, height);
  };

  const launchDrawerTerminal = (place: (terminalId: string) => void) => {
    if (!cwd) return;
    const launched = terminalActions.launchTerminal({
      place,
      location: { cwd, worktreePath: effectiveWorktreePath },
    });
    if (!launched) return;
    if (visible) focusTerminal(threadRef, launched.terminalId);
    void launched.result;
  };
  const splitTerminal = useStableCallback(() =>
    launchDrawerTerminal((terminalId) => storeSplitTerminal(threadRef, terminalId)),
  );
  const splitTerminalVertical = useStableCallback(() =>
    launchDrawerTerminal((terminalId) => storeSplitTerminalVertical(threadRef, terminalId)),
  );
  const createNewTerminal = useStableCallback(() =>
    launchDrawerTerminal((terminalId) => storeNewTerminal(threadRef, terminalId)),
  );
  const needsWorkspaceTerminal =
    visible &&
    canOperateTerminal &&
    otherComputerTerminalIds.size > 0 &&
    workspaceTerminalIds.length === 0 &&
    workspaceTerminalSessions.length === 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens a shell on the selected computer while preserving shells still running on another computer
  useEffect(() => {
    if (needsWorkspaceTerminal) createNewTerminal();
  }, [needsWorkspaceTerminal, createNewTerminal]);

  const activateTerminal = (terminalId: string) => {
    storeSetActiveTerminal(threadRef, terminalId);
    if (visible) focusTerminal(threadRef, terminalId);
  };

  const closeTerminal = useStableCallback((terminalId: string) => {
    if (!terminalActions.canWrite()) return;
    terminalActions.closeTerminalSession(terminalId);
    storeCloseTerminal(threadRef, terminalId);
    if (visible) focusActiveDrawerTerminal(threadRef);
  });

  const handleAddTerminalContext = (selection: TerminalContextSelection) => {
    if (!visible) {
      return;
    }
    onAddTerminalContext(selection);
  };

  if (!project || (!terminalUiState.terminalOpen && !active) || !cwd) {
    return null;
  }

  return (
    <Suspense fallback={null}>
      <div
        inert={!visible}
        className={cn(
          "grid shrink-0 overflow-clip",
          active ? (visible ? "grid-rows-[1fr]" : "grid-rows-[0fr]") : "hidden",
          active &&
            "[[data-panel-animations=true]_&]:transition-[grid-template-rows] [[data-panel-animations=true]_&]:duration-(--panel-animation-duration) [[data-panel-animations=true]_&]:ease-out",
          active && visible && "[[data-panel-animations=true]_&]:starting:grid-rows-[0fr]!",
        )}
      >
        <div className="min-h-0 overflow-clip">
          <ThreadTerminalDrawer
            threadRef={threadRef}
            threadId={threadId}
            cwd={cwd}
            worktreePath={effectiveWorktreePath}
            runtimeEnv={runtimeEnv}
            visible={visible}
            height={terminalUiState.terminalHeight}
            composerHeight={composerHeight}
            // Known-session order is MRU and changes on focus; persisted store order keeps sidebar labels stable.
            terminalIds={canOperateTerminal ? workspaceTerminalIds : serverOrderedTerminalIds}
            activeTerminalId={terminalUiState.activeTerminalId}
            terminalGroups={terminalUiState.terminalGroups}
            activeTerminalGroupId={terminalUiState.activeTerminalGroupId}
            onSplitTerminal={splitTerminal}
            onSplitTerminalVertical={splitTerminalVertical}
            onNewTerminal={createNewTerminal}
            onHideTerminal={() => onTerminalOpenChange(false)}
            toggleShortcutLabel={visible ? toggleShortcutLabel : undefined}
            splitShortcutLabel={visible ? splitShortcutLabel : undefined}
            splitVerticalShortcutLabel={visible ? splitVerticalShortcutLabel : undefined}
            newShortcutLabel={visible ? newShortcutLabel : undefined}
            closeShortcutLabel={visible ? closeShortcutLabel : undefined}
            keybindings={keybindings}
            onActiveTerminalChange={activateTerminal}
            onCloseTerminal={closeTerminal}
            onHeightChange={setTerminalHeight}
            onAddTerminalContext={handleAddTerminalContext}
            terminalLabelsById={terminalLabelsById}
            terminalLaunchLocationsById={terminalLaunchLocationsById}
          />
        </div>
      </div>
    </Suspense>
  );
});

export interface PersistentThreadTerminalPanelProps {
  visible: boolean;
  threadRef: ScopedThreadRef;
  surface: Extract<RightPanelSurface, { kind: "terminal" }>;
  launchContext: PersistentTerminalLaunchContext | null;
  keybindings: ResolvedKeybindingsConfig;
  onAddTerminalContext: (selection: TerminalContextSelection) => void;
  onSplitTerminal: () => void;
  onSplitTerminalVertical: () => void;
  onNewTerminal: () => void;
  onActiveTerminalChange: (terminalId: string) => void;
  onCloseTerminal: (terminalId: string, threadRef?: ScopedThreadRef) => void;
  splitShortcutLabel?: string | undefined;
  splitVerticalShortcutLabel?: string | undefined;
  newShortcutLabel?: string | undefined;
  closeShortcutLabel?: string | undefined;
}

export const PersistentThreadTerminalPanel = memo(function PersistentThreadTerminalPanel({
  visible,
  threadRef,
  surface,
  launchContext: requestedLaunchContext,
  keybindings,
  onAddTerminalContext,
  onSplitTerminal,
  onSplitTerminalVertical,
  onNewTerminal,
  onActiveTerminalChange,
  onCloseTerminal,
  splitShortcutLabel,
  splitVerticalShortcutLabel,
  newShortcutLabel,
  closeShortcutLabel,
}: PersistentThreadTerminalPanelProps) {
  const messages = useMessages();
  const serverWorkspace = useThreadWorkspace(threadRef);
  const draftThread = useComposerDraftStore((store) => store.getDraftThreadByRef(threadRef));
  const projectRef = serverWorkspace
    ? scopeProjectRef(threadRef.environmentId, serverWorkspace.projectId)
    : draftThread
      ? scopeProjectRef(draftThread.environmentId, draftThread.projectId)
      : null;
  const project = useProject(projectRef);
  const thread = serverWorkspace ?? draftThread;
  const projectRoot = project ? threadWorkspaceRoot(thread ?? {}, project.workspaceRoot) : null;
  const launchContext =
    requestedLaunchContext &&
    projectRoot !== null &&
    terminalMatchesWorkspace(requestedLaunchContext.cwd, projectRoot)
      ? requestedLaunchContext
      : null;
  const terminalActions = useThreadTerminalActions(threadRef);
  const canOperateTerminal = useEnvironmentScope(threadRef.environmentId, AuthTerminalOperateScope);
  const knownTerminalSessions = useKnownTerminalSessions({
    environmentId: threadRef.environmentId,
    threadId: threadRef.threadId,
  });
  const threadWorktreePath = serverWorkspace?.worktreePath ?? draftThread?.worktreePath ?? null;
  const otherComputerTerminalIds = new Set(
    knownTerminalSessions?.flatMap((session) =>
      projectRoot !== null &&
      session.state.summary &&
      !terminalMatchesWorkspace(session.state.summary.cwd, projectRoot)
        ? [session.target.terminalId]
        : [],
    ),
  );
  const workspaceTerminalIds = surface.terminalIds.filter(
    (id) => !otherComputerTerminalIds.has(id),
  );
  const activeTerminalId = workspaceTerminalIds.includes(surface.activeTerminalId)
    ? surface.activeTerminalId
    : (workspaceTerminalIds[0] ?? "");
  const activeSummary =
    knownTerminalSessions?.find((session) => session.target.terminalId === activeTerminalId)?.state
      .summary ?? null;
  const worktreePath = resolveTerminalWorktreePath({
    launchContext,
    summary: activeSummary,
    threadWorktreePath,
  });
  const cwd =
    launchContext?.cwd ??
    activeSummary?.cwd ??
    (projectRoot !== null
      ? projectScriptCwd({ project: { cwd: projectRoot }, worktreePath })
      : null);
  const runtimeEnv =
    projectRoot !== null
      ? projectScriptRuntimeEnv({ project: { cwd: projectRoot }, worktreePath })
      : {};
  const terminalLabelsById = new Map<string, string>();
  const terminalLaunchLocationsById = new Map<string, TerminalLaunchLocationWithEnv>();
  for (const terminalId of workspaceTerminalIds) {
    const summary =
      knownTerminalSessions?.find((session) => session.target.terminalId === terminalId)?.state
        .summary ?? null;
    terminalLabelsById.set(terminalId, resolveTerminalSessionLabel(terminalId, summary, messages));
    if (projectRoot === null) continue;
    const terminalWorktreePath = resolveTerminalWorktreePath({
      launchContext,
      summary,
      threadWorktreePath,
    });
    terminalLaunchLocationsById.set(terminalId, {
      cwd:
        launchContext?.cwd ??
        summary?.cwd ??
        projectScriptCwd({
          project: { cwd: projectRoot },
          worktreePath: terminalWorktreePath,
        }),
      worktreePath: terminalWorktreePath,
      runtimeEnv: projectScriptRuntimeEnv({
        project: { cwd: projectRoot },
        worktreePath: terminalWorktreePath,
      }),
    });
  }

  const needsWorkspaceTerminal =
    visible &&
    canOperateTerminal &&
    surface.terminalIds.some((id) => otherComputerTerminalIds.has(id)) &&
    workspaceTerminalIds.length === 0;
  const openWorkspaceTerminal = useStableCallback(() => {
    void terminalActions.launchTerminal({
      place: (terminalId) => useRightPanelStore.getState().openTerminal(threadRef, terminalId),
    })?.result;
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- selects a shell on the new computer without stopping the panel's existing shell
  useEffect(() => {
    if (needsWorkspaceTerminal) openWorkspaceTerminal();
  }, [needsWorkspaceTerminal, openWorkspaceTerminal]);

  if (!project || !cwd) return null;

  return (
    <Suspense fallback={null}>
      <ThreadTerminalDrawer
        mode="panel"
        visible={visible}
        threadRef={threadRef}
        threadId={threadRef.threadId}
        cwd={cwd}
        worktreePath={worktreePath}
        runtimeEnv={runtimeEnv}
        height={0}
        terminalIds={workspaceTerminalIds}
        activeTerminalId={activeTerminalId}
        terminalGroups={[
          {
            id: surface.id,
            terminalIds: workspaceTerminalIds,
            ...(surface.splitDirection === "vertical"
              ? { splitDirection: "vertical" as const }
              : {}),
          },
        ]}
        activeTerminalGroupId={surface.id}
        onSplitTerminal={onSplitTerminal}
        onSplitTerminalVertical={onSplitTerminalVertical}
        onNewTerminal={onNewTerminal}
        splitShortcutLabel={splitShortcutLabel}
        splitVerticalShortcutLabel={splitVerticalShortcutLabel}
        newShortcutLabel={newShortcutLabel}
        closeShortcutLabel={closeShortcutLabel}
        onActiveTerminalChange={onActiveTerminalChange}
        onCloseTerminal={onCloseTerminal}
        onHeightChange={() => undefined}
        onAddTerminalContext={onAddTerminalContext}
        terminalLabelsById={terminalLabelsById}
        terminalLaunchLocationsById={terminalLaunchLocationsById}
        keybindings={keybindings}
      />
    </Suspense>
  );
});

/**
 * Panel terminals behind another tab have no viewport to see their session end,
 * so this drops the ones the server stops listing, as the drawer's reconcile does.
 */
export function RightPanelTerminalReconciler({ threadRef }: { threadRef: ScopedThreadRef }) {
  const metadata = useTerminalDrawerSessions(threadRef.environmentId, threadRef.threadId);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- feeds the server's terminal list into the right panel store, which drops panel terminals it no longer lists
  useEffect(() => {
    if (!metadata) return;
    useRightPanelStore.getState().reconcileTerminalSurfaces(
      threadRef,
      metadata.sessions.map((session) => session.target.terminalId),
      metadata.snapshotId,
    );
  }, [metadata, threadRef]);

  return null;
}
