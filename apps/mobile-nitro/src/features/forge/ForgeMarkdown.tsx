import { videoMimeType } from "@t3tools/shared/video";
import { useAtomValue } from "@effect/atom-react";
import { mediaReferenceFileName } from "@t3tools/client-runtime/media-reference";
import {
  expandGithubEmojiAliasesInMarkdown,
  makePullRequestMediaKindAtom,
  splitPullRequestBody,
  type PullRequestBodySegment,
} from "@t3tools/client-runtime/pull-request-markdown";
import {
  mediaWebUrl,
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
  useEffect,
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
import { Button } from "../../ui/Button.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { imageLoaderFor } from "../../ui/RemoteImage.tsx";
import { useTheme } from "../../ui/theme.ts";
import type { ImageGalleryItem } from "../files/FilePreviews.tsx";
import { VideoFilePreview } from "../files/VideoFilePreview.tsx";
import { Markdown, type MarkdownImage } from "../markdown/Markdown.tsx";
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

/** Collects Markdown link reference definitions outside fenced code blocks without pulling remark into Nitro. */
function findMarkdownReferenceDefinitions(markdown: string): string[] {
  if (!markdown.includes("]:")) return [];
  const definitions: string[] = [];
  let fence: string | null = null;
  for (const line of markdown.split(/\r?\n/u)) {
    const fenceMatch = /^[ \t]{0,3}(`{3,}|~{3,})/u.exec(line);
    if (fenceMatch !== null) {
      const marker = fenceMatch[1]!;
      if (fence === null) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = null;
      continue;
    }
    if (fence !== null) continue;
    const stripped = line.replace(/^(?:[ \t]*>)+/u, "");
    if (/^[ \t]{0,3}\[[^\]]+\]:[ \t]*\S+/u.test(stripped)) {
      definitions.push(stripped.trim());
    }
  }
  return definitions;
}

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

function useForgeMediaLocation(): ForgeMediaLocation | null {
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
  if (explicit !== null) return explicit;
  if (environmentId === undefined || project?.workspaceRoot === undefined) return null;
  return {
    environmentId,
    cwd: project.workspaceRoot,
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
  const originalUrl = mediaWebUrl(props.url);
  const [failedUri, setFailedUri] = useState<string | null>(null);
  const { uri } = media;
  // The server measured it, so it is an image: only the others need a full decode to find out.
  const measured = media.dimensions !== undefined;
  useEffect(() => {
    if (uri === null || measured) return;
    let live = true;
    const settle = (failed: string | null) => {
      if (live) setFailedUri(failed);
    };
    imageLoaderFor(uri)
      .loadImage()
      .then(
        () => settle(null),
        () => settle(uri),
      );
    return () => {
      live = false;
    };
  }, [measured, uri]);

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

  if (media.unavailable || (uri !== null && failedUri === uri)) {
    return (
      <View
        layout={{ ...size, alignItems: "center", justifyContent: "center", gap: 8, padding: 12 }}
        style={{ background: theme.subtle, cornerRadius: 10 }}
      >
        <Text fontSize={12} color={theme.muted} textAlign="center">
          {m(msg("Image unavailable"))}
        </Text>
        {originalUrl === undefined ? null : (
          <Button
            label={m(msg("Open original"))}
            tone="secondary"
            compact
            onPress={() => openUrl(originalUrl)}
          />
        )}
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
    return (
      <VideoFilePreview url={media.uri} originalUrl={props.url} inline media={{ name, mimeType }} />
    );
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
  const location = useForgeMediaLocation();
  const changeRequest = useContext(ForgeChangeRequestContext);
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
    () => splitPullRequestBody(expanded, findMarkdownReferenceDefinitions, resolveUrl),
    [expanded, resolveUrl],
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

  const renderSegments = (list: ReadonlyArray<PullRequestBodySegment>) =>
    list.map((segment) => {
      if (segment.kind === "markdown") {
        return (
          <Markdown
            key={segment.id}
            variant="forge"
            text={segment.text}
            onLinkPress={onLinkPress}
            onTaskListItemPress={props.onTaskListItemPress}
            renderImage={renderImage}
          />
        );
      }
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
    return (
      <Markdown
        variant="forge"
        text={segments[0].text}
        onLinkPress={onLinkPress}
        onTaskListItemPress={props.onTaskListItemPress}
        renderImage={renderImage}
      />
    );
  }

  return <View layout={{ gap: 10 }}>{renderSegments(segments)}</View>;
});
