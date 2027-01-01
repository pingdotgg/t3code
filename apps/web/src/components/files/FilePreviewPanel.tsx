import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { type FileTabMode, useRightPanelStore } from "~/rightPanelStore";
import {
  DownloadIcon,
  CopyIcon,
  CheckIcon,
  Code2Icon,
  EyeIcon,
  QuoteIcon,
  Table2Icon,
} from "lucide-react";
import { msg, T, useGT, useMessages, Var, plural, part } from "gt-react";
import { shortcutLabelForCommand } from "~/keybindings";
import { type MessageResolver } from "~/i18n/messages";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { namedClipboardTarget, useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import type { AssetResource } from "@t3tools/contracts/assets";
import { AuthPreviewOperateScope, AuthFilesystemWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { EditorId } from "@t3tools/contracts/editor";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { filePreviewDelimiter } from "@t3tools/shared/delimitedPreview";
import {
  isWorkspaceAudioPreviewPath,
  isWorkspaceImagePreviewPath,
  isWorkspaceFontPreviewPath,
  isWorkspaceVideoPreviewPath,
  officePreviewKind,
  binaryPreviewKind,
} from "@t3tools/shared/filePreview";
import { useAtomMount, useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import {
  uniformLineEndings,
  VirtualizedFile,
  type File as FileInstance,
  type FileContents,
  type PostRenderPhase,
  type SelectedLineRange,
} from "@pierre/diffs";
import {
  Editor,
  type EditorChangeEvent,
  type EditorFactory,
  type EditorOptions,
} from "@pierre/diffs/edit";
import { EditProvider, File, Virtualizer } from "@pierre/diffs/react";
import { DiffWorkerPoolProvider } from "../DiffWorkerPoolProvider";
import { useEditableAfterHighlight } from "./useEditableAfterHighlight";
import { useFilesystemReadAccess } from "~/state/filesystem";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { mediaFileReference } from "@t3tools/client-runtime/media-reference";
import { FolderTree, Globe2, WrapTextIcon } from "lucide-react";
import * as Schema from "effect/Schema";
import {
  lazy,
  Suspense,
  useContext,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
  type RefObject,
} from "react";

import { isBrowserPreviewFile, openFileInPreview } from "~/browser/openFileInPreview";
import { useAssetUrlRefresh } from "~/assets/assetUrls";
import { useOpenAssetUrlState } from "~/assets/openAssetUrl";
import { clientHostEnvironmentAtom } from "~/state/clientHostEnvironment";
import { dismissChatOverlaysIn } from "~/components/chat/dismissChatOverlaysIn";
import { OpenInPicker } from "~/components/chat/OpenInPicker";
import { fileManagerActionForPath } from "~/components/chat/OpenInPicker.logic";
import { MediaVideoPlayer } from "~/components/media/MediaVideoPlayer";
import { MediaActions, type MediaActionSource } from "~/components/media/MediaActions";
import { useRemoteOpenState } from "~/remoteOpen";
import { useClientSettings } from "~/hooks/useSettings";
import { useTheme } from "~/hooks/useTheme";
import { useStableCallback } from "~/hooks/useStableCallback";
import { getLocalStorageItem, setLocalStorageItem, useLocalStorage } from "~/hooks/useLocalStorage";
import { useDiffThemeName } from "~/lib/diffRendering";
import { observeResize } from "~/lib/observeResize";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { FILE_PREVIEW_DIALOG_ID } from "~/lib/previewFocus";
import { PREFERRED_HIGHLIGHTER } from "~/lib/syntaxHighlighting";
import { cn } from "~/lib/utils";
import { requestWorkspaceFocus } from "~/lib/workspaceFocus";
import type { ChatFileAttachment } from "~/types";
import { isHostPath } from "@t3tools/shared/path";
import { resolvePathLinkTarget } from "@t3tools/shared/fileLinks";
import { ScrollArea } from "~/components/ui/scroll-area";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { useShallow } from "zustand/react/shallow";
import {
  composerTargetKey,
  DraftId,
  queuedRunEditThreadRef,
  resolveComposerDraftKey,
  useComposerDraftStore,
} from "~/composerDraftStore";
import {
  buildFileReviewComment,
  fileLineRange,
  type ReviewCommentContext,
} from "~/reviewCommentContext";
import { assetEnvironment } from "~/state/assets";
import { useFileDownload } from "./useFileDownload";
import { usePreviewAvailable } from "~/browser/previewRuntime";
import { useEnvironmentHttpBaseUrl, usePrimaryEnvironmentId } from "~/state/environments";
import { hostEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { previewEnvironment } from "~/state/preview";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";

import type { AttachPreviewFile } from "../media/mediaContent";
import { AttachmentFilePreview } from "./AttachmentFilePreview";
import { AudioPreview, browserCanPlayAudio } from "./AudioPreview";
import { BrowserDocumentFrame, isPdfPreviewFile } from "./BrowserDocumentFrame";
import { LargeTextPreview } from "./LargeTextPreview";
import { PreviewImage } from "./PreviewImage";
import FileBrowserPanel from "./FileBrowserPanel";
import { FileExplorerPane } from "./FileExplorerPane";
import { FileBreadcrumbs } from "./FileBreadcrumbs";
import { breadcrumbPathOf, retainedBreadcrumbTrail, trailChildOf } from "./filePath";
import { ChunkedMarkdown } from "./ChunkedMarkdown";
import { markdownPieces } from "./markdownPieces";
import { createPositionMemory, PreviewPositionKey, previewPositionKey } from "./previewPosition";
import {
  type FileCommentAnnotationEntry,
  type FileCommentAnnotationGroup,
  type FileCommentLineAnnotation,
  INITIAL_QUEUED_EDIT_SESSION_STATE,
  type QueuedEditSessionState,
  compactFileCommentAnnotations,
  createRestoredFileCommentResolver,
  filterFileCommentAnnotations,
  formatFileCommentRange,
  nextFileCommentId,
  normalizeFileCommentRange,
  promptFileCommentEntries,
  reconcileThreadFileCommentAnnotations,
  remapFileCommentAnnotations,
  restoreThreadFileCommentAnnotations,
  syncQueuedEditSessions,
} from "./fileCommentAnnotations";
import { clearFileEditorNativeSelection, installFileEditorDismissal } from "./fileEditorDismissal";
import {
  FILE_LINK_REVEAL_ATTRIBUTE,
  FILE_LINK_REVEAL_UNSAFE_CSS,
  FILE_SURFACE_SUBHEADER_CLASS,
  FileSurfaceAction,
  FileSurfaceFailure,
  FileSurfaceLoading,
} from "./fileSurfaceChrome";
import SourceFilePreview, { type ReadOnlySourceQuoteSelection } from "./ReadOnlySourcePreview";
import {
  type FileLineSelectionRange,
  FileSelectionToolbar,
  hasNonCollapsedEditorSelection,
  type ResolvedFileSelection,
  resolveEditorSelectedLineRange,
  resolveMountedLineSelectionPlacement,
  resolveVisibleSelectionPlacement,
} from "./FileSelectionToolbar";
import LargeFilePreview from "./LargeFilePreview";
import { countLineBreaks } from "./fullFileText";
import { FULL_TEXT_MAX_BYTES } from "./largeTextProtocol";
import { resolveCenteredFileLineScrollTop } from "./fileLineReveal";
import { DiffCommentAnnotation } from "../diffs/DiffCommentAnnotation";
import { useLongLineNotes } from "../diffs/StyledDiffCodeView";
import { projectFileCacheKey } from "./fileContentRevision";
import {
  filePreviewReadErrorMessage,
  isMarkdownPreviewFile,
  RENDER_MARKDOWN_IN_DIALOG_STORAGE_KEY,
  RENDER_MARKDOWN_STORAGE_KEY,
  resolveFilePreviewPath,
  shouldShowFileExplorer,
  workspaceAssetResource,
} from "./filePreviewMode";
import { setMarkdownTaskChecked } from "@t3tools/shared/markdownTaskEdits";
import {
  changeFileSaveSession,
  dropFileDraft,
  saveOverChangedFile,
  useFileSaveSession,
} from "./fileSaveSessions";
import { revisionedQuery } from "@t3tools/client-runtime/state/revisionedQuery";
import {
  getOptimisticProjectFileQueryData,
  getProjectFileContents,
  getProjectFileQueryAtom,
  setProjectFileQueryData,
  useProjectFileQuery,
} from "./projectFilesQueryState";

const NO_FILE_REVISION_ATOM = Atom.make(null);

interface FilePreviewPanelProps {
  environmentId: EnvironmentId;
  cwd: string;
  projectName: string;
  projectId?: ProjectId | undefined;
  relativePath: string | null;
  attachment?: ChatFileAttachment;
  /**
   * Workspace documents whose previews stay mounted while the panel shows another file, in a
   * stable order. The right panel keeps the Office documents of its recent tabs this way.
   */
  keptDocumentPaths?: ReadonlyArray<string> | undefined;
  onAttachFile?: AttachPreviewFile | undefined;
  threadRef: ScopedThreadRef;
  /** Shown over the chat to read one file: Markdown opens rendered and the explorer closed. */
  dialog?: boolean;
  savePosition?: RefObject<(() => void) | null>;
  composerDraftTarget: ScopedThreadRef | DraftId;
  keybindings: ResolvedKeybindingsConfig;
  availableEditors: ReadonlyArray<EditorId>;
  openInShortcutEnabled: boolean;
  revealLine: number | null;
  revealRequestId: number;
  onSettleReveal?: ((relativePath: string, revealRequestId: number) => void) | undefined;
  onOpenFile: (relativePath: string, tabMode?: FileTabMode) => void;
  onNavigateFolder: (relativePath: string, folderTrail: string, keepSource: boolean) => void;
  /** Retained descendant breadcrumb path after navigating up; see navigateFolder. */
  folderTrail: string | undefined;
  onPendingChange: (relativePath: string, pending: boolean) => void;
  selectedFilePending: boolean;
  workspaceMutationId: string | null;
}

const MermaidFilePreview = lazy(() =>
  import("./MermaidFilePreview").then((module) => ({ default: module.MermaidFilePreview })),
);

const FILE_EXPLORER_STORAGE_KEY = "t3code.fileExplorerOpen";
const RENDER_BROWSER_FILE_STORAGE_KEY = "t3code.renderBrowserFile";
const RENDER_TABLE_STORAGE_KEY = "t3code.renderTable";
type FilePostRender = <LAnnotation>(
  fileContainer: HTMLElement,
  instance: FileInstance<LAnnotation, undefined>,
  phase: PostRenderPhase,
) => void;

function WorkspaceImagePreview(props: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly draft: boolean;
  readonly absolutePath: string;
  readonly workspaceRoot: string;
  readonly alt: string;
  readonly workspaceMutationId: string | null;
  readonly refreshRevision: number;
}) {
  const isLocalFile = useAtomValue(clientHostEnvironmentAtom(props.environmentId));
  const reference = mediaFileReference(props.absolutePath, props.workspaceRoot);
  const media = workspaceAssetResource({
    kind: "media-file",
    threadRef: props.threadRef,
    draft: props.draft,
    workspaceRoot: props.workspaceRoot,
    absolutePath: props.absolutePath,
  });
  // A missing workspace image must not fall back to the same path on the client.
  const resource =
    media._tag === "media-file" && reference.relativePath !== undefined
      ? { ...media, hostOnly: true as const }
      : media;
  const assetRevision = withRefreshRevision(props.workspaceMutationId, props.refreshRevision);
  const { assetUrl } = useOpenAssetUrlState(props.environmentId, resource, assetRevision);
  const fileRevision = assetUrl._tag === "Success" ? assetUrl.fileRevision : undefined;
  // An explicit refresh must retry a failed image even when the file hasn't changed.
  const revision = withRefreshRevision(
    fileRevision ?? props.workspaceMutationId,
    props.refreshRevision,
  );
  const revisionSuffix =
    revision === null
      ? ""
      : `${assetUrl._tag === "Success" && assetUrl.url.includes("?") ? "&" : "?"}${fileRevision !== undefined ? "file" : "workspace"}-revision=${encodeURIComponent(revision)}`;
  const imageUrl = assetUrl._tag === "Success" ? `${assetUrl.url}${revisionSuffix}` : null;
  const actionsSource: MediaActionSource = {
    kind: "image",
    name: props.alt,
    src: imageUrl,
    reference,
    asset: { environmentId: props.environmentId, resource },
  };

  if (assetUrl._tag === "Failure") {
    return (
      <MediaActions source={actionsSource}>
        <div className="flex min-h-0 flex-1 items-center justify-center px-6 text-center text-xs leading-relaxed text-destructive">
          <T>Unable to load workspace image.</T>
        </div>
      </MediaActions>
    );
  }

  return assetUrl._tag === "Success" && imageUrl !== null ? (
    <MediaActions source={actionsSource}>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <PreviewImage key={imageUrl} src={imageUrl} name={props.alt} isLocalFile={isLocalFile} />
      </div>
    </MediaActions>
  ) : (
    <div className="flex min-h-0 flex-1 items-center justify-center text-muted-foreground">
      <Spinner size="lg" />
    </div>
  );
}

interface HtmlPreviewFrame {
  readonly revision: string | null;
  readonly url: string;
  /** The reconnect it was loaded after: a frame does not tell a cut or failed page from a whole one. */
  readonly reconnects: number;
  /** When the loaded page's grant is about to expire and a fresh URL has to replace it. */
  readonly renewAt: number;
}

const HTML_PREVIEW_RENEW_BEFORE_EXPIRY_MS = 2 * 60_000;
// Grants last an hour. A client clock far from the server's would otherwise renew at once, forever.
const HTML_PREVIEW_MIN_GRANT_HOLD_MS = 3 * 60_000;
const HTML_PREVIEW_MAX_GRANT_HOLD_MS = 60 * 60_000;

const htmlPreviewFrame = (
  minted: {
    readonly revision: string | null;
    readonly url: string;
    readonly reconnects: number;
    readonly expiresAt: number;
  },
  now: number,
): HtmlPreviewFrame => ({
  revision: minted.revision,
  url: minted.url,
  reconnects: minted.reconnects,
  renewAt: Math.min(
    Math.max(
      minted.expiresAt - HTML_PREVIEW_RENEW_BEFORE_EXPIRY_MS,
      now + HTML_PREVIEW_MIN_GRANT_HOLD_MS,
    ),
    now + HTML_PREVIEW_MAX_GRANT_HOLD_MS,
  ),
});

function withRefreshRevision(
  workspaceMutationId: string | null,
  refreshRevision: number,
): string | null {
  if (refreshRevision === 0) return workspaceMutationId;
  return workspaceMutationId === null
    ? `refresh:${refreshRevision}`
    : `${workspaceMutationId}:refresh:${refreshRevision}`;
}

export function WorkspaceBrowserPreview(props: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly draft: boolean;
  readonly absolutePath: string;
  readonly workspaceRoot: string;
  readonly title: string;
  readonly workspaceMutationId: string | null;
  readonly refreshRevision?: number;
  readonly hideSave?: boolean;
}) {
  const messages = useMessages();
  const isLocalFile = useAtomValue(clientHostEnvironmentAtom(props.environmentId));
  const pdf = isPdfPreviewFile(props.absolutePath);
  const resource = workspaceAssetResource({
    kind: pdf ? "media-file" : "workspace-file",
    threadRef: props.threadRef,
    draft: props.draft,
    workspaceRoot: props.workspaceRoot,
    absolutePath: props.absolutePath,
  });
  const assetRevision = withRefreshRevision(props.workspaceMutationId, props.refreshRevision ?? 0);
  // Each workspace mutation or manual refresh re-mints the URL: a file outside the workspace is
  // signed by its inode, which an atomic replace changes.
  const { assetUrl, reconnects } = useOpenAssetUrlState(
    props.environmentId,
    resource,
    assetRevision,
  );
  const refreshAssetUrl = useAssetUrlRefresh(props.environmentId, resource);
  // Servers that report the file's revision let an unchanged page stay loaded; older ones only
  // offer the workspace mutation, which changes after every command.
  const fileRevision = assetUrl._tag === "Success" ? assetUrl.fileRevision : undefined;
  const latestRevision = withRefreshRevision(
    fileRevision ?? props.workspaceMutationId,
    props.refreshRevision ?? 0,
  );
  // The HTML frame keeps the URL it loaded, so it moves only once a re-minted URL has arrived.
  const [frame, setFrame] = useState<HtmlPreviewFrame | null>(null);
  const [endingGrant, setEndingGrant] = useState<string | null>(null);
  const grantEnding = frame !== null && endingGrant === frame.url;
  if (
    !pdf &&
    assetUrl._tag === "Success" &&
    (frame === null ||
      (!assetUrl.waiting &&
        (frame.revision !== latestRevision ||
          frame.reconnects !== reconnects ||
          (grantEnding && frame.url !== assetUrl.url))))
  ) {
    const { url, expiresAt } = assetUrl;
    setFrame(() =>
      htmlPreviewFrame({ revision: latestRevision, url, reconnects, expiresAt }, Date.now()),
    );
  }
  const renewGrant = useEffectEvent((url: string) => {
    setEndingGrant(url);
    // A command may have minted the next URL already; otherwise ask for it.
    if (assetUrl._tag === "Success" && assetUrl.url === url) {
      void refreshAssetUrl().catch(() => undefined);
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mints a fresh URL shortly before the loaded page's grant expires
  useEffect(() => {
    if (frame === null) return;
    const timer = setTimeout(() => renewGrant(frame.url), frame.renewAt - Date.now());
    return () => clearTimeout(timer);
  }, [frame]);
  const revision = pdf ? latestRevision : (frame?.revision ?? latestRevision);
  const url =
    assetUrl._tag !== "Success" ? null : pdf ? assetUrl.url : (frame?.url ?? assetUrl.url);
  const revisionSuffix =
    revision === null
      ? ""
      : `${url?.includes("?") ? "&" : "?"}${fileRevision !== undefined ? "file" : "workspace"}-revision=${encodeURIComponent(revision)}`;

  if (assetUrl._tag === "Failure") {
    return (
      <FileSurfaceFailure
        message={messages(msg("This file is unavailable."))}
        onRetry={() => void refreshAssetUrl().catch(() => undefined)}
      />
    );
  }
  if (
    assetUrl._tag !== "Success" ||
    (pdf && assetUrl.fileRevision === undefined && assetUrl.waiting)
  ) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center text-muted-foreground">
        <Spinner size="lg" />
      </div>
    );
  }
  const documentId = `${props.environmentId}:${resource._tag}:${props.threadRef.threadId}:${props.absolutePath}`;
  return (
    <BrowserDocumentFrame
      src={`${url}${revisionSuffix}`}
      documentKey={`${documentId}:${revision}${pdf ? "" : `:${frame?.renewAt}:${frame?.reconnects}`}`}
      documentId={documentId}
      reconnects={reconnects}
      title={props.title}
      pdf={pdf}
      isLocalFile={isLocalFile}
      threadRef={props.threadRef}
      pdfActions={
        props.hideSave ? null : (
          <WorkspaceFileSaveAction
            environmentId={props.environmentId}
            resource={resource}
            name={props.title}
          />
        )
      }
    />
  );
}

function WorkspaceFileSaveAction(props: {
  readonly environmentId: EnvironmentId;
  readonly resource: AssetResource;
  readonly name: string;
}) {
  const m = useMessages();
  const gt = useGT();
  const [saving, setSaving] = useState(false);
  const refreshAssetUrl = useAssetUrlRefresh(props.environmentId, props.resource);
  return (
    <FileSurfaceAction
      label={saving ? gt`Preparing file…` : gt`Save file`}
      disabled={saving}
      onPress={() => {
        setSaving(true);
        void (async () => {
          const url = await refreshAssetUrl();
          if (!url) throw new Error(gt`Reconnect to the environment and try again.`);
          const response = await fetch(url);
          if (!response.ok) throw new Error(gt`The file could not be loaded. Try again.`);
          // Blob downloads keep desktop's custom app scheme from navigating to an external browser.
          const downloadUrl = URL.createObjectURL(await response.blob());
          setTimeout(() => URL.revokeObjectURL(downloadUrl), 30_000);
          const anchor = document.createElement("a");
          anchor.href = downloadUrl;
          anchor.download = props.name.split(/[\\/]/).at(-1) || props.name;
          anchor.click();
        })()
          .catch((cause: unknown) =>
            toastManager.add({
              type: "error",
              title: gt`Could not save file`,
              description: thrownErrorMessage(cause, m) ?? gt`Please try again.`,
            }),
          )
          .finally(() => setSaving(false));
      }}
    >
      <DownloadIcon className="size-3.5" />
    </FileSurfaceAction>
  );
}

function WorkspaceVideoPreview(props: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly draft: boolean;
  readonly absolutePath: string;
  readonly workspaceRoot: string;
  readonly name: string;
  readonly workspaceMutationId: string | null;
  readonly refreshRevision: number;
}) {
  const resource = workspaceAssetResource({
    kind: "media-file",
    threadRef: props.threadRef,
    draft: props.draft,
    workspaceRoot: props.workspaceRoot,
    absolutePath: props.absolutePath,
  });
  // Each workspace mutation re-mints the URL, so an edited file loads its new bytes.
  const { assetUrl } = useOpenAssetUrlState(
    props.environmentId,
    resource,
    withRefreshRevision(props.workspaceMutationId, props.refreshRevision),
  );
  const refreshAssetUrl = useAssetUrlRefresh(props.environmentId, resource);
  // Servers that report the file's revision let an unchanged file stay loaded; older ones
  // only offer the workspace mutation, which changes after every command. The revision also
  // goes in the URL, since two mints in the same millisecond sign identical URLs.
  const fileRevision = assetUrl._tag === "Success" ? assetUrl.fileRevision : undefined;
  const revision = withRefreshRevision(
    fileRevision ?? props.workspaceMutationId,
    props.refreshRevision,
  );
  const revisionSuffix =
    revision === null
      ? ""
      : `${assetUrl._tag === "Success" && assetUrl.url.includes("?") ? "&" : "?"}${fileRevision !== undefined ? "file" : "workspace"}-revision=${encodeURIComponent(revision)}`;
  const latestUrl = assetUrl._tag === "Success" ? `${assetUrl.url}${revisionSuffix}` : null;

  return (
    <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden p-4">
      <MediaVideoPlayer
        src={latestUrl}
        sourceFailed={assetUrl._tag === "Failure"}
        label={props.name}
        revision={revision}
        preload="metadata"
        className="flex h-full min-h-0 w-full max-w-5xl items-center justify-center"
        videoClassName="aspect-auto max-h-full w-auto max-w-full"
        onRetry={refreshAssetUrl}
        actionsSource={{
          kind: "video",
          name: props.name,
          src: latestUrl,
          reference: mediaFileReference(props.absolutePath, props.workspaceRoot),
          asset: { environmentId: props.environmentId, resource },
        }}
      />
    </div>
  );
}

function WorkspaceAudioPreview(props: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly draft: boolean;
  readonly absolutePath: string;
  readonly workspaceRoot: string;
  readonly name: string;
  readonly workspaceMutationId: string | null;
  readonly refreshRevision: number;
}) {
  const gt = useGT();
  const resource = workspaceAssetResource({
    kind: "media-file",
    threadRef: props.threadRef,
    draft: props.draft,
    workspaceRoot: props.workspaceRoot,
    absolutePath: props.absolutePath,
  });
  const { assetUrl } = useOpenAssetUrlState(
    props.environmentId,
    resource,
    withRefreshRevision(props.workspaceMutationId, props.refreshRevision),
  );
  const refreshAssetUrl = useAssetUrlRefresh(props.environmentId, resource);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const fileRevision = assetUrl._tag === "Success" ? assetUrl.fileRevision : undefined;
  const revision = withRefreshRevision(
    fileRevision ?? props.workspaceMutationId,
    props.refreshRevision,
  );
  const revisionSuffix =
    revision === null
      ? ""
      : `${assetUrl._tag === "Success" && assetUrl.url.includes("?") ? "&" : "?"}${fileRevision !== undefined ? "file" : "workspace"}-revision=${encodeURIComponent(revision)}`;
  const url = assetUrl._tag === "Success" ? `${assetUrl.url}${revisionSuffix}` : null;
  if (assetUrl._tag === "Failure" || (url !== null && failedUrl === url)) {
    return (
      <FileSurfaceFailure
        message={gt`Unable to load audio.`}
        onRetry={() => {
          setFailedUrl(null);
          void refreshAssetUrl().catch(() => undefined);
        }}
      />
    );
  }
  if (url === null) return <FileSurfaceLoading />;
  return (
    <AudioPreview
      src={url}
      name={props.name}
      revision={revision}
      onError={() => setFailedUrl(url)}
    />
  );
}

function WorkspaceDocumentPreview(props: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly draft: boolean;
  readonly document: boolean;
  readonly sourceOnly: boolean;
  readonly absolutePath: string;
  readonly workspaceRoot: string;
  readonly name: string;
  readonly workspaceMutationId: string | null;
  readonly refreshRevision: number;
  readonly actionsTarget: HTMLElement | null | undefined;
  readonly hideSave: boolean;
}) {
  const resource =
    props.draft && props.document
      ? {
          _tag: "draft-workspace-file" as const,
          cwd: props.workspaceRoot,
          path: props.absolutePath,
        }
      : {
          _tag: "media-file" as const,
          threadId: props.threadRef.threadId,
          path: props.absolutePath,
          ...(props.document ? {} : { disposition: "attachment" as const }),
        };
  const gt = useGT();
  // Drafts keep reloading on every workspace mutation, as before.
  const revisioned = resource._tag === "media-file";
  const { assetUrl } = useOpenAssetUrlState(
    props.environmentId,
    revisioned ? resource : null,
    props.workspaceMutationId ?? undefined,
  );
  const resolved =
    assetUrl._tag === "Success" ? (assetUrl.fileRevision ?? props.workspaceMutationId) : undefined;
  // A reconnect reports Loading and keeps the last revision, so the open file stays loaded;
  // a failure (say the file was deleted) remounts so the preview shows its error.
  const [shown, setShown] = useState(resolved);
  if (resolved !== undefined && resolved !== shown) setShown(resolved);
  const revision = !revisioned
    ? props.workspaceMutationId
    : assetUrl._tag === "Failure"
      ? `failure:${props.workspaceMutationId}`
      : (resolved ?? shown);
  // Waiting on the first revision keeps the preview from mounting twice when it opens.
  if (revisioned && revision === undefined && assetUrl._tag === "Loading") {
    return <FileSurfaceLoading />;
  }
  return (
    <AttachmentFilePreview
      key={`${revision}:${props.refreshRevision}`}
      name={props.name}
      mimeType="application/octet-stream"
      sizeBytes={0}
      asset={{ environmentId: props.environmentId, resource }}
      origin={gt({ context: "label for a file opened from the workspace" })`File`}
      sourceOnly={props.sourceOnly}
      actionsTarget={props.actionsTarget}
      hideSave={props.hideSave}
    />
  );
}

