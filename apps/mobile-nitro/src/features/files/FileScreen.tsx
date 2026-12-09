import { projectEntryPath } from "@t2code/client-runtime/project-entry-path";
import { useAtomValue } from "@effect/atom-react";
import type { AssetResource } from "@t2code/contracts/assets";
import type { ScopedThreadRef } from "@t2code/contracts/environment";
import { ProjectReadFileError } from "@t2code/contracts/project";
import { filePreviewDelimiter, parseDelimitedPreview } from "@t2code/shared/delimitedPreview";
import { filePreviewKind, isWorkspaceBrowserPreviewPath, isWorkspaceImagePreviewPath } from "@t2code/shared/filePreview";
import { fileBasename, isAbsolutePath, resolveWorkspaceFilePath } from "@t2code/shared/path";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useMemo, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { ScrollView, ScrollViewContent, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { SplitInspector, type SplitInspectorConfig, useCanUseSplitInspector, useOptionalSplitView } from "../../navigation/splitView.ts";
import { copyText } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { useAssetUrl } from "../../state/assets.ts";
import { useFilesystemReadAccess } from "../../state/filesystem.ts";
import { formatQueryError } from "../../state/forge.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { type MenuItem, NavigationBar } from "../../ui/NavigationBar.tsx";
import { useFloatingBottom } from "../../ui/bottomInsets.ts";
import { useSafeArea } from "../../ui/safeArea.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import { useTheme } from "../../ui/theme.ts";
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
import { ZipArchiveView } from "./ZipArchiveView.tsx";
import { isZipFile } from "./zipFile.ts";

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
        <VideoFilePreview url={url} media={{ name: props.title }} />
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

/** A text file as highlighted source, Markdown, CSV/TSV table, or SVG vector preview. */
function TextFile(
  props: FileProps & { readonly kind: "text" | "markdown" | "svg"; readonly line?: number },
) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const insets = useSafeArea("left", "right");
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
            title: file.truncated ? m(msg("Copy preview")) : m(msg("Copy contents")),
            icon: "doc.on.doc",
            onPress: () => copyText(file.contents),
          },
        ]),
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
