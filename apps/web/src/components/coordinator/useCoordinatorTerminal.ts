import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { selectRunningSubprocessTerminalIds } from "@t3tools/client-runtime/state/terminal";
import {
  AuthTerminalOperateScope,
  AuthTerminalReadScope,
  type EnvironmentId,
  type KeybindingCommand,
  type ResolvedKeybindingsConfig,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { projectScriptCwd, projectScriptRuntimeEnv } from "@t3tools/shared/projectScripts";
import { nextTerminalId } from "@t3tools/shared/terminalLabels";
import { getTerminalLabel, resolveTerminalSessionLabel } from "@t3tools/shared/terminalLabelsCopy";
import { useGT, useMessages } from "gt-react";
import { useEffect, useEffectEvent, useState } from "react";

import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { useComposerDraftStore } from "../../composerDraftStore";
import { isElectron } from "../../env";
import { useStableCallback } from "../../hooks/useStableCallback";
import { resolveShortcutCommand, shortcutLabelForCommand } from "../../keybindings";
import { cycleThreadTerminal } from "../../lib/cycleThreadTerminal";
import { isEditableFocused } from "../../lib/editableFocus";
import { eventDocument, isElementOfAnyWindow, useOwnerWindow } from "../../lib/ownerWindow";
import { findReusableProjectScriptTerminal } from "../../lib/projectScriptTerminal";
import {
  confirmTerminalClose,
  isTerminalCloseConfirmPending,
} from "../../lib/terminalCloseConfirm";
import {
  preventRepeatedTerminalCloseShortcut,
  preventTerminalCloseShortcut,
} from "../../lib/terminalCloseShortcut";
import type { TerminalContextSelection } from "../../lib/terminalContext";
import {
  focusActiveDrawerTerminal,
  focusTerminal,
  getTerminalFocusOwner,
} from "../../lib/terminalFocus";
import { randomUUID } from "../../lib/utils";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readThreadShell } from "../../state/entities";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { terminalEnvironment } from "../../state/terminal";
import { knownTerminalSessionsAtom } from "../../state/terminalSessions";
import { useAtomCommand } from "../../state/use-atom-command";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../../terminalUiStateStore";
import { MAX_TERMINALS_PER_GROUP } from "../../types";
import { TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR } from "../chat/composerFocusRedirect";
import type { PersistentTerminalLaunchContext } from "../PersistentThreadTerminals";
import { closingTerminalIds, holdTerminalIdWhileClosing } from "../terminal/closingTerminals";
import { terminalInputWriter } from "../terminal/terminalInputWriter";
import { toastManager } from "../ui/toast";
import {
  coordinatorTerminalWorktreeLabel,
  resolveCoordinatorShellTarget,
  resolveCoordinatorTerminalCapability,
  type CoordinatorTerminalDrawerStatus,
  type CoordinatorTerminalRunStatus,
  type WorkerEnvironmentMeta,
} from "./coordinatorHub.logic";
import type { CoordinatorRightPaneMode } from "./coordinatorNavigation";

const SCRIPT_TERMINAL_COLS = 120;
const SCRIPT_TERMINAL_ROWS = 30;
// Match useChatShortcuts: the narrow right-panel sheet must not block terminal shortcuts.
const OPEN_LAYER = `:is(${TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR}):not([data-slot="sheet-popup"])`;

const HUB_TERMINAL_COMMANDS: ReadonlySet<KeybindingCommand> = new Set([
  "terminal.toggle",
  "terminal.new",
  "terminal.split",
  "terminal.splitVertical",
  "terminal.close",
  "terminal.previous",
  "terminal.next",
]);

interface PinnedTerminalTarget {
  readonly projectKey: string;
  readonly threadRef: ScopedThreadRef;
}

interface HubTerminalLaunchContext extends PersistentTerminalLaunchContext {
  readonly threadKey: string;
}

export interface UseCoordinatorTerminalInput {
  readonly projectKey: string | null;
  readonly background: boolean;
  readonly coordinatorRef: ScopedThreadRef | null;
  readonly coordinatorShell: EnvironmentThreadShell | null;
  readonly rightPaneMode: CoordinatorRightPaneMode;
  readonly allThreadShellByKey: ReadonlyMap<string, EnvironmentThreadShell>;
  readonly allProjects: ReadonlyArray<EnvironmentProject>;
  readonly ownEnvironmentsById: ReadonlyMap<EnvironmentId, WorkerEnvironmentMeta>;
  readonly onBeforeOpenFromWorker?: () => void;
}

