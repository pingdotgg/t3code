import type { ChatAttachment, ScopedThreadRef } from "@t3tools/contracts";
import type { StackNavigationProp } from "nitro-ui-navigation";

import type { DetailRoutes } from "../../routes.ts";
import type { ImageGalleryItem } from "./FilePreviews.tsx";

/**
 * Opens a message attachment like apps/mobile: images open in the full-screen pinch-zoom gallery
 * (swiping across all sibling images when `gallery` is given), other files in their rich viewer.
 */
export function openAttachment(
  navigation: StackNavigationProp<DetailRoutes>,
  threadRef: ScopedThreadRef,
  attachment: ChatAttachment,
  gallery?: ReadonlyArray<ChatAttachment>,
): void {
  const isImage =
    (attachment.type === "image" || attachment.mimeType.startsWith("image/")) &&
    attachment.mimeType !== "image/svg+xml" &&
    !/\.svg$/i.test(attachment.name);
  if (isImage) {
    const siblings = (gallery ?? [attachment]).filter(
      (candidate) =>
        (candidate.type === "image" || candidate.mimeType.startsWith("image/")) &&
        candidate.mimeType !== "image/svg+xml" &&
        !/\.svg$/i.test(candidate.name),
    );
    if (siblings.length > 1) {
      const items: ReadonlyArray<ImageGalleryItem> = siblings.map((item) => ({
        title: item.name,
        resource: {
          _tag: "attachment",
          attachmentId: item.id,
          fileName: item.name,
          mimeType: item.mimeType,
          disposition: "inline",
        },
      }));
      const initialIndex = Math.max(
        0,
        siblings.findIndex((item) => item.id === attachment.id),
      );
      navigation.push("ImagePreview", {
        environmentId: threadRef.environmentId,
        title: attachment.name,
        items,
        initialIndex,
      });
      return;
    }
    navigation.push("ImagePreview", {
      environmentId: threadRef.environmentId,
      title: attachment.name,
      resource: {
        _tag: "attachment",
        attachmentId: attachment.id,
        fileName: attachment.name,
        mimeType: attachment.mimeType,
        disposition: "inline",
      },
    });
    return;
  }
  navigation.push("ThreadAttachment", {
    ...threadRef,
    attachment: {
      id: attachment.id,
      name: attachment.name,
      mimeType: attachment.mimeType,
      sizeBytes: attachment.sizeBytes,
    },
  });
}