/**
 * A document preview that stays mounted, at the size it had, while the panel shows another
 * file. Hidden, it keeps the revision it last showed, so it reloads only once it is read again.
 */
function KeptWorkspaceDocument(props: {
  readonly shown: boolean;
  readonly workspaceMutationId: string | null;
  readonly refreshRevision: number;
  readonly children: (revision: {
    readonly workspaceMutationId: string | null;
    readonly refreshRevision: number;
  }) => ReactNode;
}) {
  const live = {
    workspaceMutationId: props.workspaceMutationId,
    refreshRevision: props.refreshRevision,
  };
  const [latest, setLatest] = useState(live);
  if (
    props.shown &&
    (latest.workspaceMutationId !== live.workspaceMutationId ||
      latest.refreshRevision !== live.refreshRevision)
  ) {
    setLatest(live);
  }
  return (
    <div
      inert={!props.shown}
      className={
        props.shown
          ? "contents"
          : "pointer-events-none invisible absolute inset-0 flex flex-col overflow-hidden"
      }
    >
      {props.children(props.shown ? live : latest)}
    </div>
  );
}

/** Clamps to the file's last line; null while a file still loading has not reached the line. */
function resolveRevealLine(contents: string | undefined, line: number | null, complete = true) {
  if (line === null || contents === undefined) return null;
  // A loading file's trailing line break ends its last line; the next one has not arrived.
  const trim = complete ? 0 : contents.endsWith("\r\n") ? 2 : /[\r\n]$/.test(contents) ? 1 : 0;
  const end = contents.length - trim;
  let lineCount = 1;
  for (let index = 0; index < end && lineCount < line; index += 1) {
    const character = contents.charCodeAt(index);
    if (character === 10) {
      lineCount += 1;
    } else if (character === 13) {
      lineCount += 1;
      if (contents.charCodeAt(index + 1) === 10) index += 1;
    }
  }
  return lineCount >= line ? Math.max(1, line) : complete ? lineCount : null;
}

