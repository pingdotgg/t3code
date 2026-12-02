import { useAtomValue } from "@effect/atom-react";
import { resolveViewedImageAsset } from "@t3tools/client-runtime/work-log/presentation";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { renderCodexInlineDirectivesAsMarkdown } from "@t3tools/shared/codexMarkdownDirectives";
import { resolvePathLinkTarget } from "@t3tools/shared/fileLinks";
import {
  fileBasename,
  resolveWorkspaceFilePath,
  workspaceRelativeFilePath,
} from "@t3tools/shared/path";
import {
  normalizeMarkdownLinkDestination,
  parseMarkdownFileLink,
} from "@t3tools/shared/markdownLinks";
import { memo, useEffect, useMemo, useState } from "react";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { msg } from "gt-i18n";
import { Image } from "nitro-ui-renderer";

import { loopbackUrlForDevice } from "../browser/browserTabs.ts";
import { openLocalPreview } from "../browser/openLocalPreview.ts";
import {
  type ThreadInspectorPreviewTarget,
  useThreadInspectorPreviewOpener,
} from "./threadInspectorContext.ts";
import { useMessages } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { readEnvironmentPreviewTunnelOff } from "../../state/preview.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentThreadDetails, projectAtomOrNone } from "../../state/threads.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { imageLoaderFor } from "../../ui/RemoteImage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { Markdown, type MarkdownImage } from "../markdown/Markdown.tsx";
import { useTimelineEmbedWidth } from "./embedWidth.ts";
import { openThreadPullRequest } from "./git/threadGit.ts";
import { displaySize, ViewedImage } from "./ViewedImages.tsx";

type Navigation = StackNavigationProp<DetailRoutes>;

const WEB_URL = /^(?:https?:)?\/\//i;
const HOME_PATH = /^~[\\/]/;

/**
 * apps/mobile's resolveFileLinkPath: `~/` expands against the workspace's home, and a path inside
 * the workspace opens workspace-relative, so the file viewer names its project.
 */
function threadFilePath(path: string, workspaceRoot: string | null): string | null {
  const resolved =
    HOME_PATH.test(path) && workspaceRoot !== null
      ? resolvePathLinkTarget(path, workspaceRoot)
      : path;
  if (HOME_PATH.test(resolved)) return null;
  const relative = workspaceRelativeFilePath(resolved, workspaceRoot);
  return relative === null || relative === "." ? resolved : relative;
}

/**
 * apps/mobile's message link handling: change request links open their PR screen when a
 * project here reads them, files open in the file viewer, other links in Safari.
 */
function openMessageLink(
  navigation: Navigation,
  threadRef: ScopedThreadRef,
  href: string,
  directory: string | null,
  openInspectorPreview: ((target: ThreadInspectorPreviewTarget) => void) | null,
) {
  const url = normalizeMarkdownLinkDestination(href);
  const projectId = appAtomRegistry.get(environmentThreadDetails.threadAtom(threadRef))?.projection
    .thread.projectId;
  if (WEB_URL.test(url)) {
    const web = url.startsWith("//") ? `https:${url}` : url;
    // Safari would open the phone's own localhost, so these open through the environment's tunnel.
    const deviceUrl = readEnvironmentPreviewTunnelOff(threadRef.environmentId)
      ? null
      : loopbackUrlForDevice(web);
    if (deviceUrl !== null) {
      if (openInspectorPreview !== null) {
        openInspectorPreview({
          type: "localPreview",
          environmentId: threadRef.environmentId,
          url: deviceUrl,
        });
      } else {
        openLocalPreview(navigation, threadRef, deviceUrl);
      }
    } else if (projectId == null) openUrl(web);
    else
      openThreadPullRequest(navigation, { environmentId: threadRef.environmentId, projectId }, web);
    return;
  }
  if (/^(?:mailto|tel):/i.test(url)) {
    openUrl(url);
    return;
  }
  const file = parseMarkdownFileLink(url);
  if (file === null) return;
  const workspaceRoot =
    appAtomRegistry.get(environmentThreadDetails.worktreePathAtom(threadRef)) ??
    appAtomRegistry.get(projectAtomOrNone(threadRef.environmentId, projectId))?.workspaceRoot ??
    null;
  // A markdown file's own links are relative to its folder, like apps/mobile's file preview.
  const target =
    directory === null || HOME_PATH.test(file.path)
      ? file.path
      : resolveWorkspaceFilePath(file.path, directory);
  const path = threadFilePath(target, workspaceRoot);
  if (path !== null) {
    navigation.push("ThreadFile", {
      ...threadRef,
      path,
      ...(file.line === undefined ? {} : { line: file.line }),
    });
  }
}

