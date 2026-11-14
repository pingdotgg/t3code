import { useAtomValue } from "@effect/atom-react";
import { mediaReferenceFileName, mediaUrlReference } from "@t3tools/client-runtime/media-reference";
import { makePullRequestMediaKindAtom } from "@t3tools/client-runtime/pull-request-markdown";
import { assetImageCacheKey } from "@t3tools/client-runtime/state/asset-image-cache-key";
import { fetch } from "expo/fetch";
import { useGT } from "gt-react-native";
import { createContext, useContext, useState } from "react";
import {
  pullRequestMediaSource,
  pullRequestImageSource,
  pullRequestMediaUri,
  type PullRequestMediaLocation,
} from "./pullRequestMediaSource";
import { useFilePreviewGallery } from "../../components/ui/FilePreviewGallery";
import { videoMimeType } from "@t3tools/shared/video";
import { Pressable, View } from "react-native";
import { Image } from "expo-image";
import { AppText } from "../../components/ui/AppText";
import { pullRequestMediaResource } from "@t3tools/client-runtime/pull-request-markdown";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import * as Option from "effect/Option";
import { assetEnvironment, useAssetUrlState, useRefreshAssetUrl } from "../../state/assets";
import { usePreparedConnection } from "../../state/session";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import type { MarkdownImageSourceResolver } from "../../native/SelectableMarkdownText.types";
import { tryOpenWebLink } from "../../lib/openExternalUrl";
import { MediaVideoPlayer } from "../../components/MediaVideoPlayer";
import { VideoAttachmentTile } from "../../components/VideoAttachmentTile";
import { VideoPreviewModal, type VideoPreviewSource } from "../../components/ui/VideoPreviewModal";
import { ThreadMarkdownImageView } from "../threads/ThreadMarkdownImage";
import {
  FilePreviewModal,
  type FilePreviewSource,
  type FilePreviewItem,
} from "../../components/ui/FilePreviewModal";

export const PullRequestMediaVisibleContext = createContext(true);

export const PullRequestMediaContext = createContext<PullRequestMediaLocation | null>(null);

const pullRequestMediaKind = makePullRequestMediaKindAtom(fetch);

export function usePullRequestMediaUrl(url: string) {
  const context = useContext(PullRequestMediaContext);
  const source = pullRequestMediaSource(url, context);
  const resource = "resource" in source ? (source.resource ?? null) : null;
  const asset = useAssetUrlState(context?.environmentId ?? null, resource);
  const refresh = useRefreshAssetUrl(context?.environmentId ?? null, resource);
  const { uri, proxied, unavailable } = pullRequestMediaUri(url, resource !== null, asset);
  return {
    uri,
    cacheKey:
      context && resource && proxied
        ? assetImageCacheKey(context.environmentId, resource)
        : undefined,
    unavailable,
    // Media the server will not proxy plays and previews from its own URL, as it shows inline.
    source: proxied ? source : { uri: url },
    resolvePlaybackUri: resource && proxied ? async () => (await refresh()) ?? null : undefined,
  };
}

/** For images the native renderer draws itself, such as one wrapped in a link. */
export function usePullRequestImageSource(
  resolveUrl: (href: string) => string,
): MarkdownImageSourceResolver {
  const context = useContext(PullRequestMediaContext);
  const connection = usePreparedConnection(context?.environmentId ?? null);
  const httpBaseUrl = Option.isSome(connection) ? connection.value.httpBaseUrl : null;
  const createUrl = useAtomQueryRunner(assetEnvironment.createUrl, { reportFailure: false });
  return async (image) => {
    const url = resolveUrl(image.href);
    const resource = context && pullRequestMediaResource(url, context.cwd, context.repository);
    if (!resource) return { uri: url };
    if (httpBaseUrl === null) throw new Error("Pull request image is unavailable");
    const result = await createUrl({ environmentId: context.environmentId, input: { resource } });
    const uri =
      result._tag === "Success" ? resolveAssetUrl(httpBaseUrl, result.value.relativeUrl) : null;
    if (uri === null) throw new Error("Could not authorize pull request image");
    return { uri };
  };
}

