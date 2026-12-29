import { insertMessageReference } from "../../state/use-thread-composer-state";
import { RegionComment } from "./RegionComment";
import { useHardwareKeyboardCommand } from "../keyboard/hardwareKeyboardCommands";
import { formatFilePathForClipboard } from "@t3tools/client-runtime/media-actions";
import { projectEntryPath, projectPanelPath } from "@t3tools/client-runtime/project-entry-path";
import { resolvePathLinkTarget } from "@t3tools/shared/fileLinks";
import { resolveFilesystemReadAccess } from "@t3tools/client-runtime/state/filesystem";
import { environmentSession } from "../../state/session";
import {
  StackActions,
  useNavigation,
  useIsFocused,
  usePreventRemove,
  type StaticScreenProps,
} from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { type ReactNode, useEffect, useId, useMemo, useState } from "react";
import { Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";
import { useAtomValue } from "@effect/atom-react";
import type { AssetResource } from "@t3tools/contracts/assets";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProjectReadFileError, type ProjectReadFileResult } from "@t3tools/contracts/project";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import { FILE_COMMENT_SECTION_TITLE } from "@t3tools/shared/reviewCommentFormat";
import { videoMimeType } from "@t3tools/shared/video";
import {
  filePreviewKind,
  isMarkdownFilePath,
  isWorkspaceBrowserPreviewPath,
  isWorkspaceImagePreviewPath,
  mediaMimeTypeFromExtension,
} from "@t3tools/shared/filePreview";
import { mediaFileReference } from "@t3tools/client-runtime/media-reference";

import { ScreenContent } from "../../components/ui/ScreenContent";
import { filePreviewDelimiter, parseDelimitedPreview } from "@t3tools/shared/delimitedPreview";
import { DelimitedFilePreview } from "./DelimitedFilePreview";
import { AudioFilePreview } from "./AudioFilePreview";
import { EpubFilePreview } from "./EpubFilePreview";
import { EmptyState } from "../../components/ui/EmptyState";
import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { LoadingScreen } from "../../components/LoadingScreen";
import {
  attachmentProgress,
  attachmentTextAtom,
  noAttachmentText,
} from "../../lib/attachmentDocument";
import { useShownValue } from "../../lib/useShownValue";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import type { VideoPlayerRef } from "../../components/MediaVideoPlayer";
import type { MediaVideoPreviewSource } from "../../lib/videoPreviewSource";
import { useMediaActions } from "../../state/mediaActions";
import { type MediaActionsSource } from "../../lib/mediaActionsSource";
import { useThreadSelection } from "../../state/use-thread-selection";
import { useSelectedThreadWorktree } from "../../state/use-selected-thread-worktree";
import { useFreshAssetUrl, useUnloadedAssetUrl } from "../../state/assets";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentConnection } from "../../state/presentation";
import { projectEnvironment } from "../../state/projects";
import type { AssetUrlFailureReason } from "../../state/asset-url-state";
import {
  Inspector,
  useAdaptiveWorkspaceLayout,
  useWorkspacePaneState,
} from "../layout/AdaptiveWorkspaceLayout";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { fileReturnToThread } from "../threads/thread-inspector-navigation";
import { ThreadRouteScreen } from "../threads/ThreadRouteScreen";
import { TextDownloadStatus, FilePreviewLoading, FilePreviewNotice } from "./FilePreviewFeedback";
import { FileMarkdownPreview } from "./FileMarkdownPreview";
import { FileTreeBrowser } from "./FileTreeBrowser";
import { useFileTreeEntries } from "./useFileTreeEntries";
import { preloadWorkspaceFileContents } from "./preload-workspace-file";
import { buildNativeSourceCommentData } from "./nativeSourceFileAdapter";
import { prepareSourceFileDocument } from "./source-file-document";
import { SourceFileSurface } from "./SourceFileSurface";
import { ReviewSelectionActionBar } from "../review/ReviewSheet";
import { useReviewCommentSelectionController } from "../review/useReviewCommentSelectionController";
import { ThreadFileNavigatorPane } from "./thread-file-navigator-pane";
import { AppBar, type AppBarAction } from "../../components/ui/AppBar";
import { useOpenThreadFile } from "./useOpenThreadFile";
import type { MarkdownDocument, MarkdownPresentation } from "./fileRouteParams";
import { AttachmentFileScreen } from "./AttachmentFileScreen";
import { Toast } from "../../components/ui/Toast";
import { useContentTopInset, useUnadjustedBottomInset } from "../../components/ui/useBarInset";
import { WorkspaceFileImagePreview } from "./WorkspaceFileImagePreview";
import { WorkspaceFilePreviewError } from "./WorkspaceFilePreviewError";
import { WorkspaceFileVideoPreview } from "./WorkspaceFileVideoPreview";
import { WorkspaceFileWebPreview } from "./WorkspaceFileWebPreview";
import {
  basename,
  fileHeaderSubtitle,
  fileRoutePathSegments,
  resolveWorkspaceFilePath,
  resolveWorkspaceRelativeFilePath,
  isAudioPreviewFile,
  isSvgImagePreviewFile,
  isVideoPreviewFile,
  needsWorkspaceFileContents,
} from "./filePath";
import { useWorkspaceFileAssetUrlState } from "./workspaceFileAssetUrl";
import { MOBILE_FULL_FILE_MAX_BYTES, useFullFileText } from "./useFullFileText";

function FilesBrowserHeader(props: {
  readonly projectName: string;
  readonly searchQuery: string;
  readonly onSearchQueryChange: (query: string) => void;
  readonly onRefresh: () => void;
  readonly onBack: () => void;
}) {
  const gt = useGT();
  return (
    <AppBar
      title={gt({ context: "screen title, workspace files" })`Files`}
      subtitle={props.projectName}
      onBack={props.onBack}
      hideBottomBorder
      matchSearchSurface
      search={{
        value: props.searchQuery,
        onChangeText: props.onSearchQueryChange,
        placeholder: gt`Search files`,
        closeAccessibilityLabel: gt`Close file search`,
        clearAccessibilityLabel: gt`Clear file search`,
      }}
      refresh={{ accessibilityLabel: gt`Refresh files`, onPress: props.onRefresh }}
    />
  );
}

