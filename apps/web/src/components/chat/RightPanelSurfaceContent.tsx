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
import { lazy, Suspense } from "react";
import SideThreadPane from "./SideThreadPane";
import type { ComposerImageAttachment, DraftId } from "../../composerDraftStore";
import type { ShortcutMatchContext } from "../../keybindings";
import { trackRequiredChunkLoad } from "../../lib/chunkReloadGuard";
import type { SideChatParentPanel } from "../../lib/sideChatPane";
import {
  type FileTabMode,
  type RightPanelSurface,
  useRightPanelStore,
} from "../../rightPanelStore";
import type { PersistentThreadTerminalPanelProps } from "../PersistentThreadTerminals";
import { getConfiguredPreviewUrls } from "../preview/previewEmptyStateLogic";
import { loadIssueDetailPanel, loadThreadPullRequestsPanel } from "./rightPanelSurfacePreload";

const PreviewPanel = lazy(() =>
  import("../preview/PreviewPanel").then((module) => ({ default: module.PreviewPanel })),
);
const DiffPanel = lazy(() => import("../DiffPanel"));
const DevicePanel = lazy(() =>
  import("../device/DevicePanel").then((module) => ({ default: module.DevicePanel })),
);
const FilePreviewPanel = lazy(() => import("../files/FilePreviewPanel"));
const PersistentThreadTerminalPanel = lazy(() =>
  import("../PersistentThreadTerminals").then((module) => ({
    default: module.PersistentThreadTerminalPanel,
  })),
);
const RightPanelPullRequestSurface = lazy(() =>
  trackRequiredChunkLoad(() => import("./RightPanelPullRequestSurface")),
);
const IssueDetailPanel = lazy(() => trackRequiredChunkLoad(loadIssueDetailPanel));
const PullRequestDetailGhost = lazy(() =>
  import("../pullRequest/PullRequestGhosts").then((module) => ({
    default: module.PullRequestDetailGhost,
  })),
);
const PullRequestsUnavailableState = lazy(() =>
  import("../pullRequest/PullRequestsUnavailableState").then((module) => ({
    default: module.PullRequestsUnavailableState,
  })),
);
const ThreadPullRequestsPanel = lazy(() => trackRequiredChunkLoad(loadThreadPullRequestsPanel));
const ThreadSubagentsPanel = lazy(() =>
  import("./ThreadSubagentsPanel").then((module) => ({ default: module.ThreadSubagentsPanel })),
);
const LinkedThreadPane = lazy(() =>
  import("./LinkedThreadPane").then((module) => ({ default: module.LinkedThreadPane })),
);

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
  readonly activeSurfaceId: string | null;
  readonly threadRef: ScopedThreadRef;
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
  const { surface, threadRef, visible, onCloseSurface } = props;
  const gt = useGT();
  if (surface === null) return null;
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
        <Suspense fallback={null}>
          <PersistentThreadTerminalPanel
            {...props.terminal}
            visible={visible}
            threadRef={threadRef}
            surface={surface}
          />
        </Suspense>
      );
    case "diff":
      return (
        <Suspense fallback={null}>
          <DiffPanel
            key={scopedThreadKey(threadRef)}
            mode="embedded"
            composerDraftTarget={props.composerDraftTarget}
            workspaceMutationId={props.workspaceRevision}
            visible={visible}
          />
        </Suspense>
      );
    case "pull-request": {
      const pullRequest = props.pullRequest;
      return (
        <Suspense fallback={null}>
          <RightPanelPullRequestSurface
            surface={surface}
            activeSurfaceId={props.activeSurfaceId}
            threadRef={threadRef}
            environmentId={props.environmentId}
            visible={visible}
            composerDraftTarget={props.composerDraftTarget}
            getShortcutContext={props.getShortcutContext}
            capabilityKnown={pullRequest.capabilityKnown}
            supported={pullRequest.supported}
            projectId={pullRequest.projectId}
            pullRequests={pullRequest.pullRequests}
            linkedPullRequest={pullRequest.linkedPullRequest}
            branchPullRequest={pullRequest.branchPullRequest}
            onBack={pullRequest.onBack}
          />
        </Suspense>
      );
    }
    case "issue":
      if (!props.pullRequest.capabilityKnown) {
        return (
          <Suspense fallback={null}>
            <PullRequestDetailGhost />
          </Suspense>
        );
      }
      if (!props.issuesSupported) {
        return (
          <Suspense fallback={null}>
            <PullRequestsUnavailableState
              title={gt`Issues unavailable`}
              error={gt`Update this environment's T3 Code server to browse issues.`}
            />
          </Suspense>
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
      return (
        <Suspense fallback={null}>
          <ThreadSubagentsPanel key={scopedThreadKey(threadRef)} threadRef={threadRef} />
        </Suspense>
      );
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
        <Suspense fallback={null}>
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
        </Suspense>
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
            selectedFilePending={surface.kind === "file" && files.pendingSurfaceIds.has(surface.id)}
            workspaceMutationId={props.workspaceMutationId}
          />
        </Suspense>
      );
    }
  }
}
