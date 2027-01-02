import type { VideoPlayerView as NativeVideoPlayerView } from "app-t3uikit";
import { projectEntryPath, projectPanelPath } from "@t3tools/client-runtime/project-entry-path";
import { useAtomValue } from "@effect/atom-react";
import type { AssetResource } from "@t3tools/contracts/assets";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { ProjectReadFileError } from "@t3tools/contracts/project";
import { filePreviewDelimiter, parseDelimitedPreview } from "@t3tools/shared/delimitedPreview";
import { resolveMarkdownLinkPath } from "@t3tools/shared/fileLinks";
import { filePreviewKind, isWorkspaceImagePreviewPath } from "@t3tools/shared/filePreview";
import {
  fileBasename,
  isAbsolutePath,
  isWindowsAbsolutePath,
  resolveWorkspaceFilePath,
  workspaceRelativeFilePath,
} from "@t3tools/shared/path";
import {
  buildReviewCommentTarget,
  FILE_COMMENT_SECTION_TITLE,
  formatReviewSelectedRangeLabel,
  getSelectedReviewCommentLines,
} from "@t3tools/shared/reviewCommentFormat";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg, part, plural } from "gt-i18n";
import { useEffect, useMemo, useRef, useState } from "react";
import { Platform } from "nitro-ui-core";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import {
  SplitInspector,
  type SplitInspectorConfig,
  useCanUseSplitInspector,
  useOptionalSplitView,
} from "../../navigation/splitView.ts";
import { copyText } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { refreshAssetUrl, useAssetUrl, useAssetUrlState } from "../../state/assets.ts";
import { useFilesystemReadAccess } from "../../state/filesystem.ts";
import { formatQueryError } from "../../state/forge.ts";
import { useOptionalAtomValue } from "../../state/optionalAtom.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { addReviewComment } from "../../state/reviewComments.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { type MenuItem, NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useFloatingBottom, useListBottomPadding } from "../../ui/bottomInsets.ts";
import { useSafeArea } from "../../ui/safeArea.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import { useTheme } from "../../ui/theme.ts";
import { alert } from "../../ui/uikit.ts";
import { ListMessage } from "../forge/ForgeUI.tsx";
import {
  EMPTY_REVIEW_COMMENT_SELECTION,
  isSameReviewCommentSelectionScope,
  reviewCommentSelectionAtom,
} from "../review/reviewCommentSelection.ts";
import { MessageMarkdown } from "../thread/MessageMarkdown.tsx";
import { AudioFilePreview } from "./AudioFilePreview.tsx";
import { DelimitedFilePreview } from "./DelimitedFilePreview.tsx";
import { EpubFilePreview } from "./EpubFilePreview.tsx";
import { FittedImage, shareWorkspaceFile, urlMenuItems } from "./FilePreviews.tsx";
import { HtmlFilePreview } from "./HtmlFilePreview.tsx";
import { ThreadFilesBrowser, ThreadFilesInspectorPane } from "./FilesScreen.tsx";
import { PdfFilePreview } from "./PdfFilePreview.tsx";
import {
  buildSourceCommentLines,
  sourceLineRowId,
  SourceView,
  splitSourceFileLines,
} from "./SourceView.tsx";
import { SvgFilePreview } from "./SvgFilePreview.tsx";
import { useThreadWorkspace } from "./threadWorkspace.ts";
import { VideoFilePreview } from "./VideoFilePreview.tsx";
import { ZipArchiveView } from "./ZipArchiveView.tsx";
import { isZipFile } from "./zipFile.ts";

const isProjectReadFileError = Schema.is(ProjectReadFileError);

type AssetViewKind = "image" | "pdf" | "video" | "audio" | "epub" | "zip";
type TextView = "text" | "markdown" | "svg" | "html";
type FileView = AssetViewKind | TextView;

const IDLE_FILE_ATOM = Atom.make(AsyncResult.initial());

