import { useAtomValue } from "@effect/atom-react";
import { resolveViewedImageAsset } from "@t3tools/client-runtime/work-log/presentation";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { fileBasename } from "@t3tools/shared/path";
import {
  normalizeMarkdownLinkDestination,
  parseMarkdownFileLink,
} from "@t3tools/shared/markdownLinks";
import { useEffect, useMemo, useState } from "react";
import { type StackNavigationProp, useNavigation } from "react-nitro-navigation";
import { Image } from "react-nitro-renderer";

import { openUrl } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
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

/**
 * apps/mobile's message link handling: change request links open their PR screen when a
 * project here reads them, files open in the file viewer, other links in Safari.
 */
function openMessageLink(navigation: Navigation, threadRef: ScopedThreadRef, href: string) {
  const url = normalizeMarkdownLinkDestination(href);
  if (WEB_URL.test(url)) {
    const web = url.startsWith("//") ? `https:${url}` : url;
    const projectId = appAtomRegistry.get(environmentThreadDetails.threadAtom(threadRef))
      ?.projection.thread.projectId;
    if (projectId == null) openUrl(web);
    else
      openThreadPullRequest(navigation, { environmentId: threadRef.environmentId, projectId }, web);
    return;
  }
  if (/^(?:mailto|tel):/i.test(url)) {
    openUrl(url);
    return;
  }
  const file = parseMarkdownFileLink(url);
  if (file !== null) navigation.push("ThreadFile", { ...threadRef, path: file.path });
}

/** An assistant message's markdown, with its links and images opening in the app. */
export function MessageMarkdown(props: {
  readonly threadRef: ScopedThreadRef;
  readonly text: string;
  readonly streaming?: boolean;
}) {
  const navigation = useNavigation<Navigation>();
  const { threadRef } = props;
  const onLinkPress = useMemo(
    () => (url: string) => openMessageLink(navigation, threadRef, url),
    [navigation, threadRef],
  );
  const renderImage = useMemo(
    () => (image: MarkdownImage) => <MessageImage threadRef={threadRef} image={image} />,
    [threadRef],
  );
  return (
    <Markdown
      text={props.text}
      streaming={props.streaming}
      onLinkPress={onLinkPress}
      renderImage={renderImage}
    />
  );
}

/** apps/mobile's message image: left aligned, at most 480 pt, tapping opens the preview. */
function MessageImage(props: {
  readonly threadRef: ScopedThreadRef;
  readonly image: MarkdownImage;
}) {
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
            title: image.alt || fileBasename(web.split(/[?#]/)[0]!) || "Image",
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
