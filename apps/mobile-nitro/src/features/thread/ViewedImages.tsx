import { useAtomValue } from "@effect/atom-react";
import { resolveViewedImageAsset } from "@t3tools/client-runtime/work-log/presentation";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { fileBasename } from "@t3tools/shared/path";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Image, Text, View } from "nitro-ui-renderer";
import type { ImageLoader } from "nitro-ui-renderer/hybrids";

import { clearWhenEnvironmentRemoved } from "../../connection/environmentOwnedData.ts";
import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { useAssetUrlState } from "../../state/assets.ts";
import { environmentThreadDetails, projectAtomOrNone } from "../../state/threads.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useAssetImageLoader } from "../../ui/assetImages.ts";
import { svgImageLoaderFor } from "../../ui/RemoteImage.tsx";
import { useTheme } from "../../ui/theme.ts";
import type { ImageGalleryItem } from "../files/FilePreviews.tsx";
import { TIMELINE_GUTTER, useTimelineEmbedWidth } from "./embedWidth.ts";
import { openImagePreview } from "../files/openImagePreview.ts";

const GAP = 8;
const MAX_SIDE = 480;
// Enough for a half-width thumbnail at 3x.
const SVG_THUMBNAIL_PIXEL_SIZE = 720;
const MAX_CACHED_DIMENSIONS = 300;

export interface ImageDimensions {
  readonly width: number;
  readonly height: number;
  /** The loaded image, where loading it again could cost an API request. */
  readonly loader?: ImageLoader;
}

// Cached pixel sizes across scroll recycles so images draw at their final aspect ratio immediately.
const imageDimensionsCache = new Map<string, ImageDimensions>();

clearWhenEnvironmentRemoved((environmentId) => {
  for (const key of imageDimensionsCache.keys()) {
    if (key.includes(environmentId)) imageDimensionsCache.delete(key);
  }
});

export function cachedImageDimensions(key: string): ImageDimensions | undefined {
  return imageDimensionsCache.get(key);
}

export function rememberImageDimensions(
  key: string,
  dimensions: ImageDimensions | undefined,
): void {
  if (dimensions === undefined || dimensions.width <= 0 || dimensions.height <= 0) return;
  const existing = imageDimensionsCache.get(key);
  if (
    existing !== undefined &&
    existing.width === dimensions.width &&
    existing.height === dimensions.height
  ) {
    return;
  }
  if (imageDimensionsCache.size >= MAX_CACHED_DIMENSIONS) {
    imageDimensionsCache.delete(imageDimensionsCache.keys().next().value!);
  }
  imageDimensionsCache.set(key, dimensions);
}

/** apps/mobile's resolveMarkdownImageDisplaySize, else its 16:9 placeholder. */
export function displaySize(width: number, source: ImageDimensions | undefined) {
  const maxWidth = Math.min(width, MAX_SIDE);
  if (source === undefined || source.width <= 0 || source.height <= 0) {
    return { width: maxWidth, height: Math.round((maxWidth * 9) / 16) };
  }
  const scale = Math.min(
    1,
    width / source.width,
    MAX_SIDE / source.width,
    MAX_SIDE / source.height,
  );
  return { width: Math.round(source.width * scale), height: Math.round(source.height * scale) };
}

