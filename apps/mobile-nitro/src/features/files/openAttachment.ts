import type { ChatAttachment, ScopedThreadRef } from "@t3tools/contracts";
import type { StackNavigationProp } from "react-nitro-navigation";

import type { DetailRoutes } from "../../routes.ts";

/** Opens a message attachment like apps/mobile: images full screen, other files in a viewer. */
export function openAttachment(
  navigation: StackNavigationProp<DetailRoutes>,
  threadRef: ScopedThreadRef,
  attachment: ChatAttachment,
): void {
  if (attachment.type === "image" || attachment.mimeType.startsWith("image/")) {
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
