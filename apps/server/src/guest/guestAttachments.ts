import { chatMarkdownImageSources } from "@t3tools/shared/markdownPipeline";

import { repliesShowImageWithSources } from "./guestAttachmentHelpers.ts";

export {
  guestHostImageType,
  type GuestAttachmentDraft,
  type GuestUpload,
  type GuestUploadRejection,
  type InspectedGuestUpload,
} from "./guestAttachmentHelpers.ts";

/**
 * Whether an agent reply shows the image at `path`, so the guest already sees it. `imageSources`
 * lets the caller reuse a reply's parse across requests.
 */
export function repliesShowImage<Reply extends { readonly text: string }>(
  path: string,
  replies: ReadonlyArray<Reply>,
  imageSources: (reply: Reply) => ReadonlyArray<string> = (reply) =>
    chatMarkdownImageSources(reply.text),
) {
  return repliesShowImageWithSources(path, replies, imageSources);
}
