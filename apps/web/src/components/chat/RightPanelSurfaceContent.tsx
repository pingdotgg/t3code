import { useGT } from "gt-react";
import { htmlRenderCitation } from "@t3tools/client-runtime/html-render-citation";
import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { EditorId } from "@t3tools/contracts/editor";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PreviewAnnotationPayload } from "@t3tools/contracts/ipc";
import type { IssueTrackerKind } from "@t3tools/contracts/issue";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import type { ProjectScript } from "@t3tools/contracts/project";
import type {
  ThreadLinkedPullRequest,
  ThreadPullRequestLink,
} from "@t3tools/contracts/threadPullRequest";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { lazy, Suspense, useState } from "react";
import { HtmlRenderPanel } from "./HtmlRenderPanel";
import { LinkedThreadPane } from "./LinkedThreadPane";
import SideThreadPane from "./SideThreadPane";
import { ThreadSubagentsPanel } from "./ThreadSubagentsPanel";
import type { ComposerImageAttachment, DraftId } from "../../composerDraftStore";
import type { ShortcutMatchContext } from "../../keybindings";
import type { AssistantCitationSourceAnchor } from "../../lib/assistantTextSelection";
import { trackRequiredChunkLoad } from "../../lib/chunkReloadGuard";
import { lazyPanel } from "../../lib/lazyPanel";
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
import { IssueGlyph } from "../issue/issuePresentation";
import { getConfiguredPreviewUrls } from "../preview/previewEmptyStateLogic";
import { pullRequestPanelContext } from "../pullRequest/pullRequestDetail.logic";
import { PullRequestDetailGhost } from "../pullRequest/PullRequestGhosts";
import { PullRequestsUnavailableState } from "../pullRequest/PullRequestsUnavailableState";
import {
  isHtmlRenderSurface,
  isOfficeDocumentSurface,
  keptDocumentSurfaceIds,
  keptHtmlRenderSurfaceIds,
} from "./rightPanelKeptDocuments.logic";
import {
  IssueDetailPanel,
  loadPullRequestDetailPanel,
  ThreadPullRequestsPanel,
} from "./rightPanelSurfacePreload";

const PreviewPanel = lazyPanel(async () => ({
  default: (await import("../preview/PreviewPanel")).PreviewPanel,
}));
const DiffPanel = lazyPanel(() => import("../DiffPanel"));
const DevicePanel = lazyPanel(async () => ({
  default: (await import("../device/DevicePanel")).DevicePanel,
}));
const FilePreviewPanel = lazyPanel(() => import("../files/FilePreviewPanel"));
const PullRequestDetailPanel = lazy(() => trackRequiredChunkLoad(loadPullRequestDetailPanel));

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

interface RightPanelSurfaceContentProps {
  readonly surface: RightPanelSurface | null;
  /** Every open tab of this panel; a kept document leaves when its tab closes. */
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
  readonly onCiteAssistantText?:
    | ((citation: AssistantCitation, sourceAnchor?: AssistantCitationSourceAnchor) => boolean)
    | undefined;
  readonly onAskAssistantTextInSideChat?: ((citation: AssistantCitation) => boolean) | undefined;
  readonly onBackToSubagents?: (() => void) | undefined;
  readonly onOpenInMainView?:
    | ((surface: Extract<RightPanelSurface, { kind: "thread" | "linked-thread" }>) => void)
    | undefined;
}

type FilePanelSurface = Extract<RightPanelSurface, { kind: "files" | "file" }>;

const isAttachmentSurface = (surface: FilePanelSurface): boolean =>
  surface.kind === "file" && surface.attachment !== undefined;

/**
 * The selected tab's content, and behind it the file panels of recently selected Office
 * documents. Their viewer parses and lays out the whole file, so a document that unmounted on
 * every tab switch would start over each time the reader came back to it.
 */
