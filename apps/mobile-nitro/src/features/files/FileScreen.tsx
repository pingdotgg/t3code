import { useAtomValue } from "@effect/atom-react";
import {
  ANDROID_CLIPBOARD_MAX_UTF16_BYTES,
  FULL_FILE_TEXT_MAX_BYTES,
  readFullFileTextResponse,
  selectableSourceHtml,
} from "@t3tools/client-runtime/file-preview";
import { ProjectReadFileError, type AssetResource, type ScopedThreadRef } from "@t3tools/contracts";
import { filePreviewDelimiter, parseDelimitedPreview } from "@t3tools/shared/delimitedPreview";
import {
  filePreviewKind,
  isWorkspaceBrowserPreviewPath,
  isWorkspaceImagePreviewPath,
} from "@t3tools/shared/filePreview";
import { fileBasename, isAbsolutePath, resolveWorkspaceFilePath } from "@t3tools/shared/path";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useMemo, useState } from "react";
import { Platform } from "nitro-ui-core";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { ScrollView, ScrollViewContent, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import {
  SplitInspector,
  type SplitInspectorConfig,
  useCanUseSplitInspector,
  useOptionalSplitView,
} from "../../navigation/splitView.ts";
import { copyText } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { refreshAssetUrl, useAssetUrl } from "../../state/assets.ts";
import { useFilesystemReadAccess } from "../../state/filesystem.ts";
import { formatQueryError } from "../../state/forge.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { type MenuItem, NavigationBar } from "../../ui/NavigationBar.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import { resolveCodeSurfaceMetrics } from "../../state/preferences.logic.ts";
import { useAppearanceTypography } from "../../ui/fonts.ts";
import { useTheme } from "../../ui/theme.ts";
import { alert, confirm, shareFile, shareUrl } from "../../ui/uikit.ts";
import { WebView } from "../../ui/WebView.tsx";
import { ListMessage } from "../forge/ForgeUI.tsx";
import { MessageMarkdown } from "../thread/MessageMarkdown.tsx";
import { AudioFilePreview } from "./AudioFilePreview.tsx";
import { DelimitedFilePreview } from "./DelimitedFilePreview.tsx";
import { EpubFilePreview } from "./EpubFilePreview.tsx";
import { ExternalFilePreview, FittedImage, urlMenuItems } from "./FilePreviews.tsx";
import { ThreadFilesInspectorPane } from "./FilesScreen.tsx";
import { PdfFilePreview } from "./PdfFilePreview.tsx";
import { SourceView } from "./SourceView.tsx";
import { SvgFilePreview } from "./SvgFilePreview.tsx";
import { useThreadWorkspace } from "./threadWorkspace.ts";
import { VideoFilePreview } from "./VideoFilePreview.tsx";
import { isZipFile, ZipArchiveView } from "./ZipArchiveView.tsx";

const isProjectReadFileError = Schema.is(ProjectReadFileError);

type AssetViewKind = "image" | "pdf" | "video" | "audio" | "epub" | "zip" | "external";
type FileView = AssetViewKind | "markdown" | "svg" | "text";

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
  if (isWorkspaceBrowserPreviewPath(path)) return "external";
  return "text";
}

function isAssetView(view: FileView): view is AssetViewKind {
  return view !== "text" && view !== "markdown" && view !== "svg";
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
 * apps/mobile's ThreadFile: full rich in-app viewer for source, Markdown, CSV/TSV, SVG,
 * pinch-zoomable images, PDF, Video, Audio, EPUB, and ZIP archives.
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
  const title = fileBasename(params.path);
  const parent = params.path.includes("/")
    ? params.path.slice(0, params.path.lastIndexOf("/"))
    : "";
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
            ),
          ],
        }}
      />
      {props.view === "image" ? (
        <FittedImage url={url} />
      ) : props.view === "pdf" ? (
        <PdfFilePreview url={url} />
      ) : props.view === "video" ? (
        <VideoFilePreview url={url} />
      ) : props.view === "audio" ? (
        <AudioFilePreview url={url} />
      ) : props.view === "epub" ? (
        <EpubFilePreview url={url} name={props.title} />
      ) : props.view === "zip" ? (
        <ZipArchiveView name={props.title} url={url} />
      ) : (
        <ExternalFilePreview
          url={url}
          icon="doc.richtext"
          title={m(msg("Preview not available here"))}
          detail={m(msg("Open it in Safari or share it to another app."))}
        />
      )}
    </View>
  );
}

function fileDownloadUrl(threadRef: ScopedThreadRef, absolutePath: string) {
  return refreshAssetUrl(threadRef.environmentId, {
    _tag: "media-file",
    threadId: threadRef.threadId,
    path: absolutePath,
    disposition: "attachment",
  });
}

/** The whole file's text past the 1 MB RPC preview, read through its download URL. */
async function readFullFileText(threadRef: ScopedThreadRef, absolutePath: string) {
  const url = await fileDownloadUrl(threadRef, absolutePath);
  if (url === null) return null;
  const controller = new AbortController();
  const response = await fetch(url, {
    signal: controller.signal,
    headers: { "Cache-Control": "no-cache" },
  });
  return readFullFileTextResponse(response, controller.signal, FULL_FILE_TEXT_MAX_BYTES, () =>
    controller.abort(),
  );
}

