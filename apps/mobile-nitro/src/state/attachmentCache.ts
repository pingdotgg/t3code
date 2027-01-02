import { PastedTextAttachmentSource } from "@t3tools/contracts/chatAttachment";
import type { PickedAttachment } from "app-t3uikit";
import * as Schema from "effect/Schema";

import { t3Platform } from "../platform/native.ts";
import { whenLaunchSettled } from "../platform/startupTrace.ts";

export const SavedDraftAttachment = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(["image", "video", "file"]),
  path: Schema.String,
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  width: Schema.Number,
  height: Schema.Number,
  thumbnailPath: Schema.String,
  source: Schema.optionalKey(PastedTextAttachmentSource),
});

const kept = new Set<string>();

/**
 * Copies the files of attachments that a saved draft or queued chat names out of the cache, which
 * the OS can purge. Their saved paths stay valid. Files only memory names stay in the cache: nothing
 * could find them again after a relaunch, so anywhere else they would never be deleted.
 */
export async function keepAttachmentFiles(
  attachments: ReadonlyArray<PickedAttachment>,
): Promise<void> {
  const paths = attachments
    .flatMap((attachment) => [attachment.path, attachment.thumbnailPath])
    .filter((path) => path !== "" && !kept.has(path));
  if (paths.length === 0) return;
  for (const path of paths) kept.add(path);
  try {
    await whenLaunchSettled();
    await t3Platform().keepCacheFiles(paths);
  } catch {
    // The cached files still work, and the next save or launch tries again.
    for (const path of paths) kept.delete(path);
  }
}

/** Deletes the attachments' files. */
export function discardAttachmentFiles(attachments: ReadonlyArray<PickedAttachment>): void {
  for (const attachment of attachments) {
    if (attachment.path !== "") {
      void t3Platform()
        .removeCacheFiles(attachment.path)
        .catch(() => undefined);
    }
    if (attachment.thumbnailPath !== "") {
      void t3Platform()
        .removeCacheFiles(attachment.thumbnailPath)
        .catch(() => undefined);
    }
  }
}