/**
 * Opens a link in a thread's markdown as its messages do: files in the viewer, PRs in the app.
 * `directory` is where relative file links start, for a markdown file's own links.
 */
export function useThreadLinkPress(threadRef: ScopedThreadRef, directory: string | null = null) {
  const navigation = useNavigation<Navigation>();
  const openInspectorPreview = useThreadInspectorPreviewOpener();
  return useMemo(
    () => (url: string) =>
      openMessageLink(navigation, threadRef, url, directory, openInspectorPreview),
    [navigation, threadRef, directory, openInspectorPreview],
  );
}

/** An assistant message's markdown, with its links and images opening in the app. */
export const MessageMarkdown = memo(function MessageMarkdown(props: {
  readonly threadRef: ScopedThreadRef;
  readonly text: string;
  readonly streaming?: boolean;
}) {
  const { threadRef } = props;
  const onLinkPress = useThreadLinkPress(threadRef);
  const renderImage = useMemo(
    () => (image: MarkdownImage) => <MessageImage threadRef={threadRef} image={image} />,
    [threadRef],
  );
  const text = useMemo(() => renderCodexInlineDirectivesAsMarkdown(props.text), [props.text]);
  return (
    <Markdown
      text={text}
      streaming={props.streaming}
      onLinkPress={onLinkPress}
      renderImage={renderImage}
    />
  );
});

/** apps/mobile's message image: left aligned, at most 480 pt, tapping opens the preview. */
function MessageImage(props: {
  readonly threadRef: ScopedThreadRef;
  readonly image: MarkdownImage;
}) {
  const m = useMessages();
  const navigation = useNavigation<Navigation>();
  const width = useTimelineEmbedWidth();
  const { threadRef, image } = props;
  const url = normalizeMarkdownLinkDestination(image.url);
  if (WEB_URL.test(url)) {
    const web = url.startsWith("//") ? `https:${url}` : url;
    return (
      <Pressable
        onPress={() =>
          navigation.push("ImagePreview", {
            environmentId: threadRef.environmentId,
            title: image.alt || fileBasename(web.split(/[?#]/)[0]!) || m(msg("Image")),
            url: web,
          })
        }
      >
        <WebImage url={web} width={width} />
      </Pressable>
    );
  }
  return <WorkspaceImage threadRef={threadRef} path={url} alt={image.alt} width={width} />;
}

function WorkspaceImage(props: {
  readonly threadRef: ScopedThreadRef;
  readonly path: string;
  readonly alt: string;
  readonly width: number;
}) {
  const navigation = useNavigation<Navigation>();
  const { threadRef } = props;
  const thread = useAtomValue(environmentThreadDetails.threadAtom(threadRef));
  const worktreePath = useAtomValue(environmentThreadDetails.worktreePathAtom(threadRef));
  const project = useAtomValue(
    projectAtomOrNone(threadRef.environmentId, thread?.projection.thread.projectId),
  );
  const asset = resolveViewedImageAsset(props.path, {
    threadId: threadRef.threadId,
    workspaceRoot: worktreePath ?? project?.workspaceRoot ?? null,
  });
  if (asset === null) return null;
  return (
    <Pressable
      onPress={() =>
        navigation.push("ImagePreview", {
          environmentId: threadRef.environmentId,
          title: props.alt || asset.alt || fileBasename(props.path),
          resource: asset.resource,
        })
      }
    >
      <ViewedImage environmentId={threadRef.environmentId} asset={asset} width={props.width} />
    </Pressable>
  );
}

// Pixel sizes of web images already loaded, so a row that scrolls back draws at its size at once.
const webImageSizes = new Map<string, { width: number; height: number }>();

function WebImage(props: { readonly url: string; readonly width: number }) {
  const theme = useTheme();
  const { url } = props;
  const [, setLoads] = useState(0);
  useEffect(() => {
    if (webImageSizes.has(url)) return;
    let live = true;
    imageLoaderFor(url)
      .loadImage()
      .then(
        (loaded) => {
          const size = { width: loaded.width, height: loaded.height };
          if (webImageSizes.size >= 300) webImageSizes.delete(webImageSizes.keys().next().value!);
          webImageSizes.set(url, size);
          if (live) setLoads((loads) => loads + 1);
        },
        () => {},
      );
    return () => {
      live = false;
    };
  }, [url]);
  return (
    <Image
      image={imageLoaderFor(url)}
      resizeMode="contain"
      layout={displaySize(props.width, webImageSizes.get(url))}
      style={{ background: theme.codeBackground, cornerRadius: 10 }}
    />
  );
}
