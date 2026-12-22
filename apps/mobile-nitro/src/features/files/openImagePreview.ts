import * as Base64 from "effect/encoding/Base64";
import { Platform } from "nitro-ui-core";
import type { StackNavigationProp } from "nitro-ui-navigation";
import type { View } from "nitro-ui-renderer/hybrids";

import type { DetailRoutes } from "../../routes.ts";
import { watchAssetUrlState } from "../../state/assets.ts";
import { isInlineSvgDataUrl, isSvgUrl } from "../../ui/dataImageUri.ts";
import { getAppearance } from "../../ui/theme.ts";
import { downloadImage, loadSvg } from "../../ui/RemoteImage.tsx";
import { presentImageViewer, updateImageViewer } from "../../ui/uikit.ts";

type ImagePreviewParams = DetailRoutes["ImagePreview"];

let presentation = 0;

/** One download serves both what the viewer shares and what it draws, so they are the same revision. */
async function downloadSvg(url: string): Promise<{ original: string; display?: string }> {
  try {
    const original = isInlineSvgDataUrl(url)
      ? url
      : `data:image/svg+xml;base64,${Base64.encode(new Uint8Array(await downloadImage(url)))}`;
    const display = await loadSvg(original, getAppearance() === "dark" ? "dark" : "light");
    return { original, display };
  } catch {
    return { original: url };
  }
}

/**
 * Opens images full screen. iOS presents apps/mobile's native gallery, which grows out of
 * `sources[i]` (the thumbnail each page was tapped from, when known); Android pushes ImagePreview.
 */
export function openImagePreview(
  navigation: StackNavigationProp<DetailRoutes>,
  params: ImagePreviewParams,
  sources: ReadonlyArray<View | null | undefined> = [],
): void {
  if (Platform.OS !== "ios") {
    navigation.push("ImagePreview", params);
    return;
  }
  const items =
    "items" in params
      ? params.items
      : "url" in params
        ? [{ title: params.title, url: params.url }]
        : [{ title: params.title, resource: params.resource }];
  if (items.length === 0) return;
  const selectedIndex = "items" in params ? (params.initialIndex ?? 0) : 0;
  const token = ++presentation;
  const stops: Array<() => void> = [];
  presentImageViewer(
    items.map((item, index) => {
      const source = sources[index] ?? undefined;
      return {
        url: "url" in item && !isSvgUrl(item.url) ? item.url : "",
        title: item.title,
        ...(source === undefined ? {} : { source }),
      };
    }),
    Math.max(0, Math.min(items.length - 1, selectedIndex)),
    () => {
      for (const stop of stops) stop();
      if (presentation === token) presentation++;
    },
  );
  // Subscribed after presenting, so no update reaches the viewer this one replaces. Watching the
  // shared URL, not refreshing it, keeps the tapped thumbnails drawn; the native page takes the
  // first URL, and a newly minted one after its download fails.
  const handed = new Set<number>();
  const deliver = async (index: number, url: string) => {
    const svg = isSvgUrl(url) && !handed.has(index) ? await downloadSvg(url) : null;
    if (presentation !== token) return;
    // A page keeps its first original, so a themed copy of a later download must not reach it.
    const first = svg !== null && !handed.has(index);
    if (svg !== null) handed.add(index);
    if (first) updateImageViewer(index, svg.original, svg.display);
    else updateImageViewer(index, url);
  };
  items.forEach((item, index) => {
    if (!("resource" in item)) {
      if (isSvgUrl(item.url)) void deliver(index, item.url);
      return;
    }
    stops.push(
      watchAssetUrlState(params.environmentId, item.resource, (state) => {
        if (presentation !== token || state._tag === "Loading") return;
        // A cached URL can outlive its signature; the refresh after mount brings a live one.
        if (state._tag === "Success" && state.expiresAt <= Date.now()) return;
        void deliver(index, state._tag === "Success" ? state.url : "");
      }),
    );
  });
}