function updateFileLinkReveal(fileContainer: HTMLElement, line: number | null): void {
  const root = fileContainer.shadowRoot ?? fileContainer;
  for (const element of root.querySelectorAll<HTMLElement>(`[${FILE_LINK_REVEAL_ATTRIBUTE}]`)) {
    element.removeAttribute(FILE_LINK_REVEAL_ATTRIBUTE);
  }
  if (line === null) return;

  root
    .querySelector<HTMLElement>(`[data-line="${line}"]`)
    ?.setAttribute(FILE_LINK_REVEAL_ATTRIBUTE, "");
  root
    .querySelector<HTMLElement>(`[data-column-number="${line}"]`)
    ?.setAttribute(FILE_LINK_REVEAL_ATTRIBUTE, "");
}

const REVEAL_MAX_ATTEMPTS = 30;
/** Hold the reveal target against late focus/restoration scroll resets. */
const REVEAL_GUARD_FRAMES = 20;
const REVEAL_GUARD_TOLERANCE_PX = 2;
/** A restore that takes longer than this finishes in view, so the file never stays blank. */
const RESTORE_MAX_HIDDEN_MS = 500;

interface ReadingPosition {
  /** The first line in view; null when its rows had not rendered yet. */
  readonly line: number | null;
  /** How far the view is scrolled past the top of that line, or of the file. */
  readonly offset: number;
}

function readingPosition(
  fileContainer: HTMLElement,
  scrollContainer: HTMLElement,
): ReadingPosition | null {
  if (scrollContainer.scrollTop === 0) return null;
  const viewportTop = scrollContainer.getBoundingClientRect().top;
  const root = fileContainer.shadowRoot ?? fileContainer;
  for (const row of root.querySelectorAll<HTMLElement>("[data-line]")) {
    const { top, bottom } = row.getBoundingClientRect();
    if (bottom > viewportTop) return { line: Number(row.dataset.line), offset: viewportTop - top };
  }
  return { line: null, offset: scrollContainer.scrollTop };
}

interface FileRevealState {
  frameId: number | null;
  cancelGuard: (() => void) | null;
  handledRequestId: number | null;
  latestRequestId: number | null;
  /** Where the path's code view was when it last unmounted, restored when it is shown again. */
  position: ReadingPosition | null;
  scrollContainer: HTMLElement | null;
  /** Set until the view shows `position` or the reader scrolls. */
  cancelRestore: (() => void) | null;
  /** Where the view settled on the revealed line, while it is still there. */
  revealedScrollTop: number | null;
  savedBeforeClose: boolean;
  /** The last resolved line, kept because every scroll that mounts rows asks for it again. */
  resolved: {
    readonly contents: string;
    readonly line: number;
    readonly complete: boolean | undefined;
    readonly target: number | null;
  } | null;
}

const codeScrollPositions = createPositionMemory<{
  position: ReadingPosition | null;
  handledRequestId: number | null;
}>();

function useFileLineReveal(
  relativePath: string | null,
  positionKey: string | null,
  revealLine: number | null,
  revealRequestId: number,
  savePosition: FilePreviewPanelProps["savePosition"],
): (scroller: "virtualizer" | "codeView", complete?: boolean) => FilePostRender {
  const [revealStatesByPath] = useState(() => new Map<string, FileRevealState>());

  return (scroller, complete) => (fileContainer, instance, phase) => {
    if (relativePath === null) return;

    const stateKey = positionKey ?? relativePath;
    const existingState = revealStatesByPath.get(stateKey);
    const saved =
      existingState?.latestRequestId === revealRequestId
        ? undefined
        : codeScrollPositions.get(positionKey);
    const state: FileRevealState = existingState ?? {
      frameId: null,
      cancelGuard: null,
      handledRequestId: saved?.handledRequestId ?? null,
      latestRequestId: saved?.handledRequestId ?? null,
      position: saved?.position ?? null,
      scrollContainer: null,
      cancelRestore: null,
      revealedScrollTop: null,
      savedBeforeClose: false,
      resolved: null,
    };
    if (!existingState) revealStatesByPath.set(stateKey, state);

    const cancelPendingReveal = () => {
      if (state.frameId !== null) {
        cancelAnimationFrame(state.frameId);
        state.frameId = null;
      }
      state.cancelGuard?.();
      state.cancelRestore?.();
      state.cancelRestore = null;
    };

    const scrollContainer = fileContainer.closest<HTMLElement>(".file-preview-virtualizer");

    if (phase === "unmount") {
      state.resolved = null;
      if (savePosition) savePosition.current = null;
      // A view torn down before its restore finished never showed the saved position, so keep it.
      const restorePending = state.cancelRestore !== null;
      cancelPendingReveal();
      // A rebuilt view estimates its wrapped line heights again, so save the line, not the offset.
      if (scrollContainer && !restorePending) {
        state.position = readingPosition(fileContainer, scrollContainer);
      }
      // Starting the worker pool rebuilds the viewer right after its first render.
      if (
        state.revealedScrollTop !== null &&
        state.revealedScrollTop === scrollContainer?.scrollTop
      ) {
        state.handledRequestId = null;
      }
      // Closing the dialog can reset its scroll before this runs; keep what was saved on the way out.
      if (!state.savedBeforeClose) {
        codeScrollPositions.set(positionKey, {
          position: state.position,
          handledRequestId: state.handledRequestId,
        });
      }
      state.savedBeforeClose = false;
      state.revealedScrollTop = null;
      state.scrollContainer = null;
      return;
    }

    const contents = instance.file?.contents;
    if (revealLine === null || contents === undefined) {
      state.resolved = null;
    } else if (
      state.resolved?.line !== revealLine ||
      state.resolved.complete !== complete ||
      state.resolved.contents !== contents
    ) {
      state.resolved = {
        contents,
        line: revealLine,
        complete,
        target: resolveRevealLine(contents, revealLine, complete),
      };
    }
    const targetLine = state.resolved?.target ?? null;
    updateFileLinkReveal(fileContainer, targetLine);

    if (!(instance instanceof VirtualizedFile)) return;

    if (savePosition && scrollContainer) {
      savePosition.current = () => {
        if (state.cancelRestore || state.revealedScrollTop === scrollContainer.scrollTop) return;
        if (revealLine !== null && state.handledRequestId !== revealRequestId) return;
        state.savedBeforeClose = true;
        codeScrollPositions.set(positionKey, {
          position: readingPosition(fileContainer, scrollContainer),
          handledRequestId: revealRequestId,
        });
      };
    }

    if (state.latestRequestId !== revealRequestId) {
      cancelPendingReveal();
      state.latestRequestId = revealRequestId;
      state.handledRequestId = null;
      // A panel already showing the file must also take the dialog's reading position.
      if (saved?.handledRequestId === revealRequestId && scrollContainer) {
        state.handledRequestId = revealRequestId;
        state.position = saved.position;
        state.revealedScrollTop = null;
        state.scrollContainer = null;
        scrollContainer.scrollTop = 0;
      }
    }

    if (scrollContainer && state.scrollContainer !== scrollContainer) {
      state.scrollContainer = scrollContainer;
      const { position } = state;
      // A pending line reveal owns the scroll position.
      if (position && (revealLine === null || state.handledRequestId === revealRequestId)) {
        const { offset } = position;
        let { line } = position;
        let frameId = 0;
        let scrollsLeft = REVEAL_MAX_ATTEMPTS;
        const readerInput = new AbortController();
        // Measuring rows takes a few frames, which would show the file stepping down from its top.
        // Opacity, unlike visibility, lets the editor take focus meanwhile.
        const show = () => {
          scrollContainer.style.opacity = "";
        };
        scrollContainer.style.opacity = "0";
        const showTimer = setTimeout(show, RESTORE_MAX_HIDDEN_MS);
        const finishRestore = () => {
          // A late call must not show a view that a newer restore has hidden.
          if (readerInput.signal.aborted) return;
          readerInput.abort();
          clearTimeout(showTimer);
          show();
          if (state.cancelRestore === cancelRestore) state.cancelRestore = null;
        };
        const scrollToSavedLine = (savedLine: number) => {
          scrollsLeft -= 1;
          instance.scrollToLine(savedLine, "start", onScrolled);
        };
        const onScrolled = (result: "settled" | "cancelled") => {
          if (result === "cancelled") {
            // Teardown also cancels the scroll, right before the unmount phase reads `cancelRestore`.
            queueMicrotask(finishRestore);
            return;
          }
          // CodeView can still place rows it measured this frame, which would undo a scroll made now.
          frameId = requestAnimationFrame(() => {
            const row = (fileContainer.shadowRoot ?? fileContainer).querySelector(
              `[data-line="${line}"]`,
            );
            const rowRect = row?.getBoundingClientRect();
            const distance = rowRect
              ? rowRect.top - scrollContainer.getBoundingClientRect().top
              : Infinity;
            // Rows measured on arrival can make the file taller than the height that clamped the scroll.
            if (line !== null && distance > scrollContainer.clientHeight && scrollsLeft > 0) {
              // The file can have lost the saved line since.
              line = resolveRevealLine(instance.file?.contents, line, complete) ?? line;
              scrollToSavedLine(line);
              return;
            }
            // A wider panel or wrapping turned off makes the row shorter than the saved offset.
            if (rowRect)
              scrollContainer.scrollTop += distance + Math.min(offset, rowRect.height - 1);
            finishRestore();
          });
        };
        const cancelRestore = () => {
          cancelAnimationFrame(frameId);
          instance.cancelScroll(onScrolled);
          finishRestore();
        };
        const restoreScroll = (attempt: number) => {
          frameId = requestAnimationFrame(() => {
            if (!scrollContainer.isConnected || scrollContainer.scrollTop !== 0) {
              finishRestore();
              return;
            }
            // Wait for the virtualizer to size the file so the scroll is not clamped.
            const fits =
              line === null
                ? scrollContainer.scrollHeight - scrollContainer.clientHeight >= offset
                : scrollContainer.scrollHeight >= Math.floor(instance.height) &&
                  (complete !== false ||
                    resolveRevealLine(instance.file?.contents, line, complete) !== null);
            if (!fits && attempt < REVEAL_MAX_ATTEMPTS) {
              restoreScroll(attempt + 1);
            } else if (line === null) {
              scrollContainer.scrollTop = offset;
              finishRestore();
            } else {
              scrollToSavedLine(line);
            }
          });
        };
        state.cancelRestore = cancelRestore;
        // The viewer stops watching for input once it settles, a frame before the restore finishes.
        for (const type of ["wheel", "touchstart", "pointerdown", "keydown"]) {
          scrollContainer.addEventListener(type, cancelRestore, {
            passive: true,
            capture: true,
            signal: readerInput.signal,
          });
        }
        restoreScroll(0);
      }
    }

    if (revealLine === null) {
      fileContainer.style.minHeight = "";
      return;
    }

    if (!scrollContainer) return;
    // CodeView's file element is the mounted window of rows, which the viewer sizes and places.
    if (scroller === "virtualizer") {
      fileContainer.style.minHeight = `${Math.ceil(
        Math.max(instance.height, scrollContainer.clientHeight),
      )}px`;
    }

    if (state.handledRequestId === revealRequestId || state.frameId !== null) {
      return;
    }
    if (targetLine === null && contents !== undefined && complete === false) return;

    const resolveScrollTarget = (line: number): number | null => {
      const linePosition = instance.getLinePosition(line);
      if (!linePosition) return null;

      const scrollContainerRect = scrollContainer.getBoundingClientRect();
      const fileTop =
        scrollContainer.scrollTop +
        fileContainer.getBoundingClientRect().top -
        scrollContainerRect.top;
      const root = fileContainer.shadowRoot ?? fileContainer;
      const renderedLineElement = root.querySelector<HTMLElement>(`[data-line="${line}"]`);
      const renderedLineRect = renderedLineElement?.getBoundingClientRect();

      return resolveCenteredFileLineScrollTop({
        scrollTop: scrollContainer.scrollTop,
        scrollHeight: scrollContainer.scrollHeight,
        viewportTop: scrollContainerRect.top,
        viewportHeight: scrollContainer.clientHeight,
        fileTop,
        estimatedLine: linePosition,
        ...(renderedLineRect && renderedLineRect.height > 0
          ? {
              renderedLine: {
                top: renderedLineRect.top,
                height: renderedLineRect.height,
              },
            }
          : {}),
      });
    };

    const guardScrollTarget = (line: number) => {
      let framesLeft = REVEAL_GUARD_FRAMES;
      let guardFrameId: number | null = null;
      const view = scrollContainer.ownerDocument.defaultView ?? window;
      const cancelGuard = () => {
        if (guardFrameId !== null) {
          cancelAnimationFrame(guardFrameId);
          guardFrameId = null;
        }
        scrollContainer.removeEventListener("wheel", cancelGuard);
        scrollContainer.removeEventListener("touchstart", cancelGuard);
        scrollContainer.removeEventListener("pointerdown", cancelGuard, true);
        view.removeEventListener("keydown", cancelGuard, true);
        if (state.cancelGuard === cancelGuard) state.cancelGuard = null;
      };
      scrollContainer.addEventListener("wheel", cancelGuard, { passive: true });
      scrollContainer.addEventListener("touchstart", cancelGuard, { passive: true });
      // Capture gutter pointer events before Pierre stops propagation so comments can cancel the reveal
      // guard.
      scrollContainer.addEventListener("pointerdown", cancelGuard, {
        passive: true,
        capture: true,
      });
      view.addEventListener("keydown", cancelGuard, true);
      const holdTarget = () => {
        guardFrameId = null;
        framesLeft -= 1;
        if (framesLeft <= 0 || !scrollContainer.isConnected) {
          cancelGuard();
          return;
        }
        // CodeView's file element holds only its mounted rows, so only a mounted row places the line.
        const targetTop =
          scroller === "codeView" &&
          !(fileContainer.shadowRoot ?? fileContainer).querySelector(`[data-line="${line}"]`)
            ? null
            : resolveScrollTarget(line);
        if (
          targetTop !== null &&
          Math.abs(scrollContainer.scrollTop - targetTop) > REVEAL_GUARD_TOLERANCE_PX
        ) {
          scrollContainer.scrollTop = targetTop;
        }
        state.revealedScrollTop = scrollContainer.scrollTop;
        guardFrameId = requestAnimationFrame(holdTarget);
      };
      guardFrameId = requestAnimationFrame(holdTarget);
      state.cancelGuard = cancelGuard;
    };

    const scheduleReveal = (attempt: number) => {
      state.frameId = requestAnimationFrame(() => {
        state.frameId = null;
        if (state.latestRequestId !== revealRequestId || !fileContainer.isConnected) {
          return;
        }

        // Wait for contents and metrics; missing data would clamp fresh-mount reveals to line 1 and mark them
        // handled.
        const currentContents = instance.file?.contents;
        const line = resolveRevealLine(currentContents, revealLine, complete);
        if (line === null && currentContents !== undefined && complete === false) return;
        const targetTop = line === null ? null : resolveScrollTarget(line);
        if (line === null || targetTop === null) {
          if (attempt < REVEAL_MAX_ATTEMPTS) scheduleReveal(attempt + 1);
          return;
        }
        updateFileLinkReveal(fileContainer, line);

        state.handledRequestId = revealRequestId;
        if (scroller === "codeView") {
          // That window's geometry cannot place the line, so the viewer scrolls to it.
          // It centers its estimate of the line, and rows it mounts on arrival can still move it.
          instance.scrollToLine(line, "center", (result) => {
            if (result !== "settled") return;
            state.revealedScrollTop = scrollContainer.scrollTop;
            guardScrollTarget(line);
          });
          return;
        }
        scrollContainer.scrollTop = targetTop;
        state.revealedScrollTop = scrollContainer.scrollTop;
        guardScrollTarget(line);
      });
    };

    scheduleReveal(0);
  };
}

