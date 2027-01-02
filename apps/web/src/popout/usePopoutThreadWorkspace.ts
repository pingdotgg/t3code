import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  AuthOrchestrationOperateScope,
  AuthTerminalOperateScope,
  AuthTerminalReadScope,
  type ScopedThreadRef,
  type ServerConfig,
} from "@t3tools/contracts";
import { orchestrationV2WorktreePending } from "@t3tools/shared/orchestrationV2ThreadError";
import { msg, useGT } from "gt-react";
import { useEffect } from "react";

import { recallCheckoutIsRepo, rememberCheckoutIsRepo } from "~/components/ChatView.logic";
import { useSideChat } from "~/components/chat/useSideChat";
import { closingTerminalIds } from "~/components/terminal/closingTerminals";
import type { useThreadTerminalActions } from "~/components/terminal/useThreadTerminalActions";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useThreadChatGitStatus, useWorkspaceVisit } from "~/hooks/useWorkspaceRevision";
import { m } from "~/i18n/messages";
import { findReusableProjectScriptTerminal } from "~/lib/projectScriptTerminal";
import { focusTerminal } from "~/lib/terminalFocus";
import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";
import { useThreadCheckpointSummaries, useThreadStatus } from "~/state/entities";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";
import { useKnownTerminalSessions } from "~/state/terminalSessions";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "~/terminalUiStateStore";

import { selectIsPoppedOutForRef, usePopoutStore } from "./popoutStore";
import { focusPopoutWindow } from "./popoutWindows";
import { setThreadTerminalLaunchContext } from "./terminalLaunchContext";

const SCRIPT_TERMINAL_COLS = 120;
const SCRIPT_TERMINAL_ROWS = 32;

