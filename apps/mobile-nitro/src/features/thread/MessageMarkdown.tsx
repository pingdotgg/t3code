import { useAtomValue } from "@effect/atom-react";
import type { AssetResource, EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { renderCodexInlineDirectivesAsMarkdown } from "@t3tools/shared/codexMarkdownDirectives";
import { resolvePathLinkTarget } from "@t3tools/shared/fileLinks";
import {
  normalizeMarkdownLinkDestination,
  parseMarkdownFileLink,
} from "@t3tools/shared/markdownLinks";
import { resolveWorkspaceFilePath, workspaceRelativeFilePath } from "@t3tools/shared/path";
import { msg } from "gt-i18n";
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Image, Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { useAssetUrlState } from "../../state/assets.ts";
import { readEnvironmentPreviewTunnelOff } from "../../state/preview.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentThreadDetails, projectAtomOrNone } from "../../state/threads.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { imageLoaderFor, svgImageLoaderFor } from "../../ui/RemoteImage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { loopbackUrlForDevice } from "../browser/browserTabs.ts";
import { openLocalPreview } from "../browser/openLocalPreview.ts";
import { VideoFilePreview } from "../files/VideoFilePreview.tsx";
import { forgeMediaUri } from "../forge/forgeMediaSource.ts";
import { Markdown, type MarkdownImage } from "../markdown/Markdown.tsx";
import {
  extractInlineMarkdownImageUrls,
  markdownParts,
  rewriteInlineMarkdownImageUrls,
} from "../markdown/markdownDocument.ts";
import { useTimelineEmbedWidth } from "./embedWidth.ts";
import { openThreadPullRequest } from "./git/threadGit.ts";
import {
  buildMessageImageGallery,
  type MessageImageContext,
  type MessageImageGallery,
  resolveMessageMedia,
} from "./messageImageSource.ts";
import {
  type ThreadInspectorPreviewTarget,
  useThreadInspectorPreviewOpener,
} from "./threadInspectorContext.ts";
import { cachedImageDimensions, displaySize, rememberImageDimensions } from "./ViewedImages.tsx";

type Navigation = StackNavigationProp<DetailRoutes>;

const WEB_URL = /^(?:https?:)?\/\//i;
const HOME_PATH = /^~[\\/]/;
const IMAGE_BLOCK_LAYOUT = { gap: 6, alignItems: "flex-start" } as const;
const CAPTION_LAYOUT = { flexShrink: 1 } as const;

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

function useThreadWorkspaceRoot(threadRef: ScopedThreadRef): string | null {
  const thread = useAtomValue(environmentThreadDetails.threadAtom(threadRef));
  const worktreePath = useAtomValue(environmentThreadDetails.worktreePathAtom(threadRef));
  const project = useAtomValue(
    projectAtomOrNone(threadRef.environmentId, thread?.projection.thread.projectId),
  );
  return worktreePath ?? project?.workspaceRoot ?? null;
}

function openImageInPreview(
  navigation: Navigation,
  environmentId: EnvironmentId,
  gallery: MessageImageGallery,
  url: string,
  fallback: {
    readonly title: string;
    readonly uri?: string;
    readonly resource?: AssetResource;
  },
) {
  const index = gallery.indexByUrl.get(url);
  if (gallery.items.length > 1 && index !== undefined) {
    navigation.push("ImagePreview", {
      environmentId,
      title: fallback.title,
      items: gallery.items,
      initialIndex: index,
    });
    return;
  }
  if (fallback.resource !== undefined) {
    navigation.push("ImagePreview", {
      environmentId,
      title: fallback.title,
      resource: fallback.resource,
    });
    return;
  }
  if (fallback.uri !== undefined) {
    navigation.push("ImagePreview", {
      environmentId,
      title: fallback.title,
      url: fallback.uri,
    });
  }
}

/** Resolves one inline/nested host image URL inside a list, blockquote, or table for T3MarkdownView. */
function InlineImageAssetResolver(props: {
  readonly environmentId: EnvironmentId;
  readonly href: string;
  readonly resource: AssetResource;
  readonly srcFragment: string;
  readonly onResolved: (href: string, signedUrl: string | null) => void;
}) {
  const state = useAssetUrlState(props.environmentId, props.resource);
  const signedUrl = state._tag === "Success" ? state.url + props.srcFragment : null;
  const { href, onResolved } = props;
  useEffect(() => {
    onResolved(href, signedUrl);
  }, [href, onResolved, signedUrl]);
  return null;
}

interface InlineAssetEntry {
  readonly href: string;
  readonly resource: AssetResource;
  readonly srcFragment: string;
}

/**
 * Only mounted when a message has inline local/workspace images inside lists, blockquotes, or tables.
 * Resolves signed server URLs and rewrites those destinations before handing the markdown to native.
 */
function InlineResolvedMarkdown(props: {
  readonly text: string;
  readonly chat?: boolean | undefined;
  readonly streaming?: boolean | undefined;
  readonly environmentId: EnvironmentId;
  readonly inlineAssets: ReadonlyArray<InlineAssetEntry>;
  readonly onLinkPress: (url: string) => void;
  readonly onImagePress: (url: string) => void;
  readonly renderImage: (image: MarkdownImage, index: number) => React.ReactNode;
}) {
  const [signedByHref, setSignedByHref] = useState<ReadonlyMap<string, string>>(() => new Map());
  const onResolved = useCallback((href: string, signedUrl: string | null) => {
    setSignedByHref((prev) => {
      if (signedUrl === null) {
        if (!prev.has(href)) return prev;
        const next = new Map(prev);
        next.delete(href);
        return next;
      }
      if (prev.get(href) === signedUrl) return prev;
      const next = new Map(prev);
      next.set(href, signedUrl);
      return next;
    });
  }, []);

  const rewrittenText = useMemo(
    () => rewriteInlineMarkdownImageUrls(props.text, signedByHref),
    [props.text, signedByHref],
  );

  return (
    <>
      {props.inlineAssets.map((entry) => (
        <InlineImageAssetResolver
          key={entry.href}
          environmentId={props.environmentId}
          href={entry.href}
          resource={entry.resource}
          srcFragment={entry.srcFragment}
          onResolved={onResolved}
        />
      ))}
      <Markdown
        text={rewrittenText}
        chat={props.chat}
        streaming={props.streaming}
        onLinkPress={props.onLinkPress}
        onImagePress={props.onImagePress}
        renderImage={props.renderImage}
      />
    </>
  );
}

/** An assistant message's markdown, with its links and images opening in the app. */
export const MessageMarkdown = memo(function MessageMarkdown(props: {
  readonly threadRef: ScopedThreadRef;
  readonly text: string;
  /** Chat text rather than a file's: see `MarkdownProps.chat`. */
  readonly chat?: boolean;
  readonly streaming?: boolean;
  readonly directory?: string | null;
}) {
  const { threadRef, directory = null } = props;
  const navigation = useNavigation<Navigation>();
  const m = useMessages();
  const workspaceRoot = useThreadWorkspaceRoot(threadRef);
  const onLinkPress = useThreadLinkPress(threadRef, directory);
  const text = useMemo(() => renderCodexInlineDirectivesAsMarkdown(props.text), [props.text]);

  const mediaContext = useMemo<MessageImageContext>(
    () => ({
      environmentId: threadRef.environmentId,
      threadId: threadRef.threadId,
      workspaceRoot,
      directory,
    }),
    [threadRef.environmentId, threadRef.threadId, workspaceRoot, directory],
  );

  const { gallery, inlineAssets } = useMemo(() => {
    const parts = markdownParts(text);
    const images: MarkdownImage[] = [];
    const nestedAssets: InlineAssetEntry[] = [];
    const seenNested = new Set<string>();
    for (const part of parts) {
      if (part.kind === "image") {
        images.push(part.image);
      } else {
        for (const href of extractInlineMarkdownImageUrls(part.text)) {
          if (seenNested.has(href)) continue;
          seenNested.add(href);
          const resolved = resolveMessageMedia(href, "", mediaContext);
          if (resolved.kind === "environment-image") {
            nestedAssets.push({
              href,
              resource: resolved.resource,
              srcFragment: resolved.srcFragment,
            });
          } else if (resolved.kind === "direct-image" && resolved.forgeResource !== undefined) {
            nestedAssets.push({
              href,
              resource: resolved.forgeResource,
              srcFragment: "",
            });
          }
          if (resolved.kind === "environment-image" || resolved.kind === "direct-image") {
            images.push({ url: href, alt: "" });
          }
        }
      }
    }
    return {
      gallery: buildMessageImageGallery(images, mediaContext),
      inlineAssets: nestedAssets,
    };
  }, [text, mediaContext]);

  const onImagePress = useCallback(
    (href: string) => {
      const resolved = resolveMessageMedia(href, "", mediaContext);
      if (resolved.kind === "environment-image") {
        openImageInPreview(navigation, threadRef.environmentId, gallery, href, {
          title: resolved.title,
          resource: resolved.resource,
        });
        return;
      }
      if (resolved.kind === "direct-image") {
        openImageInPreview(navigation, threadRef.environmentId, gallery, href, {
          title: resolved.title,
          ...(resolved.forgeResource
            ? { resource: resolved.forgeResource }
            : { uri: resolved.uri }),
        });
        return;
      }
      if (resolved.kind === "file-link") {
        onLinkPress(resolved.href);
        return;
      }
      if (WEB_URL.test(href) || /^data:image\//i.test(href)) {
        navigation.push("ImagePreview", {
          environmentId: threadRef.environmentId,
          title: m(msg("Image")),
          url: href.startsWith("//") ? `https:${href}` : href,
        });
        return;
      }
      onLinkPress(href);
    },
    [gallery, m, mediaContext, navigation, onLinkPress, threadRef.environmentId],
  );

  const renderImage = useCallback(
    (image: MarkdownImage) => (
      <MessageImage
        threadRef={threadRef}
        mediaContext={mediaContext}
        image={image}
        gallery={gallery}
        onLinkPress={onLinkPress}
      />
    ),
    [threadRef, mediaContext, gallery, onLinkPress],
  );

  if (inlineAssets.length > 0) {
    return (
      <InlineResolvedMarkdown
        text={text}
        chat={props.chat}
        streaming={props.streaming}
        environmentId={threadRef.environmentId}
        inlineAssets={inlineAssets}
        onLinkPress={onLinkPress}
        onImagePress={onImagePress}
        renderImage={renderImage}
      />
    );
  }

  return (
    <Markdown
      text={text}
      chat={props.chat}
      streaming={props.streaming}
      onLinkPress={onLinkPress}
      onImagePress={onImagePress}
      renderImage={renderImage}
    />
  );
});

function ImageCaption(props: { readonly alt: string }) {
  const theme = useTheme();
  const trimmed = props.alt.trim();
  if (trimmed.length === 0) return null;
  return (
    <Text
      fontSize={12}
      lineHeight={16}
      color={theme.muted}
      numberOfLines={0}
      layout={CAPTION_LAYOUT}
    >
      {trimmed}
    </Text>
  );
}

function ImageUnavailableBox(props: {
  readonly width: number;
  readonly detail?: string;
  readonly alt: string;
}) {
  const theme = useTheme();
  const m = useMessages();
  const size = displaySize(props.width, undefined);
  return (
    <View layout={IMAGE_BLOCK_LAYOUT}>
      <View
        layout={{ ...size, alignItems: "center", justifyContent: "center", padding: 12 }}
        style={{ background: theme.codeBackground, cornerRadius: 10 }}
      >
        <Text fontSize={12} color={theme.muted} textAlign="center" numberOfLines={0}>
          {props.detail
            ? m(msg`Image unavailable. ${{ detail: props.detail }}`)
            : m(msg("Image unavailable"))}
        </Text>
      </View>
      <ImageCaption alt={props.alt} />
    </View>
  );
}

/** apps/mobile's message image: left aligned, at most 480 pt, caption, tapping opens gallery preview. */
function MessageImage(props: {
  readonly threadRef: ScopedThreadRef;
  readonly mediaContext: MessageImageContext;
  readonly image: MarkdownImage;
  readonly gallery: MessageImageGallery;
  readonly onLinkPress: (url: string) => void;
}) {
  const theme = useTheme();
  const navigation = useNavigation<Navigation>();
  const width = useTimelineEmbedWidth();
  const { threadRef, mediaContext, image, gallery, onLinkPress } = props;
  const resolved = useMemo(
    () => resolveMessageMedia(image.url, image.alt, mediaContext),
    [image.url, image.alt, mediaContext],
  );

  if (resolved.kind === "file-link") {
    return (
      <Pressable onPress={() => onLinkPress(resolved.href)}>
        <Text fontSize={15} lineHeight={22} color={theme.primary}>
          {resolved.label}
        </Text>
      </Pressable>
    );
  }

  if (resolved.kind === "unavailable") {
    return <ImageUnavailableBox width={width} alt={resolved.alt} />;
  }

  if (resolved.kind === "direct-video") {
    return (
      <View layout={IMAGE_BLOCK_LAYOUT}>
        <VideoFilePreview url={resolved.uri} inline />
        <ImageCaption alt={resolved.alt} />
      </View>
    );
  }

  if (resolved.kind === "environment-video") {
    return (
      <EnvironmentVideoEmbed
        environmentId={threadRef.environmentId}
        resource={resolved.resource}
        srcFragment={resolved.srcFragment}
        alt={resolved.alt}
      />
    );
  }

  if (resolved.kind === "direct-image") {
    return (
      <DirectMessageImage
        environmentId={threadRef.environmentId}
        sourceUrl={image.url}
        uri={resolved.uri}
        svg={resolved.svg}
        title={resolved.title}
        alt={resolved.alt}
        forgeResource={resolved.forgeResource}
        width={width}
        gallery={gallery}
        navigation={navigation}
      />
    );
  }

  return (
    <EnvironmentMessageImage
      environmentId={threadRef.environmentId}
      sourceUrl={image.url}
      resource={resolved.resource}
      srcFragment={resolved.srcFragment}
      svg={resolved.svg}
      title={resolved.title}
      alt={resolved.alt}
      width={width}
      gallery={gallery}
      navigation={navigation}
    />
  );
}

function EnvironmentVideoEmbed(props: {
  readonly environmentId: EnvironmentId;
  readonly resource: AssetResource;
  readonly srcFragment: string;
  readonly alt: string;
}) {
  const state = useAssetUrlState(props.environmentId, props.resource);
  const url = state._tag === "Success" ? state.url + props.srcFragment : null;
  return (
    <View layout={IMAGE_BLOCK_LAYOUT}>
      <VideoFilePreview url={url} inline />
      <ImageCaption alt={props.alt} />
    </View>
  );
}

function EnvironmentMessageImage(props: {
  readonly environmentId: EnvironmentId;
  readonly sourceUrl: string;
  readonly resource: Extract<
    AssetResource,
    { readonly _tag: "media-file" | "draft-workspace-file" }
  >;
  readonly srcFragment: string;
  readonly svg: boolean;
  readonly title: string;
  readonly alt: string;
  readonly width: number;
  readonly gallery: MessageImageGallery;
  readonly navigation: Navigation;
}) {
  const theme = useTheme();
  const m = useMessages();
  const state = useAssetUrlState(props.environmentId, props.resource);
  const cacheKey = `${props.environmentId}:${props.resource._tag}:${props.resource.path}`;
  if (state._tag === "Success" && state.imageDimensions !== undefined) {
    rememberImageDimensions(cacheKey, state.imageDimensions);
  }

  const url = state._tag === "Success" ? state.url + props.srcFragment : null;
  const serverDimensions = state._tag === "Success" ? state.imageDimensions : undefined;
  const [measured, setMeasured] = useState<{
    readonly key: string;
    readonly dimensions: { readonly width: number; readonly height: number };
  } | null>(null);
  const knownDimensions =
    serverDimensions ??
    (measured?.key === cacheKey ? measured.dimensions : undefined) ??
    cachedImageDimensions(cacheKey);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);

  // Only probe dimensions via loadImage() when the server didn't provide them (e.g. SVG or older server).
  useEffect(() => {
    if (url === null || knownDimensions !== undefined) return;
    let live = true;
    const loader = props.svg ? svgImageLoaderFor(url) : imageLoaderFor(url);
    loader.loadImage().then(
      (loaded) => {
        const dimensions = { width: loaded.width, height: loaded.height };
        rememberImageDimensions(cacheKey, dimensions);
        if (live) setMeasured({ key: cacheKey, dimensions });
      },
      () => {
        if (live) setFailedUrl(url);
      },
    );
    return () => {
      live = false;
    };
  }, [cacheKey, knownDimensions, props.svg, url]);

  if (state._tag === "Failure") {
    const detail =
      state.reason === "missing-file-access"
        ? m(msg("This connection cannot read host files. Pair again with a new link to view it."))
        : undefined;
    return <ImageUnavailableBox width={props.width} detail={detail} alt={props.alt} />;
  }

  if (url !== null && failedUrl === url) {
    return <ImageUnavailableBox width={props.width} alt={props.alt} />;
  }

  const size = displaySize(props.width, knownDimensions);
  if (url === null) {
    return (
      <View layout={IMAGE_BLOCK_LAYOUT}>
        <View
          layout={{ ...size, alignItems: "center", justifyContent: "center" }}
          style={{ background: theme.codeBackground, cornerRadius: 10 }}
        >
          <ActivityIndicator />
        </View>
        <ImageCaption alt={props.alt} />
      </View>
    );
  }

  const loader = props.svg ? svgImageLoaderFor(url) : imageLoaderFor(url);
  return (
    <View layout={IMAGE_BLOCK_LAYOUT}>
      <Pressable
        onPress={() =>
          openImageInPreview(
            props.navigation,
            props.environmentId,
            props.gallery,
            props.sourceUrl,
            {
              title: props.title,
              resource: props.resource,
            },
          )
        }
      >
        <Image
          image={loader}
          resizeMode="contain"
          layout={size}
          style={{ background: theme.codeBackground, cornerRadius: 10 }}
        />
      </Pressable>
      <ImageCaption alt={props.alt} />
    </View>
  );
}

