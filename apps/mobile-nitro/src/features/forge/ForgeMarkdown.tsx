import { changeRequestMediaHost } from "@t3tools/client-runtime/source-control-clients";
import { videoMimeType } from "@t3tools/shared/video";
import { useAtomValue } from "@effect/atom-react";
import { mediaReferenceFileName } from "@t3tools/client-runtime/media-reference";
import {
  expandGithubEmojiAliasesInMarkdown,
  makePullRequestMediaKindAtom,
  pullRequestDetailsKey,
  splitPullRequestBody,
  type PullRequestBodySegment,
} from "@t3tools/client-runtime/pull-request-markdown";
import {
  resolveChangeRequestMediaUrl,
  resolveRelativeArtifactLink,
} from "@t3tools/client-runtime/pull-request-references";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { normalizeMarkdownLinkDestination } from "@t3tools/shared/markdownLinks";
import { msg } from "gt-i18n";
import {
  createContext,
  memo,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Image, Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { useAssetUrlState } from "../../state/assets.ts";
import { projectAtomOrNone } from "../../state/threads.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { imageLoaderFor } from "../../ui/RemoteImage.tsx";
import { useTheme } from "../../ui/theme.ts";
import type { ImageGalleryItem } from "../files/FilePreviews.tsx";
import { VideoFilePreview } from "../files/VideoFilePreview.tsx";
import { Markdown, type MarkdownImage } from "../markdown/Markdown.tsx";
import {
  InlineResolvedMarkdown,
  type InlineAssetEntry,
} from "../markdown/InlineResolvedMarkdown.tsx";
import {
  markdownReferenceDefinitions,
  markdownParts,
  extractInlineMarkdownImageUrls,
} from "../markdown/markdownDocument.ts";
import { useTimelineEmbedWidth } from "../thread/embedWidth.ts";
import { openThreadPullRequest } from "../thread/git/threadGit.ts";
import { displaySize } from "../thread/ViewedImages.tsx";
import {
  forgeGalleryIndex,
  forgeMediaSource,
  forgeMediaUri,
  type ForgeMediaLocation,
} from "./forgeMediaSource.ts";
import { openImagePreview } from "../files/openImagePreview.ts";

const WEB_URL = /^(?:https?:)?\/\//i;
const pullRequestMediaKind = makePullRequestMediaKindAtom(fetch);

export const ForgeMediaContext = createContext<ForgeMediaLocation | null>(null);

const ForgeChangeRequestContext = createContext<{
  readonly provider: string;
  readonly url: string;
} | null>(null);

/** Names the change request or issue the markdown inside belongs to, whose forge its root-relative URLs mean. */
export function ForgeChangeRequest(props: {
  readonly changeRequest: { readonly provider: string; readonly url: string } | null;
  readonly children: ReactNode;
}) {
  const provider = props.changeRequest?.provider;
  const url = props.changeRequest?.url;
  const value = useMemo(
    () => (provider === undefined || url === undefined ? null : { provider, url }),
    [provider, url],
  );
  return (
    <ForgeChangeRequestContext.Provider value={value}>
      {props.children}
    </ForgeChangeRequestContext.Provider>
  );
}

function useForgeMediaLocation(host: string | undefined): ForgeMediaLocation | null {
  const explicit = useContext(ForgeMediaContext);
  const params = useRoute().params as
    | {
        readonly environmentId?: EnvironmentId;
        readonly projectId?: ProjectId;
        readonly repository?: string;
      }
    | undefined;
  const environmentId = explicit?.environmentId ?? params?.environmentId;
  const project = useAtomValue(
    environmentId !== undefined && params?.projectId !== undefined
      ? projectAtomOrNone(environmentId, params.projectId)
      : projectAtomOrNone(undefined as unknown as EnvironmentId, undefined),
  );
  if (explicit !== null) return host ? { ...explicit, host } : explicit;
  if (environmentId === undefined || project?.workspaceRoot === undefined) return null;
  return {
    environmentId,
    cwd: project.workspaceRoot,
    host,
    ...(params?.repository ? { repository: params.repository } : {}),
  };
}

function useForgeMediaUrl(url: string, location: ForgeMediaLocation | null) {
  const source = forgeMediaSource(url, location);
  const resource = "resource" in source ? source.resource : null;
  const asset = useAssetUrlState(location?.environmentId ?? null, resource);
  const resolved = forgeMediaUri(url, resource !== null, asset);
  return {
    ...resolved,
    source,
    dimensions: asset._tag === "Success" ? asset.imageDimensions : undefined,
  };
}

function ForgeInlineImage(props: {
  readonly url: string;
  readonly alt: string;
  readonly location: ForgeMediaLocation | null;
  readonly gallery: ReadonlyArray<ImageGalleryItem>;
  readonly galleryIndex: number | undefined;
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const maxWidth = Math.max(160, useTimelineEmbedWidth() - 16);
  const media = useForgeMediaUrl(props.url, props.location);
  const size = displaySize(maxWidth, media.dimensions);

  const open = () => {
    if (props.location !== null && props.galleryIndex !== undefined) {
      openImagePreview(navigation, {
        environmentId: props.location.environmentId,
        title: props.alt || m(msg("Image")),
        items: props.gallery,
        initialIndex: props.galleryIndex,
      });
      return;
    }
    if (props.location !== null && "resource" in media.source && media.proxied) {
      openImagePreview(navigation, {
        environmentId: props.location.environmentId,
        title: props.alt || m(msg("Image")),
        resource: media.source.resource,
      });
      return;
    }
    if (media.uri !== null && props.location !== null) {
      openImagePreview(navigation, {
        environmentId: props.location.environmentId,
        title: props.alt || m(msg("Image")),
        url: media.uri,
      });
      return;
    }
    openUrl(props.url);
  };

  if (media.unavailable) {
    return (
      <View
        layout={{ ...size, alignItems: "center", justifyContent: "center", padding: 12 }}
        style={{ background: theme.subtle, cornerRadius: 10 }}
      >
        <Text fontSize={12} color={theme.muted} textAlign="center">
          {m(msg("Image unavailable"))}
        </Text>
      </View>
    );
  }

  if (media.uri === null) {
    return (
      <View
        layout={{ ...size, alignItems: "center", justifyContent: "center" }}
        style={{ background: theme.subtle, cornerRadius: 10 }}
      >
        <ActivityIndicator />
      </View>
    );
  }

  return (
    <Pressable onPress={open}>
      <Image
        image={imageLoaderFor(media.uri)}
        resizeMode="contain"
        layout={size}
        style={{ background: theme.subtle, cornerRadius: 10 }}
      />
    </Pressable>
  );
}

function ForgeMediaAttachment(props: {
  readonly url: string;
  readonly kind: "image" | "video" | "unknown";
  readonly caption?: string;
  readonly location: ForgeMediaLocation | null;
  readonly gallery: ReadonlyArray<ImageGalleryItem>;
  readonly galleryIndex: number | undefined;
}) {
  const theme = useTheme();
  const m = useMessages();
  const media = useForgeMediaUrl(props.url, props.location);
  const [knownKind, setKnownKind] = useState<"image" | "video" | null>(null);
  const kind = props.kind === "unknown" ? knownKind : props.kind;
  const detected = useAtomValue(pullRequestMediaKind(kind === null ? media.uri : null));
  const detectedKind = detected._tag === "Success" ? detected.value : null;
  if (kind === null && detectedKind !== null) setKnownKind(detectedKind);

  const name =
    props.caption ||
    mediaReferenceFileName({ kind: "url", url: props.url }) ||
    m(msg("Attachment"));

  if (kind === null) {
    return (
      <Pressable onPress={() => openUrl(props.url)} layout={{ paddingTop: 2, paddingBottom: 2 }}>
        <Text fontSize={14} color={theme.primaryText} numberOfLines={1} iosRenderer="label">
          {name}
        </Text>
      </Pressable>
    );
  }

  if (kind === "video") {
    const mimeType =
      videoMimeType({ name: props.url.split(/[?#]/)[0] ?? props.url, mimeType: "" }) ?? "video/mp4";
    return <VideoFilePreview url={media.uri} inline media={{ name, mimeType }} />;
  }

  return (
    <ForgeInlineImage
      url={props.url}
      alt={name}
      location={props.location}
      gallery={props.gallery}
      galleryIndex={props.galleryIndex}
    />
  );
}

function collectGalleryItems(
  segments: ReadonlyArray<PullRequestBodySegment>,
  location: ForgeMediaLocation | null,
): {
  readonly items: ReadonlyArray<ImageGalleryItem>;
  readonly indexByUrl: ReadonlyMap<string, number>;
} {
  const items: ImageGalleryItem[] = [];
  const indexByUrl = new Map<string, number>();
  const add = (url: string, label?: string) => {
    if (indexByUrl.has(url)) return;
    const source = forgeMediaSource(url, location);
    const title = label || mediaReferenceFileName({ kind: "url", url }) || "Image";
    indexByUrl.set(url, items.length);
    items.push(
      "resource" in source ? { title, resource: source.resource } : { title, url: source.url },
    );
  };
  const visit = (list: ReadonlyArray<PullRequestBodySegment>) => {
    for (const seg of list) {
      if (seg.kind === "attachment" && seg.media !== "video") {
        add(seg.url, seg.label);
      } else if (seg.kind === "details") {
        visit(seg.segments);
      } else if (seg.kind === "table") {
        for (const row of seg.rows) {
          for (const cell of row) visit(cell.segments);
        }
      }
    }
  };
  visit(segments);
  return { items, indexByUrl };
}

const DETAILS_FALLBACK_SUMMARY = msg({
  context: "fallback summary of a collapsed section",
})`Details`;

function ForgeDetails(props: {
  readonly open: boolean;
  readonly summary: string | undefined;
  readonly children: React.ReactNode;
}) {
  const [expanded, setExpanded] = useState(props.open);
  const theme = useTheme();
  const m = useMessages();
  return (
    <View layout={{ gap: 8 }}>
      <Pressable
        onPress={() => setExpanded((value) => !value)}
        layout={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 8 }}
      >
        <Icon
          name={expanded ? "chevron.down" : "chevron.right"}
          size={12}
          color={theme.iconSubtle}
        />
        <Text fontSize={14} color={theme.primary} iosRenderer="label">
          {props.summary ?? m(DETAILS_FALLBACK_SUMMARY)}
        </Text>
      </Pressable>
      {expanded ? props.children : null}
    </View>
  );
}

/**
 * Markdown from a pull request or issue, matching RN's PullRequestMedia:
 * authenticated forge media proxy, inline images (tapping into swipe gallery), inline video
 * playback, and in-app PR links.
 */
export const ForgeMarkdown = memo(function ForgeMarkdown(props: {
  readonly text: string;
  readonly artifactUrl?: string;
  readonly onTaskListItemPress?: (index: number, checked: boolean, text: string) => void;
}) {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as
    | { readonly environmentId?: EnvironmentId; readonly projectId?: string }
    | undefined;
  const environmentId = params?.environmentId;
  const projectId = params?.projectId;
  const changeRequest = useContext(ForgeChangeRequestContext);
  const location = useForgeMediaLocation(changeRequestMediaHost(changeRequest));
  const resolveUrl = useCallback(
    (url: string) =>
      changeRequest === null ? url : resolveChangeRequestMediaUrl(url, changeRequest),
    [changeRequest],
  );

  const onLinkPress = useMemo(
    () => (href: string) => {
      const destination = normalizeMarkdownLinkDestination(href);
      const artifactLink = resolveRelativeArtifactLink(destination, props.artifactUrl);
      const url = resolveUrl(destination);
      if (artifactLink) {
        openUrl(artifactLink);
      } else if (WEB_URL.test(url)) {
        const web = url.startsWith("//") ? `https:${url}` : url;
        if (environmentId === undefined || projectId === undefined) openUrl(web);
        else openThreadPullRequest(navigation, { environmentId, projectId }, web);
      } else if (/^(?:mailto|tel):/i.test(url)) {
        openUrl(url);
      }
    },
    [navigation, environmentId, projectId, props.artifactUrl, resolveUrl],
  );

  const expanded = useMemo(() => expandGithubEmojiAliasesInMarkdown(props.text), [props.text]);
  const segments = useMemo(
    () => splitPullRequestBody(expanded, markdownReferenceDefinitions, resolveUrl, location?.host),
    [expanded, resolveUrl, location?.host],
  );
  const gallery = useMemo(() => collectGalleryItems(segments, location), [segments, location]);

  const renderImage = useCallback(
    (image: MarkdownImage) => {
      const url = resolveUrl(image.url);
      return (
        <ForgeInlineImage
          url={url}
          alt={image.alt}
          location={location}
          gallery={gallery.items}
          galleryIndex={forgeGalleryIndex(gallery, url)}
        />
      );
    },
    [location, gallery, resolveUrl],
  );

  const renderMarkdown = (segment: Extract<PullRequestBodySegment, { kind: "markdown" }>) => {
    const markdown = {
      variant: "forge" as const,
      text: segment.text,
      onLinkPress,
      onTaskListItemPress: props.onTaskListItemPress,
      renderImage,
    };
    if (location && segment.text.includes("![")) {
      const assets = new Map<string, InlineAssetEntry>();
      for (const part of markdownParts(segment.text)) {
        if (part.kind !== "markdown") continue;
        for (const href of extractInlineMarkdownImageUrls(part.text, { includeLinked: true })) {
          const source = forgeMediaSource(resolveUrl(href), location);
          if ("resource" in source)
            assets.set(href, { href, resource: source.resource, srcFragment: "" });
        }
      }
      if (assets.size > 0) {
        return (
          <InlineResolvedMarkdown
            key={JSON.stringify([
              location.environmentId,
              location.cwd,
              location.repository,
              location.host,
              segment.id,
            ])}
            environmentId={location.environmentId}
            inlineAssets={Array.from(assets.values())}
            {...markdown}
          />
        );
      }
    }
    return <Markdown key={segment.id} {...markdown} />;
  };

  const renderSegments = (list: ReadonlyArray<PullRequestBodySegment>) =>
    list.map((segment) => {
      if (segment.kind === "details") {
        return (
          <ForgeDetails
            key={pullRequestDetailsKey(segment)}
            open={segment.open}
            summary={segment.summary}
          >
            {renderSegments(segment.segments)}
          </ForgeDetails>
        );
      }
      if (segment.kind === "markdown") return renderMarkdown(segment);
      if (segment.kind === "attachment") {
        return (
          <ForgeMediaAttachment
            key={segment.id}
            url={segment.url}
            kind={segment.media}
            {...(segment.label === undefined ? {} : { caption: segment.label })}
            location={location}
            gallery={gallery.items}
            galleryIndex={forgeGalleryIndex(gallery, segment.url)}
          />
        );
      }
      const rows = segment.rows.map((row, rowIndex) => ({
        key: `${segment.id}:r${rowIndex}`,
        cells: row.map((cell, cellIndex) => ({
          key: `${segment.id}:r${rowIndex}:c${cellIndex}`,
          cell,
        })),
      }));
      return (
        <View key={segment.id} layout={{ gap: 8 }}>
          {rows.map((row) => (
            <View key={row.key} layout={{ flexDirection: "row", gap: 8 }}>
              {row.cells.map(({ key, cell }) => (
                <View key={key} layout={{ flex: 1, gap: 6 }}>
                  {renderSegments(cell.segments)}
                </View>
              ))}
            </View>
          ))}
        </View>
      );
    });

  if (segments.length === 1 && segments[0]?.kind === "markdown") {
    return renderMarkdown(segments[0]);
  }

  return <View layout={{ gap: 10 }}>{renderSegments(segments)}</View>;
});