const EMPTY_REVIEW_COMMENTS: ReadonlyArray<ReviewCommentContext> = [];

const createFileEditor: EditorFactory<FileCommentAnnotationGroup, undefined> = (
  editorType,
  options,
  editStateKey,
) => new Editor(editorType, options, editStateKey);
type FileEditor = Editor<"file", FileCommentAnnotationGroup, undefined>;

function editableFileContents(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
  contents: string,
): FileContents {
  return {
    name: relativePath,
    contents,
    cacheKey: `editor:${environmentId}:${projectFileCacheKey(cwd, relativePath, contents)}`,
  };
}

function WorkspaceSourcePreview({
  cwd,
  name,
  text,
  ...props
}: Omit<ComponentProps<typeof SourceFilePreview>, "cacheKey"> & { cwd: string }) {
  const cacheKey = projectFileCacheKey(cwd, name, text);
  return <SourceFilePreview {...props} name={name} text={text} cacheKey={cacheKey} />;
}

function isDraftKeyForThread(
  draftThreadsByThreadKey: Record<
    string,
    { readonly environmentId: EnvironmentId; readonly threadId: ScopedThreadRef["threadId"] }
  >,
  draftKey: string,
  threadRef: ScopedThreadRef,
): boolean {
  const queuedRef = queuedRunEditThreadRef(draftKey);
  if (
    queuedRef !== null &&
    queuedRef.environmentId === threadRef.environmentId &&
    queuedRef.threadId === threadRef.threadId
  ) {
    return true;
  }
  const draftSession = draftThreadsByThreadKey[draftKey];
  return (
    draftSession !== undefined &&
    draftSession.environmentId === threadRef.environmentId &&
    draftSession.threadId === threadRef.threadId
  );
}

function isQueuedEditTargetKey(targetKey: string): boolean {
  return queuedRunEditThreadRef(targetKey) !== null;
}

function collectThreadReviewComments(
  draftsByThreadKey: Record<
    string,
    { readonly reviewComments: ReadonlyArray<ReviewCommentContext> }
  >,
  draftThreadsByThreadKey: Record<
    string,
    { readonly environmentId: EnvironmentId; readonly threadId: ScopedThreadRef["threadId"] }
  >,
  threadRef: ScopedThreadRef,
  activeDraftKey: string,
  threadKey: string,
): Record<string, ReadonlyArray<ReviewCommentContext>> {
  const result: Record<string, ReadonlyArray<ReviewCommentContext>> = {};
  for (const [draftKey, draft] of Object.entries(draftsByThreadKey)) {
    if (draft.reviewComments.length === 0) continue;
    if (
      draftKey === activeDraftKey ||
      draftKey === threadKey ||
      isDraftKeyForThread(draftThreadsByThreadKey, draftKey, threadRef)
    ) {
      result[draftKey] = draft.reviewComments;
    }
  }
  return result;
}

interface EditableFileSurfaceProps {
  environmentId: EnvironmentId;
  projectId?: ProjectId | undefined;
  cwd: string;
  relativePath: string;
  threadRef: ScopedThreadRef;
  composerDraftTarget: ScopedThreadRef | DraftId;
  contents: string;
  resolvedTheme: "light" | "dark";
  revealRequestId: number;
  wordWrap: boolean;
  onPostRender: FilePostRender;
  onPendingChange: (relativePath: string, pending: boolean) => void;
  onEditorChange: (editor: FileEditor | null) => void;
}

interface FileSelectionOverride {
  revealRequestId: number;
  range: SelectedLineRange | null;
}

