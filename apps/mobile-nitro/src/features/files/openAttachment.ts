import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { imageMimeType } from "@t3tools/shared/image";
import type { StackNavigationProp } from "nitro-ui-navigation";
import type { View } from "nitro-ui-renderer/hybrids";

import type { DetailRoutes } from "../../routes.ts";
import type { ImageGalleryItem } from "./FilePreviews.tsx";
import { attachmentViewer } from "./attachmentViewer.ts";
import { openMarkdown, type OpenInspector } from "./openThreadFile.ts";
import { openImagePreview } from "./openImagePreview.ts";

function isRasterImage(attachment: ChatAttachment): boolean {
  return (
    (attachment.type === "image" ||
      attachment.mimeType.startsWith("image/") ||
      imageMimeType(attachment) !== null) &&
    attachment.mimeType !== "image/svg+xml" &&
    !/\.svg$/i.test(attachment.name)
  );
}

/**
 * Opens a message attachment like apps/mobile: images open in the full-screen gallery (swiping
 * across all sibling images when `gallery` is given, growing out of `thumbnail`'s view), other
 * files in their rich viewer.
 */
export function openAttachment(
  navigation: StackNavigationProp<DetailRoutes>,
  threadRef: ScopedThreadRef,
  attachment: ChatAttachment,
  gallery?: ReadonlyArray<ChatAttachment>,
  thumbnail?: (attachment: ChatAttachment) => View | undefined,
  openInspector: OpenInspector = null,
): void {
  if (!isRasterImage(attachment)) {
    const params = {
      ...threadRef,
      attachment: {
        id: attachment.id,
        name: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
      },
    };
    if (
      attachmentViewer(attachment) === "markdown" &&
      openMarkdown(navigation, params, openInspector)
    )
      return;
    navigation.push("ThreadAttachment", params);
    return;
  }
  const siblings = (gallery ?? [attachment]).filter(isRasterImage);
  const pages = siblings.some((item) => item.id === attachment.id) ? siblings : [attachment];
  const items: ReadonlyArray<ImageGalleryItem> = pages.map((item) => ({
    title: item.name,
    resource: {
      _tag: "attachment",
      attachmentId: item.id,
      fileName: item.name,
      mimeType: item.mimeType,
      disposition: "inline",
    },
  }));
  openImagePreview(
    navigation,
    {
      environmentId: threadRef.environmentId,
      title: attachment.name,
      items,
      initialIndex: Math.max(
        0,
        pages.findIndex((item) => item.id === attachment.id),
      ),
    },
    pages.map((item) => thumbnail?.(item)),
  );
}
