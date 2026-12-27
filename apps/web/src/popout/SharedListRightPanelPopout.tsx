import { useProjects } from "~/state/entities";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  ResolvedKeybindingsConfig,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { lazy, Suspense, useEffect, useEffectEvent, useRef } from "react";

import {
  loadIssueDetailPanel,
  loadPullRequestDetailPanel,
} from "~/components/chat/rightPanelSurfacePreload";
import { PullRequestMarkdownPanelContext } from "~/components/pullRequest/PullRequestMarkdown";
import { RightPanelTabs, type RightPanelTabsHandle } from "~/components/RightPanelTabs";
import type { ShortcutMatchContext } from "~/keybindings";
import { trackRequiredChunkLoad } from "~/lib/chunkReloadGuard";
import { isEditableFocused } from "~/lib/editableFocus";
import { isPreviewFocused } from "~/lib/previewFocus";
import { getTerminalFocusOwner } from "~/lib/terminalFocus";
import { registerChildWindowCommandHandler, type ChildWindowCommandHandler } from "./popoutWindows";
import {
  PULL_REQUESTS_PANEL_REF,
  selectActiveRightPanelSurface,
  selectThreadRightPanelState,
  useRightPanelStore,
  type PullRequestSurface,
  type RightPanelSurface,
} from "~/rightPanelStore";

const PullRequestDetailPanel = lazy(() => trackRequiredChunkLoad(loadPullRequestDetailPanel));
const IssueDetailPanel = lazy(() => trackRequiredChunkLoad(loadIssueDetailPanel));

const EMPTY_SET = new Set<string>();
const EMPTY_RECORD = {} as const;
const EMPTY_MAP = new Map<string, string>();

export function makePopoutShortcutContext(childDoc: Document) {
  return (): ShortcutMatchContext => ({
    terminalFocus: getTerminalFocusOwner(childDoc) !== null,
    terminalOpen: false,
    previewFocus: isPreviewFocused(childDoc),
    previewOpen: false,
    rightPanelOpen: true,
    editableFocus: isEditableFocused(childDoc.activeElement),
    modelPickerOpen: false,
    composerFocus: false,
    isWeb: false,
    isDesktop: true,
  });
}

export function useRightPanelPopoutCommandHandler(handler: ChildWindowCommandHandler): void {
  const onCommand = useEffectEvent(handler);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers shortcut commands handled inside the standalone right-panel window
  useEffect(() => {
    return registerChildWindowCommandHandler("right-panel", (command, event) =>
      onCommand(command, event),
    );
  }, []);
}

