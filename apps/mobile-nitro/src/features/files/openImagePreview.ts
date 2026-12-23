import { Platform } from "nitro-ui-core";
import type { StackNavigationProp } from "nitro-ui-navigation";
import type { View } from "nitro-ui-renderer/hybrids";

import type { DetailRoutes } from "../../routes.ts";
import { readAssetUrlState, watchAssetUrlState } from "../../state/assets.ts";
import { confirmStoredAssetImage, storedAssetImage } from "../../ui/assetImages.ts";
import type { StoredImage } from "../../ui/storedImage.ts";
import { presentImageViewer, updateImageViewer } from "../../ui/uikit.ts";

type ImagePreviewParams = DetailRoutes["ImagePreview"];

let presentation = 0;

const immediateUrl = (stored: StoredImage | undefined) =>
  stored === undefined || stored.mutable ? "" : stored.url;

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
  // An original that the thread already stored is not downloaded again.
  const stored = items.map((item) =>
    "resource" in item
      ? storedAssetImage(
          params.environmentId,
          item.resource,
          readAssetUrlState(params.environmentId, item.resource),
        )
      : undefined,
  );
  presentImageViewer(
    items.map((item, index) => {
      const source = sources[index] ?? undefined;
      return {
        // A file that can change on the host arrives once a new mint confirms its revision.
        url: "url" in item ? item.url : immediateUrl(stored[index]),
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
  items.forEach((item, index) => {
    if (!("resource" in item)) return;
    const watch = () =>
      stops.push(
        watchAssetUrlState(params.environmentId, item.resource, (state) => {
          if (presentation !== token || state._tag === "Loading") return;
          // A cached URL can outlive its signature; the refresh after mount brings a live one.
          if (state._tag === "Success" && state.expiresAt <= Date.now()) return;
          updateImageViewer(index, state._tag === "Success" ? state.url : "");
        }),
      );
    const file = stored[index];
    if (file === undefined) return watch();
    // The page needs no URL with its file. Without it, a page that waits takes the first URL,
    // and one whose file has left the disk takes a URL once loading the file has failed.
    void confirmStoredAssetImage(params.environmentId, item.resource, file).then((url) => {
      if (presentation !== token) return;
      if (url === null) watch();
      else if (file.mutable) updateImageViewer(index, url);
    });
  });
}
