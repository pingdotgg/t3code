import type { AssetResource, EnvironmentId, IssueRef } from "@t3tools/contracts";

import { useAssetUrls } from "~/assets/assetUrls";

export function noteAttachmentResource(note: IssueRef, name: string): AssetResource {
  return {
    _tag: "issue-attachment",
    projectId: note.projectId,
    tracker: note.tracker,
    ...(note.host === undefined ? {} : { host: note.host }),
    scope: note.scope,
    key: note.key,
    name,
  };
}

/** One URL per file, null for a file not shown as an image or one whose URL is not ready. */
export function useNoteAttachmentUrls(
  environmentId: EnvironmentId,
  note: IssueRef,
  files: ReadonlyArray<{ readonly name: string; readonly mimeType: string }>,
): ReadonlyArray<string | null> {
  const images = files.filter((file) => file.mimeType.startsWith("image/"));
  const urls = useAssetUrls(
    environmentId,
    images.map((file) => noteAttachmentResource(note, file.name)),
  );
  const byName = new Map(images.map((file, index) => [file.name, urls[index] ?? null]));
  return files.map((file) => byName.get(file.name) ?? null);
}
