import { useGT } from "gt-react";
import type {
  EditorId,
  EnvironmentId,
  IssueTrackerKind,
  PreviewAnnotationPayload,
  ProjectId,
  ProjectScript,
  ResolvedKeybindingsConfig,
  ScopedThreadRef,
  ThreadLinkedPullRequest,
  ThreadPullRequestLink,
} from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { lazy, Suspense, useState } from "react";
import {
  canRenderOfficeFileSurface,
  isOfficeFileSurface,
  reconcileOfficeSurfaceCache,
  type OfficeFileSurface,
  type OfficeSurfaceCacheState,
} from "./rightPanelOfficeCache.logic";
import { LinkedThreadPane } from "./LinkedThreadPane";
import SideThreadPane from "./SideThreadPane";
import { ThreadSubagentsPanel } from "./ThreadSubagentsPanel";
import type { ComposerImageAttachment, DraftId } from "../../composerDraftStore";
import type { ShortcutMatchContext } from "../../keybindings";
import { trackRequiredChunkLoad } from "../../lib/chunkReloadGuard";
import type { SideChatParentPanel } from "../../lib/sideChatPane";
import {
  type FileTabMode,
  type RightPanelSurface,
  useRightPanelStore,
} from "../../rightPanelStore";
import {
  PersistentThreadTerminalPanel,
  type PersistentThreadTerminalPanelProps,
} from "../PersistentThreadTerminals";
import { getConfiguredPreviewUrls } from "../preview/previewEmptyStateLogic";
import { pullRequestPanelContext } from "../pullRequest/pullRequestDetail.logic";
import { PullRequestDetailGhost } from "../pullRequest/PullRequestGhosts";
import { PullRequestsUnavailableState } from "../pullRequest/PullRequestsUnavailableState";
import {
  loadIssueDetailPanel,
  loadPullRequestDetailPanel,
  loadThreadPullRequestsPanel,
} from "./rightPanelSurfacePreload";

const PreviewPanel = lazy(() =>
  import("../preview/PreviewPanel").then((module) => ({ default: module.PreviewPanel })),
);
const DiffPanel = lazy(() => import("../DiffPanel"));
const DevicePanel = lazy(() =>
  import("../device/DevicePanel").then((module) => ({ default: module.DevicePanel })),
);
const FilePreviewPanel = lazy(() => import("../files/FilePreviewPanel"));
const PullRequestDetailPanel = lazy(() => trackRequiredChunkLoad(loadPullRequestDetailPanel));
const IssueDetailPanel = lazy(() => trackRequiredChunkLoad(loadIssueDetailPanel));
const ThreadPullRequestsPanel = lazy(() => trackRequiredChunkLoad(loadThreadPullRequestsPanel));

type RightPanelTerminalProps = Omit<
  PersistentThreadTerminalPanelProps,
  "visible" | "threadRef" | "surface"
>;

interface RightPanelPullRequestProps {
  readonly capabilityKnown: boolean;
  readonly supported: boolean;
  readonly projectId: ProjectId | null;
  readonly pullRequests: ReadonlyArray<ThreadPullRequestLink>;
  readonly linkedPullRequest: ThreadLinkedPullRequest | null;
  readonly branchPullRequest: ThreadLinkedPullRequest | null | undefined;
  readonly onBack: (() => void) | undefined;
}

interface RightPanelFileProps {
  readonly onAttachFile?: ((readFile: () => Promise<File>) => Promise<void>) | undefined;
  readonly projectId?: ProjectId | undefined;
  readonly projectName: string | null;
  readonly workspaceRoot: string | undefined;
  readonly availableEditors: ReadonlyArray<EditorId>;
  readonly pendingSurfaceIds: ReadonlySet<string>;
  readonly onOpenFile: (relativePath: string, tabMode?: FileTabMode) => void;
  readonly onPendingChange: (relativePath: string, pending: boolean) => void;
}