function EditableFileSurface({
  environmentId,
  projectId,
  cwd,
  relativePath,
  threadRef,
  composerDraftTarget,
  contents,
  resolvedTheme,
  revealRequestId,
  wordWrap,
  onPostRender,
  onPendingChange,
  onEditorChange,
}: EditableFileSurfaceProps) {
  const diffThemeName = useDiffThemeName(resolvedTheme);
  const view = useOwnerWindow();
  const gt = useGT();
  const messages = useMessages();
  const addReviewComment = useComposerDraftStore((store) => store.addReviewComment);
  const removeReviewComment = useComposerDraftStore((store) => store.removeReviewComment);
  const threadKey = composerTargetKey(threadRef);
  const activeDraftKey = useComposerDraftStore(
    (store) =>
      resolveComposerDraftKey(store, composerDraftTarget) ?? composerTargetKey(composerDraftTarget),
  );
  const liveReviewCommentsByTarget = useComposerDraftStore(
    useShallow((store) =>
      collectThreadReviewComments(
        store.draftsByThreadKey,
        store.draftThreadsByThreadKey,
        threadRef,
        activeDraftKey,
        threadKey,
      ),
    ),
  );
  const sendingReviewCommentsByTarget = useComposerDraftStore(
    useShallow((store) =>
      collectThreadReviewComments(
        store.sendingDraftsByThreadKey,
        store.draftThreadsByThreadKey,
        threadRef,
        activeDraftKey,
        threadKey,
      ),
    ),
  );
  const reviewComments = liveReviewCommentsByTarget[activeDraftKey] ?? EMPTY_REVIEW_COMMENTS;
  const promptCommentIds = new Set(reviewComments.map((comment) => comment.id));
  const [queuedEditSessionState, setQueuedEditSessionState] = useState<QueuedEditSessionState>(() =>
    syncQueuedEditSessions(
      INITIAL_QUEUED_EDIT_SESSION_STATE,
      activeDraftKey,
      liveReviewCommentsByTarget,
      sendingReviewCommentsByTarget,
      isQueuedEditTargetKey,
    ),
  );
  const [lineAnnotations, setLineAnnotations] = useState<FileCommentLineAnnotation[]>(() =>
    restoreThreadFileCommentAnnotations(
      liveReviewCommentsByTarget,
      relativePath,
      contents,
      queuedEditSessionState.activeSessions,
    ),
  );
  const [sentCommentIds, setSentCommentIds] = useState<ReadonlySet<string>>(() => new Set());
  const [selectionOverride, setSelectionOverride] = useState<FileSelectionOverride | null>(null);
  const selectedRange =
    selectionOverride?.revealRequestId === revealRequestId ? selectionOverride.range : null;
  const setSelectedRange = (range: SelectedLineRange | null) => {
    setSelectionOverride({ revealRequestId, range });
  };
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const toolbarElementRef = useRef<HTMLDivElement | null>(null);
  const [selectionDismissRevision, setSelectionDismissRevision] = useState(0);
  const [scrollContainer, setScrollContainer] = useState<HTMLElement | null>(null);
  const setSurfaceElement = (node: HTMLDivElement | null) => {
    surfaceRef.current = node;
    setScrollContainer(node?.querySelector<HTMLElement>(".file-preview-virtualizer") ?? null);
  };
  const selectionFrameRef = useRef<number | null>(null);
  const saveTarget = { environmentId, cwd, relativePath };
  useFileSaveSession(saveTarget, onPendingChange);
  // Retain file identity for echoed editor changes; only external changes replace the editor's draft.
  const [externalFile, setExternalFile] = useState(() =>
    editableFileContents(environmentId, cwd, relativePath, contents),
  );
  const [editedContents, setEditedContents] = useState<string | null>(null);
  const hasOpenCommentForm = lineAnnotations.some((annotation) =>
    annotation.metadata.entries.some((entry) => entry.kind === "draft"),
  );
  const [syncedLiveReviewCommentsByTarget, setSyncedLiveReviewCommentsByTarget] = useState(
    liveReviewCommentsByTarget,
  );
  const [syncedSendingReviewCommentsByTarget, setSyncedSendingReviewCommentsByTarget] = useState(
    sendingReviewCommentsByTarget,
  );
  const [syncedActiveDraftKey, setSyncedActiveDraftKey] = useState(activeDraftKey);
  const activeDraftKeyChanged = syncedActiveDraftKey !== activeDraftKey;
  const contentsChanged = contents !== (editedContents ?? externalFile.contents);
  const liveCommentsChanged = syncedLiveReviewCommentsByTarget !== liveReviewCommentsByTarget;
  const sendingCommentsChanged =
    syncedSendingReviewCommentsByTarget !== sendingReviewCommentsByTarget;
  if (contentsChanged || liveCommentsChanged || sendingCommentsChanged || activeDraftKeyChanged) {
    let nextAnnotations = lineAnnotations;
    let nextSentCommentIds = sentCommentIds;
    const nextQueuedEditSessionState = syncQueuedEditSessions(
      queuedEditSessionState,
      activeDraftKey,
      liveReviewCommentsByTarget,
      sendingReviewCommentsByTarget,
      isQueuedEditTargetKey,
    );
    if (nextQueuedEditSessionState !== queuedEditSessionState) {
      setQueuedEditSessionState(nextQueuedEditSessionState);
    }
    if (activeDraftKeyChanged) {
      setSyncedActiveDraftKey(activeDraftKey);
    }
    if (contentsChanged) {
      setExternalFile(editableFileContents(environmentId, cwd, relativePath, contents));
      setEditedContents(null);
      // A reload from disk can remove the line a comment draft sits on; the draft would stay
      // hidden yet keep line selection and the comment button off for the whole file.
      const lastLine = Math.max(0, ...nextAnnotations.map((annotation) => annotation.lineNumber));
      const linesBefore = fileLineRange(editedContents ?? externalFile.contents, 1, lastLine);
      const linesAfter = fileLineRange(contents, 1, lastLine);
      // The next edit requotes a comment from its lines, so one whose lines the reload changed is
      // dropped. The composer is no guide here: it lacks the comment while a send is in flight.
      const isStale = (entry: FileCommentAnnotationEntry) => {
        if (entry.endLine > linesAfter.length) return true;
        if (entry.kind === "draft") return false;
        const start = entry.startLine - 1;
        return linesBefore
          .slice(start, entry.endLine)
          .some((line, index) => line !== linesAfter[start + index]);
      };
      nextAnnotations = filterFileCommentAnnotations(nextAnnotations, (entry) => !isStale(entry));
      if (nextSentCommentIds.size > 0) {
        const survivingIds = new Set(
          nextAnnotations.flatMap(({ metadata }) =>
            metadata.entries.filter((entry) => entry.kind === "comment").map((entry) => entry.id),
          ),
        );
        const pruned = new Set([...nextSentCommentIds].filter((id) => survivingIds.has(id)));
        if (pruned.size !== nextSentCommentIds.size) {
          nextSentCommentIds = pruned;
        }
      }
    }
    if (liveCommentsChanged) {
      setSyncedLiveReviewCommentsByTarget(liveReviewCommentsByTarget);
    }
    if (sendingCommentsChanged) {
      setSyncedSendingReviewCommentsByTarget(sendingReviewCommentsByTarget);
    }
    const reconciled = reconcileThreadFileCommentAnnotations({
      current: nextAnnotations,
      activeTargetKey: activeDraftKey,
      liveCommentsByTarget: liveReviewCommentsByTarget,
      sendingCommentsByTarget: sendingReviewCommentsByTarget,
      sentCommentIds: nextSentCommentIds,
      queuedEditSessions: nextQueuedEditSessionState.activeSessions,
      relativePath,
      contents: contentsChanged ? contents : (editedContents ?? externalFile.contents),
      isQueuedEditTarget: isQueuedEditTargetKey,
    });
    if (reconciled.annotations !== lineAnnotations) {
      setLineAnnotations(reconciled.annotations);
    }
    if (reconciled.sentCommentIds !== sentCommentIds) {
      setSentCommentIds(reconciled.sentCommentIds);
    }
  }
  const { ready: editable, onPostRender: onEditablePostRender } =
    useEditableAfterHighlight(externalFile);
  const editorRef = useRef<FileEditor | null>(null);
  const lastDocumentVersionRef = useRef<{ doc: object; version: number } | null>(null);
  const editorOptions: EditorOptions<"file", FileCommentAnnotationGroup, undefined> = {
    onAttach: (editor) => {
      editorRef.current = editor;
      const doc = editor.getEditState()?.document;
      if (doc) {
        lastDocumentVersionRef.current = { doc, version: doc.version };
      }
      onEditorChange(editor);
    },
    onComplete: () => {
      editorRef.current = null;
      lastDocumentVersionRef.current = null;
      onEditorChange(null);
    },
  };

  const reconcileTrackedCommentsToStore = (
    annotations: ReadonlyArray<FileCommentLineAnnotation>,
    nextText: Parameters<typeof buildFileReviewComment>[0]["contents"],
  ) => {
    const entriesByTarget = new Map<string, Map<string, FileCommentAnnotationEntry>>();
    for (const annotation of annotations) {
      for (const entry of annotation.metadata.entries) {
        if (entry.kind !== "comment" || entry.targetKey === undefined) continue;
        let byId = entriesByTarget.get(entry.targetKey);
        if (!byId) {
          byId = new Map();
          entriesByTarget.set(entry.targetKey, byId);
        }
        byId.set(entry.id, entry);
      }
    }
    if (entriesByTarget.size === 0) return;
    const store = useComposerDraftStore.getState();
    const fileSectionId = `file:${relativePath}`;
    for (const [targetKey, byId] of entriesByTarget) {
      const draft = store.draftsByThreadKey[targetKey];
      if (!draft || draft.reviewComments.length === 0) continue;
      let changed = false;
      const nextComments = draft.reviewComments.map((stored) => {
        const entry = byId.get(stored.id);
        if (!entry || stored.sectionId !== fileSectionId) return stored;
        const updated = buildFileReviewComment({
          id: stored.id,
          filePath: relativePath,
          startLine: entry.startLine,
          endLine: entry.endLine,
          text: stored.text,
          contents: nextText,
        });
        if (
          stored.startIndex === updated.startIndex &&
          stored.endIndex === updated.endIndex &&
          stored.diff === updated.diff
        ) {
          return stored;
        }
        changed = true;
        return updated;
      });
      if (changed) {
        store.setReviewComments(DraftId.make(targetKey), nextComments);
      }
    }
  };

  const editorBaseline = uniformLineEndings(externalFile.contents);
  const handleEditChange = ({
    changes,
    file,
    editor,
    lineAnnotations: nextLineAnnotations,
  }: EditorChangeEvent<"file", FileCommentAnnotationGroup, undefined>) => {
    const editedText = editor.getEditState()?.document;
    const previousDocVersion = lastDocumentVersionRef.current;
    const isUndo =
      editedText !== undefined &&
      previousDocVersion !== null &&
      previousDocVersion.doc === editedText &&
      editedText.version < previousDocVersion.version;
    if (editedText) {
      lastDocumentVersionRef.current = { doc: editedText, version: editedText.version };
    }
    // The editor uses one line ending throughout. Undoing back to the loaded text must
    // restore the original line endings, including mixed ones.
    const atBaseline = file.contents === editorBaseline;
    if (editedContents === null && atBaseline) {
      // A reload is an undoable edit that would autosave the previous file over it.
      editedText?.clearHistory();
      return;
    }
    const nextContents = atBaseline ? externalFile.contents : file.contents;
    if (nextContents === getProjectFileContents(environmentId, cwd, relativePath)) return;
    setEditedContents(nextContents);
    setProjectFileQueryData(environmentId, cwd, relativePath, nextContents, contents);
    changeFileSaveSession(saveTarget, nextContents);
    if (!nextLineAnnotations || !editedText) return;
    // The editor hands back the array it was given until an edit moves an annotation.
    const remapped =
      nextLineAnnotations === lineAnnotations
        ? lineAnnotations
        : remapFileCommentAnnotations(
            nextLineAnnotations,
            lineAnnotations,
            changes,
            editedText,
            createRestoredFileCommentResolver({
              activeTargetKey: activeDraftKey,
              liveCommentsByTarget: liveReviewCommentsByTarget,
              sendingCommentsByTarget: sendingReviewCommentsByTarget,
              sentCommentIds,
              queuedEditSessions: queuedEditSessionState.activeSessions,
              relativePath,
              isQueuedEditTarget: isQueuedEditTargetKey,
            }),
            { isUndo },
          );
    setLineAnnotations(remapped);
    reconcileTrackedCommentsToStore(remapped, editedText);
  };

  const removeAnnotationEntry = (entryId: string, kind: FileCommentAnnotationEntry["kind"]) => {
    setSelectedRange(null);
    if (kind === "comment") {
      removeReviewComment(composerDraftTarget, entryId);
      if (sentCommentIds.has(entryId)) {
        setSentCommentIds((current) => {
          if (!current.has(entryId)) return current;
          const next = new Set(current);
          next.delete(entryId);
          return next;
        });
      }
    }
    setLineAnnotations((current) =>
      filterFileCommentAnnotations(current, (entry) =>
        kind === "draft"
          ? !(entry.kind === "draft" && entry.id === entryId)
          : !(
              entry.kind === "comment" &&
              entry.targetKey === activeDraftKey &&
              entry.id === entryId
            ),
      ),
    );
  };

  const currentContents = () =>
    editorRef.current?.getText() ?? editedContents ?? externalFile.contents;

  const submitAnnotationEntry = (entryId: string, text: string) => {
    setSelectedRange(null);
    const entry = lineAnnotations
      .flatMap((annotation) => annotation.metadata.entries)
      .find((candidate) => candidate.kind === "draft" && candidate.id === entryId);
    if (entry) {
      addReviewComment(
        composerDraftTarget,
        buildFileReviewComment({
          id: entry.id,
          filePath: relativePath,
          startLine: entry.startLine,
          endLine: entry.endLine,
          text,
          contents: currentContents(),
        }),
      );
    }
    const ownerKey =
      resolveComposerDraftKey(useComposerDraftStore.getState(), composerDraftTarget) ??
      activeDraftKey;
    const ownerSession = queuedEditSessionState.activeSessions.get(ownerKey);
    setLineAnnotations((current) => {
      const updated = current.map((annotation) => ({
        ...annotation,
        metadata: {
          entries: annotation.metadata.entries.map((annotationEntry) =>
            annotationEntry.kind === "draft" && annotationEntry.id === entryId
              ? {
                  ...annotationEntry,
                  kind: "comment" as const,
                  targetKey: ownerKey,
                  ...(ownerSession !== undefined ? { queuedEditSession: ownerSession } : {}),
                  text,
                }
              : annotationEntry,
          ),
        },
      }));
      return compactFileCommentAnnotations(updated);
    });
  };

  const quoteAnnotationEntry = (entryId: string, text: string) => {
    if (text.trim().length > 0) {
      submitAnnotationEntry(entryId, text);
      return;
    }
    // Base UI pulls focus back into a dialog whose focused element is removed, after the message
    // box took it. Blur before the first state update, which queues the removal.
    const focused = view.document.activeElement;
    if (focused instanceof HTMLElement && focused.closest(`#${FILE_PREVIEW_DIALOG_ID}`)) {
      focused.blur();
    }
    setSelectedRange(null);
    const entry = lineAnnotations
      .flatMap((annotation) => annotation.metadata.entries)
      .find((candidate) => candidate.kind === "draft" && candidate.id === entryId);
    if (entry) {
      addReviewComment(
        composerDraftTarget,
        buildFileReviewComment({
          id: entry.id,
          filePath: relativePath,
          startLine: entry.startLine,
          endLine: entry.endLine,
          text: "",
          contents: currentContents(),
        }),
      );
    }
    setLineAnnotations((current) =>
      filterFileCommentAnnotations(
        current,
        (annotationEntry) => !(annotationEntry.kind === "draft" && annotationEntry.id === entryId),
      ),
    );
    if (entry) {
      dismissChatOverlaysIn(view);
    }
  };

  const beginComment = (range: SelectedLineRange) => {
    editorRef.current?.setSelections([]);
    editorRef.current?.blur();
    clearFileEditorNativeSelection(surfaceRef.current);
    const { startLine, endLine } = normalizeFileCommentRange(range);
    const draftEntry: FileCommentAnnotationEntry = {
      id: nextFileCommentId(),
      kind: "draft",
      startLine,
      endLine,
      text: "",
    };
    setLineAnnotations((current) => {
      const withoutDraft = current.flatMap((annotation) => {
        const entries = annotation.metadata.entries.filter((entry) => entry.kind !== "draft");
        return entries.length > 0 ? [{ ...annotation, metadata: { entries } }] : [];
      });
      const existingIndex = withoutDraft.findIndex(
        (annotation) => annotation.lineNumber === endLine,
      );
      if (existingIndex < 0) {
        return [
          ...withoutDraft,
          {
            lineNumber: endLine,
            metadata: { entries: [draftEntry] },
          },
        ];
      }
      return withoutDraft.map((annotation, index) =>
        index === existingIndex
          ? {
              ...annotation,
              metadata: { entries: [...annotation.metadata.entries, draftEntry] },
            }
          : annotation,
      );
    });
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- installs selection dismissal listeners on the editor surface DOM node
  useEffect(() => {
    const root = surfaceRef.current;
    if (!root) return;
    return installFileEditorDismissal({
      root,
      editor: { setSelections: (selections) => editorRef.current?.setSelections(selections) },
      isBlocked: () => hasOpenCommentForm,
      isIgnoredTarget: (event) =>
        toolbarElementRef.current !== null &&
        event.composedPath().includes(toolbarElementRef.current),
      onDismiss: () => {
        setSelectedRange(null);
        if (
          toolbarElementRef.current !== null ||
          hasNonCollapsedEditorSelection(editorRef.current?.getViewState().selections)
        ) {
          setSelectionDismissRevision((value) => value + 1);
        }
      },
    });
  }, [hasOpenCommentForm, setSelectedRange]);
  const resolveEditorSelection = (): ResolvedFileSelection | null => {
    const editor = editorRef.current;
    if (!editor || !scrollContainer) return null;
    const selections = editor.getViewState().selections;
    if (!hasNonCollapsedEditorSelection(selections)) return null;
    const text = currentContents();
    const lineCount = countLineBreaks(text) + 1;
    const range = resolveEditorSelectedLineRange(selections, lineCount);
    if (!range) return null;
    const shadowRoot = scrollContainer.querySelector("diffs-container")?.shadowRoot;
    if (!shadowRoot) return null;
    const bounds = scrollContainer.getBoundingClientRect();
    const overlayRects = Array.from(
      shadowRoot.querySelectorAll<HTMLElement>("[data-selection-range]"),
    ).map((element) => element.getBoundingClientRect());
    const placement =
      resolveVisibleSelectionPlacement(bounds, overlayRects) ??
      resolveMountedLineSelectionPlacement(shadowRoot, bounds, range);
    return placement ? { range, placement } : null;
  };
  const quoteSelectedRange = ({ startLine, endLine }: FileLineSelectionRange) => {
    addReviewComment(
      composerDraftTarget,
      buildFileReviewComment({
        id: nextFileCommentId(),
        filePath: relativePath,
        startLine,
        endLine,
        text: "",
        contents: currentContents(),
      }),
    );
    editorRef.current?.setSelections([]);
    surfaceRef.current?.ownerDocument.defaultView?.getSelection()?.removeAllRanges();
  };
  const commentSelectedRange = ({ startLine, endLine }: FileLineSelectionRange) => {
    const range: SelectedLineRange = { start: startLine, end: endLine };
    setSelectedRange(range);
    beginComment(range);
  };
  const handleLineSelectionEnd = (range: SelectedLineRange | null) => {
    setSelectedRange(range);
    if (range) {
      beginComment(range);
    }
  };

  const noteLongLines = useLongLineNotes();
  const handlePostRender: FilePostRender = (fileContainer, instance, phase) => {
    noteLongLines(fileContainer);
    onPostRender(fileContainer, instance, phase);
    onEditablePostRender(instance.file, phase);
    if (phase !== "unmount") {
      reconcileTrackedCommentsToStore(lineAnnotations, editedContents ?? externalFile.contents);
    }

    if (selectionFrameRef.current !== null) {
      cancelAnimationFrame(selectionFrameRef.current);
      selectionFrameRef.current = null;
    }
    if (phase === "unmount") return;

    selectionFrameRef.current = requestAnimationFrame(() => {
      selectionFrameRef.current = null;
      if (!fileContainer.isConnected) return;
      instance.setSelectedLines(selectedRange, { notify: false });
    });
  };

  return (
    <EditProvider createEditor={createFileEditor}>
      <div ref={setSurfaceElement} className="flex min-h-0 flex-1">
        <Virtualizer
          className="file-preview-virtualizer min-h-0 flex-1 overflow-auto"
          config={{
            overscrollSize: 600,
            intersectionObserverMargin: 1200,
          }}
        >
          <File<FileCommentAnnotationGroup>
            file={externalFile}
            edit={editable}
            editorOptions={editorOptions}
            onEditChange={handleEditChange}
            options={{
              disableFileHeader: true,
              enableGutterUtility: !hasOpenCommentForm,
              enableLineSelection: !hasOpenCommentForm,
              onGutterUtilityClick: setSelectedRange,
              onLineSelectionChange: setSelectedRange,
              onLineSelectionEnd: handleLineSelectionEnd,
              overflow: wordWrap ? "wrap" : "scroll",
              theme: diffThemeName,
              preferredHighlighter: PREFERRED_HIGHLIGHTER,
              themeType: resolvedTheme,
              unsafeCSS: FILE_LINK_REVEAL_UNSAFE_CSS,
              onPostRender: handlePostRender,
            }}
            selectedLines={selectedRange}
            lineAnnotations={lineAnnotations}
            renderAnnotation={(annotation) => {
              // Sent and inactive-target comments stay annotated so they remap on edit.
              const entries = promptFileCommentEntries(
                annotation.metadata.entries,
                promptCommentIds,
                activeDraftKey,
              );
              if (entries.length === 0) return null;
              return (
                <div className="py-1">
                  {entries.map((entry) => (
                    <DiffCommentAnnotation
                      key={entry.id}
                      environmentId={environmentId}
                      projectId={projectId}
                      ownerKey={JSON.stringify([
                        environmentId,
                        composerDraftTarget,
                        relativePath,
                        entry.id,
                      ])}
                      kind={entry.kind}
                      rangeLabel={formatFileCommentRange(entry.startLine, entry.endLine, messages)}
                      text={entry.text}
                      onCancel={() => removeAnnotationEntry(entry.id, "draft")}
                      onComment={(text) => submitAnnotationEntry(entry.id, text)}
                      onDelete={() => removeAnnotationEntry(entry.id, "comment")}
                      {...(entry.kind === "draft"
                        ? {
                            secondaryAction: {
                              label: gt({
                                context: "verb, quotes selected code into the prompt",
                              })`Quote`,
                              icon: <QuoteIcon className="size-3" aria-hidden="true" />,
                              allowEmpty: true,
                              onAction: (text: string) => quoteAnnotationEntry(entry.id, text),
                            },
                          }
                        : {})}
                    />
                  ))}
                </div>
              );
            }}
            className="min-h-full"
          />
        </Virtualizer>
        <FileSelectionToolbar
          container={scrollContainer}
          disabled={hasOpenCommentForm}
          resetKey={`${externalFile.cacheKey}:${selectionDismissRevision}`}
          watchKeyboard
          toolbarElementRef={toolbarElementRef}
          resolveSelection={resolveEditorSelection}
          onQuote={quoteSelectedRange}
          onComment={commentSelectedRange}
        />
      </div>
    </EditProvider>
  );
}

function RenderedMarkdownSurface({
  environmentId,
  cwd,
  relativePath,
  contents,
  threadRef,
  workspaceMutationId,
  readOnly,
  onPendingChange,
}: Omit<
  EditableFileSurfaceProps,
  | "resolvedTheme"
  | "composerDraftTarget"
  | "revealLine"
  | "revealRequestId"
  | "wordWrap"
  | "onPostRender"
  | "onEditorChange"
> & {
  threadRef: ScopedThreadRef;
  readOnly: boolean;
  workspaceMutationId: string | null;
}) {
  const saveTarget = { environmentId, cwd, relativePath };
  useFileSaveSession(saveTarget, onPendingChange);
  const math = useClientSettings((settings) => settings.mathRenderingEnabled);
  const onTaskListChange = readOnly
    ? undefined
    : ({ markerOffset, checked }: { readonly markerOffset: number; readonly checked: boolean }) => {
        const currentContents =
          getOptimisticProjectFileQueryData(environmentId, cwd, relativePath)?.contents ?? contents;
        const nextContents = setMarkdownTaskChecked(currentContents, markerOffset, checked);
        if (nextContents === currentContents) return;
        setProjectFileQueryData(environmentId, cwd, relativePath, nextContents, currentContents);
        changeFileSaveSession(saveTarget, nextContents);
      };

  return (
    <ChunkedMarkdown
      text={contents}
      pieces={markdownPieces(contents, math)}
      cwd={cwd}
      relativePath={relativePath}
      threadRef={threadRef}
      workspaceMutationId={workspaceMutationId}
      onTaskListChange={onTaskListChange}
    />
  );
}

function renderedToggleLabel(
  mode: "markdown" | "mermaid" | "html" | "table",
  rendered: boolean,
  resolve: MessageResolver,
): string {
  if (mode === "mermaid")
    return rendered ? resolve(msg("Show Mermaid source")) : resolve(msg("Show rendered diagram"));
  if (mode === "markdown")
    return rendered ? resolve(msg("Show markdown source")) : resolve(msg("Show rendered markdown"));
  if (mode === "table") return rendered ? resolve(msg("Show source")) : resolve(msg("Show table"));
  return rendered ? resolve(msg("Show HTML source")) : resolve(msg("Show rendered page"));
}

function initialExplorerOpen(): boolean {
  try {
    return getLocalStorageItem(FILE_EXPLORER_STORAGE_KEY, Schema.Boolean) ?? true;
  } catch (error) {
    console.error(error);
    return true;
  }
}

export default function FilePreviewPanel(props: FilePreviewPanelProps) {
  const relativePath =
    props.attachment === undefined
      ? resolveFilePreviewPath(props.relativePath, props.cwd)
      : props.relativePath;
  const positionKey =
    props.attachment === undefined && relativePath !== null
      ? previewPositionKey(props.environmentId, props.threadRef.threadId, props.cwd, relativePath)
      : null;
  return (
    <PreviewPositionKey value={positionKey}>
      <FilePreviewPanelContent {...props} />
    </PreviewPositionKey>
  );
}

function FilePreviewPanelContent({
  environmentId,
  cwd,
  projectName,
  projectId,
  relativePath: requestedPath,
  attachment,
  keptDocumentPaths,
  onAttachFile,
  threadRef,
  dialog = false,
  savePosition,
  composerDraftTarget,
  keybindings,
  availableEditors,
  openInShortcutEnabled,
  revealLine,
  revealRequestId,
  onSettleReveal,
  onOpenFile,
  onNavigateFolder,
  folderTrail,
  onPendingChange,
  selectedFilePending,
  workspaceMutationId,
}: FilePreviewPanelProps) {
  const handlePendingChange = useStableCallback((path: string, pending: boolean) => {
    if (pending) useRightPanelStore.getState().keepFile(threadRef, path);
    onPendingChange(path, pending);
  });
  const relativePath =
    attachment === undefined ? resolveFilePreviewPath(requestedPath, cwd) : requestedPath;
  const draft = typeof composerDraftTarget === "string";
  const addReviewComment = useComposerDraftStore((store) => store.addReviewComment);
  const quoteReadOnlySelection = (filePath: string, selection: ReadOnlySourceQuoteSelection) => {
    addReviewComment(
      composerDraftTarget,
      buildFileReviewComment({
        id: nextFileCommentId(),
        filePath,
        startLine: selection.startLine,
        endLine: selection.endLine,
        text: "",
        contents: selection.contents,
      }),
    );
  };
  const gt = useGT();
  const sizeFormat = new Intl.NumberFormat(useFormattingLocale());
  const m = useMessages();
  const { resolvedTheme } = useTheme();
  const defaultWordWrap = useClientSettings((settings) => settings.wordWrap);
  const [wordWrapOverride, setWordWrapOverride] = useState<boolean | null>(null);
  const wordWrap = wordWrapOverride ?? defaultWordWrap;
  const canOperatePreview = useEnvironmentScope(environmentId, AuthPreviewOperateScope);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const hostEnvironmentId = useAtomValue(hostEnvironmentIdAtom);
  const remoteOpenState = useRemoteOpenState(environmentId);
  const canRevealInFileManager = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.shellRevealInFileManager === true,
  );
  const environmentHttpBaseUrl = useEnvironmentHttpBaseUrl(environmentId);
  const previewAvailable = usePreviewAvailable(environmentId);
  const createAssetUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  const openPreview = useAtomCommand(previewEnvironment.open, {
    reportFailure: false,
  });
  const isVideo = relativePath !== null && isWorkspaceVideoPreviewPath(relativePath);
  const isAudioPath =
    relativePath !== null && !isVideo && isWorkspaceAudioPreviewPath(relativePath);
  const isAudio = isAudioPath && browserCanPlayAudio({ name: relativePath });
  const isImage = relativePath !== null && !isVideo && isWorkspaceImagePreviewPath(relativePath);
  const isMedia = isImage || isVideo || isAudio;
  const isPdf = relativePath !== null && isPdfPreviewFile(relativePath);
  const isDocument =
    relativePath !== null &&
    ((isAudioPath && !isAudio) ||
      binaryPreviewKind({ name: relativePath }) !== null ||
      officePreviewKind({ name: relativePath }) !== null ||
      isWorkspaceFontPreviewPath(relativePath));
  const isHtml = relativePath !== null && !isPdf && isBrowserPreviewFile(relativePath);
  const isHostFile =
    attachment !== undefined || (relativePath !== null && isHostPath(relativePath));
  const fileAccess = useFilesystemReadAccess(environmentId, m);
  const { canReadFiles } = fileAccess;
  const canWriteFiles = useEnvironmentScope(environmentId, AuthFilesystemWriteScope);
  const file = useProjectFileQuery(
    environmentId,
    cwd,
    relativePath,
    attachment === undefined && relativePath !== null,
    m,
  );
  const [fileRefreshRevision, setFileRefreshRevision] = useState(0);
  const attemptedPath = file.readError?.resolvedPath ?? file.readError?.operationPath;
  // Folder links fail file reads; retain mutation refresh to detect conversion to files. Host folders own
  // roots; folderTrail keeps descendants.
  const breadcrumbPath =
    attachment !== undefined ? null : (relativePath ?? (folderTrail === undefined ? null : ""));
  // Reset crumbs when a host trail reaches the workspace root and no longer passes through the current path.
  const breadcrumbTrail =
    breadcrumbPath === null ? null : retainedBreadcrumbTrail(folderTrail, breadcrumbPath);
  // A trail implies a folder before reads settle, preventing file-preview flashes while navigating up.
  const isFolder =
    attachment === undefined &&
    (file.isNotFile || (folderTrail !== undefined && file.data === null && file.error === null));
  const hostFolderPath = isFolder && isHostFile ? relativePath : null;
  // A chat-linked folder reads as a file until its read settles, and a trail only implies a folder.
  const fileManagerAction = fileManagerActionForPath({
    isFolder: relativePath === null || file.isNotFile,
    isSettled: file.data !== null || file.error !== null,
    canReveal: canRevealInFileManager,
  });
  // Everything preview-related keys off previewPath; a folder has no preview.
  const previewPath = isFolder ? null : relativePath;
  const [explorerOpen, setExplorerOpen] = useState(() => !dialog && initialExplorerOpen());
  const [selectedFiles, setSelectedFiles] = useState<readonly string[]>([]);
  const [savingFiles, setSavingFiles] = useState<readonly string[] | null>(null);
  const [documentActionsSlot, setDocumentActionsSlot] = useState<HTMLElement | null>(null);
  const showExplorer = shouldShowFileExplorer({
    relativePath: previewPath,
    explorerOpen,
    attachmentOpen: attachment !== undefined,
  });
  const [renderMarkdownPreferred, setRenderMarkdownPreferred] = useLocalStorage(
    dialog ? RENDER_MARKDOWN_IN_DIALOG_STORAGE_KEY : RENDER_MARKDOWN_STORAGE_KEY,
    dialog,
    Schema.Boolean,
  );
  const [renderBrowserFilePreferred, setRenderBrowserFilePreferred] = useLocalStorage(
    RENDER_BROWSER_FILE_STORAGE_KEY,
    true,
    Schema.Boolean,
  );
  const [renderTablePreferred, setRenderTablePreferred] = useLocalStorage(
    RENDER_TABLE_STORAGE_KEY,
    true,
    Schema.Boolean,
  );
  // Reveal ids restart at one per file; pair with the path so dismissal cannot swallow another file's reveal.
  const [handledReveal, setHandledReveal] = useState<{ path: string; requestId: number } | null>(
    null,
  );
  const breadcrumbRef = useRef<HTMLDivElement>(null);
  const isMarkdown = previewPath ? isMarkdownPreviewFile(previewPath) : false;
  const isMermaid = previewPath !== null && /\.(mmd|mermaid)$/i.test(previewPath);
  const [renderMermaidPreferred, setRenderMermaidPreferred] = useLocalStorage(
    "t3code.renderMermaid",
    true,
    Schema.Boolean,
  );
  const tableDelimiter =
    previewPath && attachment === undefined ? filePreviewDelimiter({ name: previewPath }) : null;
  const revealHandled =
    revealLine === null ||
    (handledReveal?.path === relativePath && handledReveal.requestId === revealRequestId);
  const markdownRenderable = isMarkdown && (file.data?.byteLength ?? 0) <= FULL_TEXT_MAX_BYTES;
  const renderMarkdown = markdownRenderable && renderMarkdownPreferred && revealHandled;
  const renderMermaid = isMermaid && renderMermaidPreferred && revealHandled;
  const renderBrowserFile = isPdf || (isHtml && renderBrowserFilePreferred && revealHandled);
  const renderTable = tableDelimiter !== null && renderTablePreferred && revealHandled;
  const renderedMode = isMermaid
    ? ("mermaid" as const)
    : isMarkdown
      ? ("markdown" as const)
      : tableDelimiter
        ? ("table" as const)
        : isHtml
          ? ("html" as const)
          : null;
  // Document and binary file previews render their own actions, including the rendered toggle.
  const rendersDocumentPreview =
    !isMedia && !renderBrowserFile && (isDocument || file.readError?.failure === "binary_file");
  const canToggleRendered =
    previewPath !== null &&
    attachment === undefined &&
    renderedMode !== null &&
    // HTML keeps it: it swaps in the browser preview, which the document preview cannot.
    (isHtml || !rendersDocumentPreview) &&
    (!isMarkdown || markdownRenderable);
  const showsRawText =
    previewPath !== null &&
    !isMedia &&
    file.data !== null &&
    !(isMarkdown && renderMarkdown) &&
    !renderMermaid &&
    !(tableDelimiter && renderTable) &&
    !renderBrowserFile &&
    !isDocument;
  const mayOpenEditor =
    previewPath !== null &&
    !isHostFile &&
    canWriteFiles &&
    file.error === null &&
    !file.data?.truncated &&
    !file.data?.readOnly &&
    !isMedia &&
    !isDocument &&
    !renderBrowserFile &&
    !renderMermaid &&
    !(isMarkdown && renderMarkdown) &&
    !(tableDelimiter && renderTable);
  const copyableContents =
    previewPath !== null &&
    !isMedia &&
    !isDocument &&
    !isPdf &&
    file.data &&
    !file.data.truncated &&
    file.data.contents.length > 0
      ? file.data.contents
      : null;
  const showsLargeText =
    previewPath !== null &&
    attachment === undefined &&
    !isMedia &&
    !renderBrowserFile &&
    !isDocument &&
    !renderMermaid &&
    file.data?.truncated === true;
  const copyLargeText = useRef<(() => Promise<string>) | null>(null);
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const { copyToClipboard, isCopied: hasCopied } = useCopyToClipboard<string>({
    target: namedClipboardTarget(previewPath ?? ""),
    onCopy: setCopiedPath,
    onError: (error) =>
      toastManager.add({
        type: "error",
        title: gt`Could not copy file`,
        description: thrownErrorMessage(error, m) ?? error.message,
      }),
  });
  const isCopied = hasCopied && copiedPath === previewPath;
  const contentFocusRef = useRef<HTMLDivElement>(null);
  const fileEditorRef = useRef<FileEditor | null>(null);
  const focusEditorFromContent = () => {
    const editor = fileEditorRef.current;
    const content = contentFocusRef.current;
    if (!editor || content === null || content.ownerDocument.activeElement !== content) return;
    // Without a caret the editor focuses with no selection, so no caret shows and typing
    // lands on whatever the browser selection held.
    const hasCaret = Boolean(editor.getViewState().selections?.length);
    editor.focus(
      hasCaret
        ? { preventScroll: true }
        : { preventScroll: true, lineNumber: revealLine ?? "first-visible" },
    );
  };
  const handleEditorChange = (editor: FileEditor | null) => {
    fileEditorRef.current = editor;
    focusEditorFromContent();
  };
  const handleEditorChangeStable = useStableCallback(handleEditorChange);
  const focusEditorOnTreeRowClickOrEnter = (event: {
    nativeEvent: Event;
    altKey: boolean;
    ctrlKey: boolean;
    metaKey: boolean;
    shiftKey: boolean;
  }) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const row = event.nativeEvent
      .composedPath()
      .find(
        (node): node is Element =>
          node instanceof Element && node.matches('[role="treeitem"][data-item-path]'),
      );
    const path = row?.getAttribute("data-item-path");
    if (!path || path.endsWith("/")) return;
    requestWorkspaceFocus(
      { area: "panel", selector: "[data-file-content-focus]" },
      row?.ownerDocument,
    );
  };
  const rendered = isMermaid
    ? renderMermaid
    : isMarkdown
      ? renderMarkdown
      : tableDelimiter
        ? renderTable
        : renderBrowserFile;
  const setRenderedPreferred = isMermaid
    ? setRenderMermaidPreferred
    : isMarkdown
      ? setRenderMarkdownPreferred
      : tableDelimiter
        ? setRenderTablePreferred
        : setRenderBrowserFilePreferred;
  const canOpenInBrowser =
    canOperatePreview &&
    previewPath !== null &&
    attachment === undefined &&
    !isVideo &&
    previewAvailable &&
    isBrowserPreviewFile(previewPath);
  // Navigating up preserves the file tab; retain the trail's path spelling to find its folder tab.
  const navigateToFolder = (crumbPath: string) => {
    const path =
      breadcrumbTrail !== null && breadcrumbPathOf(breadcrumbTrail) === crumbPath
        ? breadcrumbTrail
        : crumbPath;
    onNavigateFolder(path, retainedBreadcrumbTrail(breadcrumbTrail ?? undefined, path), !isFolder);
  };
  const absolutePath =
    breadcrumbPath === ""
      ? cwd
      : relativePath && attachment === undefined
        ? resolvePathLinkTarget(relativePath, cwd)
        : null;
  const downloadFile = useFileDownload(environmentId);
  // PDFs, large text, and binary or document files render their own Save button.
  const rendersOwnSave = isPdf || showsLargeText || rendersDocumentPreview;
  const count = selectedFiles.length;
  const savesSelection = downloadFile !== null && count > (previewPath === null ? 0 : 1);
  const handleSave = savesSelection
    ? () => downloadFile(cwd, selectedFiles)
    : downloadFile && previewPath !== null && absolutePath !== null && !rendersOwnSave
      ? () => downloadFile(cwd, absolutePath)
      : null;
  const positionKey = useContext(PreviewPositionKey);
  const fileLineReveal = useFileLineReveal(
    relativePath,
    positionKey,
    revealLine,
    revealRequestId,
    savePosition,
  );
  // Mounting the file read under the workspace mutation id refetches it after each mutation.
  useAtomMount(
    canReadFiles &&
      attachment === undefined &&
      relativePath !== null &&
      // Skip mutation reads for media and documents; folders still detect conversion to files.
      (isFolder || (!isMedia && !isPdf && !isDocument)) &&
      !selectedFilePending
      ? revisionedQuery(
          getProjectFileQueryAtom(environmentId, cwd, relativePath),
          workspaceMutationId,
        )
      : NO_FILE_REVISION_ATOM,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the breadcrumb DOM so the deepest and current crumbs are in view after commit and when it narrows
  useEffect(() => {
    const breadcrumbs = breadcrumbRef.current;
    if (!breadcrumbs) return;
    const current = () =>
      breadcrumbs.querySelector<HTMLElement>("[data-current-file-crumb='true']");
    const crumbs = breadcrumbs.querySelectorAll<HTMLElement>("[data-file-crumb]");
    // Show the deepest crumb when it fits, but never at the cost of the current one.
    crumbs[crumbs.length - 1]?.scrollIntoView({ block: "nearest", inline: "end" });
    current()?.scrollIntoView({ block: "nearest", inline: "nearest" });
    // Toolbar actions that appear once the file loads narrow the breadcrumbs; only a shrink
    // that clips a current crumb the user could see scrolls, so widening keeps their place.
    let width = breadcrumbs.getBoundingClientRect().width;
    return observeResize(breadcrumbs, () => {
      const bounds = breadcrumbs.getBoundingClientRect();
      const element = current();
      const crumb = element?.getBoundingClientRect();
      if (
        crumb &&
        bounds.width < width &&
        crumb.left >= bounds.left - 1 &&
        crumb.right <= bounds.left + width + 1 &&
        crumb.right > bounds.right + 1
      ) {
        element?.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
      width = bounds.width;
    });
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- A new path or trail re-renders the crumbs, and read access mounts them, so the current one scrolls back into view.
  }, [breadcrumbPath, breadcrumbTrail, canReadFiles]);

  const toggleExplorer = () => {
    setExplorerOpen((current) => {
      const next = !current;
      if (dialog) return next;
      try {
        setLocalStorageItem(FILE_EXPLORER_STORAGE_KEY, next, Schema.Boolean);
      } catch (error) {
        console.error(error);
      }
      return next;
    });
  };

  const handleOpenInBrowser = () => {
    if (!canReadFiles || !canOperatePreview || !absolutePath || !environmentHttpBaseUrl) return;
    void (async () => {
      const result = await openFileInPreview({
        threadRef,
        filePath: absolutePath,
        workspaceRoot: cwd,
        httpBaseUrl: environmentHttpBaseUrl,
        createAssetUrl,
        openPreview,
      });
      if (result._tag === "Success" || isAtomCommandInterrupted(result)) {
        return;
      }
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Unable to open file in browser`,
          description: thrownErrorMessage(error, m) ?? gt`An error occurred.`,
        }),
      );
    })();
  };

  if (attachment === undefined && !canReadFiles) {
    if (fileAccess.isPending) {
      return (
        <div className="flex min-h-0 flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
          <Spinner className="size-4" />
          <T>Checking file access...</T>
        </div>
      );
    }
    return (
      <div className="p-4 text-sm text-muted-foreground">
        {fileAccess.error ?? gt`This connection cannot read host files.`}
      </div>
    );
  }

  const showsHeader = breadcrumbPath !== null && breadcrumbTrail !== null;
  const keptDocuments = attachment === undefined ? (keptDocumentPaths ?? []) : [];
  const showsKeptDocument = previewPath !== null && keptDocuments.includes(previewPath);
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background">
      {showsHeader ? (
        <div className={FILE_SURFACE_SUBHEADER_CLASS} data-surface-subheader>
          <ScrollArea
            radius="none"
            ref={breadcrumbRef}
            hideScrollbars
            scrollFade
            className="min-w-0 flex-1"
            data-file-breadcrumbs
          >
            <div className="flex h-full w-max min-w-full items-center text-xs">
              <FileBreadcrumbs
                cwd={cwd}
                environmentId={environmentId}
                onNavigateFolder={navigateToFolder}
                onOpenFile={onOpenFile}
                projectName={projectName}
                relativePath={breadcrumbPath}
                trail={breadcrumbTrail}
                workspaceMutationId={workspaceMutationId}
              />
            </div>
          </ScrollArea>
          {absolutePath &&
          (environmentId === primaryEnvironmentId ||
            environmentId === hostEnvironmentId ||
            remoteOpenState.mode !== "local-exec") ? (
            <OpenInPicker
              environmentId={environmentId}
              openFavoriteEditorShortcutLabel={shortcutLabelForCommand(
                keybindings,
                "editor.openFavorite",
              )}
              availableEditors={availableEditors}
              enableShortcut={openInShortcutEnabled}
              openInCwd={absolutePath}
              openInCwdIsFile={file.isFile}
              compact
              fileManagerAction={fileManagerAction}
            />
          ) : null}
          {showsRawText ? (
            <FileSurfaceAction
              label={wordWrap ? gt`Disable word wrap` : gt`Enable word wrap`}
              pressed={wordWrap}
              onPress={() => setWordWrapOverride(!wordWrap)}
            >
              <WrapTextIcon className="size-3.5" />
            </FileSurfaceAction>
          ) : null}
          {canToggleRendered && renderedMode ? (
            <FileSurfaceAction
              label={renderedToggleLabel(renderedMode, rendered, m)}
              pressed={rendered}
              onPress={() => {
                const pressed = !rendered;
                setRenderedPreferred(pressed);
                setHandledReveal(
                  pressed && relativePath !== null
                    ? { path: relativePath, requestId: revealRequestId }
                    : null,
                );
                // The local flag resets on remount; settle the stored reveal so the choice sticks.
                if (pressed && requestedPath !== null && attachment === undefined) {
                  if (onSettleReveal) {
                    onSettleReveal(requestedPath, revealRequestId);
                  } else if (!dialog) {
                    useRightPanelStore
                      .getState()
                      .settleFileReveal(threadRef, requestedPath, revealRequestId);
                  }
                }
              }}
            >
              {rendered ? (
                <Code2Icon className="size-3.5" />
              ) : renderedMode === "table" ? (
                <Table2Icon className="size-3.5" />
              ) : (
                <EyeIcon className="size-3.5" />
              )}
            </FileSurfaceAction>
          ) : null}
          {copyableContents !== null && previewPath !== null ? (
            <FileSurfaceAction
              label={isCopied ? gt`Copied` : gt`Copy contents`}
              onPress={() => copyToClipboard(copyableContents, previewPath)}
            >
              {isCopied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
            </FileSurfaceAction>
          ) : null}
          {showsLargeText && absolutePath && relativePath ? (
            <LargeFileActions
              environmentId={environmentId}
              threadRef={threadRef}
              absolutePath={absolutePath}
              draftCwd={draft ? cwd : null}
              name={relativePath}
              copyContents={copyLargeText}
              hideSave={savesSelection}
            />
          ) : null}
          {canOpenInBrowser ? (
            <FileSurfaceAction
              label={gt`Open file in preview browser`}
              onPress={handleOpenInBrowser}
            >
              <Globe2 className="size-3.5" />
            </FileSurfaceAction>
          ) : null}
          {handleSave ? (
            <FileSurfaceAction
              label={
                savesSelection
                  ? gt`${plural({ count }, { one: part`Save ${{ count }} file`, other: part`Save ${{ count }} files` })}`
                  : gt`Save file`
              }
              disabled={savesSelection && savingFiles === selectedFiles}
              focusableWhenDisabled
              onPress={() => {
                setSavingFiles(selectedFiles);
                void handleSave().finally(() =>
                  setSavingFiles((files) => (files === selectedFiles ? null : files)),
                );
              }}
            >
              <DownloadIcon className="size-3.5" />
            </FileSurfaceAction>
          ) : null}
          {/* Document previews render their actions here instead of a second header row. */}
          <div ref={setDocumentActionsSlot} className="contents" />
          {!isHostFile && previewPath !== null ? (
            <FileSurfaceAction
              label={explorerOpen ? gt`Hide file explorer` : gt`Show file explorer`}
              pressed={explorerOpen}
              onPress={toggleExplorer}
            >
              <FolderTree className="size-3.5" />
            </FileSurfaceAction>
          ) : null}
        </div>
      ) : null}
      {relativePath && !attachment && !isHostFile && !canWriteFiles && !fileAccess.isPending ? (
        <div className="shrink-0 border-b px-3 py-1.5 text-2xs text-muted-foreground">
          <T>Read-only connection. Unsaved edits are kept until write access returns.</T>
        </div>
      ) : null}
      {relativePath && file.changedOnDisk ? (
        <div
          role="status"
          className="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-1.5 text-xs"
        >
          <span className="min-w-48 flex-1 text-muted-foreground">
            <T>The file changed on disk while you were editing. Saving replaces that change.</T>
          </span>
          <Button
            size="xs"
            variant="outline"
            disabled={!canWriteFiles || file.isOverwriting}
            onClick={() =>
              saveOverChangedFile({ environmentId, cwd, relativePath }, handlePendingChange)
            }
          >
            <T>Save</T>
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={file.isOverwriting}
            onClick={() => {
              dropFileDraft({ environmentId, cwd, relativePath });
              handlePendingChange(relativePath, false);
              file.refresh();
            }}
          >
            <T>Load the file and drop my changes</T>
          </Button>
        </div>
      ) : null}
      {previewPath &&
      attachment === undefined &&
      !isMedia &&
      !renderBrowserFile &&
      file.data?.truncated &&
      renderMermaid ? (
        <div className="shrink-0 border-b border-warning/20 bg-warning-surface px-3 py-1.5 text-2xs text-warning-foreground">
          {gt`${plural(
            { count: file.data.byteLength },
            {
              one: part`Preview limited to the first 1 MB of a ${{ formatted: sizeFormat.format(file.data.byteLength) }} byte file.`,
              other: part`Preview limited to the first 1 MB of a ${{ formatted: sizeFormat.format(file.data.byteLength) }} byte file.`,
            },
          )}`}
        </div>
      ) : null}
      <div
        className={cn(
          "flex min-h-0 flex-1 overflow-hidden",
          keptDocuments.length > 0 && "relative",
        )}
      >
        <div
          className={cn(
            "min-w-0 flex-1 flex-col overflow-hidden",
            previewPath
              ? "flex"
              : keptDocuments.length > 0
                ? // Kept documents need a laid-out box while the explorer has the panel.
                  "pointer-events-none invisible absolute inset-0 flex"
                : "hidden",
            keptDocuments.length > 0 && previewPath && "relative",
          )}
        >
          {keptDocuments.map((path) => {
            const shown = path === previewPath;
            return (
              <KeptWorkspaceDocument
                key={path}
                shown={shown}
                workspaceMutationId={workspaceMutationId}
                refreshRevision={fileRefreshRevision}
              >
                {(revision) => (
                  <WorkspaceDocumentPreview
                    key={`${environmentId}:${threadRef.threadId}:${resolvePathLinkTarget(path, cwd)}`}
                    environmentId={environmentId}
                    threadRef={threadRef}
                    draft={draft}
                    document
                    sourceOnly={false}
                    absolutePath={resolvePathLinkTarget(path, cwd)}
                    workspaceRoot={cwd}
                    name={path.split(/[\\/]/).at(-1) || path}
                    workspaceMutationId={revision.workspaceMutationId}
                    refreshRevision={revision.refreshRevision}
                    // Only the shown document draws its actions in the panel's header.
                    actionsTarget={showsHeader ? (shown ? documentActionsSlot : null) : undefined}
                    hideSave={savesSelection}
                  />
                )}
              </KeptWorkspaceDocument>
            );
          })}
          {mayOpenEditor ? (
            // Panel focus lands here and passes to the editor once it attaches. sr-only keeps the
            // 1px box workspace focus needs, and clips it so clicks in the file never reach it.
            // The hand-off waits a microtask: workspace focus checks that focus stayed here.
            <div
              ref={contentFocusRef}
              tabIndex={-1}
              data-workspace-focus-default
              data-file-content-focus
              aria-label={gt`File contents`}
              className="sr-only"
              onFocus={() => queueMicrotask(focusEditorFromContent)}
            />
          ) : null}
          {isFolder || showsKeptDocument ? null : relativePath && attachment ? (
            <AttachmentFilePreview
              key={`${environmentId}:${attachment.id}`}
              name={attachment.name}
              mimeType={attachment.mimeType}
              sizeBytes={attachment.sizeBytes}
              asset={{ environmentId, attachmentId: attachment.id }}
              htmlRender={attachment.htmlRender === true}
              onAttachFile={onAttachFile}
              threadRef={threadRef}
            />
          ) : relativePath && isVideo && absolutePath ? (
            <WorkspaceVideoPreview
              key={`${environmentId}:${threadRef.threadId}:${absolutePath}`}
              environmentId={environmentId}
              threadRef={threadRef}
              draft={draft}
              absolutePath={absolutePath}
              workspaceRoot={cwd}
              name={relativePath}
              workspaceMutationId={workspaceMutationId}
              refreshRevision={fileRefreshRevision}
            />
          ) : relativePath && isAudio && absolutePath ? (
            <WorkspaceAudioPreview
              key={`${environmentId}:${threadRef.threadId}:${absolutePath}`}
              environmentId={environmentId}
              threadRef={threadRef}
              draft={draft}
              absolutePath={absolutePath}
              workspaceRoot={cwd}
              name={relativePath}
              workspaceMutationId={workspaceMutationId}
              refreshRevision={fileRefreshRevision}
            />
          ) : relativePath && isImage && absolutePath ? (
            <WorkspaceImagePreview
              key={absolutePath}
              environmentId={environmentId}
              threadRef={threadRef}
              draft={draft}
              absolutePath={absolutePath}
              workspaceRoot={cwd}
              alt={relativePath}
              workspaceMutationId={workspaceMutationId}
              refreshRevision={fileRefreshRevision}
            />
          ) : relativePath && renderBrowserFile && absolutePath ? (
            <WorkspaceBrowserPreview
              key={absolutePath}
              environmentId={environmentId}
              threadRef={threadRef}
              draft={draft}
              absolutePath={absolutePath}
              workspaceRoot={cwd}
              title={relativePath}
              workspaceMutationId={workspaceMutationId}
              refreshRevision={fileRefreshRevision}
              hideSave={savesSelection}
            />
          ) : relativePath && absolutePath && showsLargeText ? (
            <WorkspaceLargeTextPreview
              key={`${threadRef.threadId}:${absolutePath}:${renderTable}:${renderMarkdown}:${fileRefreshRevision}`}
              environmentId={environmentId}
              threadRef={threadRef}
              absolutePath={absolutePath}
              draftCwd={draft ? cwd : null}
              name={relativePath}
              delimiter={renderTable ? tableDelimiter : null}
              markdownCwd={renderMarkdown ? cwd : null}
              copyContents={copyLargeText}
              preview={file.data?.contents ?? ""}
              sizeBytes={file.data?.byteLength ?? 0}
              onPostRender={(complete) => fileLineReveal("codeView", complete)}
              workspaceMutationId={workspaceMutationId}
              refreshRevision={fileRefreshRevision}
              revealLine={revealLine}
              revealRequestId={revealRequestId}
              wordWrap={wordWrap}
              onQuoteSelection={(selection) => quoteReadOnlySelection(relativePath, selection)}
            />
          ) : relativePath &&
            absolutePath &&
            (isDocument || file.readError?.failure === "binary_file") ? (
            <WorkspaceDocumentPreview
              key={`${environmentId}:${threadRef.threadId}:${absolutePath}`}
              environmentId={environmentId}
              threadRef={threadRef}
              draft={draft}
              document={isDocument}
              // The panel's toggle already chose source over its own browser preview.
              sourceOnly={isHtml}
              absolutePath={absolutePath}
              workspaceRoot={cwd}
              name={relativePath.split(/[\\/]/).at(-1) || relativePath}
              workspaceMutationId={workspaceMutationId}
              refreshRevision={fileRefreshRevision}
              actionsTarget={showsHeader ? documentActionsSlot : undefined}
              hideSave={savesSelection}
            />
          ) : relativePath && file.error && file.data === null ? (
            <div
              role="alert"
              className="scrollbar-gutter-both flex min-h-0 flex-1 flex-col overflow-auto"
            >
              <div className="my-auto flex shrink-0 flex-col gap-3 px-6 py-6 text-center text-xs leading-relaxed">
                <p className="text-destructive">
                  {file.readError ? filePreviewReadErrorMessage(file.readError, m) : file.error}
                </p>
                {attemptedPath ? (
                  <p className="text-muted-foreground">
                    <T>
                      Attempted path
                      <code className="block break-all font-mono text-foreground select-all">
                        <Var>{attemptedPath}</Var>
                      </code>
                    </T>
                  </p>
                ) : null}
                {!isHostFile ? (
                  <p className="text-muted-foreground">
                    <T>
                      Workspace folder:{" "}
                      <code className="break-all font-mono select-all">
                        <Var>{file.readError?.cwd ?? cwd}</Var>
                      </code>
                      . Check the link's path or locate the file in Files.
                    </T>
                  </p>
                ) : null}
              </div>
            </div>
          ) : relativePath && file.data === null ? (
            <div className="flex min-h-0 flex-1 items-center justify-center text-muted-foreground">
              <Spinner size="lg" />
            </div>
          ) : relativePath && file.data ? (
            renderMermaid ? (
              <Suspense fallback={<FileSurfaceLoading />}>
                <MermaidFilePreview text={file.data.contents} />
              </Suspense>
            ) : isMarkdown && renderMarkdown ? (
              <RenderedMarkdownSurface
                key={relativePath}
                environmentId={environmentId}
                cwd={cwd}
                relativePath={relativePath}
                threadRef={threadRef}
                contents={file.data.contents}
                // A refresh re-mints embedded images too; their cached URLs keep the old bytes.
                workspaceMutationId={withRefreshRevision(workspaceMutationId, fileRefreshRevision)}
                readOnly={
                  file.data.truncated || file.data.readOnly === true || isHostFile || !canWriteFiles
                }
                onPendingChange={handlePendingChange}
              />
            ) : tableDelimiter && renderTable ? (
              <LargeTextPreview
                key={`${threadRef.threadId}:${relativePath}`}
                name={relativePath}
                text={file.data.contents}
                truncated={file.data.truncated}
                delimiter={tableDelimiter}
              />
            ) : file.data.truncated ||
              file.data.readOnly === true ||
              isHostFile ||
              !canWriteFiles ? (
              <WorkspaceSourcePreview
                key={`${threadRef.threadId}:${relativePath}`}
                cwd={cwd}
                name={relativePath}
                text={file.data.contents}
                onPostRender={fileLineReveal("codeView")}
                wordWrap={wordWrap}
                onQuoteSelection={(selection) => quoteReadOnlySelection(relativePath, selection)}
              />
            ) : (
              <DiffWorkerPoolProvider>
                <EditableFileSurface
                  key={`${threadRef.threadId}:${relativePath}`}
                  environmentId={environmentId}
                  projectId={projectId}
                  cwd={cwd}
                  relativePath={relativePath}
                  threadRef={threadRef}
                  composerDraftTarget={composerDraftTarget}
                  contents={file.data.contents}
                  resolvedTheme={resolvedTheme}
                  revealRequestId={revealRequestId}
                  wordWrap={wordWrap}
                  onPostRender={fileLineReveal("virtualizer")}
                  onPendingChange={handlePendingChange}
                  onEditorChange={handleEditorChangeStable}
                />
              </DiffWorkerPoolProvider>
            )
          ) : null}
        </div>
        {showExplorer ? (
          <FileExplorerPane resizable={Boolean(previewPath)}>
            <div
              className="contents"
              onClick={focusEditorOnTreeRowClickOrEnter}
              onKeyDown={(event) => {
                if (event.key === "Enter") focusEditorOnTreeRowClickOrEnter(event);
              }}
            >
              <FileBrowserPanel
                key={`${environmentId}:${hostFolderPath ?? cwd}`}
                environmentId={environmentId}
                cwd={hostFolderPath ?? cwd}
                projectName={hostFolderPath ?? projectName}
                hostFolder={hostFolderPath !== null}
                selectedPath={
                  hostFolderPath === null
                    ? relativePath
                    : trailChildOf(hostFolderPath, breadcrumbTrail ?? hostFolderPath)
                }
                selectedPathRevealId={revealRequestId}
                onOpenFile={onOpenFile}
                onOpenFilePreview={(path) => {
                  setRenderMarkdownPreferred(true);
                  onOpenFile(path);
                }}
                onSelectedFilesChange={setSelectedFiles}
                answersPanelFind={!previewPath}
                workspaceMutationId={workspaceMutationId}
                {...(previewPath
                  ? {
                      onRefreshSelectedFile: () => {
                        if (!isDocument && !isPdf && !isMedia) file.refresh();
                        setFileRefreshRevision((value) => value + 1);
                      },
                    }
                  : {})}
              />
            </div>
          </FileExplorerPane>
        ) : null}
      </div>
    </div>
  );
}

// A draft has no thread yet, so its download is scoped to the draft's workspace instead.
function largeFileResource(
  threadRef: ScopedThreadRef,
  absolutePath: string,
  draftCwd: string | null,
): AssetResource {
  return draftCwd === null
    ? {
        _tag: "media-file",
        threadId: threadRef.threadId,
        path: absolutePath,
        disposition: "attachment",
      }
    : {
        _tag: "draft-workspace-file",
        cwd: draftCwd,
        path: absolutePath,
        disposition: "attachment",
      };
}

/** Copy and save for a file past the 1 MB preview, which the panel holds only in its viewer. */
function LargeFileActions(props: {
  environmentId: EnvironmentId;
  threadRef: ScopedThreadRef;
  absolutePath: string;
  draftCwd: string | null;
  name: string;
  copyContents: RefObject<(() => Promise<string>) | null>;
  hideSave: boolean;
}) {
  const m = useMessages();
  const gt = useGT();
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const { copyToClipboard, isCopied: hasCopied } = useCopyToClipboard<string>({
    target: namedClipboardTarget(props.name),
    onCopy: setCopiedPath,
    onError: (error) =>
      toastManager.add({
        type: "error",
        title: gt`Could not copy file`,
        description: thrownErrorMessage(error, m) ?? error.message,
      }),
  });
  const isCopied = hasCopied && copiedPath === props.absolutePath;
  const showError = (cause: unknown) => {
    toastManager.add({
      type: "error",
      title: gt`Could not read file`,
      description: thrownErrorMessage(cause, m) ?? gt`Try again.`,
    });
  };
  return (
    <>
      <FileSurfaceAction
        label={isCopied ? gt`Copied` : gt`Copy contents`}
        onPress={() => {
          const copy = props.copyContents.current;
          if (!copy) return;
          const path = props.absolutePath;
          void copy()
            .then((text) => copyToClipboard(text, path))
            .catch(showError);
        }}
      >
        {isCopied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
      </FileSurfaceAction>
      {props.hideSave ? null : (
        <WorkspaceFileSaveAction
          environmentId={props.environmentId}
          resource={largeFileResource(props.threadRef, props.absolutePath, props.draftCwd)}
          name={props.name}
        />
      )}
    </>
  );
}

export function WorkspaceLargeTextPreview(props: {
  environmentId: EnvironmentId;
  threadRef: ScopedThreadRef;
  absolutePath: string;
  /** The draft's workspace while the thread does not exist yet. */
  draftCwd: string | null;
  name: string;
  delimiter: "," | "\t" | null;
  /** Renders the file as Markdown resolving links against this workspace; null shows source. */
  markdownCwd: string | null;
  copyContents: RefObject<(() => Promise<string>) | null>;
  /** The first megabyte already read, shown until the whole file arrives. */
  preview: string;
  sizeBytes: number;
  onPostRender?: ComponentProps<typeof LargeFilePreview>["onPostRender"];
  workspaceMutationId: string | null;
  refreshRevision?: number;
  revealLine: number | null;
  revealRequestId: number;
  wordWrap: boolean;
  onQuoteSelection?: (selection: ReadOnlySourceQuoteSelection) => void;
}) {
  const m = useMessages();
  const isLocalFile = useAtomValue(clientHostEnvironmentAtom(props.environmentId));
  const resource = largeFileResource(props.threadRef, props.absolutePath, props.draftCwd);
  const gt = useGT();
  const [revision, setRevision] = useState(0);
  const showError = (cause: unknown) => {
    toastManager.add({
      type: "error",
      title: gt`Could not read file`,
      description: thrownErrorMessage(cause, m) ?? gt`Try again.`,
    });
  };
  // Each workspace mutation or manual refresh re-mints the file's URL and its embedded images' URLs.
  const assetRevision = withRefreshRevision(props.workspaceMutationId, props.refreshRevision ?? 0);
  const { assetUrl, reconnects } = useOpenAssetUrlState(
    props.environmentId,
    resource,
    assetRevision,
  );
  const refreshAssetUrl = useAssetUrlRefresh(props.environmentId, resource);
  const contentRevision = JSON.stringify([
    props.environmentId,
    resource,
    assetUrl._tag === "Success" ? (assetUrl.fileRevision ?? props.workspaceMutationId) : null,
    revision,
    props.refreshRevision ?? 0,
  ]);
  const [loaded, setLoaded] = useState<{
    revision: string;
    url: string;
    reconnects: number;
  } | null>(null);
  const [finishedUrl, setFinishedUrl] = useState<string | null>(null);
  if (
    assetUrl._tag === "Success" &&
    !assetUrl.waiting &&
    (loaded?.revision !== contentRevision ||
      (loaded.reconnects !== reconnects && loaded.url !== finishedUrl))
  ) {
    setLoaded({ revision: contentRevision, url: assetUrl.url, reconnects });
  }
  if (assetUrl._tag === "Failure")
    return (
      <FileSurfaceFailure
        message={gt`Unable to load file preview.`}
        onRetry={() => {
          setRevision((value) => value + 1);
          void refreshAssetUrl().catch(showError);
        }}
      />
    );
  if (assetUrl._tag !== "Success" || loaded === null) return <FileSurfaceLoading />;
  // An unchanged file keeps its URL through a reconnect, so the count is what loads it again.
  const src = `${loaded.url}${loaded.url.includes("?") ? "&" : "?"}revision=${encodeURIComponent(`${loaded.revision}:${loaded.reconnects}`)}`;
  const retry = () => {
    void refreshAssetUrl()
      .then(() => setRevision((value) => value + 1))
      .catch(showError);
  };
  return (
    <LargeFilePreview
      key={`${src}:${revision}`}
      src={src}
      onLoad={() => setFinishedUrl(loaded.url)}
      name={props.name}
      preview={props.preview}
      sizeBytes={props.sizeBytes}
      delimiter={props.delimiter}
      markdownCwd={props.markdownCwd}
      threadRef={props.threadRef}
      isLocalFile={isLocalFile}
      workspaceMutationId={assetRevision}
      copyContents={props.copyContents}
      onRetry={retry}
      onPostRender={props.onPostRender}
      revealLine={props.revealLine}
      revealRequestId={props.revealRequestId}
      wordWrap={props.wordWrap}
      {...(props.onQuoteSelection ? { onQuoteSelection: props.onQuoteSelection } : {})}
    />
  );
}