export function usePopoutThreadWorkspace(input: {
  readonly threadRef: ScopedThreadRef;
  readonly serverShell: EnvironmentThreadShell | null;
  readonly runs: Parameters<typeof orchestrationV2WorktreePending>[1];
  readonly project: EnvironmentProject | null;
  readonly serverConfig: ServerConfig | null;
  readonly worktreePath: string | null;
  readonly workspaceRoot: string | undefined;
  readonly terminalActions: ReturnType<typeof useThreadTerminalActions>;
}) {
  const {
    threadRef,
    serverShell,
    runs,
    project,
    serverConfig,
    worktreePath,
    workspaceRoot,
    terminalActions,
  } = input;
  const gt = useGT();
  const environmentId = threadRef.environmentId;
  const threadKey = scopedThreadKey(threadRef);
  const isServerThread = serverShell !== null;
  const detailRef = isServerThread ? threadRef : null;
  const threadStatus = useThreadStatus(detailRef);
  const gitStatusCwd = workspaceRoot ?? null;

  const workspaceVisit = useWorkspaceVisit({
    threadKey,
    detailRef,
    unloaded:
      detailRef !== null &&
      threadStatus !== "live" &&
      threadStatus !== "deleted" &&
      !threadRuntimeIsActive(serverShell?.runtime),
  });
  const threadWorkspace = { detailRef, visit: workspaceVisit };
  const gitStatus = useThreadChatGitStatus(environmentId, gitStatusCwd, threadWorkspace);
  const filesHead = gitStatus?.headSha ?? gitStatus?.refName ?? null;
  const liveIsGitRepo = gitStatus?.isRepo;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- caches git repo status per checkout while live status reloads
  useEffect(() => {
    if (gitStatusCwd !== null && liveIsGitRepo !== undefined) {
      rememberCheckoutIsRepo(environmentId, gitStatusCwd, liveIsGitRepo);
    }
  }, [environmentId, gitStatusCwd, liveIsGitRepo]);

  const turnDiffSummaries = useThreadCheckpointSummaries(detailRef);
  const knownIsGitRepo = liveIsGitRepo ?? recallCheckoutIsRepo(environmentId, gitStatusCwd);
  const diffAvailable =
    project !== null &&
    ((knownIsGitRepo ?? true) ||
      (project.trackedFolders?.length ?? 0) > 0 ||
      turnDiffSummaries.some((summary) => summary.repositories !== undefined));

  const canOperateThread = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const isSubagentThread = serverShell?.lineage.relationshipToParent === "subagent";
  const sideChatsOffered =
    canOperateThread &&
    serverShell?.lineage.sideChat !== true &&
    !isSubagentThread &&
    serverConfig?.environment.capabilities.sideChats === true;

  const sideChat = useSideChat({
    threadRef: sideChatsOffered && isServerThread ? threadRef : null,
    readSettings: () => ({
      runtimeMode: serverShell?.runtimeMode ?? "full-access",
      modelSelection: serverShell?.modelSelection,
    }),
    onError: (message) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Could not start a side chat.")),
          description: message,
        }),
      );
    },
  });

  const sideChatDisabledReason =
    serverShell?.lineage.sideChat === true
      ? gt("Side chats cannot start side chats.")
      : isSubagentThread
        ? gt("Subagent threads cannot start side chats.")
        : serverConfig === null
          ? gt("Side chats are not ready yet. Try again in a moment.")
          : serverConfig.environment.capabilities.sideChats !== true
            ? gt("Update this environment's AgentVela server to use side chats.")
            : sideChatsOffered && !isServerThread
              ? gt("Side chats start after the first message.")
              : sideChat.available && orchestrationV2WorktreePending(worktreePath, runs)
                ? gt("Available once the thread's worktree is set up.")
                : null;

  const knownTerminals = useKnownTerminalSessions({
    environmentId,
    threadId: threadRef.threadId,
  });

  const runShellCommand = useStableCallback((command: string) => {
    if (!readEnvironmentScope(environmentId, AuthTerminalOperateScope) || !workspaceRoot) return;
    const terminalUiState = selectThreadTerminalUiState(
      useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
      threadRef,
    );
    const panelSurfaces = selectThreadRightPanelState(
      useRightPanelStore.getState().byThreadKey,
      threadRef,
    ).surfaces;
    const panelTerminalIds = new Set(
      panelSurfaces.flatMap((surface) => (surface.kind === "terminal" ? surface.terminalIds : [])),
    );
    const serverOrderedIds = (knownTerminals ?? []).map((session) => session.target.terminalId);
    const runningIds = (knownTerminals ?? [])
      .filter((session) => session.state.hasRunningSubprocess)
      .map((session) => session.target.terminalId);
    const reusableTerminalId = readEnvironmentScope(environmentId, AuthTerminalReadScope)
      ? findReusableProjectScriptTerminal({
          drawerTerminalIds: [...new Set([...terminalUiState.terminalIds, ...serverOrderedIds])],
          activeTerminalId: terminalUiState.activeTerminalId,
          panelTerminalIds,
          runningTerminalIds: runningIds,
          closingTerminalIds: closingTerminalIds(threadRef),
        })
      : null;

    setThreadTerminalLaunchContext(threadRef, {
      cwd: workspaceRoot,
      worktreePath,
    });
    const launched = terminalActions.launchTerminal({
      place: (terminalId) =>
        reusableTerminalId === null
          ? useTerminalUiStateStore.getState().newTerminal(threadRef, terminalId)
          : useTerminalUiStateStore
              .getState()
              .ensureTerminal(threadRef, terminalId, { open: true }),
      ...(reusableTerminalId === null
        ? { size: { cols: SCRIPT_TERMINAL_COLS, rows: SCRIPT_TERMINAL_ROWS } }
        : { terminalId: reusableTerminalId }),
      location: { cwd: workspaceRoot, worktreePath },
      stopOnSettle: false,
    });
    if (!launched) return;
    const targetTerminalId = launched.terminalId;
    if (selectIsPoppedOutForRef(usePopoutStore.getState(), "terminal-drawer", threadRef)) {
      focusPopoutWindow("terminal-drawer");
    }
    focusTerminal(threadRef, targetTerminalId);
    const reportFailure = (error?: unknown) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg('Failed to run script "{name}".', { name: m(msg("Chat code block")) })),
          description: thrownErrorMessage(error, m) ?? m(msg("An unexpected error occurred.")),
        }),
      );
    };
    void launched.result.then(async (openResult) => {
      if (openResult._tag === "Failure") {
        if (!isAtomCommandInterrupted(openResult)) {
          reportFailure(squashAtomCommandFailure(openResult));
        }
        return;
      }
      const writeResult = await terminalActions.writeToTerminal(
        targetTerminalId,
        `${command}\r`,
        reportFailure,
      );
      if (writeResult?._tag === "Failure" && !isAtomCommandInterrupted(writeResult)) {
        reportFailure(squashAtomCommandFailure(writeResult));
      }
    });
  });

  return {
    threadWorkspace,
    gitStatus,
    filesHead,
    diffAvailable,
    sideChatsOffered,
    sideChatAvailable: sideChat.available,
    sideChatDisabledReason,
    openSideChat: () => void sideChat.open(),
    runShellCommand,
  };
}
