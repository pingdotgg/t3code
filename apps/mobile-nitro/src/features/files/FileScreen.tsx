import { msg } from "gt-i18n";
import { ProjectReadFileError, type AssetResource, type ScopedThreadRef } from "@t3tools/contracts";
import {
  filePreviewKind,
  isWorkspaceBrowserPreviewPath,
  isWorkspaceImagePreviewPath,
} from "@t3tools/shared/filePreview";
import { fileBasename, isAbsolutePath, resolveWorkspaceFilePath } from "@t3tools/shared/path";
import { useAtomValue } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { useState } from "react";
import { useRoute } from "react-nitro-navigation";
import { ScrollView, ScrollViewContent, View } from "react-nitro-renderer";

import { copyText } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { useMessages } from "../../i18n/messages.ts";
import { useAssetUrl } from "../../state/assets.ts";
import { useFilesystemReadAccess } from "../../state/filesystem.ts";
import { formatQueryError } from "../../state/forge.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { type MenuItem, NavigationBar } from "../../ui/NavigationBar.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { ListMessage } from "../forge/ForgeUI.tsx";
import { Markdown } from "../markdown/Markdown.tsx";
import { useThreadLinkPress } from "../thread/MessageMarkdown.tsx";
import { ExternalFilePreview, FittedImage, urlMenuItems } from "./FilePreviews.tsx";
import { SourceView } from "./SourceView.tsx";
import { useThreadWorkspace } from "./threadWorkspace.ts";

const isProjectReadFileError = Schema.is(ProjectReadFileError);

type FileView = "image" | "markdown" | "external" | "text";

function fileView(path: string): FileView {
  const kind = filePreviewKind({ name: path });
  if (isWorkspaceImagePreviewPath(path) && !/\.svg$/i.test(path)) return "image";
  if (kind === "markdown") return "markdown";
  if (
    isWorkspaceBrowserPreviewPath(path) ||
    /\.svg$/i.test(path) ||
    kind === "video" ||
    kind === "audio" ||
    kind === "epub"
  ) {
    return "external";
  }
  return "text";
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
 * apps/mobile's ThreadFile: a workspace file as highlighted source, rendered Markdown or an image.
 * Documents and media it cannot draw open in Safari from a signed URL.
 */
export function ThreadFileScreen() {
  const params = useRoute().params as DetailRoutes["ThreadFile"];
  const [threadRef] = useState<ScopedThreadRef>(() => ({
    environmentId: params.environmentId,
    threadId: params.threadId,
  }));
  const { cwd, projectName } = useThreadWorkspace(threadRef);
  const access = useFilesystemReadAccess(params.environmentId);
  const theme = useTheme();
  const m = useMessages();
  const title = fileBasename(params.path);
  const parent = params.path.includes("/")
    ? params.path.slice(0, params.path.lastIndexOf("/"))
    : "";
  const subtitle = isAbsolutePath(params.path)
    ? parent
    : [projectName, parent].filter(Boolean).join(" · ");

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
  const fileProps = { threadRef, cwd, path: params.path, title, subtitle };
  return view === "image" || view === "external" ? (
    <AssetFile {...fileProps} view={view} />
  ) : (
    <TextFile
      {...fileProps}
      markdown={view === "markdown"}
      {...(params.line === undefined ? {} : { line: params.line })}
    />
  );
}

interface FileProps {
  readonly threadRef: ScopedThreadRef;
  readonly cwd: string;
  readonly path: string;
  readonly title: string;
  readonly subtitle: string;
}

/** An image, or a document or media file shown through its signed URL. */
function AssetFile(props: FileProps & { readonly view: "image" | "external" }) {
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
        menu={{
          title: m(msg("File actions")),
          items: [
            {
              id: "copy-path",
              title: m(msg("Copy path")),
              icon: "doc.on.doc",
              onPress: () => copyText(props.path),
            },
            ...urlMenuItems(url, m),
          ],
        }}
      />
      {props.view === "image" ? (
        <FittedImage url={url} />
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

/** A text file as highlighted source, or a Markdown file rendered. */
function TextFile(props: FileProps & { readonly markdown: boolean; readonly line?: number }) {
  const theme = useTheme();
  const m = useMessages();
  const insets = useSafeArea("left", "right");
  const { threadRef, cwd, path } = props;
  const [rendered, setRendered] = useState(true);
  const [wordWrap, setWordWrap] = useState(false);
  const fileAtom = projectEnvironment.readFile({
    environmentId: threadRef.environmentId,
    input: { cwd, relativePath: path },
  });
  const fileResult = useAtomValue(fileAtom);
  const file = AsyncResult.getOrElse(fileResult, () => null);
  const showsSource = !props.markdown || !rendered;
  const absolutePath = resolveWorkspaceFilePath(path, cwd);
  const separator = Math.max(absolutePath.lastIndexOf("/"), absolutePath.lastIndexOf("\\"));
  const onLinkPress = useThreadLinkPress(
    threadRef,
    separator > 0 ? absolutePath.slice(0, separator) : cwd,
  );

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
    ...(props.markdown
      ? [
          {
            id: "preview",
            title: m(msg("Preview", { $context: "file view mode" })),
            icon: "eye",
            selected: rendered,
            onPress: () => setRendered(true),
          },
          {
            id: "source",
            title: m(msg("Source", { $context: "file view mode, raw source text" })),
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
    if (props.markdown && rendered) {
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
            <Markdown text={file.contents} onLinkPress={onLinkPress} />
          </ScrollViewContent>
        </ScrollView>
      );
    }
    return (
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
    );
  })();

  return (
    <View
      layout={{ flex: 1 }}
      style={{ background: showsSource && file !== null ? theme.codeBackground : theme.screen }}
    >
      <NavigationBar
        title={{ text: props.title, subtitle: props.subtitle }}
        menu={{ title: m(msg("File actions")), items: menu }}
      />
      {body}
    </View>
  );
}