export function RightPanelSurfaceContent(props: RightPanelSurfaceContentProps) {
  const { surface, files } = props;
  const scope = scopedThreadKey(props.threadRef);
  const [kept, setKept] = useState<{
    scope: string;
    ids: ReadonlyArray<string>;
    htmlRenderIds: ReadonlyArray<string>;
  }>({
    scope,
    ids: [],
    htmlRenderIds: [],
  });
  const keptIds = keptDocumentSurfaceIds(
    kept.scope === scope ? kept.ids : [],
    props.surfaces,
    surface?.id ?? null,
  );
  const keptHtmlRenderIds = keptHtmlRenderSurfaceIds(
    kept.scope === scope ? kept.htmlRenderIds : [],
    props.surfaces,
    surface?.id ?? null,
  );
  if (kept.scope !== scope || kept.ids !== keptIds || kept.htmlRenderIds !== keptHtmlRenderIds) {
    setKept({ scope, ids: keptIds, htmlRenderIds: keptHtmlRenderIds });
  }
  const keptSurfaces = keptIds.flatMap((id) => {
    const open = props.surfaces.find((candidate) => candidate.id === id);
    return open && isOfficeDocumentSurface(open) ? [open] : [];
  });
  const htmlRenderPanels = keptHtmlRenderIds
    .flatMap((id) => {
      const open = props.surfaces.find((candidate) => candidate.id === id);
      return open && isHtmlRenderSurface(open)
        ? [{ panel: open, key: `${props.environmentId}:${open.id}` }]
        : [];
    })
    .toSorted((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
  const activeFile = surface?.kind === "files" || surface?.kind === "file" ? surface : null;
  const keptWorkspace = keptSurfaces.filter((candidate) => !isAttachmentSurface(candidate));
  // Workspace file tabs share one panel, which shows the selected one or else the last document.
  const workspaceSurface =
    files.projectName === null || !files.workspaceRoot
      ? null
      : activeFile && !isAttachmentSurface(activeFile)
        ? activeFile
        : (keptWorkspace[0] ?? null);
  const keptAttachments = keptSurfaces.filter(isAttachmentSurface);
  const attachmentSurfaces =
    activeFile && isAttachmentSurface(activeFile) && !keptIds.includes(activeFile.id)
      ? [...keptAttachments, activeFile]
      : keptAttachments;
  // Ordered by key: React moves the nodes of keyed children that change order, and a moved
  // scroller starts over.
  const panels = [...(workspaceSurface ? [workspaceSurface] : []), ...attachmentSurfaces]
    .map((panel) => {
      const attachment = panel.kind === "file" ? panel.attachment : undefined;
      return {
        panel,
        attachment,
        key: `${props.environmentId}:${
          attachment ? `attachment:${attachment.id}` : files.workspaceRoot
        }`,
      };
    })
    .toSorted((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
  const htmlRenderSelectionAction = (
    action: RightPanelSurfaceContentProps["onCiteAssistantText"],
    sourceThreadRef: ScopedThreadRef,
    messageId: string | undefined,
  ) =>
    action && messageId
      ? (text: string, sourceAnchor?: AssistantCitationSourceAnchor) =>
          action(htmlRenderCitation(sourceThreadRef, messageId, text), sourceAnchor)
      : undefined;
  return (
    <>
      <SelectedSurface key="selected" {...props} />
      {panels.map(({ panel, attachment, key }) => {
        const shown = panel.id === surface?.id;
        return (
          // The wrapper is there for every file panel, shown or not, so keeping a document
          // never moves the selected tab's subtree.
          <div
            key={key}
            data-right-panel-kept-surface
            inert={!shown}
            className={
              shown
                ? "contents"
                : // Same box as when shown: a viewer that measured zero would lay out again.
                  "pointer-events-none invisible absolute inset-0 flex flex-col overflow-hidden"
            }
          >
            <Suspense fallback={null}>
              <FilePanel
                {...props}
                surface={panel}
                shown={shown}
                keptDocumentPaths={
                  attachment
                    ? undefined
                    : keptWorkspace.map((candidate) => candidate.relativePath).toSorted()
                }
              />
            </Suspense>
          </div>
        );
      })}
      {htmlRenderPanels.map(({ panel, key }) => {
        const shown = panel.id === surface?.id;
        const citationThreadRef = panel.sourceThreadRef ?? props.threadRef;
        return (
          <div
            key={key}
            data-right-panel-kept-surface
            inert={!shown}
            className={
              shown
                ? "contents"
                : "pointer-events-none invisible absolute inset-0 flex flex-col overflow-hidden"
            }
          >
            <HtmlRenderPanel
              environmentId={props.environmentId}
              surface={panel}
              threadRef={props.threadRef}
              onCite={htmlRenderSelectionAction(
                props.onCiteAssistantText,
                citationThreadRef,
                panel.messageId,
              )}
              onAskInSideChat={htmlRenderSelectionAction(
                props.onAskAssistantTextInSideChat,
                citationThreadRef,
                panel.messageId,
              )}
            />
          </div>
        );
      })}
    </>
  );
}

function FilePanel(
  props: RightPanelSurfaceContentProps & {
    readonly surface: FilePanelSurface;
    readonly shown: boolean;
    readonly keptDocumentPaths: ReadonlyArray<string> | undefined;
  },
) {
  const { surface, files, threadRef, shown } = props;
  const attachment = surface.kind === "file" ? surface.attachment : undefined;
  // A panel nobody sees does not refetch on every workspace change; it catches up when shown.
  const [workspaceMutationId, setWorkspaceMutationId] = useState(props.workspaceMutationId);
  if (shown && workspaceMutationId !== props.workspaceMutationId) {
    setWorkspaceMutationId(props.workspaceMutationId);
  }
  return (
    <FilePreviewPanel
      environmentId={props.environmentId}
      cwd={files.workspaceRoot ?? ""}
      projectName={files.projectName ?? ""}
      projectId={files.projectId}
      threadRef={threadRef}
      composerDraftTarget={props.composerDraftTarget}
      keybindings={props.keybindings}
      availableEditors={files.availableEditors}
      openInShortcutEnabled={props.visible && shown}
      relativePath={surface.kind === "file" ? surface.relativePath : null}
      {...(attachment ? { attachment } : {})}
      keptDocumentPaths={props.keptDocumentPaths}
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
      workspaceMutationId={shown ? props.workspaceMutationId : workspaceMutationId}
    />
  );
}

function SelectedSurface(props: RightPanelSurfaceContentProps) {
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
            icon={<IssueGlyph.issue />}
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
    case "file":
    case "html-render":
      return null;
  }
}
