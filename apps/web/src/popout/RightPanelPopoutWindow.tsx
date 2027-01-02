import {
  AuthPreviewOperateScope,
  AuthTerminalOperateScope,
  type PreviewAnnotationPayload,
  type PreviewSessionSnapshot,
  type ResolvedKeybindingsConfig,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { resolveWorkspaceFilePath } from "@t3tools/shared/path";
import { getTerminalLabel, resolveTerminalSessionLabel } from "@t3tools/shared/terminalLabelsCopy";
import { useRouter } from "@tanstack/react-router";
import { msg, useMessages } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { isElectron } from "~/env";
import { isBrowserSettingsReadError } from "~/browser/openFileInPreview";
import type { DeveloperTool } from "~/components/developer-tools/toolboxStore";
import { previewRuntimeTabId } from "~/browser/previewRuntimeTabId";
import { isPreviewAvailableFor } from "~/browser/previewRuntime";
import { DeviceSetupDialogHost, openDeviceSetupDialog } from "~/components/chat/ChatOverlayHosts";
import { ThreadRightPanelSurfaceContent } from "~/components/chat/ThreadWorkspaceReaders";
import { needsDeviceSetup } from "~/components/chat/useRightPanelActions";
import { addBrowserSurface } from "~/components/preview/addBrowserSurface";
import { dispatchPreviewAction } from "~/components/preview/previewActionBus";
import { LinkPullRequestDialogHost } from "~/components/pullRequest/LinkPullRequestDialog";
import { threadPullRequestPanelTarget } from "~/components/pullRequest/pullRequestDetail.logic";
import { useThreadLinkedPullRequest } from "~/components/pullRequest/useThreadLinkedPullRequest";
import { RightPanelTabs, type RightPanelTabsHandle } from "~/components/RightPanelTabs";
import { useThreadTerminalActions } from "~/components/terminal/useThreadTerminalActions";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { useComposerDraftStore, type ComposerImageAttachment } from "~/composerDraftStore";
import { useDiffPanelStore } from "~/diffPanelStore";
import { FileMetadataThreadProvider } from "~/hooks/FileMetadataThreadProvider";
import { useActiveCopyReferenceReader } from "~/hooks/useActiveCopyReferenceTarget";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { useOpenSurfaceInMainView } from "~/hooks/useOpenSurfaceInMainView";
import { useRightPanelSurfaceClose } from "~/hooks/useRightPanelSurfaceClose";
import { useStableCallback } from "~/hooks/useStableCallback";
import { m } from "~/i18n/messages";
import { shortcutLabelForCommand } from "~/keybindings";
import { copyActiveReference } from "~/lib/copyThreadReference";
import { cycleThreadTerminal } from "~/lib/cycleThreadTerminal";
import { confirmTerminalClose } from "~/lib/terminalCloseConfirm";
import { focusActivePanelTerminal, focusTerminal } from "~/lib/terminalFocus";
import {
  readThreadPreviewState,
  setActivePreviewTab,
  useThreadPreviewState,
} from "~/previewStateStore";
import {
  selectSelectedRightPanelSurface,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "~/rightPanelStore";
import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeProjectRef } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage, thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { formatFilePathForClipboard } from "@t3tools/client-runtime/media-actions";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { visibleThreadPullRequests } from "@t3tools/client-runtime/thread-pull-requests";
import { readLoadedDeviceState } from "~/state/device";
import { useProject, useQuietThreadProjection, useQuietThreadShell } from "~/state/entities";
import { previewEnvironment } from "~/state/preview";
import { serverEnvironment } from "~/state/server";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";
import { useKnownTerminalSessions } from "~/state/terminalSessions";
import { useTerminalUiStateStore } from "~/terminalUiStateStore";
import { MAX_TERMINALS_PER_GROUP } from "~/types";
import { useAtomCommand } from "~/state/use-atom-command";

import {
  focusMainWindowWorkspace,
  navigateMainWindowToThread,
  routeAnnotationToMainWindow,
  routeTerminalContextToMainWindow,
} from "./popoutWindows";
import {
  makePopoutShortcutContext,
  useRightPanelPopoutCommandHandler,
} from "./SharedListRightPanelPopout";
import { useThreadTerminalLaunchContext } from "./terminalLaunchContext";
import { usePopoutThreadWorkspace } from "./usePopoutThreadWorkspace";

const EMPTY_PENDING_FILE_SURFACES: ReadonlySet<string> = new Set();

export function ThreadRightPanelPopout(props: {
  readonly threadRef: ScopedThreadRef;
  readonly childDocument: Document;
  readonly keybindings: ResolvedKeybindingsConfig;
}) {
  const { threadRef, childDocument, keybindings } = props;
  const router = useRouter();
  const messages = useMessages();
  const tabsRef = useRef<RightPanelTabsHandle>(null);
  const threadKey = scopedThreadKey(threadRef);
  const environmentId = threadRef.environmentId;
  const serverShell = useQuietThreadShell(threadRef);
  const serverStructure = useQuietThreadProjection(threadRef);
  const draftThread = useComposerDraftStore((store) => store.getDraftThreadByRef(threadRef));
  const draftId = useComposerDraftStore((store) => store.getDraftIdByRef(threadRef));
  const composerDraftTarget = draftId ?? threadRef;
  const projectId = serverShell?.projectId ?? draftThread?.projectId ?? null;
  const projectRef = projectId ? scopeProjectRef(environmentId, projectId) : null;
  const project = useProject(projectRef);
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const rightPanelState = useRightPanelStore((state) =>
    selectThreadRightPanelState(state.byThreadKey, threadRef),
  );
  const activeSurface = useRightPanelStore((state) =>
    selectSelectedRightPanelSurface(state.byThreadKey, threadRef),
  );
  const previewState = useThreadPreviewState(threadRef);
  const knownTerminals = useKnownTerminalSessions({
    environmentId,
    threadId: threadRef.threadId,
  });
  const terminalLabelsById = new Map<string, string>();
  for (const session of knownTerminals ?? []) {
    terminalLabelsById.set(
      session.target.terminalId,
      resolveTerminalSessionLabel(session.target.terminalId, session.state.summary, messages),
    );
  }
  const canOperatePreview = useEnvironmentScope(environmentId, AuthPreviewOperateScope);
  const canOperateTerminal = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const browserAvailable = isPreviewAvailableFor(environmentId);
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  const terminalActions = useThreadTerminalActions(threadRef);
  const storeCloseTerminal = useTerminalUiStateStore((state) => state.closeTerminal);
  const openSurfaceInMainView = useOpenSurfaceInMainView(threadRef);
  const [pendingFileSurfaceIdsByScope, setPendingFileSurfaceIdsByScope] = useState<
    ReadonlyMap<string, ReadonlySet<string>>
  >(() => new Map());
  const closeHandlers = useRightPanelSurfaceClose({ threadRef, terminalLabelsById });
  const getShortcutContext = useStableCallback(makePopoutShortcutContext(childDocument));

  const worktreePath = serverShell?.worktreePath ?? draftThread?.worktreePath ?? null;
  const workspaceRoot = worktreePath ?? project?.workspaceRoot ?? undefined;
  const pendingFilesScopeKey = workspaceRoot ? `${environmentId}:${workspaceRoot}` : null;
  const pendingFileSurfaceIds =
    (pendingFilesScopeKey ? pendingFileSurfaceIdsByScope.get(pendingFilesScopeKey) : undefined) ??
    EMPTY_PENDING_FILE_SURFACES;
  const isServerThread = serverShell !== null;
  const popoutWorkspace = usePopoutThreadWorkspace({
    threadRef,
    serverShell,
    runs: serverStructure?.projection.runs ?? [],
    project,
    serverConfig,
    worktreePath,
    workspaceRoot,
    terminalActions,
  });
  const diffAvailable = popoutWorkspace.diffAvailable;
  const terminalLaunchContext = useThreadTerminalLaunchContext(threadRef);
  const pullRequestsCapabilityKnown = serverConfig !== null;
  const supportsPullRequests = serverConfig?.environment.capabilities.pullRequests === true;
  const visiblePullRequests = visibleThreadPullRequests(serverShell?.pullRequests ?? []);
  const projectRepository = sourceControlClients.repositorySelector(project?.repositoryIdentity);
  const { linked: linkedPullRequest } = useThreadLinkedPullRequest({
    serverThreadRef: isServerThread ? threadRef : null,
    environmentId,
    persisted: serverShell?.linkedPullRequest ?? null,
    projectId,
    projectRepository,
    threadBranch: serverShell?.branch ?? draftThread?.branch ?? null,
    gitStatus: popoutWorkspace.gitStatus ?? null,
  });
  const pullRequestTarget = projectId
    ? threadPullRequestPanelTarget({
        projectId,
        pullRequests: visiblePullRequests,
        linkedPullRequest,
        branchPullRequest: serverShell?.branchPullRequest,
      })
    : null;
  const pullRequestsSurfaceAvailable =
    isServerThread && pullRequestsCapabilityKnown && visiblePullRequests.length > 0;
  const linkedItemsAvailable =
    pullRequestsSurfaceAvailable || (isServerThread && (serverShell?.issues?.length ?? 0) > 0);

  const annotationCount = useComposerDraftStore(
    (store) => store.getComposerDraft(composerDraftTarget)?.previewAnnotations.length ?? 0,
  );
  const previousAnnotationCountRef = useRef({ threadKey, count: annotationCount });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses and navigates the main window composer when a browser annotation is attached from the popped-out panel
  useEffect(() => {
    const prev = previousAnnotationCountRef.current;
    previousAnnotationCountRef.current = { threadKey, count: annotationCount };
    if (prev.threadKey === threadKey && annotationCount > prev.count) {
      navigateMainWindowToThread(router, threadRef);
      focusMainWindowWorkspace("composer");
    }
  }, [annotationCount, router, threadKey, threadRef]);

  const createBrowser = (profileId?: string, duplicateFrom?: PreviewSessionSnapshot) => {
    if (!canOperatePreview) return;
    void addBrowserSurface({
      threadRef,
      openPreview,
      ...(profileId === undefined ? {} : { profileId }),
      ...(duplicateFrom === undefined ? {} : { duplicateFrom }),
    }).then((result) => {
      if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      if (isBrowserSettingsReadError(error)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(msg("Unable to open browser")),
            description: errorDisplayMessage(error, m) ?? error.message,
          }),
        );
      }
    });
  };

  const addTerminalTab = useStableCallback(() => {
    const launched = terminalActions.launchTerminal({
      place: (terminalId) => useRightPanelStore.getState().openTerminal(threadRef, terminalId),
    });
    if (!launched) return;
    focusTerminal(threadRef, launched.terminalId);
    void launched.result;
  });

  const splitPanelTerminal = (direction: "horizontal" | "vertical") => {
    if (
      activeSurface?.kind !== "terminal" ||
      activeSurface.terminalIds.length >= MAX_TERMINALS_PER_GROUP
    ) {
      return;
    }
    const surfaceId = activeSurface.id;
    const launched = terminalActions.launchTerminal({
      place: (terminalId) =>
        useRightPanelStore.getState().splitTerminal(threadRef, surfaceId, terminalId, direction),
    });
    if (!launched) return;
    focusTerminal(threadRef, launched.terminalId);
    void launched.result;
  };

  const closePanelTerminal = useStableCallback(
    (terminalId: string, target: ScopedThreadRef = threadRef) => {
      const store = useRightPanelStore.getState();
      const surface = selectThreadRightPanelState(store.byThreadKey, target).surfaces.find(
        (entry) => entry.kind === "terminal" && entry.terminalIds.includes(terminalId),
      );
      if (!surface) return;
      terminalActions.closeTerminalSession(terminalId, target);
      storeCloseTerminal(target, terminalId);
      store.closeTerminal(target, surface.id, terminalId);
      focusActivePanelTerminal(target);
    },
  );

  const copyFilePath = useStableCallback((relativePath: string) => {
    const clipboardPath = formatFilePathForClipboard(
      workspaceRoot ? resolveWorkspaceFilePath(relativePath, workspaceRoot) : relativePath,
    );
    void writeTextToClipboard(clipboardPath).then(undefined, (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Failed to copy path")),
          description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
        }),
      );
    });
  });

  const handleFilePendingChange = (relativePath: string, pending: boolean) => {
    if (!pendingFilesScopeKey) return;
    const id = `file:${relativePath}`;
    setPendingFileSurfaceIdsByScope((current) => {
      const existing = current.get(pendingFilesScopeKey);
      if ((existing?.has(id) ?? false) === pending) return current;
      const next = new Map(current);
      const nextIds = new Set(existing);
      if (pending) nextIds.add(id);
      else nextIds.delete(id);
      if (nextIds.size === 0) next.delete(pendingFilesScopeKey);
      else next.set(pendingFilesScopeKey, nextIds);
      return next;
    });
  };

  const readActiveCopyTarget = useActiveCopyReferenceReader({
    panelRef: threadRef,
    workspaceRoot: workspaceRoot ?? null,
    thread: serverShell
      ? {
          threadRef,
          title: serverShell.title,
          pullRequests: visiblePullRequests,
          linkedPullRequestUrl: linkedPullRequest?.url ?? null,
        }
      : null,
  });

  useRightPanelPopoutCommandHandler((command, event) => {
    if (command === "thread.copyReference") {
      const target = readActiveCopyTarget();
      if (target === null) return false;
      if (!event.repeat) void copyActiveReference(target, { notifySuccess: true });
      return true;
    }
    if (command === "rightPanel.close") {
      if (!activeSurface) return false;
      if (!event.repeat && !tabsRef.current?.closeSelectedTabs()) {
        closeHandlers.closeSurface(activeSurface);
      }
      return true;
    }
    if (command === "preview.find") {
      if (activeSurface?.kind !== "preview" && activeSurface?.kind !== "files") return false;
      if (!event.repeat) dispatchPreviewAction("find", childDocument);
      return true;
    }
    if (activeSurface?.kind === "preview") {
      const previewAction =
        command === "preview.refresh"
          ? "refresh"
          : command === "preview.focusUrl"
            ? "focus-url"
            : command === "preview.zoomIn"
              ? "zoom-in"
              : command === "preview.zoomOut"
                ? "zoom-out"
                : command === "preview.resetZoom"
                  ? "reset-zoom"
                  : null;
      if (previewAction) {
        if (!event.repeat) dispatchPreviewAction(previewAction, childDocument);
        return true;
      }
    }
    if (activeSurface?.kind !== "terminal") return false;
    if (command === "terminal.previous") {
      return cycleThreadTerminal(threadRef, "right-panel", "previous");
    }
    if (command === "terminal.next") return cycleThreadTerminal(threadRef, "right-panel", "next");
    if (!canOperateTerminal) return false;
    if (command === "terminal.new") {
      if (!event.repeat) addTerminalTab();
      return true;
    }
    if (command === "terminal.split") {
      if (!event.repeat) splitPanelTerminal("horizontal");
      return true;
    }
    if (command === "terminal.splitVertical") {
      if (!event.repeat) splitPanelTerminal("vertical");
      return true;
    }
    if (command === "terminal.close") {
      const targetTerminalId = activeSurface.activeTerminalId;
      if (!event.repeat) {
        const label =
          terminalLabelsById.get(targetTerminalId) ?? getTerminalLabel(targetTerminalId, m);
        void confirmTerminalClose([label]).then((confirmed) => {
          if (confirmed && readEnvironmentScope(environmentId, AuthTerminalOperateScope)) {
            closePanelTerminal(targetTerminalId);
          }
        });
      }
      return true;
    }
    return false;
  });

  const terminalShortcutOptions = { context: { terminalFocus: true, terminalOpen: true } };
  const configuredPreviewUrls = (project?.scripts ?? []).flatMap((script) =>
    script.previewUrl ? [script.previewUrl] : [],
  );

  return (
    <FileMetadataThreadProvider
      threadRef={threadRef}
      cwd={workspaceRoot}
      checkpoints={serverStructure?.projection.checkpoints}
      checkpointScopes={serverStructure?.projection.checkpointScopes}
    >
      <RightPanelTabs
        ref={tabsRef}
        mode="embedded"
        open
        keybindings={keybindings}
        getShortcutContext={getShortcutContext}
        surfaces={rightPanelState.surfaces}
        selectionScope={threadKey}
        environmentId={environmentId}
        activeSurfaceId={activeSurface?.id ?? null}
        pendingSurfaceIds={pendingFileSurfaceIds}
        previewSessions={previewState.sessions}
        desktopByTabId={previewState.desktopByTabId}
        previewRuntimeTabId={(tabId) =>
          previewRuntimeTabId(threadRef, previewState.serverEpoch, tabId)
        }
        terminalLabelsById={terminalLabelsById}
        onActivate={(surface) => {
          useRightPanelStore.getState().activateSurface(threadRef, surface.id);
          if (surface.kind === "preview" && surface.resourceId) {
            setActivePreviewTab(threadRef, surface.resourceId);
          }
          if (surface.kind === "terminal") focusTerminal(threadRef, surface.activeTerminalId);
        }}
        onCloseSurface={closeHandlers.closeSurface}
        onCloseSelectedSurfaces={closeHandlers.closeSelectedSurfaces}
        onCloseOtherSurfaces={closeHandlers.closeOtherSurfaces}
        onCloseSurfacesToRight={closeHandlers.closeSurfacesToRight}
        onCloseAllSurfaces={closeHandlers.closeAllSurfaces}
        onMoveSurfaces={(ids, targetId) =>
          useRightPanelStore.getState().moveSurfaces(threadRef, ids, targetId)
        }
        onOpenInMainView={(surface) => {
          openSurfaceInMainView(surface);
          focusMainWindowWorkspace();
        }}
        onRenameDevice={(surfaceId, title) =>
          useRightPanelStore.getState().renameDevice(threadRef, surfaceId, title)
        }
        onCopyFilePath={copyFilePath}
        onAddBrowser={() => createBrowser()}
        onAddBrowserInProfile={(profileId) => createBrowser(profileId)}
        onDuplicateBrowser={(surface) => {
          if (surface.kind !== "preview" || !surface.resourceId) return;
          const snapshot = readThreadPreviewState(threadRef).sessions[surface.resourceId];
          if (snapshot) createBrowser(undefined, snapshot);
        }}
        onAddTerminal={addTerminalTab}
        onAddDiff={() => {
          if (!diffAvailable) return;
          useDiffPanelStore.getState().selectDefaultScope(threadRef);
          useRightPanelStore.getState().open(threadRef, "diff");
        }}
        onAddFiles={() => {
          if (project) useRightPanelStore.getState().open(threadRef, "files");
        }}
        onAddPullRequest={() => {
          if (supportsPullRequests && pullRequestTarget) {
            useRightPanelStore.getState().openPullRequest(threadRef, pullRequestTarget);
          }
        }}
        onAddPullRequests={() => {
          if (linkedItemsAvailable) useRightPanelStore.getState().open(threadRef, "pull-requests");
        }}
        onAddDevice={() => {
          if (
            needsDeviceSetup(readLoadedDeviceState(environmentId), serverConfig?.settings ?? null)
          ) {
            openDeviceSetupDialog(threadKey, childDocument);
            return;
          }
          useRightPanelStore.getState().open(threadRef, "device");
        }}
        onAddSideChat={popoutWorkspace.sideChatsOffered ? popoutWorkspace.openSideChat : undefined}
        onAddTool={
          isElectron
            ? (tool: DeveloperTool) => useRightPanelStore.getState().openTool(threadRef, tool)
            : undefined
        }
        browserAvailable={canOperatePreview && browserAvailable}
        terminalAvailable={project !== null && canOperateTerminal}
        diffAvailable={diffAvailable}
        filesAvailable={project !== null}
        pullRequestAvailable={supportsPullRequests && pullRequestTarget !== null}
        pullRequestsAvailable={linkedItemsAvailable}
        deviceAvailable
        sideChatAvailable={popoutWorkspace.sideChatAvailable}
        sideChatDisabledReason={popoutWorkspace.sideChatDisabledReason}
      >
        <ThreadRightPanelSurfaceContent
          surface={activeSurface}
          surfaces={rightPanelState.surfaces}
          activeSurfaceId={activeSurface?.id ?? null}
          threadRef={threadRef}
          environmentId={environmentId}
          visible
          composerDraftTarget={composerDraftTarget}
          keybindings={keybindings}
          configuredPreviewUrls={configuredPreviewUrls}
          workspace={popoutWorkspace.threadWorkspace}
          filesHead={popoutWorkspace.filesHead}
          getShortcutContext={getShortcutContext}
          onSendAnnotation={(
            annotation: PreviewAnnotationPayload,
            image: ComposerImageAttachment | null,
          ) => routeAnnotationToMainWindow(router, threadRef, annotation, image)}
          onCloseSurface={closeHandlers.closeSurface}
          sideChatParentPanel={{
            hostRef: threadRef,
            openToolDiff: (target) => {
              useDiffPanelStore.getState().selectToolCall(threadRef, target);
              useRightPanelStore.getState().open(threadRef, "diff");
            },
            runShellCommand: popoutWorkspace.runShellCommand,
          }}
          terminal={{
            launchContext: terminalLaunchContext,
            keybindings,
            onAddTerminalContext: (selection) =>
              routeTerminalContextToMainWindow(router, threadRef, selection),
            onSplitTerminal: () => splitPanelTerminal("horizontal"),
            onSplitTerminalVertical: () => splitPanelTerminal("vertical"),
            onNewTerminal: addTerminalTab,
            onActiveTerminalChange: (terminalId) => {
              if (activeSurface?.kind !== "terminal") return;
              useRightPanelStore
                .getState()
                .activateTerminal(threadRef, activeSurface.id, terminalId);
              focusTerminal(threadRef, terminalId);
            },
            onCloseTerminal: closePanelTerminal,
            splitShortcutLabel:
              shortcutLabelForCommand(keybindings, "terminal.split", terminalShortcutOptions) ??
              undefined,
            splitVerticalShortcutLabel:
              shortcutLabelForCommand(
                keybindings,
                "terminal.splitVertical",
                terminalShortcutOptions,
              ) ?? undefined,
            newShortcutLabel:
              shortcutLabelForCommand(keybindings, "terminal.new", terminalShortcutOptions) ??
              undefined,
            closeShortcutLabel:
              shortcutLabelForCommand(keybindings, "terminal.close", terminalShortcutOptions) ??
              undefined,
          }}
          pullRequest={{
            capabilityKnown: pullRequestsCapabilityKnown,
            supported: supportsPullRequests,
            projectId,
            pullRequests: visiblePullRequests,
            linkedPullRequest,
            branchPullRequest: serverShell?.branchPullRequest,
            onBack:
              pullRequestsSurfaceAvailable && visiblePullRequests.length > 1
                ? () => useRightPanelStore.getState().open(threadRef, "pull-requests")
                : undefined,
          }}
          issuesSupported={serverConfig?.environment.capabilities.issues === true}
          files={{
            projectId: project?.id,
            projectName: project?.title ?? null,
            workspaceRoot,
            availableEditors: serverConfig?.availableEditors ?? [],
            pendingSurfaceIds: pendingFileSurfaceIds,
            onOpenFile: (relativePath) =>
              useRightPanelStore.getState().openFile(threadRef, relativePath),
            onPendingChange: handleFilePendingChange,
          }}
        />
      </RightPanelTabs>
      <DeviceSetupDialogHost threadKey={threadKey} threadRef={threadRef} />
      <LinkPullRequestDialogHost />
    </FileMetadataThreadProvider>
  );
}