export function PullRequestMedia(props: {
  readonly url: string;
  readonly kind: "image" | "video" | "unknown";
  readonly caption?: string;
  readonly compact?: boolean;
}) {
  const media = usePullRequestMediaUrl(props.url);
  const gt = useGT();
  const visible = useContext(PullRequestMediaVisibleContext);
  const context = useContext(PullRequestMediaContext);
  const withGallery = useFilePreviewGallery();
  const [image, setImage] = useState<FilePreviewSource | null>(null);
  const [video, setVideo] = useState<VideoPreviewSource | null>(null);
  const [knownKind, setKnownKind] = useState<"image" | "video" | null>(null);
  const kind = props.kind === "unknown" ? knownKind : props.kind;
  const detected = useAtomValue(pullRequestMediaKind(kind === null ? media.uri : null));
  const detectedKind = detected._tag === "Success" ? detected.value : null;
  if (kind === null && detectedKind !== null) setKnownKind(detectedKind);
  const name =
    props.caption || mediaReferenceFileName({ kind: "url", url: props.url }) || gt`Attachment`;
  if (kind === null) {
    return (
      <Pressable
        accessibilityRole="link"
        onPress={() => void tryOpenWebLink(props.url, "pull-request")}
      >
        <AppText numberOfLines={1} className="text-primary-text">
          {name}
        </AppText>
      </Pressable>
    );
  }
  if (kind === "image" && props.compact) {
    const source = { ...pullRequestImageSource(props.url, context), name };
    return (
      <PullRequestImageAttachment
        url={props.url}
        caption={name}
        source={source}
        gallery={[source]}
      />
    );
  }
  if (kind === "image")
    return (
      <>
        <ThreadMarkdownImageView
          uri={media.uri}
          sourceKey={props.url}
          cacheKey={media.cacheKey}
          unavailable={media.unavailable}
          alt={name}
          onPressPreview={(source) =>
            setImage(
              withGallery({
                ...pullRequestImageSource(props.url, context),
                name,
                sourceIdentifier: source.sourceIdentifier,
              }),
            )
          }
        />
        <FilePreviewModal source={image} onRequestClose={() => setImage(null)} />
      </>
    );
  const videoMime =
    videoMimeType({ name: props.url.split(/[?#]/)[0] ?? props.url, mimeType: "" }) ?? "video/mp4";
  const videoActionsSource = {
    reference: mediaUrlReference(props.url),
    name,
    mimeType: videoMime,
    ...media.source,
  };
  const videoPreviewSource: VideoPreviewSource = {
    type: "media",
    ...media.source,
    name,
    mimeType: videoMime,
    actionsSource: videoActionsSource,
  };
  return (
    <View style={props.compact ? { width: 176 } : undefined}>
      {props.compact ? (
        <VideoAttachmentTile
          name={name}
          sourceIdentifier={props.url}
          thumbnailSource={visible ? media.uri : null}
          actionsSource={{ ...videoActionsSource, sourceIdentifier: props.url }}
          style={{ width: 176, height: 112, borderRadius: 16 }}
          onPress={() => setVideo(videoPreviewSource)}
        />
      ) : (
        <MediaVideoPlayer
          uri={media.uri}
          unavailable={media.unavailable}
          name={name}
          thumbnailKey={props.url}
          thumbnailVisible={visible}
          visible={visible}
          resolvePlaybackUri={media.resolvePlaybackUri}
          actionsSource={videoActionsSource}
        />
      )}
      <VideoPreviewModal source={video} onRequestClose={() => setVideo(null)} />
    </View>
  );
}

export function PullRequestImageAttachment(props: {
  readonly url: string;
  readonly caption: string;
  readonly source: FilePreviewItem;
  readonly gallery: readonly FilePreviewItem[];
}) {
  const media = usePullRequestMediaUrl(props.url);
  const gt = useGT();
  const [preview, setPreview] = useState<FilePreviewSource | null>(null);
  return (
    <>
      <Pressable
        accessibilityRole="imagebutton"
        accessibilityLabel={gt`View attachment: ${{ caption: props.caption }}`}
        onPress={() => setPreview({ ...props.source, gallery: props.gallery })}
        className="gap-2 active:opacity-70"
        style={{ width: 176 }}
      >
        <View className="overflow-hidden rounded-2xl border border-border-subtle bg-grouped-card">
          <Image
            source={media.uri ? { uri: media.uri, cacheKey: media.cacheKey } : null}
            style={{ width: 174, height: 112 }}
            contentFit="contain"
            cachePolicy="memory-disk"
          />
        </View>
        <AppText numberOfLines={1} className="text-xs text-foreground-muted">
          {props.caption}
        </AppText>
      </Pressable>
      <FilePreviewModal source={preview} onRequestClose={() => setPreview(null)} />
    </>
  );
}