function FileHeader(props: {
  readonly title: string;
  readonly subtitle: string;
  readonly activeMode: string;
  readonly fileInspectorSupported: boolean;
  readonly onToggleRegion?: (() => void) | undefined;
  readonly selectingRegion: boolean;
  readonly markdown?: MarkdownPresentation | undefined;
  readonly onBack: () => void;
  readonly onReturnToThread: () => void;
  readonly actions: ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly icon: string;
    readonly inline: boolean;
    readonly onPress: () => unknown;
  }>;
}) {
  const { toggleAuxiliaryPane } = useAdaptiveWorkspaceLayout();
  const gt = useGT();
  const { panes } = useWorkspacePaneState();
  const modes = props.actions.filter(({ inline }) => inline);
  const actions: AppBarAction[] = [];
  if (props.onToggleRegion)
    actions.push({
      accessibilityLabel: props.selectingRegion ? gt`Cancel` : gt`Point & comment`,
      icon: props.selectingRegion ? "xmark" : "text.bubble",
      selected: props.selectingRegion,
      onPress: props.onToggleRegion,
    });
  if (props.fileInspectorSupported)
    actions.push({
      accessibilityLabel: panes.auxiliaryPaneVisible
        ? gt`Hide file navigator`
        : gt`Show file navigator`,
      icon: "sidebar.right",
      selected: panes.auxiliaryPaneVisible,
      onPress: toggleAuxiliaryPane,
    });
  return (
    <AppBar
      title={props.title}
      subtitle={props.subtitle}
      {...(props.markdown?.header ?? { onBack: props.onBack })}
      hideBottomBorder
      backInSplitView={
        props.fileInspectorSupported
          ? {
              accessibilityLabel: gt`Return to chat`,
              icon: "chevron.left",
              onPress: props.onReturnToThread,
            }
          : undefined
      }
      actions={actions}
      menus={[
        {
          title: gt`File actions`,
          icon: "ellipsis",
          separateBackground: false,
          items: [
            ...(modes.length > 0
              ? [
                  {
                    id: "modes",
                    inline: true,
                    items: modes.map((action) => ({
                      ...action,
                      selected: action.id === props.activeMode,
                    })),
                  },
                ]
              : []),
            ...props.actions.filter(({ inline }) => !inline),
          ],
        },
      ]}
    />
  );
}

const isProjectReadFileError = Schema.is(ProjectReadFileError);

type FileViewMode = "preview" | "source";

function firstRouteParam(value: string | string[] | undefined): string | null {
  const first = Array.isArray(value) ? value[0] : value;
  return first === undefined || first.trim().length === 0 ? null : first;
}

function normalizeRoutePath(value: string | string[] | undefined): string | null {
  const path = Array.isArray(value) ? value.join("/") : value;
  if (path === undefined || path.trim().length === 0) {
    return null;
  }
  return path;
}

