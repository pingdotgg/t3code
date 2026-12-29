import { useAtomValue } from "@effect/atom-react";
import {
  resolveViewedImageAsset,
  type ViewedImage as ViewedImageEntry,
} from "@t3tools/client-runtime/work-log/presentation";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { fileBasename } from "@t3tools/shared/path";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Image, Text, View } from "nitro-ui-renderer";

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
}

// Cached pixel sizes across scroll recycles so images draw at their final aspect ratio immediately.
const imageDimensionsCache = new Map<string, ImageDimensions>();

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
  readonly storedSize?: ImageDimensions | undefined;
}) {
  const theme = useTheme();
  const m = useMessages();
  const state = useAssetUrlState(props.environmentId, props.asset.resource);
  const { path, snapshotId } = props.asset.resource;
  const svg = /\.svg$/i.test(path);
  const bitmap = useAssetImageLoader(props.environmentId, props.asset.resource, svg ? null : state);
  const cacheKey = `${props.environmentId}:${snapshotId ?? path}`;
  if (state._tag === "Success" && state.imageDimensions !== undefined) {
    rememberImageDimensions(cacheKey, state.imageDimensions);
  }
  const size = displaySize(
    props.width,
    (state._tag === "Success" ? state.imageDimensions : undefined) ??
      cachedImageDimensions(cacheKey) ??
      props.storedSize,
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
  readonly images: ReadonlyArray<ViewedImageEntry>;
}) {
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { environmentId, threadId } = props.threadRef;
  const projectId = useAtomValue(
    environmentThreadDetails.threadOutlineAtom(props.threadRef),
    (thread) => thread?.projection.thread.projectId,
  );
  const worktreePath = useAtomValue(environmentThreadDetails.worktreePathAtom(props.threadRef));
  const project = useAtomValue(projectAtomOrNone(environmentId, projectId));
  const workspaceRoot = worktreePath ?? project?.workspaceRoot ?? null;
  const width = Math.floor((useTimelineEmbedWidth() - GAP) / 2);
  const resolved = props.images.map((entry) => ({
    ...entry,
    asset: entry.pending ? null : resolveViewedImageAsset(entry, { threadId, workspaceRoot }),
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
      {resolved.map(({ key, path, snapshotId, pending, asset, dimensions }) => {
        const galleryIndex =
          asset === null
            ? -1
            : galleryItems.findIndex(
                (item) => "resource" in item && item.resource === asset.resource,
              );
        return (
          <View key={key} layout={{ width }}>
            {asset !== null ? (
              <Pressable
                onPress={() => {
                  if (/\.svg$/i.test(path)) {
                    if (snapshotId === undefined) {
                      navigation.push("ThreadFile", { environmentId, threadId, path });
                      return;
                    }
                    navigation.push("ThreadAttachment", {
                      environmentId,
                      threadId,
                      attachment: {
                        resource: asset.resource,
                        name: fileBasename(path),
                        mimeType: "image/svg+xml",
                        sizeBytes: 0,
                      },
                    });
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
                <ViewedImage
                  environmentId={environmentId}
                  asset={asset}
                  width={width}
                  storedSize={dimensions}
                />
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