export function RightPanelSurfaceContent(props: {
  readonly surface: RightPanelSurface | null;
  readonly surfaces: ReadonlyArray<RightPanelSurface>;
  readonly activeSurfaceId: string | null;
  readonly threadRef: ScopedThreadRef;
  /** Null for a new thread that has no server thread yet. */
  readonly serverThreadRef: ScopedThreadRef | null;
  readonly environmentId: EnvironmentId;
  readonly visible: boolean;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly previewScripts: ReadonlyArray<ProjectScript> | undefined;
  readonly workspaceMutationId: string | null;
  /** What the diff is read under, as the Changes totals are; see `useWorkspaceRevision`. */
  readonly workspaceRevision: string | null;
  readonly getShortcutContext: () => ShortcutMatchContext;
  readonly onSendAnnotation: (
    annotation: PreviewAnnotationPayload,
    image: ComposerImageAttachment | null,
  ) => void;
  readonly onCloseSurface: (surface: RightPanelSurface) => void;
  readonly terminal: RightPanelTerminalProps;
  readonly pullRequest: RightPanelPullRequestProps;
  readonly issuesSupported: boolean;
  readonly files: RightPanelFileProps;
  readonly sideChatParentPanel: SideChatParentPanel;
  readonly onBackToSubagents?: (() => void) | undefined;
  readonly onOpenInMainView?:
    | ((surface: Extract<RightPanelSurface, { kind: "thread" | "linked-thread" }>) => void)
    | undefined;
}) {
  const { surface, surfaces, threadRef, visible, onCloseSurface } = props;
  const gt = useGT();
  const officeScopeKey = `${scopedThreadKey(threadRef)}:${props.environmentId}:${props.files.workspaceRoot ?? ""}`;
  const openOfficeSurfacesById = new Map<string, OfficeFileSurface>();
  for (const candidate of surfaces) {
    if (
      isOfficeFileSurface(candidate) &&
      canRenderOfficeFileSurface(candidate, props.files.projectName, props.files.workspaceRoot)
    ) {
      openOfficeSurfacesById.set(candidate.id, candidate);
    }
  }
  const activeOfficeSurfaceId =
    surface !== null && openOfficeSurfacesById.has(surface.id) ? surface.id : null;
  const [officeCache, setOfficeCache] = useState<OfficeSurfaceCacheState>(() =>
    reconcileOfficeSurfaceCache(
      { scopeKey: officeScopeKey, seq: 0, entries: [] },
      officeScopeKey,
      openOfficeSurfacesById,
      activeOfficeSurfaceId,
    ),
  );
  const nextOfficeCache = reconcileOfficeSurfaceCache(
    officeCache,
    officeScopeKey,
    openOfficeSurfacesById,
    activeOfficeSurfaceId,
  );
  if (nextOfficeCache !== officeCache) {
    setOfficeCache(nextOfficeCache);
  }
  const cachedOfficeSurfaces: OfficeFileSurface[] = [];
  for (const entry of nextOfficeCache.entries) {
    const entrySurface = openOfficeSurfacesById.get(entry.id);
    if (entrySurface) cachedOfficeSurfaces.push(entrySurface);
  }
  const activeIsCachedOffice =
    surface !== null && cachedOfficeSurfaces.some((entry) => entry.id === surface.id);

  if (surface === null && cachedOfficeSurfaces.length === 0) return null;

  const activeContent = (() => {
    if (surface === null || activeIsCachedOffice) return null;
    switch (surface.kind) {
      case "preview":
        return (
          <Suspense fallback={null}>
            <PreviewPanel
              mode="embedded"
              threadRef={threadRef}
              tabId={surface.resourceId}
              configuredUrls={getConfiguredPreviewUrls(props.previewScripts)}
              visible={visible}
              onSendAnnotation={props.onSendAnnotation}
            />
          </Suspense>
        );
      case "terminal":
        return (
          <PersistentThreadTerminalPanel
            {...props.terminal}
            visible={visible}
            threadRef={threadRef}
            surface={surface}
          />
        );
      case "diff":
        return (
          <Suspense fallback={null}>
            <DiffPanel
              key={scopedThreadKey(threadRef)}
              mode="embedded"
              threadRef={props.serverThreadRef}
              composerDraftTarget={props.composerDraftTarget}
              workspaceMutationId={props.workspaceRevision}
              visible={visible}
            />
          </Suspense>
        );
      case "pull-request": {
        const pullRequest = props.pullRequest;
        if (!pullRequest.capabilityKnown) return <PullRequestDetailGhost />;
        if (!pullRequest.supported) {
          return (
            <PullRequestsUnavailableState
              title={gt`Pull requests unavailable`}
              error={gt`Update this environment's T3 Code server to browse pull requests.`}
            />
          );
        }
        return (
          <Suspense fallback={null}>
            <PullRequestDetailPanel
              getShortcutContext={props.getShortcutContext}
              shortcutsEnabled={visible && props.activeSurfaceId === surface.id}
              key={`${scopedThreadKey(threadRef)}:${surface.id}`}
              environmentId={
                (surface.environmentId as EnvironmentId | undefined) ?? props.environmentId
              }
              onSelectPullRequest={(reference) => {
                useRightPanelStore.getState().openPullRequest(threadRef, {
                  ...(surface.environmentId === undefined
                    ? {}
                    : { environmentId: surface.environmentId }),
                  projectId: reference.projectId,
                  repository: reference.repository,
                  number: reference.number,
                  ...(reference.host ? { host: reference.host } : {}),
                });
              }}
              threadRef={threadRef}
              reference={{
                projectId: surface.projectId as ProjectId,
                ...(surface.host ? { host: surface.host } : {}),
                repository: surface.repository,
                number: surface.number,
              }}
              initialTab={surface.detailTab ?? "summary"}
              revealUrl={surface.revealUrl}
              onRevealSettled={(revealUrl) => {
                useRightPanelStore
                  .getState()
                  .settlePullRequestReveal(threadRef, surface.id, revealUrl);
              }}
              onTabChange={(tab) => {
                useRightPanelStore.getState().setPullRequestDetailTab(threadRef, surface.id, tab);
              }}
              context={pullRequestPanelContext(
                {
                  projectId: pullRequest.projectId,
                  pullRequests: pullRequest.pullRequests,
                  linkedPullRequest: pullRequest.linkedPullRequest,
                  branchPullRequest: pullRequest.branchPullRequest,
                },
                surface,
              )}
              composerDraftTarget={props.composerDraftTarget}
              onBack={pullRequest.onBack}
            />
          </Suspense>
        );
      }
      case "issue":
        if (!props.pullRequest.capabilityKnown) return <PullRequestDetailGhost />;
        if (!props.issuesSupported) {
          return (
            <PullRequestsUnavailableState
              title={gt`Issues unavailable`}
              error={gt`Update this environment's T3 Code server to browse issues.`}
            />
          );
        }
        return (
          <Suspense fallback={null}>
            <IssueDetailPanel
              key={`${surface.environmentId ?? props.environmentId}:${surface.id}`}
              environmentId={
                (surface.environmentId as EnvironmentId | undefined) ?? props.environmentId
              }
              reference={{
                projectId: surface.projectId as ProjectId,
                tracker: surface.tracker as IssueTrackerKind,
                ...(surface.host ? { host: surface.host } : {}),
                scope: surface.scope,
                key: surface.key,
              }}
              url={surface.url}
              threadRef={threadRef}
              onSelectPullRequest={(reference) => {
                useRightPanelStore.getState().openPullRequest(threadRef, {
                  ...(surface.environmentId === undefined
                    ? {}
                    : { environmentId: surface.environmentId }),
                  projectId: reference.projectId,
                  repository: reference.repository,
                  number: reference.number,
                  ...(reference.host ? { host: reference.host } : {}),
                });
              }}
              onSelectIssue={({ host, ...reference }) => {
                useRightPanelStore.getState().openIssue(threadRef, {
                  ...(surface.environmentId === undefined
                    ? {}
                    : { environmentId: surface.environmentId }),
                  ...reference,
                  ...(host ? { host } : {}),
                });
              }}
            />
          </Suspense>
        );
      case "pull-requests":
        return (
          <Suspense fallback={null}>
            <ThreadPullRequestsPanel threadRef={threadRef} />
          </Suspense>
        );
      case "subagents":
        return <ThreadSubagentsPanel key={scopedThreadKey(threadRef)} threadRef={threadRef} />;
      case "thread":
        // Not lazy: revealing a suspended tiptap editor tears down its view and crashes the composer.
        return (
          <SideThreadPane
            key={surface.id}
            parentRef={threadRef}
            surface={surface}
            parentPanel={props.sideChatParentPanel}
            onClose={() => onCloseSurface(surface)}
            onBackToSubagents={props.onBackToSubagents}
            onOpenInMainView={
              props.onOpenInMainView ? () => props.onOpenInMainView?.(surface) : undefined
            }
          />
        );
      case "linked-thread":
        return (
          <LinkedThreadPane
            key={surface.id}
            panelRef={threadRef}
            surface={surface}
            visible={visible && props.activeSurfaceId === surface.id}
            onBackToSubagents={props.onBackToSubagents}
            onOpenInMainView={
              props.onOpenInMainView ? () => props.onOpenInMainView?.(surface) : undefined
            }
            onClose={() => onCloseSurface(surface)}
          />
        );
      case "device":
        return (
          <Suspense fallback={null}>
            <DevicePanel
              mode="embedded"
              threadRef={threadRef}
              key={surface.id}
              surface={surface}
              visible={visible}
              onDismissSetup={() => {
                props.onCloseSurface(surface);
                useRightPanelStore.getState().show(threadRef);
              }}
            />
          </Suspense>
        );
      case "files":
      case "file": {
        const files = props.files;
        const attachment = surface.kind === "file" ? surface.attachment : undefined;
        if (!attachment && (files.projectName === null || !files.workspaceRoot)) return null;
        return (
          <Suspense fallback={null}>
            <FilePreviewPanel
              key={`${props.environmentId}:${
                attachment ? `attachment:${attachment.id}` : files.workspaceRoot
              }`}
              environmentId={props.environmentId}
              cwd={files.workspaceRoot ?? ""}
              projectName={files.projectName ?? ""}
              projectId={files.projectId}
              threadRef={threadRef}
              composerDraftTarget={props.composerDraftTarget}
              keybindings={props.keybindings}
              availableEditors={files.availableEditors}
              openInShortcutEnabled={visible}
              relativePath={surface.kind === "file" ? surface.relativePath : null}
              {...(attachment ? { attachment } : {})}
              revealLine={surface.kind === "file" ? (surface.revealLine ?? null) : null}
              revealRequestId={surface.kind === "file" ? surface.revealRequestId : 0}
              onOpenFile={files.onOpenFile}
              onAttachFile={files.onAttachFile}
              onNavigateFolder={(relativePath, folderTrail, keepSource) =>
                useRightPanelStore
                  .getState()
                  .navigateFolder(threadRef, surface.id, relativePath, folderTrail, keepSource)
              }
              folderTrail={surface.folderTrail}
              onPendingChange={files.onPendingChange}
              selectedFilePending={
                surface.kind === "file" && files.pendingSurfaceIds.has(surface.id)
              }
              workspaceMutationId={props.workspaceMutationId}
            />
          </Suspense>
        );
      }
    }
  })();

  return (
    <div className="relative isolate flex min-h-0 flex-1 flex-col overflow-hidden">
      {activeContent}
      {cachedOfficeSurfaces.map((officeSurface) => {
        const isActive = surface?.id === officeSurface.id;
        return (
          <div
            key={`${props.environmentId}:${
              officeSurface.attachment
                ? `attachment:${officeSurface.attachment.id}`
                : `${props.files.workspaceRoot ?? ""}:${officeSurface.id}`
            }`}
            aria-hidden={!isActive || undefined}
            inert={!isActive}
            data-cached-office-surface={officeSurface.id}
            data-cached-office-active={isActive ? "true" : "false"}
            className={
              isActive
                ? "absolute inset-0 z-0 flex flex-col overflow-hidden"
                : "pointer-events-none invisible absolute inset-0 -z-10 flex flex-col overflow-hidden"
            }
          >
            <Suspense fallback={null}>
              <FilePreviewPanel
                environmentId={props.environmentId}
                cwd={props.files.workspaceRoot ?? ""}
                projectName={props.files.projectName ?? ""}
                projectId={props.files.projectId}
                threadRef={threadRef}
                composerDraftTarget={props.composerDraftTarget}
                keybindings={props.keybindings}
                availableEditors={props.files.availableEditors}
                openInShortcutEnabled={visible && isActive}
                active={isActive}
                relativePath={officeSurface.relativePath}
                {...(officeSurface.attachment ? { attachment: officeSurface.attachment } : {})}
                revealLine={officeSurface.revealLine ?? null}
                revealRequestId={officeSurface.revealRequestId}
                onOpenFile={props.files.onOpenFile}
                onAttachFile={props.files.onAttachFile}
                onNavigateFolder={(relativePath, folderTrail, keepSource) =>
                  useRightPanelStore
                    .getState()
                    .navigateFolder(
                      threadRef,
                      officeSurface.id,
                      relativePath,
                      folderTrail,
                      keepSource,
                    )
                }
                folderTrail={officeSurface.folderTrail}
                onPendingChange={props.files.onPendingChange}
                selectedFilePending={props.files.pendingSurfaceIds.has(officeSurface.id)}
                workspaceMutationId={props.workspaceMutationId}
              />
            </Suspense>
          </div>
        );
      })}
    </div>
  );
}