function DirectMessageImage(props: {
  readonly environmentId: EnvironmentId;
  readonly sourceUrl: string;
  readonly uri: string;
  readonly svg: boolean;
  readonly title: string;
  readonly alt: string;
  readonly forgeResource?: AssetResource | undefined;
  readonly width: number;
  readonly gallery: MessageImageGallery;
  readonly navigation: Navigation;
}) {
  const theme = useTheme();
  const forgeAsset = useAssetUrlState(props.environmentId, props.forgeResource ?? null);
  const resolved = forgeMediaUri(props.uri, props.forgeResource !== undefined, forgeAsset);
  const effectiveUrl = resolved.uri;
  const cacheKey = props.uri;
  if (forgeAsset._tag === "Success" && forgeAsset.imageDimensions !== undefined) {
    rememberImageDimensions(cacheKey, forgeAsset.imageDimensions);
  }
  const serverDimensions = forgeAsset._tag === "Success" ? forgeAsset.imageDimensions : undefined;
  const [measured, setMeasured] = useState<{
    readonly key: string;
    readonly dimensions: { readonly width: number; readonly height: number };
  } | null>(null);
  const knownDimensions =
    serverDimensions ??
    (measured?.key === cacheKey ? measured.dimensions : undefined) ??
    cachedImageDimensions(cacheKey);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);

  useEffect(() => {
    if (effectiveUrl === null || knownDimensions !== undefined) return;
    let live = true;
    const loader = props.svg ? svgImageLoaderFor(effectiveUrl) : imageLoaderFor(effectiveUrl);
    loader.loadImage().then(
      (loaded) => {
        const dimensions = { width: loaded.width, height: loaded.height };
        rememberImageDimensions(cacheKey, dimensions);
        if (live) setMeasured({ key: cacheKey, dimensions });
      },
      () => {
        if (live) setFailedUrl(effectiveUrl);
      },
    );
    return () => {
      live = false;
    };
  }, [cacheKey, effectiveUrl, knownDimensions, props.svg]);

  if (resolved.unavailable || (effectiveUrl !== null && failedUrl === effectiveUrl)) {
    return <ImageUnavailableBox width={props.width} alt={props.alt} />;
  }

  const size = displaySize(props.width, knownDimensions);
  if (effectiveUrl === null) {
    return (
      <View layout={IMAGE_BLOCK_LAYOUT}>
        <View
          layout={{ ...size, alignItems: "center", justifyContent: "center" }}
          style={{ background: theme.codeBackground, cornerRadius: 10 }}
        >
          <ActivityIndicator />
        </View>
        <ImageCaption alt={props.alt} />
      </View>
    );
  }

  const loader = props.svg ? svgImageLoaderFor(effectiveUrl) : imageLoaderFor(effectiveUrl);
  return (
    <View layout={IMAGE_BLOCK_LAYOUT}>
      <Pressable
        onPress={() =>
          openImageInPreview(
            props.navigation,
            props.environmentId,
            props.gallery,
            props.sourceUrl,
            {
              title: props.title,
              ...(props.forgeResource !== undefined && resolved.proxied
                ? { resource: props.forgeResource }
                : { uri: effectiveUrl }),
            },
          )
        }
      >
        <Image
          image={loader}
          resizeMode="contain"
          layout={size}
          style={{ background: theme.codeBackground, cornerRadius: 10 }}
        />
      </Pressable>
      <ImageCaption alt={props.alt} />
    </View>
  );
}