/** A text file as highlighted source, Markdown, CSV/TSV table, or SVG vector preview. */
function TextFile(
  props: FileProps & { readonly kind: "text" | "markdown" | "svg"; readonly line?: number },
) {
  const theme = useTheme();
  const m = useMessages();
  const insets = useSafeArea("left", "right");
  const codeMetrics = resolveCodeSurfaceMetrics(useAppearanceTypography().appearance.codeFontSize);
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
  const fileResult = useAtomValue(fileAtom);
  const file = AsyncResult.getOrElse(fileResult, () => null);
  const delimiter = filePreviewDelimiter({ name: path });
  const table =
    file && delimiter
      ? parseDelimitedPreview(file.contents, delimiter, { inputComplete: !file.truncated })
      : null;
  const hasRenderedView = props.kind === "markdown" || props.kind === "svg" || table !== null;
  const showsSource = !hasRenderedView || !rendered;
  const absolutePath = resolveWorkspaceFilePath(path, cwd);
  const separator = Math.max(absolutePath.lastIndexOf("/"), absolutePath.lastIndexOf("\\"));
  const fileDirectory = separator > 0 ? absolutePath.slice(0, separator) : cwd;

  const fileError =
    fileResult._tag === "Failure"
      ? (() => {
          const error = Cause.squash(fileResult.cause);
          return isProjectReadFileError(error) && error.failure === "binary_file"
            ? m(msg("This file contains binary data and cannot be shown as text."))
            : formatQueryError(fileResult.cause);
        })()
      : null;

  const canReadFullText = file !== null && file.byteLength <= FULL_FILE_TEXT_MAX_BYTES;
  const loadText = async () =>
    file === null
      ? null
      : file.truncated
        ? canReadFullText
          ? await readFullFileText(threadRef, absolutePath).catch(() => null)
          : file.contents
        : file.contents;
  const saveOrShare = async () => {
    const failed = () => alert(m(msg("Could not share file")), m(msg("Try again.")));
    if (!canReadFullText) {
      // Past the text budget, share the download link, as a ZIP too large to browse does.
      const url = await fileDownloadUrl(threadRef, absolutePath).catch(() => null);
      return url === null ? failed() : shareUrl(url);
    }
    const text = await loadText();
    if (text === null) return failed();
    await shareFile(new TextEncoder().encode(text), props.title).catch(failed);
  };
  const copyContents = async () => {
    const text = await loadText();
    // Android parcels the clip through a ~1 MiB Binder buffer and drops larger ones silently.
    const fits =
      text !== null &&
      (Platform.OS !== "android" || text.length * 2 <= ANDROID_CLIPBOARD_MAX_UTF16_BYTES);
    if (fits) {
      copyText(text);
      return;
    }
    const share = await confirm({
      title: m(msg("Could not copy")),
      message: m(msg("Try again.")),
      confirmText: m(msg("Save or share")),
    });
    if (share) await saveOrShare();
  };

  const [selectedText, setSelectedText] = useState<string | null>(null);
  const selectText = async () => {
    if (file === null) return;
    setSelectedText((await loadText()) ?? file.contents);
  };

  const menu: MenuItem[] = [
    ...(hasRenderedView
      ? [
          {
            id: "preview",
            title: m(msg({ context: "file view mode" })`Preview`),
            icon: "eye",
            selected: rendered,
            onPress: () => {
              setSelectedText(null);
              setRendered(true);
            },
          },
          {
            id: "source",
            title: m(msg({ context: "file view mode, raw source text" })`Source`),
            icon: "doc.text",
            selected: !rendered,
            onPress: () => {
              setSelectedText(null);
              setRendered(false);
            },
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
    {
      id: "copy-path",
      title: m(msg("Copy path")),
      icon: "doc.on.doc",
      onPress: () => copyText(path),
    },
    ...(file === null
      ? []
      : [
          {
            id: "copy-contents",
            title:
              file.truncated && !canReadFullText ? m(msg("Copy preview")) : m(msg("Copy contents")),
            icon: "doc.on.doc",
            onPress: () => void copyContents(),
          },
        ]),
    ...(file === null
      ? []
      : [
          {
            id: "select-text",
            title: selectedText === null ? m(msg("Select text")) : m(msg("Done selecting")),
            icon: "character.cursor.ibeam",
            onPress: () => (selectedText === null ? void selectText() : setSelectedText(null)),
          },
        ]),
    ...(file !== null
      ? [
          {
            id: "save",
            title: m(msg("Save or share")),
            icon: "square.and.arrow.up",
            onPress: () => void saveOrShare(),
          },
        ]
      : []),
  ];
  const refresh = () => appAtomRegistry.refresh(fileAtom);

  const body = (() => {
    if (fileError !== null && file === null) {
      return (
        <ListMessage
          icon="exclamationmark.triangle"
          title={m(msg("File unavailable"))}
          detail={fileError}
        />
      );
    }
    if (file === null) return <ListMessage icon="ellipsis" title={m(msg("Loading file..."))} />;
    if (selectedText !== null) {
      // Rendered Markdown and source rows are separate native texts; one page selects the file.
      return (
        <View layout={{ flex: 1, paddingLeft: insets.left, paddingRight: insets.right }}>
          <WebView
            layout={{ flex: 1 }}
            source={{
              html: selectableSourceHtml(selectedText, {
                foreground: theme.foreground,
                selection: theme.primary,
                fontSize: codeMetrics.fontSize,
                rowHeight: codeMetrics.rowHeight,
                wordBreak: wordWrap,
              }),
            }}
            // Android pastes copied HTML as styled text with collapsed whitespace.
            injectedScript={`addEventListener("copy",(event)=>{event.clipboardData.setData("text/plain",getSelection().toString());event.preventDefault();});`}
          />
        </View>
      );
    }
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
              paddingBottom: 32,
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
          refreshing={fileResult.waiting}
          onRefresh={refresh}
        />
      </View>
    );
  })();

  return (
    <View
      layout={{ flex: 1 }}
      style={{
        background:
          (showsSource || selectedText !== null) && file !== null
            ? theme.codeBackground
            : theme.screen,
      }}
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
    </View>
  );
}
