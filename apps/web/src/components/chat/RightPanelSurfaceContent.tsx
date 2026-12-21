import { T, useGT, Var } from "gt-react";
import { findPluginById, findPluginPanel } from "@t3tools/client-runtime/plugins";
import { useAtomValue } from "@effect/atom-react";
import type {
  EditorId,
  IssueTrackerKind,
  PreviewAnnotationPayload,
  ProjectId,
  ProjectScript,
  ResolvedKeybindingsConfig,
  ScopedThreadRef,
  ThreadId,
  ThreadLinkedPullRequest,
  ThreadPullRequestLink,
} from "@t3tools/contracts";
import { EnvironmentId, PluginId, PluginPanelId } from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { lazy, Suspense, useState } from "react";
import { Button } from "../ui/button";
import { PluginFrame } from "../plugins/PluginFrame";
import { serverEnvironment } from "../../state/server";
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
import { IssueGlyph } from "../issue/issuePresentation";
import { getConfiguredPreviewUrls } from "../preview/previewEmptyStateLogic";
import { pullRequestPanelContext } from "../pullRequest/pullRequestDetail.logic";
import { PullRequestDetailGhost } from "../pullRequest/PullRequestGhosts";
import { PullRequestsUnavailableState } from "../pullRequest/PullRequestsUnavailableState";
import { isOfficeDocumentSurface, keptDocumentSurfaceIds } from "./rightPanelKeptDocuments.logic";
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

const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);
const decodePluginId = Schema.decodeUnknownOption(PluginId);
const decodePluginPanelId = Schema.decodeUnknownOption(PluginPanelId);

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
  readonly activeThreadId?: ThreadId | null;
  readonly activeThreadTitle?: string | null;
  readonly activeWorktreePath?: string | null;
  readonly onSendPluginPrompt?: ((text: string) => Promise<void>) | undefined;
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
  const [kept, setKept] = useState<{ scope: string; ids: ReadonlyArray<string> }>({
    scope,
    ids: [],
  });
  const keptIds = keptDocumentSurfaceIds(
    kept.scope === scope ? kept.ids : [],
    props.surfaces,
    surface?.id ?? null,
  );
  if (kept.scope !== scope || kept.ids !== keptIds) setKept({ scope, ids: keptIds });
  const keptSurfaces = keptIds.flatMap((id) => {
    const open = props.surfaces.find((candidate) => candidate.id === id);
    return open && isOfficeDocumentSurface(open) ? [open] : [];
  });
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
    case "plugin":
      return (
        <PluginRightPanelSurface
          environmentId={
            Option.getOrNull(decodeEnvironmentId(surface.environmentId ?? props.environmentId)) ??
            props.environmentId
          }
          surface={surface}
          panelThreadRef={threadRef}
          projectId={props.files.projectId ?? null}
          projectName={props.files.projectName}
          projectCwd={props.files.workspaceRoot ?? null}
          threadId={props.serverThreadRef?.threadId ?? props.activeThreadId ?? null}
          threadTitle={props.activeThreadTitle ?? null}
          worktreePath={props.activeWorktreePath ?? null}
          onSendPluginPrompt={props.onSendPluginPrompt}
          onCloseSurface={() => onCloseSurface(surface)}
        />
      );
    case "files":
    case "file":
      return null;
  }
}

function PluginRightPanelSurface({
  environmentId,
  surface,
  panelThreadRef,
  projectId,
  projectName,
  projectCwd,
  threadId,
  threadTitle,
  worktreePath,
  onSendPluginPrompt,
  onCloseSurface,
}: {
  readonly environmentId: EnvironmentId;
  readonly surface: Extract<RightPanelSurface, { kind: "plugin" }>;
  readonly panelThreadRef: ScopedThreadRef;
  readonly projectId: ProjectId | null;
  readonly projectName: string | null;
  readonly projectCwd: string | null;
  readonly threadId: ThreadId | null;
  readonly threadTitle: string | null;
  readonly worktreePath: string | null;
  readonly onSendPluginPrompt: ((text: string) => Promise<void>) | undefined;
  readonly onCloseSurface: () => void;
}) {
  const catalog = useAtomValue(serverEnvironment.pluginsValueAtom(environmentId));
  const pluginId = Option.getOrNull(decodePluginId(surface.pluginId));
  const panelId = Option.getOrNull(decodePluginPanelId(surface.panelId));
  const matched =
    catalog && pluginId !== null && panelId !== null
      ? findPluginPanel(catalog, pluginId, panelId)
      : undefined;
  const plugin =
    matched?.plugin ??
    (catalog && pluginId !== null ? findPluginById(catalog, pluginId) : undefined);
  const panel = matched?.panel;
  const available =
    plugin !== undefined &&
    plugin.enabled &&
    panel !== undefined &&
    panel.location === "right-panel";

  if (!available) {
    return (
      <div className="flex size-full flex-col items-center justify-center gap-3 p-6 text-center">
        <p className="text-muted-foreground text-xs">
          <T>
            Plugin panel <Var>{surface.title}</Var> is disabled or unavailable.
          </T>
        </p>
        <Button size="xs" variant="outline" onClick={onCloseSurface}>
          <T>Close tab</T>
        </Button>
      </div>
    );
  }

  return (
    <PluginFrame
      key={`${environmentId}:${plugin.id}:${panel.id}`}
      environmentId={environmentId}
      plugin={plugin}
      panel={panel}
      panelThreadRef={panelThreadRef}
      projectId={projectId}
      projectName={projectName}
      projectCwd={projectCwd}
      threadId={threadId}
      threadTitle={threadTitle}
      worktreePath={worktreePath}
      onSendPrompt={
        onSendPluginPrompt === undefined
          ? undefined
          : async (params) => onSendPluginPrompt(params.text)
      }
      className="min-h-0 flex-1"
    />
  );
}