export function ViewedImage(props: {
  readonly environmentId: EnvironmentId;
  readonly asset: NonNullable<ReturnType<typeof resolveViewedImageAsset>>;
  readonly width: number;
}) {
  const theme = useTheme();
  const m = useMessages();
  const state = useAssetUrlState(props.environmentId, props.asset.resource);
  const svg = /\.svg$/i.test(props.asset.resource.path);
  const bitmap = useAssetImageLoader(props.environmentId, props.asset.resource, svg ? null : state);
  const cacheKey = `${props.environmentId}:${props.asset.resource.path}`;
  if (state._tag === "Success" && state.imageDimensions !== undefined) {
    rememberImageDimensions(cacheKey, state.imageDimensions);
  }
  const size = displaySize(
    props.width,
    (state._tag === "Success" ? state.imageDimensions : undefined) ??
      cachedImageDimensions(cacheKey),
  );
  const frame = { layout: size, style: { background: theme.codeBackground, cornerRadius: 10 } };
  if (state._tag !== "Success") {
    return (
      <View {...frame} layout={{ ...size, alignItems: "center", justifyContent: "center" }}>
        {state._tag === "Failure" ? (
          <Text fontSize={12} color={theme.muted} textAlign="center" layout={{ padding: 12 }}>
            {m(msg("Image unavailable"))}
          </Text>
        ) : (
          <ActivityIndicator />
        )}
      </View>
    );
  }
  return (
    <Image
      image={
        bitmap ?? svgImageLoaderFor(state.url + props.asset.srcFragment, SVG_THUMBNAIL_PIXEL_SIZE)
      }
      resizeMode="contain"
      layout={size}
      style={frame.style}
    />
  );
}

/** apps/mobile's viewed-images row: images a tool read, two to a row. */
export function ViewedImages(props: {
  readonly threadRef: ScopedThreadRef;
  readonly images: ReadonlyArray<{ readonly path: string; readonly pending: boolean }>;
}) {
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { environmentId, threadId } = props.threadRef;
  const thread = useAtomValue(environmentThreadDetails.threadAtom(props.threadRef));
  const worktreePath = useAtomValue(environmentThreadDetails.worktreePathAtom(props.threadRef));
  const project = useAtomValue(
    projectAtomOrNone(environmentId, thread?.projection.thread.projectId),
  );
  const workspaceRoot = worktreePath ?? project?.workspaceRoot ?? null;
  const width = Math.floor((useTimelineEmbedWidth() - GAP) / 2);
  const resolved = props.images.map((entry) => ({
    ...entry,
    asset: entry.pending ? null : resolveViewedImageAsset(entry.path, { threadId, workspaceRoot }),
  }));
  const galleryItems: ReadonlyArray<ImageGalleryItem> = resolved.flatMap((entry) =>
    entry.asset !== null && !/\.svg$/i.test(entry.path)
      ? [{ title: fileBasename(entry.path), resource: entry.asset.resource }]
      : [],
  );
  return (
    <View
      layout={{
        flexDirection: "row",
        flexWrap: "wrap",
        gap: GAP,
        paddingLeft: TIMELINE_GUTTER,
        paddingRight: TIMELINE_GUTTER,
        paddingBottom: 8,
      }}
    >
      {resolved.map(({ path, pending, asset }) => {
        const galleryIndex =
          asset === null
            ? -1
            : galleryItems.findIndex(
                (item) =>
                  "resource" in item &&
                  item.resource._tag === asset.resource._tag &&
                  "path" in item.resource &&
                  item.resource.path === asset.resource.path,
              );
        return (
          <View key={path} layout={{ width }}>
            {asset !== null ? (
              <Pressable
                onPress={() => {
                  if (/\.svg$/i.test(path)) {
                    navigation.push("ThreadFile", { environmentId, threadId, path });
                  } else if (galleryItems.length > 1 && galleryIndex >= 0) {
                    openImagePreview(navigation, {
                      environmentId,
                      title: fileBasename(path),
                      items: galleryItems,
                      initialIndex: galleryIndex,
                    });
                  } else {
                    openImagePreview(navigation, {
                      environmentId,
                      title: fileBasename(path),
                      resource: asset.resource,
                    });
                  }
                }}
              >
                <ViewedImage environmentId={environmentId} asset={asset} width={width} />
              </Pressable>
            ) : pending ? (
              <View
                layout={{
                  ...displaySize(width, undefined),
                  alignItems: "center",
                  justifyContent: "center",
                }}
                style={{ background: theme.codeBackground, cornerRadius: 10 }}
              >
                <ActivityIndicator />
              </View>
            ) : null}
          </View>
        );
      })}
    </View>
  );
}
