import { T3UIKit } from "app-t3uikit";
import { Platform } from "nitro-ui-core";
import type { StackNavigationProp } from "nitro-ui-navigation";
import type { View } from "nitro-ui-renderer/hybrids";

import type { DetailRoutes } from "../../routes.ts";
import { refreshAssetUrl } from "../../state/assets.ts";

type ImagePreviewParams = DetailRoutes["ImagePreview"];

let native: T3UIKit | undefined;
let presentation = 0;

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
  native ??= new T3UIKit();
  const uikit = native;
  uikit.presentImageViewer(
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
      if (presentation === token) presentation++;
    },
  );
  // A refresh would also reset the URL the tapped thumbnails draw from, blanking them.
  items.forEach((item, index) => {
    if (!("resource" in item)) return;
    void refreshAssetUrl(params.environmentId, item.resource, { refresh: false }).then(
      (url) => {
        if (presentation === token) uikit.updateImageViewer(index, url ?? "");
      },
      () => {
        if (presentation === token) uikit.updateImageViewer(index, "");
      },
    );
  });
}
