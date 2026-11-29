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
import { useAssetUrl } from "../../state/assets.ts";
import { useFilesystemReadAccess } from "../../state/filesystem.ts";
import { formatQueryError } from "../../state/forge.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { type MenuItem, NavigationBar } from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ListMessage } from "../forge/ForgeUI.tsx";
import { Markdown } from "../markdown/Markdown.tsx";
import { ExternalFilePreview, FittedImage, urlMenuItems } from "./FilePreviews.tsx";
import { SourceView } from "./SourceView.tsx";
import { useThreadWorkspace } from "./threadWorkspace.ts";

const isProjectReadFileError = Schema.is(ProjectReadFileError);
const PARTIAL_FILE_NOTICE = "Preview limited to the first 1 MB of a truncated file.";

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
  const title = fileBasename(params.path);
  const parent = params.path.includes("/")
    ? params.path.slice(0, params.path.lastIndexOf("/"))
    : "";
  const subtitle = isAbsolutePath(params.path)
    ? parent
    : [projectName, parent].filter(Boolean).join(" · ");

  const blocked = !access.canReadFiles
    ? access.isPending
      ? { icon: "ellipsis", title: "Checking file access…", detail: "" }
      : {
          icon: "lock",
          title: "File unavailable",
          detail: access.error ?? "This connection cannot read host files.",
        }
    : cwd === null
      ? {
          icon: "folder",
          title: "File unavailable",
          detail: "This thread does not have an active workspace path.",
        }
      : null;
  if (blocked !== null || cwd === null) {
    return (
      <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
        <NavigationBar title={{ text: title, subtitle }} />
        <ListMessage {...(blocked ?? { icon: "ellipsis", title: "Opening file…", detail: "" })} />
      </View>
    );
  }
  const view = fileView(params.path);
  const fileProps = { threadRef, cwd, path: params.path, title, subtitle };
  return view === "image" || view === "external" ? (
    <AssetFile {...fileProps} view={view} />
  ) : (
    <TextFile {...fileProps} markdown={view === "markdown"} />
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
  const url = useAssetUrl(
    props.threadRef.environmentId,
    workspaceAssetResource(props.threadRef, props.cwd, props.path),
  );
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{ text: props.title, subtitle: props.subtitle }}
        menu={{
          title: "File actions",
          items: [
            {
              id: "copy-path",
              title: "Copy path",
              icon: "doc.on.doc",
              onPress: () => copyText(props.path),
            },
            ...urlMenuItems(url),
          ],
        }}
      />
      {props.view === "image" ? (
        <FittedImage url={url} />
      ) : (
        <ExternalFilePreview
          url={url}
          icon="doc.richtext"
          title="Preview not available here"
          detail="Open it in Safari or share it to another app."
        />
      )}
    </View>
  );
}

/** A text file as highlighted source, or a Markdown file rendered. */
function TextFile(props: FileProps & { readonly markdown: boolean }) {
  const theme = useTheme();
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

  const fileError =
    fileResult._tag === "Failure"
      ? (() => {
          const error = Cause.squash(fileResult.cause);
          return isProjectReadFileError(error) && error.failure === "binary_file"
            ? "This file contains binary data and cannot be shown as text."
            : formatQueryError(fileResult.cause);
        })()
      : null;

  const menu: MenuItem[] = [
    ...(props.markdown
      ? [
          {
            id: "preview",
            title: "Preview",
            icon: "eye",
            selected: rendered,
            onPress: () => setRendered(true),
          },
          {
            id: "source",
            title: "Source",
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
            title: wordWrap ? "Disable word wrap" : "Enable word wrap",
            icon: "text.alignleft",
            onPress: () => setWordWrap((wrap) => !wrap),
          },
        ]
      : []),
    {
      id: "copy-path",
      title: "Copy path",
      icon: "doc.on.doc",
      onPress: () => copyText(path),
    },
    ...(file === null
      ? []
      : [
          {
            id: "copy-contents",
            title: file.truncated ? "Copy preview" : "Copy contents",
            icon: "doc.on.doc",
            onPress: () => copyText(file.contents),
          },
        ]),
  ];
  const refresh = () => appAtomRegistry.refresh(fileAtom);

  const body = (() => {
    if (fileError !== null && file === null) {
      return (
        <ListMessage icon="exclamationmark.triangle" title="File unavailable" detail={fileError} />
      );
    }
    if (file === null) return <ListMessage icon="ellipsis" title="Loading file…" />;
    if (props.markdown && rendered) {
      return (
        <ScrollView>
          <ScrollViewContent
            layout={{ paddingTop: 12, paddingBottom: 32, paddingLeft: 16, paddingRight: 16 }}
          >
            <Markdown text={file.contents} />
          </ScrollViewContent>
        </ScrollView>
      );
    }
    return (
      <SourceView
        path={path}
        contents={file.contents}
        wordWrap={wordWrap}
        {...(file.truncated ? { notice: PARTIAL_FILE_NOTICE } : {})}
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
        menu={{ title: "File actions", items: menu }}
      />
      {body}
    </View>
  );
}