function fileView(path: string): FileView {
  if (/\.svg$/i.test(path)) return "svg";
  if (isZipFile({ name: path })) return "zip";
  const kind = filePreviewKind({ name: path });
  if (isWorkspaceImagePreviewPath(path)) return "image";
  if (kind === "pdf" || /\.pdf$/i.test(path)) return "pdf";
  if (kind === "video") return "video";
  if (kind === "audio") return "audio";
  if (kind === "epub") return "epub";
  if (kind === "markdown") return "markdown";
  if (kind === "html") return "html";
  return "text";
}

function isAssetView(view: FileView): view is AssetViewKind {
  return view !== "text" && view !== "markdown" && view !== "svg" && view !== "html";
}

/** What the server may sign for `path`: video and audio, or files outside the workspace, as media. */
function workspaceAssetResource(
  threadRef: ScopedThreadRef,
  cwd: string,
  path: string,
): AssetResource {
  const kind = filePreviewKind({ name: path });
  return {
    _tag:
      kind === "video" || kind === "audio" || isAbsolutePath(path)
        ? "media-file"
        : "workspace-file",
    threadId: threadRef.threadId,
    path: resolveWorkspaceFilePath(path, cwd),
  };
}

/**
 * Whether `path` is a folder, which a link does not say. The viewer's own read tells, so opening a
 * file asks nothing more; media and HTML previews are read only once the host refuses their URL.
 */
function useIsFolder(
  threadRef: ScopedThreadRef,
  cwd: string | null,
  path: string,
  rendersHtml: boolean,
): boolean {
  const view = fileView(path);
  const resource =
    cwd !== null && (isAssetView(view) || (view === "html" && rendersHtml))
      ? workspaceAssetResource(threadRef, cwd, path)
      : null;
  const asset = useAssetUrlState(threadRef.environmentId, resource);
  const read = useOptionalAtomValue(
    cwd !== null && (resource === null || asset._tag === "Failure")
      ? projectEnvironment.readFile({
          environmentId: threadRef.environmentId,
          input: { cwd, relativePath: path },
        })
      : null,
  );
  const [folder, setFolder] = useState<string | null>(null);
  const error = read?._tag === "Failure" ? Cause.squash(read.cause) : null;
  // A dropped connection fails the read too, so only the host's answer closes an open folder.
  let next = folder === path ? folder : null;
  if (asset._tag === "Success" || read?._tag === "Success") next = null;
  else if (isProjectReadFileError(error)) next = error.failure === "path_not_file" ? path : null;
  if (next !== folder) setFolder(next);
  return next !== null;
}

/**
 * apps/mobile's ThreadFile: full rich in-app viewer for source, Markdown, CSV/TSV, SVG,
 * pinch-zoomable images, PDF, Video, Audio, EPUB, HTML, and ZIP archives.
 */