export interface CoordinatorTerminalContextBanner {
  readonly title: string;
  readonly environmentLabel: string | null;
  readonly worktreeLabel: string | null;
  readonly canSwitchToCoordinator: boolean;
}

export interface UseCoordinatorTerminalResult {
  readonly activeTerminalRef: ScopedThreadRef | null;
  readonly activeTerminalKey: string | null;
  readonly terminalOpen: boolean;
  readonly toggleDisabled: boolean;
  readonly toggleTooltipLabel: string;
  readonly drawerAvailable: boolean;
  readonly launchContext: PersistentTerminalLaunchContext | null;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly toggleShortcutLabel: string | undefined;
  readonly splitShortcutLabel: string | undefined;
  readonly splitVerticalShortcutLabel: string | undefined;
  readonly newShortcutLabel: string | undefined;
  readonly closeShortcutLabel: string | undefined;
  readonly workerContextBanner: CoordinatorTerminalContextBanner | null;
  readonly onTerminalOpenChange: (open: boolean) => void;
  readonly onToggleTerminal: () => void;
  readonly onRunShellCommand: (sourceRef: ScopedThreadRef, command: string) => void;
  readonly onSwitchToCoordinatorTerminal: () => void;
  readonly onAddTerminalContext: (selection: TerminalContextSelection) => void;
}

