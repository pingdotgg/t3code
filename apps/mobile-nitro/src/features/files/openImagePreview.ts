import { Platform } from "nitro-ui-core";
import type { StackNavigationProp } from "nitro-ui-navigation";
import type { View } from "nitro-ui-renderer/hybrids";

import type { DetailRoutes } from "../../routes.ts";
import { type AssetUrlState, watchAssetUrlState } from "../../state/assets.ts";
import { confirmStoredImage } from "../../ui/assetImages.ts";
import { presentImageViewer, updateImageViewer } from "../../ui/uikit.ts";

type ImagePreviewParams = DetailRoutes["ImagePreview"];

let presentation = 0;

/** An environment signs only a few URLs at a time, so the image being looked at goes first. */
export const nearestFirst = <T>(items: ReadonlyArray<T>, index: number) =>
  [...items.entries()].sort(([a], [b]) => Math.abs(a - index) - Math.abs(b - index));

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
  const controller = new AbortController();
  const stops: Array<() => void> = [() => controller.abort()];
  presentImageViewer(
    items.map((item, index) => {
      const source = sources[index] ?? undefined;
      return {
        url: "url" in item ? item.url : "",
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
  // shared URL, not refreshing it, keeps thumbnails without a stored file drawn; the native page
  // takes the first URL, and a later one after that fails.
  for (const [index, item] of nearestFirst(items, selectedIndex)) {
    if (!("resource" in item)) continue;
    let latest: AssetUrlState = { _tag: "Loading" };
    let lookup: "waiting" | "running" | "done" = "waiting";
    const showUrl = () => {
      // A cached URL can outlive its signature; the refresh after mount brings a live one.
      if (latest._tag === "Success" && latest.expiresAt <= Date.now()) return;
      updateImageViewer(index, latest._tag === "Success" ? latest.url : "");
    };
    stops.push(
      watchAssetUrlState(params.environmentId, item.resource, (state) => {
        // A lost connection reads as Loading, but a download from the latest URL may still work.
        if (presentation !== token || state._tag === "Loading") return;
        latest = state;
        if (lookup === "waiting" && state._tag === "Success") {
          lookup = "running";
          void confirmStoredImage(params.environmentId, item.resource, controller.signal).then(
            (image) => {
              if (presentation !== token) return;
              if (image?.source === null) {
                // Refused: a later URL is confirmed again.
                lookup = "waiting";
                updateImageViewer(index, "");
                return;
              }
              lookup = "done";
              if (image) updateImageViewer(index, image.source);
              showUrl();
            },
          );
        } else if (lookup !== "running") {
          showUrl();
        }
      }),
    );
  }
}