export function SharedListRightPanelPopout(props: {
  readonly panelRef: ScopedThreadRef;
  readonly childDocument: Document;
  readonly keybindings: ResolvedKeybindingsConfig;
}) {
  const { panelRef, childDocument, keybindings } = props;
  const tabsRef = useRef<RightPanelTabsHandle>(null);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const projects = useProjects();
  const rightPanelState = useRightPanelStore((state) =>
    selectThreadRightPanelState(state.byThreadKey, panelRef),
  );
  const activeSurface = useRightPanelStore((state) =>
    selectActiveRightPanelSurface(state.byThreadKey, panelRef),
  );
  const surfaceEnvironmentId =
    (activeSurface && "environmentId" in activeSurface && activeSurface.environmentId
      ? (activeSurface.environmentId as EnvironmentId)
      : null) ??
    (activeSurface && "projectId" in activeSurface
      ? (projects.find((entry) => entry.id === activeSurface.projectId)?.environmentId ?? null)
      : null) ??
    primaryEnvironmentId;
  const getShortcutContext = makePopoutShortcutContext(childDocument);
  const closeSurfaces = (surfaces: readonly RightPanelSurface[]) => {
    useRightPanelStore.getState().closeSurfaces(
      panelRef,
      surfaces.map((entry) => entry.id),
    );
  };
  useRightPanelPopoutCommandHandler((command, event) => {
    if (command !== "rightPanel.close" || !activeSurface) return false;
    if (!event.repeat && !tabsRef.current?.closeSelectedTabs()) closeSurfaces([activeSurface]);
    return true;
  });

  return (
    <RightPanelTabs
      ref={tabsRef}
      mode="embedded"
      open
      keybindings={keybindings}
      getShortcutContext={getShortcutContext}
      surfaces={rightPanelState.surfaces}
      environmentId={surfaceEnvironmentId}
      activeSurfaceId={activeSurface?.id ?? null}
      pendingSurfaceIds={EMPTY_SET}
      previewSessions={EMPTY_RECORD}
      desktopByTabId={EMPTY_RECORD}
      terminalLabelsById={EMPTY_MAP}
      onActivate={(surface) => useRightPanelStore.getState().activateSurface(panelRef, surface.id)}
      onCloseSurface={(surface) => closeSurfaces([surface])}
      onCloseSelectedSurfaces={closeSurfaces}
      onCloseOtherSurfaces={(surface) =>
        useRightPanelStore.getState().closeOtherSurfaces(panelRef, surface.id)
      }
      onCloseSurfacesToRight={(surface) =>
        useRightPanelStore.getState().closeSurfacesToRight(panelRef, surface.id)
      }
      onCloseAllSurfaces={() => useRightPanelStore.getState().closeAllSurfaces(panelRef)}
      onMoveSurfaces={(ids, targetId) =>
        useRightPanelStore.getState().moveSurfaces(panelRef, ids, targetId)
      }
      onCopyFilePath={() => undefined}
      onAddBrowser={() => undefined}
      onAddBrowserInProfile={() => undefined}
      onAddTerminal={() => undefined}
      onAddDiff={() => undefined}
      onAddFiles={() => undefined}
      onAddPullRequest={() => undefined}
      onAddPullRequests={() => undefined}
      onAddDevice={() => undefined}
      browserAvailable={false}
      terminalAvailable={false}
      diffAvailable={false}
      filesAvailable={false}
      pullRequestAvailable={false}
      pullRequestsAvailable={false}
      deviceAvailable={false}
    >
      {activeSurface && surfaceEnvironmentId ? (
        <PullRequestMarkdownPanelContext value={panelRef}>
          <Suspense fallback={null}>
            {activeSurface.kind === "issue" ? (
              <IssueDetailPanel
                key={`${surfaceEnvironmentId}:${activeSurface.id}`}
                environmentId={surfaceEnvironmentId}
                reference={{
                  projectId: activeSurface.projectId as ProjectId,
                  tracker: activeSurface.tracker as IssueTrackerKind,
                  ...(activeSurface.host ? { host: activeSurface.host } : {}),
                  scope: activeSurface.scope,
                  key: activeSurface.key,
                }}
                url={activeSurface.url}
                onSelectPullRequest={(reference) =>
                  useRightPanelStore.getState().openPullRequest(panelRef, {
                    projectId: reference.projectId,
                    repository: reference.repository,
                    number: reference.number,
                    ...(reference.host ? { host: reference.host } : {}),
                    environmentId: surfaceEnvironmentId,
                  })
                }
                onSelectIssue={({ host, ...reference }) =>
                  useRightPanelStore.getState().openIssue(panelRef, {
                    ...reference,
                    ...(host === undefined ? {} : { host }),
                    environmentId: surfaceEnvironmentId,
                  })
                }
              />
            ) : activeSurface.kind === "pull-request" ? (
              <PullRequestDetailPanel
                key={activeSurface.id}
                getShortcutContext={getShortcutContext}
                shortcutsEnabled
                environmentId={surfaceEnvironmentId}
                revealUrl={(activeSurface as PullRequestSurface).revealUrl}
                onRevealSettled={(revealUrl) =>
                  useRightPanelStore
                    .getState()
                    .settlePullRequestReveal(panelRef, activeSurface.id, revealUrl)
                }
                onSelectPullRequest={(reference) =>
                  useRightPanelStore.getState().openPullRequest(panelRef, {
                    projectId: reference.projectId,
                    repository: reference.repository,
                    number: reference.number,
                    ...(reference.host ? { host: reference.host } : {}),
                    environmentId: surfaceEnvironmentId,
                  })
                }
                reference={{
                  projectId: activeSurface.projectId as ProjectId,
                  repository: activeSurface.repository,
                  number: activeSurface.number,
                  ...(activeSurface.host ? { host: activeSurface.host } : {}),
                }}
                tabOnPage={scopedThreadKey(panelRef) === scopedThreadKey(PULL_REQUESTS_PANEL_REF)}
              />
            ) : null}
          </Suspense>
        </PullRequestMarkdownPanelContext>
      ) : null}
    </RightPanelTabs>
  );
}