export function useCoordinatorTerminal(
  input: UseCoordinatorTerminalInput,
): UseCoordinatorTerminalResult {
  const {
    projectKey,
    background,
    coordinatorRef,
    coordinatorShell,
    rightPaneMode,
    allThreadShellByKey,
    allProjects,
    ownEnvironmentsById,
    onBeforeOpenFromWorker,
  } = input;
  const gt = useGT();
  const messages = useMessages();
  const view = useOwnerWindow();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const openTerminalCommand = useAtomCommand(terminalEnvironment.open, {
    label: "terminal open",
    reportFailure: false,
  });
  const writeTerminalCommand = useAtomCommand(terminalEnvironment.write, {
    label: "terminal write",
    reportFailure: false,
  });
  const closeTerminalCommand = useAtomCommand(terminalEnvironment.close, {
    label: "terminal close",
    reportFailure: false,
  });

  const [pinnedTarget, setPinnedTarget] = useState<PinnedTerminalTarget | null>(null);
  const [launchContextState, setLaunchContextState] = useState<HubTerminalLaunchContext | null>(
    null,
  );

  const findShellForRef = (ref: ScopedThreadRef): EnvironmentThreadShell | null => {
    const key = scopedThreadKey(ref);
    const shell = allThreadShellByKey.get(key) ?? readThreadShell(ref);
    return shell !== null && shell.deletedAt === null ? shell : null;
  };

  const findProjectForShell = (
    ref: ScopedThreadRef,
    shell: EnvironmentThreadShell | null,
  ): EnvironmentProject | null => {
    if (shell === null) return null;
    return (
      allProjects.find(
        (project) => project.environmentId === ref.environmentId && project.id === shell.projectId,
      ) ?? null
    );
  };

  const candidatePinnedRef =
    pinnedTarget !== null &&
    projectKey !== null &&
    pinnedTarget.projectKey === projectKey &&
    findShellForRef(pinnedTarget.threadRef) !== null
      ? pinnedTarget.threadRef
      : null;
  const candidatePinnedOpen = useTerminalUiStateStore((state) =>
    candidatePinnedRef !== null
      ? selectThreadTerminalUiState(state.terminalUiStateByThreadKey, candidatePinnedRef)
          .terminalOpen
      : false,
  );
  const inspectedWorkerKey =
    rightPaneMode.kind === "thread" || rightPaneMode.kind === "diff"
      ? scopedThreadKey(rightPaneMode.workerRef)
      : null;
  const candidatePinnedKey =
    candidatePinnedRef !== null ? scopedThreadKey(candidatePinnedRef) : null;
  // Once a worker terminal is closed and the user leaves that worker pane, fall back to Coordinator
  // so a stale (or offline remote) worker pin cannot hijack or lock the Coordinator terminal toggle.
  const staleClosedPinnedTarget =
    candidatePinnedRef !== null &&
    !candidatePinnedOpen &&
    inspectedWorkerKey !== candidatePinnedKey;
  if (staleClosedPinnedTarget && pinnedTarget !== null) {
    setPinnedTarget(null);
  }
  const validPinnedRef = staleClosedPinnedTarget ? null : candidatePinnedRef;

  const activeTerminalRef = validPinnedRef ?? coordinatorRef;
  const activeTerminalKey = activeTerminalRef !== null ? scopedThreadKey(activeTerminalRef) : null;
  const coordinatorKey = coordinatorRef !== null ? scopedThreadKey(coordinatorRef) : null;
  const isPinnedWorkerTerminal =
    activeTerminalKey !== null && (coordinatorKey === null || activeTerminalKey !== coordinatorKey);

  const activeTerminalShell =
    activeTerminalRef !== null ? findShellForRef(activeTerminalRef) : null;
  const activeTerminalProject =
    activeTerminalRef !== null ? findProjectForShell(activeTerminalRef, activeTerminalShell) : null;
  const activeTerminalEnvMeta =
    activeTerminalRef !== null
      ? ownEnvironmentsById.get(activeTerminalRef.environmentId)
      : undefined;
  const activeTerminalConnected = activeTerminalEnvMeta?.connected === true;
  const canReadActiveTerminal = useEnvironmentScope(
    activeTerminalRef?.environmentId ?? null,
    AuthTerminalReadScope,
  );
  const canOperateActiveTerminal = useEnvironmentScope(
    activeTerminalRef?.environmentId ?? null,
    AuthTerminalOperateScope,
  );

  const terminalUiState = useTerminalUiStateStore((state) =>
    selectThreadTerminalUiState(state.terminalUiStateByThreadKey, activeTerminalRef),
  );
  const terminalOpen = activeTerminalRef !== null && terminalUiState.terminalOpen;

  const capability = resolveCoordinatorTerminalCapability({
    hasTarget: activeTerminalRef !== null,
    connected: activeTerminalConnected,
    hasWorkspace:
      activeTerminalProject !== null && activeTerminalProject.workspaceRoot.trim().length > 0,
    canReadTerminal: canReadActiveTerminal,
    canOperateTerminal: canOperateActiveTerminal,
  });

  const activeLaunchContext =
    launchContextState !== null &&
    activeTerminalKey !== null &&
    launchContextState.threadKey === activeTerminalKey &&
    terminalOpen
      ? { cwd: launchContextState.cwd, worktreePath: launchContextState.worktreePath }
      : null;

  const shortcutLabelOptions = {
    context: {
      terminalFocus: true,
      terminalOpen,
    },
  };
  const headerToggleShortcutLabel = shortcutLabelForCommand(keybindings, "terminal.toggle");
  const toggleShortcutLabel =
    shortcutLabelForCommand(keybindings, "terminal.toggle", shortcutLabelOptions) ?? undefined;
  const splitShortcutLabel =
    shortcutLabelForCommand(keybindings, "terminal.split", shortcutLabelOptions) ?? undefined;
  const splitVerticalShortcutLabel =
    shortcutLabelForCommand(keybindings, "terminal.splitVertical", shortcutLabelOptions) ??
    undefined;
  const newShortcutLabel =
    shortcutLabelForCommand(keybindings, "terminal.new", shortcutLabelOptions) ?? undefined;
  const closeShortcutLabel =
    shortcutLabelForCommand(keybindings, "terminal.close", shortcutLabelOptions) ?? undefined;

  const reportDrawerBlocked = (
    status: CoordinatorTerminalDrawerStatus,
    envLabel: string | null,
  ) => {
    if (status === "offline") {
      toastManager.add({
        type: "warning",
        title: gt`Terminal unavailable`,
        description: envLabel
          ? gt`Connect to ${{ label: envLabel }} to open its terminal.`
          : gt`Connect to this environment to open its terminal.`,
      });
      return;
    }
    if (status === "no_permission") {
      toastManager.add({
        type: "warning",
        title: gt`Terminal access required`,
        description: envLabel
          ? gt`This connection does not grant terminal access on ${{ label: envLabel }}.`
          : gt`This connection does not grant terminal access on this environment.`,
      });
      return;
    }
    if (status === "no_workspace") {
      toastManager.add({
        type: "warning",
        title: gt`Terminal unavailable`,
        description: gt`No workspace directory is available for this thread.`,
      });
    }
  };

  const reportRunBlocked = (
    status: CoordinatorTerminalRunStatus,
    envLabel: string | null,
    hasReadOnlyAccess: boolean,
  ) => {
    if (status === "offline") {
      toastManager.add({
        type: "warning",
        title: gt`Cannot run command`,
        description: envLabel
          ? gt`Connect to ${{ label: envLabel }} to run commands in its terminal.`
          : gt`Connect to this environment to run commands in its terminal.`,
      });
      return;
    }
    if (status === "no_permission") {
      toastManager.add({
        type: "warning",
        title: gt`Terminal write permission required`,
        description: hasReadOnlyAccess
          ? envLabel
            ? gt`Terminal access on ${{ label: envLabel }} is read-only and cannot run commands.`
            : gt`Terminal access on this environment is read-only and cannot run commands.`
          : envLabel
            ? gt`This connection does not have permission to run terminal commands on ${{ label: envLabel }}.`
            : gt`This connection does not have permission to run terminal commands on this environment.`,
      });
      return;
    }
    toastManager.add({
      type: "warning",
      title: gt`Cannot run command`,
      description: gt`No workspace directory is available for this thread.`,
    });
  };

  const readKnownSessionsFor = (ref: ScopedThreadRef) =>
    readEnvironmentScope(ref.environmentId, AuthTerminalReadScope)
      ? appAtomRegistry.get(knownTerminalSessionsAtom(ref.environmentId, ref.threadId))
      : null;

  const allocateTerminalIdFor = (ref: ScopedThreadRef): string => {
    const knownSessions = readKnownSessionsFor(ref);
    const uiState = selectThreadTerminalUiState(
      useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
      ref,
    );
    const panelSurfaces = selectThreadRightPanelState(
      useRightPanelStore.getState().byThreadKey,
      ref,
    ).surfaces;
    const ids = new Set([
      ...(knownSessions ?? []).map((session) => session.target.terminalId),
      ...uiState.terminalIds,
      ...panelSurfaces.flatMap((surface) =>
        surface.kind === "terminal" ? surface.terminalIds : [],
      ),
      ...closingTerminalIds(ref),
    ]);
    const canReuse =
      knownSessions !== null && readEnvironmentScope(ref.environmentId, AuthTerminalReadScope);
    return nextTerminalId([...ids], canReuse ? undefined : randomUUID());
  };

  const launchTerminalFor = (
    ref: ScopedThreadRef,
    options: {
      readonly place: (terminalId: string) => void;
      readonly terminalId?: string;
      readonly size?: { readonly cols: number; readonly rows: number };
    },
  ) => {
    if (!readEnvironmentScope(ref.environmentId, AuthTerminalOperateScope)) return null;
    if (ownEnvironmentsById.get(ref.environmentId)?.connected !== true) return null;
    const shell = findShellForRef(ref);
    const project = findProjectForShell(ref, shell);
    if (!project || project.workspaceRoot.trim().length === 0) return null;
    const worktreePath = shell?.worktreePath ?? null;
    const cwd = projectScriptCwd({
      project: { cwd: project.workspaceRoot },
      worktreePath,
    });
    const terminalId = options.terminalId ?? allocateTerminalIdFor(ref);
    options.place(terminalId);
    const result = openTerminalCommand({
      environmentId: ref.environmentId,
      input: {
        threadId: ref.threadId,
        terminalId,
        cwd,
        ...(worktreePath !== null ? { worktreePath } : {}),
        env: projectScriptRuntimeEnv({
          project: { cwd: project.workspaceRoot },
          worktreePath,
        }),
        ...options.size,
      },
    });
    return { terminalId, cwd, worktreePath, result };
  };

  const watchTerminalOpenResult = (
    result: Promise<Awaited<ReturnType<typeof openTerminalCommand>>>,
  ) => {
    void result.then((openResult) => {
      if (openResult._tag === "Failure" && !isAtomCommandInterrupted(openResult)) {
        const error = squashAtomCommandFailure(openResult);
        toastManager.add({
          type: "error",
          title: gt`Could not open terminal`,
          description:
            thrownErrorMessage(error, messages) ?? gt`Failed to start the terminal session.`,
        });
      }
    });
  };

  const writeToTerminalFor = async (ref: ScopedThreadRef, terminalId: string, data: string) => {
    if (!readEnvironmentScope(ref.environmentId, AuthTerminalOperateScope)) return null;
    const results: Array<Awaited<ReturnType<typeof writeTerminalCommand>>> = [];
    await terminalInputWriter(JSON.stringify([ref.environmentId, ref.threadId, terminalId]))(
      data,
      async (chunk, framing) => {
        const result = await writeTerminalCommand({
          environmentId: ref.environmentId,
          input: { threadId: ref.threadId, terminalId, data: chunk, ...framing },
        });
        results.push(result);
        return result._tag === "Success";
      },
    );
    return results.find((result) => result._tag === "Failure") ?? results.at(-1) ?? null;
  };

  const closeTerminalSessionFor = (ref: ScopedThreadRef, terminalId: string) => {
    if (!readEnvironmentScope(ref.environmentId, AuthTerminalOperateScope)) return;
    const { environmentId, threadId } = ref;
    void holdTerminalIdWhileClosing(ref, terminalId, async () => {
      const closeResult = await closeTerminalCommand({
        environmentId,
        input: { threadId, terminalId, deleteHistory: true },
      });
      if (
        closeResult._tag === "Failure" &&
        !isAtomCommandInterrupted(closeResult) &&
        readEnvironmentScope(environmentId, AuthTerminalOperateScope)
      ) {
        await writeTerminalCommand({
          environmentId,
          input: { threadId, terminalId, data: "exit\n" },
        });
      }
    });
  };

  const openOrReuseTerminalFor = (ref: ScopedThreadRef) => {
    const store = useTerminalUiStateStore.getState();
    const uiState = selectThreadTerminalUiState(store.terminalUiStateByThreadKey, ref);
    const canWrite = readEnvironmentScope(ref.environmentId, AuthTerminalOperateScope);
    if (canWrite && uiState.terminalIds.length === 0) {
      const panelSurfaces = selectThreadRightPanelState(
        useRightPanelStore.getState().byThreadKey,
        ref,
      ).surfaces;
      const panelTerminalIds = new Set(
        panelSurfaces.flatMap((surface) =>
          surface.kind === "terminal" ? surface.terminalIds : [],
        ),
      );
      const closingIds = new Set(closingTerminalIds(ref));
      const knownSessions = readKnownSessionsFor(ref) ?? [];
      const serverOrderedIds = knownSessions
        .map((session) => session.target.terminalId)
        .filter((id) => !panelTerminalIds.has(id));
      const runningIds = selectRunningSubprocessTerminalIds(knownSessions);
      const isReusable = (id: string) => !panelTerminalIds.has(id) && !closingIds.has(id);
      const existingTerminalId = runningIds.find(isReusable) ?? serverOrderedIds.find(isReusable);
      if (existingTerminalId !== undefined) {
        store.ensureTerminal(ref, existingTerminalId, { open: true, active: true });
        focusActiveDrawerTerminal(ref);
        return;
      }
      const launched = launchTerminalFor(ref, {
        place: (terminalId) => store.ensureTerminal(ref, terminalId, { open: true }),
      });
      if (launched) {
        focusTerminal(ref, launched.terminalId);
        watchTerminalOpenResult(launched.result);
        return;
      }
    }
    store.setTerminalOpen(ref, true);
    focusActiveDrawerTerminal(ref);
  };

  const setTerminalOpen = (open: boolean) => {
    if (activeTerminalRef === null) return;
    useTerminalUiStateStore.getState().setTerminalOpen(activeTerminalRef, open);
    if (open) {
      focusActiveDrawerTerminal(activeTerminalRef);
      return;
    }
    // Closing a worker terminal after returning to the board resets the drawer to Coordinator.
    if (isPinnedWorkerTerminal) {
      const inspectedWorkerKey =
        rightPaneMode.kind === "thread" || rightPaneMode.kind === "diff"
          ? scopedThreadKey(rightPaneMode.workerRef)
          : null;
      if (inspectedWorkerKey !== activeTerminalKey) {
        setPinnedTarget(null);
      }
    }
  };
  const setTerminalOpenStable = useStableCallback(setTerminalOpen);

  const toggleTerminalVisibility = () => {
    if (activeTerminalRef === null) return false;
    if (terminalOpen) {
      setTerminalOpen(false);
      return true;
    }
    if (!capability.canOpenDrawer) {
      reportDrawerBlocked(capability.drawerStatus, activeTerminalEnvMeta?.label ?? null);
      return true;
    }
    openOrReuseTerminalFor(activeTerminalRef);
    return true;
  };
  const toggleTerminalVisibilityStable = useStableCallback(toggleTerminalVisibility);

  const runShellCommand = async (sourceRef: ScopedThreadRef, command: string) => {
    const sourceShell = findShellForRef(sourceRef);
    const targetRef = resolveCoordinatorShellTarget({
      sourceRef,
      coordinatorRef,
      sourceWorktreePath: sourceShell?.worktreePath ?? null,
      coordinatorWorktreePath: coordinatorShell?.worktreePath ?? null,
    });
    const targetKey = scopedThreadKey(targetRef);
    const targetShell = findShellForRef(targetRef);
    const targetProject = findProjectForShell(targetRef, targetShell);
    const targetEnvMeta = ownEnvironmentsById.get(targetRef.environmentId);
    const canReadTarget = readEnvironmentScope(targetRef.environmentId, AuthTerminalReadScope);
    const canOperateTarget = readEnvironmentScope(
      targetRef.environmentId,
      AuthTerminalOperateScope,
    );
    const targetCapability = resolveCoordinatorTerminalCapability({
      hasTarget: true,
      connected: targetEnvMeta?.connected === true,
      hasWorkspace: targetProject !== null && targetProject.workspaceRoot.trim().length > 0,
      canReadTerminal: canReadTarget,
      canOperateTerminal: canOperateTarget,
    });

    if (!targetCapability.canRunCommand || targetProject === null) {
      reportRunBlocked(targetCapability.runStatus, targetEnvMeta?.label ?? null, canReadTarget);
      return;
    }

    if (coordinatorKey !== null && targetKey === coordinatorKey) {
      setPinnedTarget(null);
    } else if (projectKey !== null) {
      setPinnedTarget({ projectKey, threadRef: targetRef });
    }
    if (coordinatorKey === null || scopedThreadKey(sourceRef) !== coordinatorKey) {
      onBeforeOpenFromWorker?.();
    }

    const store = useTerminalUiStateStore.getState();
    const targetUiState = selectThreadTerminalUiState(store.terminalUiStateByThreadKey, targetRef);
    const knownSessions = readKnownSessionsFor(targetRef);
    const panelSurfaces = selectThreadRightPanelState(
      useRightPanelStore.getState().byThreadKey,
      targetRef,
    ).surfaces;
    const panelTerminalIds = new Set(
      panelSurfaces.flatMap((surface) => (surface.kind === "terminal" ? surface.terminalIds : [])),
    );
    const serverOrderedIds = (knownSessions ?? [])
      .map((session) => session.target.terminalId)
      .filter((id) => !panelTerminalIds.has(id));
    const runningIds = selectRunningSubprocessTerminalIds(knownSessions ?? []);
    const reusableTerminalId =
      knownSessions !== null && canReadTarget
        ? findReusableProjectScriptTerminal({
            drawerTerminalIds: [...new Set([...targetUiState.terminalIds, ...serverOrderedIds])],
            activeTerminalId: targetUiState.activeTerminalId,
            panelTerminalIds,
            runningTerminalIds: runningIds,
            closingTerminalIds: closingTerminalIds(targetRef),
          })
        : null;

    const launched = launchTerminalFor(targetRef, {
      place: (terminalId) =>
        reusableTerminalId === null
          ? store.newTerminal(targetRef, terminalId)
          : store.ensureTerminal(targetRef, terminalId, { open: true }),
      ...(reusableTerminalId === null
        ? { size: { cols: SCRIPT_TERMINAL_COLS, rows: SCRIPT_TERMINAL_ROWS } }
        : { terminalId: reusableTerminalId }),
    });
    if (!launched) return;

    setLaunchContextState({
      threadKey: targetKey,
      cwd: launched.cwd,
      worktreePath: launched.worktreePath,
    });
    focusTerminal(targetRef, launched.terminalId);

    const openResult = await launched.result;
    if (openResult._tag === "Failure") {
      if (!isAtomCommandInterrupted(openResult)) {
        const error = squashAtomCommandFailure(openResult);
        toastManager.add({
          type: "error",
          title: gt`Could not open terminal`,
          description:
            thrownErrorMessage(error, messages) ?? gt`Failed to start the terminal session.`,
        });
      }
      return;
    }

    const writeResult = await writeToTerminalFor(targetRef, launched.terminalId, `${command}\r`);
    if (writeResult && writeResult._tag === "Failure" && !isAtomCommandInterrupted(writeResult)) {
      const error = squashAtomCommandFailure(writeResult);
      toastManager.add({
        type: "error",
        title: gt`Could not run command`,
        description:
          thrownErrorMessage(error, messages) ?? gt`Failed to send the command to the terminal.`,
      });
    }
  };
  const runShellCommandStable = useStableCallback((sourceRef: ScopedThreadRef, command: string) => {
    void runShellCommand(sourceRef, command);
  });

  const switchToCoordinatorTerminal = () => {
    if (coordinatorRef === null) return;
    const envMeta = ownEnvironmentsById.get(coordinatorRef.environmentId);
    const shell = findShellForRef(coordinatorRef);
    const project = findProjectForShell(coordinatorRef, shell);
    const canRead = readEnvironmentScope(coordinatorRef.environmentId, AuthTerminalReadScope);
    const canOperate = readEnvironmentScope(coordinatorRef.environmentId, AuthTerminalOperateScope);
    const coordCapability = resolveCoordinatorTerminalCapability({
      hasTarget: true,
      connected: envMeta?.connected === true,
      hasWorkspace: project !== null && project.workspaceRoot.trim().length > 0,
      canReadTerminal: canRead,
      canOperateTerminal: canOperate,
    });
    if (!coordCapability.canOpenDrawer) {
      reportDrawerBlocked(coordCapability.drawerStatus, envMeta?.label ?? null);
      return;
    }
    setPinnedTarget(null);
    openOrReuseTerminalFor(coordinatorRef);
  };
  const switchToCoordinatorTerminalStable = useStableCallback(switchToCoordinatorTerminal);

  const addTerminalContext = (selection: TerminalContextSelection) => {
    const draftTarget = coordinatorRef ?? activeTerminalRef;
    if (draftTarget === null) return;
    useComposerDraftStore.getState().addTerminalContexts(draftTarget, [
      {
        id: randomUUID(),
        threadId: draftTarget.threadId,
        createdAt: new Date().toISOString(),
        ...selection,
      },
    ]);
  };
  const addTerminalContextStable = useStableCallback(addTerminalContext);

  const splitActiveTerminal = (direction: "horizontal" | "vertical") => {
    if (activeTerminalRef === null) return false;
    if (!capability.canRunCommand) {
      reportRunBlocked(
        capability.runStatus,
        activeTerminalEnvMeta?.label ?? null,
        canReadActiveTerminal,
      );
      return false;
    }
    const store = useTerminalUiStateStore.getState();
    const uiState = selectThreadTerminalUiState(
      store.terminalUiStateByThreadKey,
      activeTerminalRef,
    );
    const activeGroup =
      uiState.terminalGroups.find((group) => group.id === uiState.activeTerminalGroupId) ??
      uiState.terminalGroups.find((group) =>
        group.terminalIds.includes(uiState.activeTerminalId),
      ) ??
      null;
    if ((activeGroup?.terminalIds.length ?? 0) >= MAX_TERMINALS_PER_GROUP) return false;
    const launched = launchTerminalFor(activeTerminalRef, {
      place: (terminalId) =>
        direction === "vertical"
          ? store.splitTerminalVertical(activeTerminalRef, terminalId)
          : store.splitTerminal(activeTerminalRef, terminalId),
    });
    if (!launched) return false;
    focusTerminal(activeTerminalRef, launched.terminalId);
    watchTerminalOpenResult(launched.result);
    return true;
  };

  const createNewActiveTerminal = () => {
    if (activeTerminalRef === null) return false;
    if (!capability.canRunCommand) {
      reportRunBlocked(
        capability.runStatus,
        activeTerminalEnvMeta?.label ?? null,
        canReadActiveTerminal,
      );
      return false;
    }
    const store = useTerminalUiStateStore.getState();
    const launched = launchTerminalFor(activeTerminalRef, {
      place: (terminalId) => store.newTerminal(activeTerminalRef, terminalId),
    });
    if (!launched) return false;
    focusTerminal(activeTerminalRef, launched.terminalId);
    watchTerminalOpenResult(launched.result);
    return true;
  };

  const requestCloseActiveTerminal = () => {
    if (activeTerminalRef === null || !canOperateActiveTerminal || !terminalOpen) return false;
    const targetRef = activeTerminalRef;
    const terminalId = terminalUiState.activeTerminalId;
    if (terminalId.length === 0) return false;
    const knownSessions = readKnownSessionsFor(targetRef) ?? [];
    const matchedSession = knownSessions.find(
      (session) => session.target.terminalId === terminalId,
    );
    const label = matchedSession
      ? resolveTerminalSessionLabel(terminalId, matchedSession.state.summary, messages)
      : getTerminalLabel(terminalId, messages);
    void confirmTerminalClose([label], view).then((confirmed) => {
      if (confirmed && readEnvironmentScope(targetRef.environmentId, AuthTerminalOperateScope)) {
        closeTerminalSessionFor(targetRef, terminalId);
        useTerminalUiStateStore.getState().closeTerminal(targetRef, terminalId);
        focusActiveDrawerTerminal(targetRef);
      }
    });
    return true;
  };

  const handleKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (background || activeTerminalRef === null) return;
    if (isElementOfAnyWindow(event.target) && event.target.closest("[data-keybinding-capture]")) {
      return;
    }
    const doc = eventDocument(event);
    if (preventRepeatedTerminalCloseShortcut(event, keybindings)) {
      event.stopPropagation();
      return;
    }
    if (isTerminalCloseConfirmPending(view) && preventTerminalCloseShortcut(event, keybindings)) {
      event.stopPropagation();
      return;
    }
    if (isCommandPaletteOpen(view)) return;
    const terminalFocusOwner = getTerminalFocusOwner(doc);
    if (event.defaultPrevented && terminalFocusOwner === null) return;

    const command = resolveShortcutCommand(event, keybindings, {
      matchCommand: (candidate) => HUB_TERMINAL_COMMANDS.has(candidate),
      context: {
        terminalFocus: terminalFocusOwner !== null,
        terminalOpen,
        editableFocus: isEditableFocused(event.target),
        isWeb: !isElectron,
        isDesktop: isElectron,
      },
    });
    if (command === null) return;
    if (command === "terminal.toggle" && doc.querySelector(OPEN_LAYER) !== null) return;

    let handled = false;
    if (command === "terminal.toggle") {
      handled = toggleTerminalVisibility();
    } else if (command === "terminal.new") {
      handled = createNewActiveTerminal();
    } else if (command === "terminal.split") {
      handled = splitActiveTerminal("horizontal");
    } else if (command === "terminal.splitVertical") {
      handled = splitActiveTerminal("vertical");
    } else if (command === "terminal.close") {
      handled = requestCloseActiveTerminal();
    } else if (command === "terminal.previous" && terminalFocusOwner === "drawer") {
      handled = cycleThreadTerminal(activeTerminalRef, "drawer", "previous");
    } else if (command === "terminal.next" && terminalFocusOwner === "drawer") {
      handled = cycleThreadTerminal(activeTerminalRef, "drawer", "next");
    }

    if (
      !handled &&
      (terminalFocusOwner === null ||
        (command !== "terminal.previous" && command !== "terminal.next"))
    ) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to owner-window keydown events for Coordinator Hub terminal drawer shortcuts
  useEffect(() => {
    if (background) return;
    const onKeyDown = (event: KeyboardEvent) => handleKeyDown(event);
    view.addEventListener("keydown", onKeyDown, true);
    return () => {
      view.removeEventListener("keydown", onKeyDown, true);
    };
  }, [background, view]);

  const toggleDisabled = !terminalOpen && !capability.canOpenDrawer;
  const toggleTooltipLabel = (() => {
    if (!toggleDisabled) {
      return headerToggleShortcutLabel
        ? gt`Toggle terminal drawer (${{ shortcut: headerToggleShortcutLabel }})`
        : gt`Toggle terminal drawer`;
    }
    if (capability.drawerStatus === "offline") {
      return activeTerminalEnvMeta?.label
        ? gt`${{ label: activeTerminalEnvMeta.label }} is offline`
        : gt`Environment is offline`;
    }
    if (capability.drawerStatus === "no_permission") {
      return gt`Terminal access is not granted on this environment`;
    }
    return gt`Terminal drawer is unavailable`;
  })();

  const workerContextBanner: CoordinatorTerminalContextBanner | null =
    terminalOpen && isPinnedWorkerTerminal && activeTerminalRef !== null
      ? {
          title: activeTerminalShell?.title.trim() || gt`Worker`,
          environmentLabel:
            coordinatorRef !== null &&
            activeTerminalRef.environmentId !== coordinatorRef.environmentId
              ? (activeTerminalEnvMeta?.label ?? null)
              : null,
          worktreeLabel: coordinatorTerminalWorktreeLabel(activeTerminalShell?.worktreePath),
          canSwitchToCoordinator: coordinatorRef !== null,
        }
      : null;

  return {
    activeTerminalRef,
    activeTerminalKey,
    terminalOpen,
    toggleDisabled,
    toggleTooltipLabel,
    drawerAvailable: capability.canOpenDrawer,
    launchContext: activeLaunchContext,
    keybindings,
    toggleShortcutLabel,
    splitShortcutLabel,
    splitVerticalShortcutLabel,
    newShortcutLabel,
    closeShortcutLabel,
    workerContextBanner,
    onTerminalOpenChange: setTerminalOpenStable,
    onToggleTerminal: toggleTerminalVisibilityStable,
    onRunShellCommand: runShellCommandStable,
    onSwitchToCoordinatorTerminal: switchToCoordinatorTerminalStable,
    onAddTerminalContext: addTerminalContextStable,
  };
}
