import { useAtomValue } from "@effect/atom-react";
import { resolveViewedImageAsset } from "@t3tools/client-runtime/work-log/presentation";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { fileBasename } from "@t3tools/shared/path";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Image, Text, View } from "nitro-ui-renderer";
import { ImageLoader } from "nitro-ui-renderer/hybrids";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { useAssetUrlState } from "../../state/assets.ts";
import { environmentThreadDetails, projectAtomOrNone } from "../../state/threads.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { imageLoaderFor } from "../../ui/RemoteImage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { rasterizeSvg } from "../../ui/uikit.ts";
import type { ImageGalleryItem } from "../files/FilePreviews.tsx";
import { TIMELINE_GUTTER, useTimelineEmbedWidth } from "./embedWidth.ts";

const GAP = 8;
const MAX_SIDE = 480;
// Enough for a half-width thumbnail at 3x.
const SVG_PIXEL_SIZE = 720;

const svgLoaders = new Map<string, ImageLoader>();

/** UIImage cannot decode SVG, so SVG files are rasterized first. */
function svgLoaderFor(url: string): ImageLoader {
  let loader = svgLoaders.get(url);
  if (loader === undefined) {
    if (svgLoaders.size >= 100) svgLoaders.delete(svgLoaders.keys().next().value!);
    loader = new ImageLoader(
      async () => {
        const response = await fetch(url);
        if (!response.ok) throw new Error(`Image request failed with ${response.status}`);
        return rasterizeSvg(await response.text(), SVG_PIXEL_SIZE);
      },
      { allowCaching: true },
    );
    svgLoaders.set(url, loader);
  }
  return loader;
}

/** apps/mobile's resolveMarkdownImageDisplaySize, else its 16:9 placeholder. */
export function displaySize(width: number, source: { width: number; height: number } | undefined) {
  if (source === undefined || source.width <= 0 || source.height <= 0) {
    return { width, height: Math.round((width * 9) / 16) };
  }
  const scale = Math.min(
    1,
    width / source.width,
    MAX_SIDE / source.width,
    MAX_SIDE / source.height,
  );
  return { width: source.width * scale, height: source.height * scale };
}

export function ViewedImage(props: {
  readonly environmentId: EnvironmentId;
  readonly asset: NonNullable<ReturnType<typeof resolveViewedImageAsset>>;
  readonly width: number;
}) {
  const theme = useTheme();
  const m = useMessages();
  const state = useAssetUrlState(props.environmentId, props.asset.resource);
  const size = displaySize(
    props.width,
    state._tag === "Success" ? state.imageDimensions : undefined,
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
  const url = state.url + props.asset.srcFragment;
  return (
    <Image
      image={/\.svg$/i.test(props.asset.resource.path) ? svgLoaderFor(url) : imageLoaderFor(url)}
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
                    navigation.push("ImagePreview", {
                      environmentId,
                      title: fileBasename(path),
                      items: galleryItems,
                      initialIndex: galleryIndex,
                    });
                  } else {
                    navigation.push("ImagePreview", {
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