export function ThreadFileScreen() {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes, "ThreadFile">>();
  const params = useRoute().params as DetailRoutes["ThreadFile"];
  const [threadRef] = useState<ScopedThreadRef>(() => ({
    environmentId: params.environmentId,
    threadId: params.threadId,
  }));
  const { cwd, projectName } = useThreadWorkspace(threadRef);
  const access = useFilesystemReadAccess(params.environmentId);
  const theme = useTheme();
  const m = useMessages();
  const canUseInspector = useCanUseSplitInspector();
  const split = useOptionalSplitView();
  const targetPath = cwd === null ? null : resolveMarkdownLinkPath(params.path, cwd);
  const isFolder = useIsFolder(
    threadRef,
    access.canReadFiles ? cwd : null,
    params.path,
    params.line === undefined,
  );
  const title = fileBasename(params.path);
  const entryPath = projectEntryPath(params.path);
  const parent = entryPath.includes("/") ? entryPath.slice(0, entryPath.lastIndexOf("/")) : "";
  const subtitle = isAbsolutePath(params.path)
    ? parent
    : [projectName, parent].filter(Boolean).join(" · ");

  const inspectorConfig = useMemo<SplitInspectorConfig | null>(
    () =>
      !canUseInspector || cwd === null
        ? null
        : {
            active: "files",
            revision: params.path,
            panes: [
              {
                key: "files",
                title: m(msg({ context: "screen title, workspace files" })`Files`),
                render: () => (
                  <ThreadFilesInspectorPane
                    environmentId={threadRef.environmentId}
                    threadId={threadRef.threadId}
                    initialDirectory={isAbsolutePath(params.path) ? "" : parent}
                    selectedPath={params.path}
                    onSelectFile={(nextPath) =>
                      navigation.setParams({ path: nextPath, line: undefined })
                    }
                  />
                ),
              },
            ],
          },
    [canUseInspector, cwd, m, navigation, params.path, parent, threadRef],
  );
  const onToggleFilesInspector =
    inspectorConfig === null || split === null
      ? undefined
      : () => {
          if (split.isInspectorVisible) split.hideInspector();
          else split.showInspector();
        };

  const blocked = !access.canReadFiles
    ? access.isPending
      ? { icon: "ellipsis", title: m(msg("Checking file access...")), detail: "" }
      : {
          icon: "lock",
          title: m(msg("File unavailable")),
          detail: access.error ?? m(msg("This connection cannot read host files.")),
        }
    : cwd === null
      ? {
          icon: "folder",
          title: m(msg("File unavailable")),
          detail: m(msg("This thread does not have an active workspace path.")),
        }
      : null;
  if (blocked !== null || cwd === null) {
    return (
      <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
        <NavigationBar title={{ text: title, subtitle }} />
        <ListMessage
          {...(blocked ?? { icon: "ellipsis", title: m(msg("Opening file...")), detail: "" })}
        />
      </View>
    );
  }
  if (targetPath !== null && (isFolder || workspaceRelativeFilePath(targetPath, cwd) === ".")) {
    return (
      <ThreadFilesBrowser
        {...threadRef}
        initialDirectory=""
        linkedDirectory={targetPath}
        onOpenFile={(entry) => {
          const file = resolveMarkdownLinkPath(entry, targetPath);
          const relative = workspaceRelativeFilePath(file, cwd);
          navigation.push("ThreadFile", {
            ...threadRef,
            path: relative === null ? file : projectPanelPath(relative),
          });
        }}
      />
    );
  }
  const view = fileView(params.path);
  const fileProps = {
    threadRef,
    cwd,
    path: params.path,
    title,
    subtitle,
    onToggleFilesInspector,
  };
  return (
    <>
      {canUseInspector ? <SplitInspector config={inspectorConfig} /> : null}
      {isAssetView(view) ? (
        <AssetFile key={params.path} {...fileProps} view={view} />
      ) : (
        <TextFile
          key={params.path}
          {...fileProps}
          kind={view}
          {...(params.line === undefined ? {} : { line: params.line })}
        />
      )}
    </>
  );
}

interface FileProps {
  readonly threadRef: ScopedThreadRef;
  readonly cwd: string;
  readonly path: string;
  readonly title: string;
  readonly subtitle: string;
  readonly onToggleFilesInspector: (() => void) | undefined;
}

/** A binary, media, archive, or document file shown through its signed URL. */
function AssetFile(props: FileProps & { readonly view: AssetViewKind }) {
  const [player, setPlayer] = useState<NativeVideoPlayerView | null>(null);
  const theme = useTheme();
  const m = useMessages();
  const url = useAssetUrl(
    props.threadRef.environmentId,
    workspaceAssetResource(props.threadRef, props.cwd, props.path),
  );
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{ text: props.title, subtitle: props.subtitle }}
        {...(props.onToggleFilesInspector === undefined
          ? {}
          : {
              actions: {
                items: [{ id: "files", title: m(msg("Files")), systemImage: "sidebar.right" }],
                onSelect: props.onToggleFilesInspector,
              },
            })}
        menu={{
          title: m(msg("File actions")),
          items: [
            {
              id: "copy-path",
              title: m(msg("Copy path")),
              icon: "doc.on.doc",
              onPress: () => copyText(props.path),
            },
            ...urlMenuItems(
              url,
              m,
              props.view === "image" || props.view === "video" ? { name: props.title } : undefined,
              player,
            ),
          ],
        }}
      />
      {props.view === "image" ? (
        <FittedImage url={url} />
      ) : props.view === "pdf" ? (
        <PdfFilePreview url={url} />
      ) : props.view === "video" ? (
        <VideoFilePreview playerRef={setPlayer} url={url} media={{ name: props.title }} />
      ) : props.view === "audio" ? (
        <AudioFilePreview url={url} />
      ) : props.view === "epub" ? (
        <EpubFilePreview url={url} name={props.title} />
      ) : (
        <ZipArchiveView name={props.title} url={url} />
      )}
    </View>
  );
}