function normalizeRouteLine(value: string | null): number | null {
  if (value === null) {
    return null;
  }
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function defaultViewMode(path: string | null): FileViewMode {
  return path !== null &&
    (isMarkdownFilePath(path) ||
      isWorkspaceBrowserPreviewPath(path) ||
      isWorkspaceImagePreviewPath(path) ||
      isVideoPreviewFile(path) ||
      isAudioPreviewFile(path) ||
      filePreviewKind({ name: path }) === "epub" ||
      filePreviewDelimiter({ name: path }) !== null)
    ? "preview"
    : "source";
}

function FileContent(props: {
  readonly activeMode: FileViewMode;
  readonly cwd: string;
  readonly environmentId: EnvironmentId;
  readonly previewUri: string | null;
  readonly previewFailure: AssetUrlFailureReason | null;
  readonly onRetryPreview: () => void;
  readonly videoSource: MediaVideoPreviewSource | null;
  readonly videoPlayerRef: VideoPlayerRef;
  readonly mediaSource?: MediaActionsSource;
  readonly resolveVideoUri: () => Promise<string | null>;
  readonly fileContents: string | null;
  readonly fileError: string | null;
  readonly relativePath: string;
  readonly threadId: ThreadId | null;
  readonly initialLine: number | null;
  readonly truncated: boolean;
  readonly progress: ReturnType<typeof useFullFileText>["progress"];
  /** Renders Markdown in lazily parsed chunks; set for files past the 1 MB preview. */
  readonly selectable: boolean;
  readonly selectedRowIds?: ReadonlyArray<string>;
  readonly onPressLine?: (input: {
    readonly rowId: string;
    readonly gesture: "tap" | "longPress";
  }) => void;
  readonly onRefresh?: () => Promise<void> | void;
}) {
  const gt = useGT();
  // The parent remounts this for another file, Refresh and Retry.
  const file = useUnloadedAssetUrl(props.previewUri);
  const loadEvents = {
    onLoad: () => file.setLoaded(true),
    onLoadError: () => file.setLoaded(false),
  };
  // Reopening a mutable host file must not reuse a poster from an earlier visit.
  const thumbnailInstanceId = useId();
  const barOverlap = useContentTopInset();
  const reservedHeaderInset = props.truncated ? barOverlap : 0;
  const isMarkdown = isMarkdownFilePath(props.relativePath);
  const delimiter = filePreviewDelimiter({ name: props.relativePath });
  const isBrowserFile = isWorkspaceBrowserPreviewPath(props.relativePath);
  const isImageFile = isWorkspaceImagePreviewPath(props.relativePath);
  const isVideoFile = isVideoPreviewFile(props.relativePath);
  const isAudioFile = isAudioPreviewFile(props.relativePath);
  const isEpubFile = filePreviewKind({ name: props.relativePath }) === "epub";
  const needsAssetUrl =
    isVideoFile ||
    isAudioFile ||
    isEpubFile ||
    (props.activeMode === "preview" && (isImageFile || isBrowserFile));

  if (needsAssetUrl && props.previewFailure !== null) {
    return (
      <WorkspaceFilePreviewError
        environmentId={props.environmentId}
        reason={props.previewFailure}
        onRetry={props.onRetryPreview}
      />
    );
  }

  if (isVideoFile) {
    return (
      <WorkspaceFileVideoPreview
        name={basename(props.relativePath)}
        thumbnailKey={`workspace-video:${thumbnailInstanceId}`}
        uri={props.previewUri}
        source={props.videoSource}
        playerRef={props.videoPlayerRef}
        resolvePlaybackUri={props.resolveVideoUri}
      />
    );
  }

  if (isAudioFile) {
    return file.url === null ? (
      <FilePreviewLoading message={gt`Loading file...`} />
    ) : (
      <AudioFilePreview
        uri={file.url}
        environmentId={props.environmentId}
        onRetry={props.onRetryPreview}
        onLoaded={file.setLoaded}
      />
    );
  }

  if (isEpubFile)
    return (
      <EpubFilePreview
        key={file.url}
        uri={file.url}
        name={basename(props.relativePath)}
        {...loadEvents}
      />
    );

  if (props.activeMode === "preview" && isImageFile) {
    if (isSvgImagePreviewFile(props.relativePath)) {
      return <WorkspaceFileWebPreview uri={file.url} {...loadEvents} />;
    }
    return (
      <WorkspaceFileImagePreview
        accessibilityLabel={basename(props.relativePath)}
        uri={props.previewUri}
        actionsSource={props.mediaSource}
      />
    );
  }

  if (props.activeMode === "preview" && isBrowserFile) {
    return <WorkspaceFileWebPreview uri={file.url} {...loadEvents} />;
  }

  if (props.fileError && props.fileContents === null) {
    return (
      <View className="flex-1 items-center justify-center bg-sheet px-6">
        <EmptyState title={gt`File unavailable`} detail={props.fileError} />
      </View>
    );
  }

  if (props.fileContents === null) {
    return <FilePreviewLoading message={gt`Loading file...`} progress={props.progress} />;
  }

  return (
    <View className="flex-1 bg-sheet" style={{ paddingTop: reservedHeaderInset }}>
      {props.truncated && <TextDownloadStatus progress={props.progress} />}
      {props.truncated ? (
        <FilePreviewNotice title={gt`Partial file`}>
          {gt`Preview limited to the first 1 MB of a truncated file.`}
        </FilePreviewNotice>
      ) : null}
      {props.activeMode === "preview" && delimiter ? (
        <DelimitedFilePreview
          table={parseDelimitedPreview(props.fileContents, delimiter, {
            inputComplete: !props.truncated,
          })}
        />
      ) : props.activeMode === "preview" && isMarkdown ? (
        <FileMarkdownPreview
          cwd={props.cwd}
          environmentId={props.environmentId}
          markdown={props.fileContents}
          relativePath={props.relativePath}
          threadId={props.threadId}
          onRefresh={props.onRefresh}
        />
      ) : (
        <SourceFileSurface
          key={props.initialLine}
          contents={props.fileContents}
          path={props.relativePath}
          initialLine={props.initialLine}
          headerInsetTop={props.truncated ? 0 : undefined}
          selectable={props.selectable}
          selectedRowIds={props.selectedRowIds}
          onPressLine={props.onPressLine}
          onRefresh={props.onRefresh}
        />
      )}
    </View>
  );
}

type ThreadFilesRouteScreenProps = StaticScreenProps<{
  readonly environmentId: string;
  readonly threadId?: string;
  readonly cwd?: string;
  readonly projectName?: string;
}>;

type ThreadFileRouteScreenProps = StaticScreenProps<{
  readonly environmentId: string;
  readonly threadId?: string;
  readonly path: string[];
  readonly line?: string;
  readonly cwd?: string;
  readonly projectName?: string;
}>;

function useThreadFilesWorkspace(params: {
  readonly environmentId?: string | string[];
  readonly threadId?: string | string[];
  readonly cwd?: string | string[];
  readonly projectName?: string | string[];
  readonly path?: string | string[];
}) {
  const routeEnvironmentId = firstRouteParam(params.environmentId);
  const routeThreadId = firstRouteParam(params.threadId);
  const routeCwd = firstRouteParam(params.cwd);
  const routeProjectName = firstRouteParam(params.projectName);
  const { selectedThread, selectedThreadProject } = useThreadSelection();
  const { selectedThreadCwd } = useSelectedThreadWorktree();
  const environmentId =
    routeEnvironmentId !== null
      ? EnvironmentId.make(routeEnvironmentId)
      : (selectedThread?.environmentId ?? null);
  const threadId = routeThreadId !== null ? ThreadId.make(routeThreadId) : null;
  const project = selectedThreadProject as {
    readonly title?: string;
    readonly workspaceRoot?: string;
  } | null;

  return {
    cwd: routeCwd ?? selectedThreadCwd ?? project?.workspaceRoot ?? null,
    environmentId,
    projectName: routeProjectName ?? project?.title ?? "Files",
    relativePath: normalizeRoutePath(params.path),
    selectedThread,
    threadId,
  };
}

function FilesUnavailable({
  title,
  detail,
  onBack,
}: {
  title?: string;
  detail?: string;
  onBack: () => void;
}) {
  const gt = useGT();
  return (
    <View className="flex-1 bg-sheet">
      <AppBar
        title={gt({ context: "screen title, workspace files" })`Files`}
        onBack={onBack}
        onBackToList={onBack}
        hideBottomBorder
      />
      <ScreenContent>
        <View className="flex-1 items-center justify-center px-6">
          <EmptyState
            title={title ?? gt`Files unavailable`}
            detail={detail ?? gt`This thread does not have an active workspace path.`}
          />
        </View>
      </ScreenContent>
    </View>
  );
}

function FilesToolbarBottomFade() {
  const sheetColor = String(useUniwindTheme()["--color-sheet"]);

  if (process.env.EXPO_OS !== "ios") {
    return null;
  }

  return (
    <View
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className="absolute inset-x-0 bottom-0 z-[1] h-28"
    >
      <Svg width="100%" height="100%">
        <Defs>
          <LinearGradient id="files-toolbar-bottom-fade" x1="0%" x2="0%" y1="0%" y2="100%">
            <Stop offset="0%" stopColor={sheetColor} stopOpacity={0} />
            <Stop offset="58%" stopColor={sheetColor} stopOpacity={0.72} />
            <Stop offset="100%" stopColor={sheetColor} stopOpacity={0.96} />
          </LinearGradient>
        </Defs>
        <Rect width="100%" height="100%" fill="url(#files-toolbar-bottom-fade)" />
      </Svg>
    </View>
  );
}

export function ThreadFilesTreeScreen(props: ThreadFilesRouteScreenProps) {
  const openFile = useOpenThreadFile();
  const navigation = useNavigation();
  const gt = useGT();
  const { fileInspector } = useWorkspacePaneState();
  const [searchQuery, setSearchQuery] = useState("");
  const bottomInset = useUnadjustedBottomInset();
  const { themeAppearance: highlightTheme } = useAppearancePreferences();
  const { cwd, environmentId, projectName, selectedThread, threadId } = useThreadFilesWorkspace(
    props.route.params,
  );
  const hasFileInspector = fileInspector.supported && threadId !== null;
  const messages = useMessages();
  const fileAccessSession = useEnvironmentQuery(
    environmentId !== null ? environmentSession.sessionStateAtom(environmentId) : null,
  );
  const fileEnvironment = useEnvironmentConnection(environmentId);
  const fileAccess = resolveFilesystemReadAccess(
    {
      isCatalogReady: fileEnvironment.isReady,
      connection: fileEnvironment.connection,
      session: fileAccessSession.data,
      sessionError: fileAccessSession.error,
    },
    messages,
  );
  const { canReadFiles } = fileAccess;
  const entriesQuery = useFileTreeEntries({
    environmentId,
    cwd: canReadFiles && !hasFileInspector ? cwd : null,
    searchQuery,
  });
  const handleReturnToThread = () => {
    if (navigation.canGoBack()) {
      navigation.goBack();
      return;
    }
    if (environmentId !== null && threadId !== null) {
      navigation.dispatch(
        StackActions.replace("Thread", {
          environmentId: String(environmentId),
          threadId: String(threadId),
        }),
      );
    }
  };

  const handleSelectFile = (path: string) => {
    if (environmentId === null || cwd === null) {
      return;
    }
    const params = {
      environmentId: String(environmentId),
      ...(threadId === null ? { cwd, projectName } : { threadId: String(threadId) }),
      path: fileRoutePathSegments(projectPanelPath(path)),
    };
    if (threadId === null) {
      navigation.navigate("NewTaskFile", params);
      return;
    }
    openFile({ ...params, threadId: String(threadId) }, hasFileInspector ? "replace" : "navigate");
  };
  const renderInspector = () =>
    environmentId !== null && cwd !== null ? (
      <ThreadFileNavigatorPane
        cwd={cwd}
        environmentId={environmentId}
        projectName={projectName}
        selectedPath={null}
        onSelectFile={handleSelectFile}
      />
    ) : null;
  const handlePreviewFile = (relativePath: string) => {
    if (environmentId === null || cwd === null) {
      return;
    }
    preloadWorkspaceFileContents({
      cwd,
      environmentId,
      relativePath: projectPanelPath(relativePath),
      theme: highlightTheme,
    });
  };
  if (environmentId === null || (threadId !== null && selectedThread === null)) {
    if (hasFileInspector) {
      return (
        <ThreadRouteScreen
          onReturnToThread={handleReturnToThread}
          renderInspector={renderInspector}
          route={props.route}
        />
      );
    }
    return <LoadingScreen message={gt`Opening files...`} messagePlacement="above-spinner" />;
  }

  if (!canReadFiles) {
    if (fileAccess.isPending) {
      return (
        <LoadingScreen message={gt`Checking file access...`} messagePlacement="above-spinner" />
      );
    }
    return (
      <FilesUnavailable
        detail={fileAccess.error ?? gt`This connection cannot read host files.`}
        onBack={handleReturnToThread}
      />
    );
  }
  if (cwd === null) {
    return <FilesUnavailable onBack={handleReturnToThread} />;
  }

  if (hasFileInspector) {
    return (
      <ThreadRouteScreen
        onReturnToThread={handleReturnToThread}
        renderInspector={renderInspector}
        route={props.route}
      />
    );
  }

  return (
    <View className="flex-1">
      <FilesBrowserHeader
        projectName={projectName}
        searchQuery={searchQuery}
        onSearchQueryChange={setSearchQuery}
        onRefresh={entriesQuery.refresh}
        onBack={handleReturnToThread}
      />
      <ScreenContent avoidsKeyboard>
        <FileTreeBrowser
          key={JSON.stringify([environmentId, cwd])}
          revealSelection={entriesQuery.revealSelection}
          expandedPaths={entriesQuery.expandedPaths}
          setExpandedPaths={entriesQuery.setExpandedPaths}
          entries={entriesQuery.entries}
          loadingDirectories={entriesQuery.loadingDirectories}
          onLoadDirectory={entriesQuery.loadDirectory}
          error={entriesQuery.error}
          isPending={entriesQuery.isPending}
          isRefreshing={entriesQuery.isRefreshing}
          searchQuery={searchQuery}
          searchResultPaths={entriesQuery.searchResultPaths}
          searchTruncated={entriesQuery.searchTruncated}
          selectedPath={entriesQuery.selectedPath}
          onPreviewFile={handlePreviewFile}
          onRefresh={entriesQuery.refresh}
          onSelectFile={(path) => {
            entriesQuery.selectPath(path);
            handleSelectFile(path);
          }}
          bottomPadding={bottomInset}
        />
        <FilesToolbarBottomFade />
      </ScreenContent>
    </View>
  );
}

export function ThreadMarkdownSheet({
  route: { params },
  onClose,
}: StaticScreenProps<MarkdownDocument> & { readonly onClose?: () => void }) {
  const navigation = useNavigation();
  const close = onClose ?? (() => navigation.goBack());
  // An inspector already owns its close button.
  const markdown = { close, header: onClose ? {} : { onClose: close } };
  return "attachmentId" in params ? (
    <AttachmentFileScreen route={{ params }} markdown={markdown} />
  ) : (
    <ThreadFileScreen route={{ params }} markdown={markdown} />
  );
}

export function ThreadFileScreen(
  props: ThreadFileRouteScreenProps & { readonly markdown?: MarkdownPresentation },
) {
  const openFile = useOpenThreadFile();
  const navigation = useNavigation();
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const bottomInset = useUnadjustedBottomInset();
  const { fileInspector } = useWorkspacePaneState();
  const { showInspector } = useAdaptiveWorkspaceLayout();
  const { appearance, setCodeWordBreak } = useAppearancePreferences();
  const params = props.route.params;
  const targetLine = normalizeRouteLine(firstRouteParam(params.line));
  const { cwd, environmentId, projectName, relativePath, selectedThread, threadId } =
    useThreadFilesWorkspace(props.route.params);
  const markdown = relativePath !== null && isMarkdownFilePath(relativePath);
  const showFileNavigator = fileInspector.supported && !markdown;
  const messages = useMessages();
  const fileAccessSession = useEnvironmentQuery(
    environmentId !== null ? environmentSession.sessionStateAtom(environmentId) : null,
  );
  const fileEnvironment = useEnvironmentConnection(environmentId);
  const fileAccess = resolveFilesystemReadAccess(
    {
      isCatalogReady: fileEnvironment.isReady,
      connection: fileEnvironment.connection,
      session: fileAccessSession.data,
      sessionError: fileAccessSession.error,
    },
    messages,
  );
  const { canReadFiles } = fileAccess;
  const targetPath =
    cwd !== null && relativePath !== null ? resolveWorkspaceFilePath(cwd, relativePath) : null;
  const metadata = useEnvironmentQuery(
    canReadFiles && environmentId !== null && targetPath !== null
      ? projectEnvironment.fileMetadata({ environmentId, input: { path: targetPath } })
      : null,
  );
  const metadataPending = !metadata.isSuccess && metadata.error === null;
  const directoryPath = metadata.data?.kind === "directory" ? targetPath : null;
  const [searchQuery, setSearchQuery] = useState("");
  const entriesQuery = useFileTreeEntries({
    environmentId,
    cwd: canReadFiles ? directoryPath : null,
    searchQuery,
  });
  const [modeOverride, setModeOverride] = useState<{
    readonly path: string;
    readonly mode: FileViewMode;
  } | null>(null);
  const [textSelectionPath, setTextSelectionPath] = useState<string | null>(null);
  const [previewRevision, setPreviewRevision] = useState(0);
  const previewKey = JSON.stringify([environmentId, cwd, relativePath, previewRevision]);
  const [fullScreenPreview, setFullScreenPreview] = useState<FilePreviewSource | null>(null);
  const isVideoFile = relativePath !== null && isVideoPreviewFile(relativePath);
  const isAudioFile = relativePath !== null && !isVideoFile && isAudioPreviewFile(relativePath);
  const isEpubFile = relativePath !== null && filePreviewKind({ name: relativePath }) === "epub";
  const isBrowserFile =
    relativePath !== null && !isVideoFile && isWorkspaceBrowserPreviewPath(relativePath);
  const isImageFile =
    relativePath !== null && !isVideoFile && isWorkspaceImagePreviewPath(relativePath);
  const canPreview =
    relativePath !== null &&
    (markdown ||
      isBrowserFile ||
      isImageFile ||
      isVideoFile ||
      isAudioFile ||
      isEpubFile ||
      filePreviewDelimiter({ name: relativePath }) !== null);
  const activeMode =
    relativePath !== null && modeOverride?.path === relativePath
      ? modeOverride.mode
      : targetLine !== null &&
          (markdown || filePreviewDelimiter({ name: relativePath ?? "" }) !== null)
        ? "source"
        : defaultViewMode(relativePath);
  const resolvedActiveMode =
    isVideoFile || isAudioFile || isEpubFile ? "preview" : canPreview ? activeMode : "source";
  // Metadata is needed only to distinguish directories; file contents can load concurrently.
  const needsFileContents = needsWorkspaceFileContents({
    relativePath,
    metadataKind: metadata.data?.kind,
    activeMode: resolvedActiveMode,
  });
  const fileQuery = useEnvironmentQuery(
    canReadFiles &&
      environmentId !== null &&
      cwd !== null &&
      relativePath !== null &&
      needsFileContents
      ? projectEnvironment.readFile({
          environmentId,
          input: { cwd, relativePath },
        })
      : null,
  );
  const fileData = fileQuery.data as ProjectReadFileResult | null;
  const [fileRefreshCount, setFileRefreshCount] = useState(0);
  const { text: fullText, progress } = useFullFileText({
    environmentId,
    threadId,
    absolutePath:
      fileData?.truncated === true && fileData.byteLength <= MOBILE_FULL_FILE_MAX_BYTES
        ? targetPath
        : null,
    revision: `${fileData?.byteLength ?? 0}:${fileRefreshCount}`,
  });
  const assetPreviewPath =
    !metadataPending &&
    directoryPath === null &&
    (isBrowserFile || isImageFile || isVideoFile || isAudioFile || isEpubFile)
      ? relativePath
      : null;
  const assetPreview = useWorkspaceFileAssetUrlState({
    cwd,
    environmentId,
    relativePath: assetPreviewPath,
    threadId,
    draftCwd: threadId === null ? cwd : null,
  });
  const assetPreviewUri = assetPreview._tag === "Success" ? assetPreview.url : null;
  // The server reads only UTF-8. Like web, a file it rejects is decoded from its downloaded bytes,
  // which covers GBK/GB18030; mobile never saves, so the decoded text cannot rewrite the file.
  const needsDecodedText =
    isProjectReadFileError(fileQuery.failure) && fileQuery.failure.failure === "binary_file";
  const decodedTextResource = useMemo<AssetResource | null>(() => {
    if (!needsDecodedText || targetPath === null || relativePath === null) return null;
    if (threadId !== null) {
      return { _tag: "media-file", threadId, path: targetPath, disposition: "attachment" };
    }
    return cwd === null
      ? null
      : { _tag: "draft-workspace-file", cwd, path: relativePath, disposition: "attachment" };
  }, [needsDecodedText, targetPath, relativePath, threadId, cwd]);
  const decodedTextUrlResult = useFreshAssetUrl(environmentId, decodedTextResource, 0);
  const decodedTextUrl =
    AsyncResult.isSuccess(decodedTextUrlResult) && !decodedTextUrlResult.waiting
      ? decodedTextUrlResult.value
      : null;
  const decodedTextResult = useAtomValue(
    decodedTextUrl !== null && decodedTextResource !== null
      ? attachmentTextAtom({
          uri: decodedTextUrl.url,
          authorizedAt: decodedTextUrl.authorizedAt,
          environmentId,
          resource: decodedTextResource,
          sizeBytes: metadata.data?.byteLength ?? 0,
          revision: fileRefreshCount,
        })
      : noAttachmentText,
  );
  // Offline, `fileQuery` fails for the connection and no longer says that the file needs decoding.
  const shownDecodedText = useShownValue(
    JSON.stringify([environmentId, threadId, cwd, targetPath, fileRefreshCount]),
    AsyncResult.isSuccess(decodedTextResult) ? decodedTextResult.value : null,
  );
  const decodedText =
    fileData === null && (needsDecodedText || !isProjectReadFileError(fileQuery.failure))
      ? shownDecodedText
      : null;
  const decodedTextPending =
    needsDecodedText &&
    decodedText === null &&
    !AsyncResult.isFailure(decodedTextResult) &&
    !AsyncResult.isFailure(decodedTextUrlResult);
  // Until the full text arrives, the 1 MB preview shows with its partial-file notice.
  const fileContents = fullText ?? fileData?.contents ?? decodedText?.text ?? null;
  const fileTruncated =
    (fileData?.truncated === true && fullText === null) || decodedText?.truncated === true;
  const mediaSource: MediaActionsSource | undefined =
    environmentId !== null &&
    relativePath !== null &&
    assetPreview.resource !== null &&
    "path" in assetPreview.resource &&
    typeof assetPreview.resource.path === "string" &&
    (isImageFile || isVideoFile)
      ? {
          reference: mediaFileReference(assetPreview.resource.path, cwd),
          name: basename(relativePath),
          mimeType:
            mediaMimeTypeFromExtension(relativePath.slice(relativePath.lastIndexOf("."))) ??
            "application/octet-stream",
          environmentId,
          ...(threadId === null ? {} : { threadId }),
          resource: assetPreview.resource,
        }
      : undefined;
  const mediaActions = useMediaActions(mediaSource);
  const videoSource: MediaVideoPreviewSource | null =
    environmentId !== null &&
    relativePath !== null &&
    (assetPreview.resource?._tag === "media-file" ||
      assetPreview.resource?._tag === "draft-workspace-file")
      ? {
          type: "media",
          environmentId,
          resource: assetPreview.resource,
          name: basename(relativePath),
          mimeType: videoMimeType({ name: relativePath, mimeType: "" }) ?? "video/mp4",
          actionsSource: mediaSource,
        }
      : null;
  const previewUri =
    assetPreviewUri === null || previewRevision === 0
      ? assetPreviewUri
      : `${assetPreviewUri}${assetPreviewUri.includes("?") ? "&" : "?"}revision=${previewRevision}`;
  // Remounting the preview after a re-mint is what makes a failed asset URL retryable.
  const handleRetryPreview = () => {
    void assetPreview.refresh().finally(() => setPreviewRevision((current) => current + 1));
  };
  const canSelectText =
    resolvedActiveMode === "source" &&
    fileContents !== null &&
    // One selectable view lays out the whole text; past the 1 MB preview that stalls.
    fileContents.length <= 1024 * 1024;
  const selectingText = canSelectText && textSelectionPath === relativePath;
  usePreventRemove(selectingText, ({ data }) => {
    setTextSelectionPath(null);
    // The re-dispatched action skips this guard, so "Return to chat" still leaves in one tap.
    if (data.action.type !== "GO_BACK" && data.action.type !== "POP") {
      navigation.dispatch(data.action);
    }
  });
  const canQuoteLines =
    threadId !== null &&
    resolvedActiveMode === "source" &&
    relativePath !== null &&
    fileContents !== null &&
    !selectingText;
  const sourceCommentData = useMemo(() => {
    if (!canQuoteLines || relativePath === null || fileContents === null) {
      return {
        commentTargetsByRowId: new Map(),
        rowIdByCommentLineId: new Map(),
      };
    }
    return buildNativeSourceCommentData(
      relativePath,
      prepareSourceFileDocument(fileContents).lines,
    );
  }, [canQuoteLines, fileContents, relativePath]);
  const fileSelectionSection = useMemo(
    () =>
      canQuoteLines && relativePath !== null && fileContents !== null
        ? {
            id: `file:${relativePath}`,
            title: FILE_COMMENT_SECTION_TITLE,
            diff: fileContents,
          }
        : null,
    [canQuoteLines, fileContents, relativePath],
  );
  const canComment =
    threadId !== null &&
    targetPath !== null &&
    previewUri !== null &&
    resolvedActiveMode === "preview" &&
    (isImageFile || isVideoFile || isBrowserFile);
  const [regionPath, setRegionPath] = useState<string | null>(null);
  if (regionPath !== null && (!canComment || targetPath !== regionPath)) setRegionPath(null);
  const selectingRegion = canComment && regionPath === targetPath;
  const toggleRegion = () => setRegionPath(selectingRegion ? null : targetPath);
  const focused = useIsFocused();
  useHardwareKeyboardCommand(canComment && focused ? "preview.commentRegion" : [], toggleRegion);
  const [quotedToastCount, setQuotedToastCount] = useState(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- auto-dismisses the quote confirmation toast after a short delay
  useEffect(() => {
    if (quotedToastCount === 0) return;
    const timer = setTimeout(() => setQuotedToastCount(0), 2200);
    return () => clearTimeout(timer);
  }, [quotedToastCount]);
  const commentSelection = useReviewCommentSelectionController({
    environmentId: environmentId ?? undefined,
    threadId: threadId ?? undefined,
    selectedSection: fileSelectionSection,
    nativeReviewDiffData: sourceCommentData,
    selectionMode: "file",
    onQuoted: () => setQuotedToastCount((count) => count + 1),
  });

  const handleSelectFile = (path: string) => {
    const hostPath = directoryPath === null ? null : resolveWorkspaceFilePath(directoryPath, path);
    // A tree entry is already workspace-relative; resolving `~/` here would read it as home.
    const segments = fileRoutePathSegments(
      projectPanelPath(
        hostPath === null ? path : (resolveWorkspaceRelativeFilePath(cwd, hostPath) ?? hostPath),
      ),
    );
    // A draft has no thread. `ThreadFile` would stringify null and then wait forever for a
    // thread to resolve, so a draft stays on its own route and carries its workspace along.
    if (threadId === null) {
      navigation.dispatch(
        StackActions.push("NewTaskFile", {
          environmentId: String(environmentId),
          ...(cwd === null ? {} : { cwd }),
          projectName,
          path: segments,
        }),
      );
      return;
    }
    const destination = {
      environmentId: String(environmentId),
      threadId: String(threadId),
      path: segments,
    };
    openFile(destination, directoryPath !== null ? "push" : "navigate");
  };
  const renderInspector = () =>
    fileInspector.supported && environmentId !== null && cwd !== null ? (
      <ThreadFileNavigatorPane
        cwd={directoryPath ?? cwd}
        environmentId={environmentId}
        projectName={directoryPath ?? projectName}
        selectedPath={
          directoryPath === null && relativePath !== null ? projectEntryPath(relativePath) : null
        }
        onSelectFile={(path) => {
          if (directoryPath !== null) entriesQuery.selectPath(path);
          handleSelectFile(path);
        }}
      />
    ) : undefined;
  const inspector = showFileNavigator ? (
    <Inspector
      content={{
        active: "files",
        resetKeys: [threadId, cwd],
        panes: [{ key: "files", render: renderInspector }],
      }}
    />
  ) : null;
  const withInspector = (content: ReactNode) => (
    <>
      {inspector}
      {content}
    </>
  );

  const fileMenuActions = (() => {
    if (relativePath === null) return [];
    const canToggleMode = canPreview && !isImageFile && !isVideoFile && !isAudioFile && !isEpubFile;
    return [
      canToggleMode
        ? ({
            id: "preview",
            title: filePreviewDelimiter({ name: relativePath })
              ? gt({ context: "file view mode" })`Table`
              : gt({ context: "file view mode" })`Preview`,
            icon: filePreviewDelimiter({ name: relativePath }) ? "tablecells" : "eye",
            inline: true,
            onPress: () => setModeOverride({ path: relativePath, mode: "preview" }),
          } as const)
        : null,
      canToggleMode
        ? ({
            id: "source",
            title: gt({ context: "file view mode, raw source text" })`Source`,
            icon: "doc.text",
            inline: true,
            onPress: () => setModeOverride({ path: relativePath, mode: "source" }),
          } as const)
        : null,
      resolvedActiveMode === "source"
        ? ({
            id: "word-wrap",
            title: appearance.codeWordBreak ? gt`Disable word wrap` : gt`Enable word wrap`,
            icon: "text.alignleft",
            inline: false,
            onPress: () => setCodeWordBreak(!appearance.codeWordBreak),
          } as const)
        : null,
      canSelectText
        ? ({
            id: "select-text",
            title: selectingText ? gt`Done selecting` : gt`Select text`,
            icon: "character.cursor.ibeam",
            inline: false,
            onPress: () => setTextSelectionPath(selectingText ? null : relativePath),
          } as const)
        : null,
      environmentId !== null && threadId !== null
        ? ({
            id: "reference",
            title: gt`Reference in message`,
            icon: "at",
            inline: false,
            onPress: () =>
              insertMessageReference(
                { environmentId, threadId },
                { type: "file", environmentId, path: relativePath },
                messages,
              ),
          } as const)
        : null,
      ...(mediaSource
        ? mediaActions.actions
            .filter(({ id }) => id !== "open-file")
            .map((action) => ({
              id: action.id,
              title: action.title,
              icon:
                action.id === "save"
                  ? ("square.and.arrow.up" as const)
                  : action.id === "save-to-library"
                    ? ("tray.and.arrow.down" as const)
                    : ("doc.on.doc" as const),
              inline: false,
              onPress: action.run,
            }))
        : [
            {
              id: "copy-path",
              title: gt`Copy path`,
              icon: "doc.on.doc",
              inline: false,
              onPress: () =>
                copyTextWithHaptic(
                  formatFilePathForClipboard(
                    relativePath,
                    resolvePathLinkTarget(relativePath, cwd ?? ""),
                  ),
                ),
            } as const,
          ]),
      fileContents !== null
        ? ({
            id: "copy-contents",
            title: fileTruncated ? gt`Copy preview` : gt`Copy contents`,
            icon: "doc.on.doc",
            inline: false,
            onPress: () => copyTextWithHaptic(fileContents),
          } as const)
        : null,
      // A workspace path is literal: # and ? belong to the file name, not to a URL.
      filePreviewKind({ name: relativePath }) === "pdf" && previewUri !== null
        ? ({
            id: "open-pdf",
            title: gt`Open PDF`,
            icon: "arrow.up.left.and.arrow.down.right",
            inline: false,
            onPress: () =>
              setFullScreenPreview({
                kind: "pdf",
                uri: previewUri,
                name: basename(relativePath),
                ...(environmentId !== null && assetPreview.resource !== null
                  ? {
                      actionsSource: {
                        name: basename(relativePath),
                        mimeType: "application/pdf",
                        environmentId,
                        resource: assetPreview.resource,
                      },
                    }
                  : {}),
              }),
          } as const)
        : null,
      isBrowserFile && typeof assetPreviewUri === "string"
        ? ({
            id: "open-browser",
            title: Platform.OS === "ios" ? gt`Open in Safari` : gt`Open in browser`,
            icon: "safari",
            inline: false,
            onPress: () => tryOpenExternalUrl(assetPreviewUri, "file-preview"),
          } as const)
        : null,
      resolvedActiveMode === "preview" &&
      (isBrowserFile || isImageFile || isVideoFile || isAudioFile || isEpubFile)
        ? ({
            id: "refresh",
            title: gt({ context: "verb, reloads the file" })`Refresh`,
            icon: "arrow.clockwise",
            inline: false,
            onPress: async () => {
              if (isVideoFile || isAudioFile || isEpubFile) await assetPreview.refresh();
              setPreviewRevision((current) => current + 1);
            },
          } as const)
        : null,
    ].filter((action) => action !== null);
  })();

  const handleReturnToThread = () => {
    if (environmentId !== null && threadId !== null) {
      const { action, revealInspector } = fileReturnToThread(navigation.getState(), {
        environmentId: String(environmentId),
        threadId: String(threadId),
      });
      navigation.dispatch(action);
      // The split keeps its inspector params, so its reveal effect won't undo "Hide file navigator".
      if (revealInspector) showInspector();
    }
  };
  const handleBack = () => {
    if (props.markdown) return props.markdown.close();
    if (navigation.canGoBack()) {
      navigation.goBack();
      return;
    }
    handleReturnToThread();
  };

  if (environmentId === null || (threadId !== null && selectedThread === null)) {
    return withInspector(
      <LoadingScreen message={gt`Opening file...`} messagePlacement="above-spinner" />,
    );
  }

  if (!canReadFiles) {
    if (fileAccess.isPending) {
      return withInspector(
        <LoadingScreen message={gt`Checking file access...`} messagePlacement="above-spinner" />,
      );
    }
    return withInspector(
      <FilesUnavailable
        detail={fileAccess.error ?? gt`This connection cannot read host files.`}
        onBack={handleBack}
      />,
    );
  }
  if (cwd === null) {
    return withInspector(<FilesUnavailable onBack={handleBack} />);
  }

  if (relativePath === null) {
    return withInspector(
      <FilesUnavailable
        title={gt`File unavailable`}
        detail={gt`This file path is invalid.`}
        onBack={handleBack}
      />,
    );
  }

  if (metadataPending) {
    return withInspector(
      <LoadingScreen message={gt`Opening file...`} messagePlacement="above-spinner" />,
    );
  }
  if (directoryPath !== null) {
    return withInspector(
      <View className="flex-1 bg-sheet">
        <FilesBrowserHeader
          projectName={directoryPath}
          searchQuery={searchQuery}
          onSearchQueryChange={setSearchQuery}
          onRefresh={entriesQuery.refresh}
          onBack={handleBack}
        />
        <ScreenContent avoidsKeyboard>
          <FileTreeBrowser
            key={JSON.stringify([environmentId, directoryPath])}
            revealSelection={entriesQuery.revealSelection}
            expandedPaths={entriesQuery.expandedPaths}
            setExpandedPaths={entriesQuery.setExpandedPaths}
            entries={entriesQuery.entries}
            loadingDirectories={entriesQuery.loadingDirectories}
            onLoadDirectory={entriesQuery.loadDirectory}
            error={entriesQuery.error}
            isPending={entriesQuery.isPending}
            isRefreshing={entriesQuery.isRefreshing}
            searchQuery={searchQuery}
            searchResultPaths={entriesQuery.searchResultPaths}
            searchTruncated={entriesQuery.searchTruncated}
            selectedPath={entriesQuery.selectedPath}
            onRefresh={entriesQuery.refresh}
            onSelectFile={(path) => {
              entriesQuery.selectPath(path);
              handleSelectFile(path);
            }}
            bottomPadding={bottomInset}
          />
          <FilesToolbarBottomFade />
        </ScreenContent>
      </View>,
    );
  }

  const headerSubtitle = fileHeaderSubtitle(projectName, projectEntryPath(relativePath));

  return withInspector(
    <View className="flex-1 bg-sheet">
      <FileHeader
        title={basename(relativePath)}
        subtitle={headerSubtitle}
        activeMode={resolvedActiveMode}
        fileInspectorSupported={showFileNavigator}
        onToggleRegion={canComment ? toggleRegion : undefined}
        selectingRegion={selectingRegion}
        markdown={props.markdown}
        onBack={handleBack}
        onReturnToThread={handleReturnToThread}
        actions={fileMenuActions}
      />
      <ScreenContent>
        <FileContent
          key={previewKey}
          activeMode={resolvedActiveMode}
          cwd={cwd}
          environmentId={environmentId}
          previewUri={previewUri}
          previewFailure={assetPreview._tag === "Failure" ? assetPreview.reason : null}
          onRetryPreview={handleRetryPreview}
          videoSource={videoSource}
          videoPlayerRef={mediaActions.setVideoPlayer}
          mediaSource={mediaSource}
          resolveVideoUri={assetPreview.refresh}
          fileContents={fileContents}
          fileError={decodedTextPending ? null : fileQuery.error}
          initialLine={targetLine}
          relativePath={relativePath}
          threadId={threadId}
          truncated={fileTruncated}
          progress={decodedTextPending ? attachmentProgress(decodedTextUrl?.url ?? null) : progress}
          selectable={selectingText}
          selectedRowIds={canQuoteLines ? commentSelection.selectedRowIds : undefined}
          onPressLine={
            canQuoteLines
              ? ({ rowId, gesture }) => commentSelection.pressLine(rowId, gesture)
              : undefined
          }
          onRefresh={() => {
            setFileRefreshCount((count) => count + 1);
            return fileQuery.refresh();
          }}
        />
        {selectingRegion ? (
          <RegionComment
            threadRef={{ environmentId, threadId }}
            path={targetPath}
            onClose={() => setRegionPath(null)}
            onAttached={() => setQuotedToastCount((count) => count + 1)}
          />
        ) : null}
        {canQuoteLines ? (
          <ReviewSelectionActionBar
            bottomInset={insets.bottom}
            action={commentSelection.selectionAction}
            onClear={commentSelection.clearSelection}
          />
        ) : null}
      </ScreenContent>
      <FilePreviewModal
        source={fullScreenPreview}
        onRequestClose={() => setFullScreenPreview(null)}
      />
      {quotedToastCount > 0 ? (
        <View
          pointerEvents="none"
          className="absolute inset-x-6 z-50"
          style={{ bottom: insets.bottom + 12 }}
        >
          <Toast message={gt`Quoted in draft`} singleLine />
        </View>
      ) : Platform.OS === "ios" && mediaActions.saved ? (
        <View
          pointerEvents="none"
          className="absolute inset-x-6 z-50"
          style={{ bottom: insets.bottom + 12 }}
        >
          <Toast message={gt`Saved to Photos`} singleLine />
        </View>
      ) : null}
    </View>,
  );
}