/** A text file as highlighted source, Markdown, CSV/TSV table, or SVG vector preview. */
function TextFile(props: FileProps & { readonly kind: TextView; readonly line?: number }) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const insets = useSafeArea("left", "right");
  const markdownBottomPadding = useListBottomPadding(32);
  const sourceBarBottom = useFloatingBottom(12);
  const actionBarBottom = useFloatingBottom(16);
  const { threadRef, cwd, path } = props;
  const [rendered, setRendered] = useState(props.line === undefined);
  const defaultWordWrap = useAtomValue(preferencesAtom, (p) => p.codeWordBreak);
  const [wordWrapOverride, setWordWrapOverride] = useState<boolean | null>(null);
  const wordWrap = wordWrapOverride ?? defaultWordWrap;
  const setWordWrap = (update: (current: boolean) => boolean) =>
    setWordWrapOverride((current) => update(current ?? defaultWordWrap));
  const fileAtom = projectEnvironment.readFile({
    environmentId: threadRef.environmentId,
    input: { cwd, relativePath: path },
  });
  const previewsHtml = props.kind === "html" && rendered;
  const htmlUrl = useAssetUrl(
    threadRef.environmentId,
    previewsHtml ? workspaceAssetResource(threadRef, cwd, path) : null,
  );
  // The HTML preview loads the file itself; its source is read only when shown.
  const fileResult: Atom.Type<typeof fileAtom> = useAtomValue(
    previewsHtml ? IDLE_FILE_ATOM : fileAtom,
  );
  const file = AsyncResult.getOrElse(fileResult, () => null);
  const delimiter = filePreviewDelimiter({ name: path });
  const table =
    file && delimiter
      ? parseDelimitedPreview(file.contents, delimiter, { inputComplete: !file.truncated })
      : null;
  const hasRenderedView =
    props.kind === "markdown" || props.kind === "svg" || props.kind === "html" || table !== null;
  const showsSource = !hasRenderedView || !rendered;
  const sourceCommentLines = useMemo(
    () =>
      file !== null && showsSource
        ? buildSourceCommentLines(splitSourceFileLines(file.contents))
        : [],
    [file, showsSource],
  );
  const selectionScope =
    file !== null && showsSource
      ? {
          key: JSON.stringify([threadRef.environmentId, threadRef.threadId, `file:${path}`]),
          content: file.contents,
        }
      : null;
  const storedSelection = useAtomValue(reviewCommentSelectionAtom);
  const selection = isSameReviewCommentSelectionScope(storedSelection.scope, selectionScope)
    ? storedSelection
    : EMPTY_REVIEW_COMMENT_SELECTION;
  const activeTarget = selection.target;
  const selectedRowIds = activeTarget
    ? getSelectedReviewCommentLines(activeTarget).map((line) => line.id)
    : selection.pending
      ? [selection.pending.rowId]
      : [];
  const [quotedCount, setQuotedCount] = useState(0);
  useEffect(() => {
    if (quotedCount === 0) return;
    const timer = setTimeout(() => setQuotedCount(0), 2200);
    return () => clearTimeout(timer);
  }, [quotedCount]);
  const clearSelection = () =>
    appAtomRegistry.set(reviewCommentSelectionAtom, EMPTY_REVIEW_COMMENT_SELECTION);
  const onPressSourceLine = (rowId: string, gesture: "tap" | "longPress") => {
    if (selectionScope === null || sourceCommentLines.length === 0) return;
    const match = /^source-line:(\d+)$/.exec(rowId);
    if (!match) return;
    const lineIndex = Number(match[1]);
    if (lineIndex < 0 || lineIndex >= sourceCommentLines.length) return;
    const anchor = {
      sectionId: `file:${path}`,
      sectionTitle: FILE_COMMENT_SECTION_TITLE,
      filePath: path,
      lines: sourceCommentLines,
      lineIndex,
      rowId: sourceLineRowId(lineIndex),
    };
    const pendingRange = selection.pending;
    if (gesture === "longPress" || pendingRange === null || pendingRange.filePath !== path) {
      appAtomRegistry.set(reviewCommentSelectionAtom, {
        scope: selectionScope,
        target: buildReviewCommentTarget(anchor, lineIndex, lineIndex),
        pending: anchor,
      });
      return;
    }
    if (
      activeTarget !== null &&
      activeTarget.startIndex === lineIndex &&
      activeTarget.endIndex === lineIndex
    ) {
      clearSelection();
      return;
    }
    appAtomRegistry.set(reviewCommentSelectionAtom, {
      scope: selectionScope,
      target: buildReviewCommentTarget(pendingRange, pendingRange.lineIndex, lineIndex),
      pending: pendingRange,
    });
  };
  const quoteSelection = () => {
    if (activeTarget === null) return;
    if (!addReviewComment(threadRef, activeTarget, "")) {
      alert(
        m(msg("Too many context items")),
        m(msg("Remove some context from the draft and try again.")),
      );
      return;
    }
    clearSelection();
    setQuotedCount((count) => count + 1);
  };
  const commentSelection = () => {
    if (activeTarget === null) return;
    navigation.push("ThreadReviewComment", { ...threadRef });
  };
  const quoteIcon = Platform.OS === "ios" ? "quote.bubble" : "text.bubble";
  const absolutePath = resolveWorkspaceFilePath(path, cwd);
  const slash = absolutePath.lastIndexOf("/");
  const separator = isWindowsAbsolutePath(absolutePath)
    ? Math.max(slash, absolutePath.lastIndexOf("\\"))
    : slash;
  const fileDirectory = separator > 0 ? absolutePath.slice(0, separator) : cwd;

  const isBinaryFile =
    fileResult._tag === "Failure" &&
    (() => {
      const error = Cause.squash(fileResult.cause);
      return isProjectReadFileError(error) && error.failure === "binary_file";
    })();

  const saveScope = JSON.stringify([threadRef.environmentId, threadRef.threadId, cwd, path]);
  const saveRequestRef = useRef<{ scope: string; controller: AbortController } | null>(null);
  const [savingScope, setSavingScope] = useState<string | null>(null);
  const saving = savingScope === saveScope;
  useEffect(
    () => () => {
      const current = saveRequestRef.current;
      if (current?.scope === saveScope) {
        saveRequestRef.current = null;
        current.controller.abort();
      }
    },
    [saveScope],
  );
  const saveWorkspaceFile = () => {
    if (saveRequestRef.current?.scope === saveScope) return;
    saveRequestRef.current?.controller.abort();
    const controller = new AbortController();
    saveRequestRef.current = { scope: saveScope, controller };
    setSavingScope(saveScope);
    void (async () => {
      try {
        const url = await refreshAssetUrl(threadRef.environmentId, {
          _tag: "media-file",
          threadId: threadRef.threadId,
          path: absolutePath,
          disposition: "attachment",
        });
        if (controller.signal.aborted) return;
        if (url === null) {
          alert(
            m(msg("Could not save file")),
            m(msg("The file could not be loaded. Reconnect and try again.")),
          );
          return;
        }
        await shareWorkspaceFile(url, props.title, m, controller.signal);
      } finally {
        if (saveRequestRef.current?.controller === controller) {
          saveRequestRef.current = null;
          setSavingScope((current) => (current === saveScope ? null : current));
        }
      }
    })();
  };

  const fileError =
    fileResult._tag === "Failure" && !isBinaryFile ? formatQueryError(fileResult.cause) : null;

  const menu: MenuItem[] = [
    ...(hasRenderedView
      ? [
          {
            id: "preview",
            title: m(msg({ context: "file view mode" })`Preview`),
            icon: "eye",
            selected: rendered,
            onPress: () => setRendered(true),
          },
          {
            id: "source",
            title: m(msg({ context: "file view mode, raw source text" })`Source`),
            icon: "doc.text",
            selected: !rendered,
            onPress: () => setRendered(false),
          },
        ]
      : []),
    ...(showsSource
      ? [
          {
            id: "word-wrap",
            title: wordWrap ? m(msg("Disable word wrap")) : m(msg("Enable word wrap")),
            icon: "text.alignleft",
            onPress: () => setWordWrap((wrap) => !wrap),
          },
        ]
      : []),
    ...(!(previewsHtml && htmlUrl !== null)
      ? [
          {
            id: "save-file",
            title: saving ? m(msg("Preparing file…")) : m(msg("Save or share")),
            icon: "tray.and.arrow.down",
            onPress: saveWorkspaceFile,
          },
        ]
      : []),
    {
      id: "copy-path",
      title: m(msg("Copy path")),
      icon: "doc.on.doc",
      onPress: () => copyText(path),
    },
    ...(previewsHtml ? urlMenuItems(htmlUrl, m) : []),
    ...(file === null
      ? []
      : [
          {
            id: "copy-contents",
            title: file.truncated ? m(msg("Copy preview")) : m(msg("Copy contents")),
            icon: "doc.on.doc",
            onPress: () => copyText(file.contents),
          },
        ]),
  ];
  const refresh = () => appAtomRegistry.refresh(fileAtom);

  const body = (() => {
    if (isBinaryFile && file === null) {
      return (
        <View
          layout={{
            flex: 1,
            justifyContent: "center",
            alignItems: "center",
            gap: 16,
            paddingLeft: insets.left + 24,
            paddingRight: insets.right + 24,
          }}
        >
          <ListMessage
            icon="doc"
            title={m(msg("No preview for this file"))}
            detail={m(
              msg(
                "This file type can't be shown on mobile. Save or share it to open it in another app.",
              ),
            )}
          />
          <Button
            label={saving ? m(msg("Preparing file…")) : m(msg("Save or share"))}
            icon="tray.and.arrow.down"
            tone="primary"
            disabled={saving}
            onPress={saveWorkspaceFile}
          />
        </View>
      );
    }
    if (fileError !== null && file === null) {
      return (
        <ListMessage
          icon="exclamationmark.triangle"
          title={m(msg("File unavailable"))}
          detail={fileError}
        />
      );
    }
    if (previewsHtml) return <HtmlFilePreview url={htmlUrl} />;
    if (file === null) return <ListMessage icon="ellipsis" title={m(msg("Loading file..."))} />;
    if (props.kind === "svg" && rendered) {
      return <SvgFilePreview svg={file.contents} />;
    }
    if (table !== null && rendered) {
      return <DelimitedFilePreview table={table} />;
    }
    if (props.kind === "markdown" && rendered) {
      return (
        <ScrollView>
          <ScrollViewContent
            layout={{
              paddingTop: 12,
              paddingBottom: markdownBottomPadding,
              paddingLeft: insets.left + 16,
              paddingRight: insets.right + 16,
            }}
          >
            <MessageMarkdown threadRef={threadRef} text={file.contents} directory={fileDirectory} />
          </ScrollViewContent>
        </ScrollView>
      );
    }
    return (
      <View layout={{ flex: 1, paddingLeft: insets.left, paddingRight: insets.right }}>
        <SourceView
          path={path}
          contents={file.contents}
          wordWrap={wordWrap}
          {...(file.truncated
            ? { notice: m(msg("Preview limited to the first 1 MB of a truncated file.")) }
            : {})}
          {...(props.line === undefined ? {} : { initialLine: props.line })}
          selectedRowIds={selectedRowIds}
          onPressLine={onPressSourceLine}
          extraBottomInset={activeTarget !== null ? 120 : 0}
          refreshing={fileResult.waiting}
          onRefresh={refresh}
        />
      </View>
    );
  })();

  return (
    <View
      layout={{ flex: 1 }}
      style={{ background: showsSource && file !== null ? theme.codeBackground : theme.screen }}
    >
      <NavigationBar
        title={{ text: props.title, subtitle: props.subtitle }}
        {...(props.onToggleFilesInspector === undefined
          ? {}
          : {
              actions: {
                items: [{ id: "files", title: m(msg("Files")), systemImage: "sidebar.right" }],
                onSelect: props.onToggleFilesInspector,
              },
            })}
        menu={{ title: m(msg("File actions")), items: menu }}
      />
      {body}
      {showsSource && activeTarget !== null ? (
        <View
          layout={{
            position: "absolute",
            left: insets.left + 16,
            right: insets.right + 16,
            bottom: sourceBarBottom,
            gap: 10,
            paddingLeft: 14,
            paddingRight: 14,
            paddingTop: 10,
            paddingBottom: 12,
          }}
          style={{ background: theme.groupedCard, cornerRadius: 24 }}
        >
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Text
              fontSize={13}
              fontWeight="semibold"
              color={theme.foreground}
              numberOfLines={1}
              iosRenderer="label"
            >
              {formatReviewSelectedRangeLabel(activeTarget)}
            </Text>
            <Text
              fontSize={13}
              color={theme.secondary}
              numberOfLines={1}
              iosRenderer="label"
              layout={{ flex: 1 }}
            >
              {activeTarget.startIndex === activeTarget.endIndex
                ? m(msg("Tap another line to select a range"))
                : m(
                    msg`${plural(
                      { count: activeTarget.endIndex - activeTarget.startIndex + 1 },
                      {
                        one: part`${{ count: activeTarget.endIndex - activeTarget.startIndex + 1 }} line`,
                        other: part`${{ count: activeTarget.endIndex - activeTarget.startIndex + 1 }} lines`,
                      },
                    )}`,
                  )}
            </Text>
            <Pressable
              onPress={clearSelection}
              accessibilityTitle={m(msg("Clear line selection"))}
              layout={{ width: 32, height: 32, alignItems: "center", justifyContent: "center" }}
            >
              <Icon name="xmark" size={14} color={theme.secondary} />
            </Pressable>
          </View>
          <View layout={{ flexDirection: "row", gap: 8 }}>
            <View layout={{ flex: 1 }}>
              <Button
                label={m(msg({ context: "verb, quotes selected code into the prompt" })`Quote`)}
                icon={quoteIcon}
                tone="primary"
                compact
                fullWidth
                onPress={quoteSelection}
              />
            </View>
            <View layout={{ flex: 1 }}>
              <Button
                label={m(msg({ context: "verb, adds a comment on selected code" })`Comment`)}
                icon="text.bubble"
                tone="secondary"
                compact
                fullWidth
                onPress={commentSelection}
              />
            </View>
          </View>
        </View>
      ) : quotedCount > 0 ? (
        <View
          layout={{
            position: "absolute",
            left: insets.left + 24,
            right: insets.right + 24,
            bottom: actionBarBottom,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            gap: 8,
            paddingLeft: 16,
            paddingRight: 16,
            paddingTop: 10,
            paddingBottom: 10,
          }}
          style={{ background: theme.groupedCard, cornerRadius: 22 }}
        >
          <Icon name="checkmark.circle" size={16} color={theme.foreground} />
          <Text fontSize={14} fontWeight="medium" color={theme.foreground} iosRenderer="label">
            {m(msg("Quoted in draft"))}
          </Text>
        </View>
      ) : null}
    </View>
  );
}
