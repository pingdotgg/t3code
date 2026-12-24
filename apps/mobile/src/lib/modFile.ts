import { type EnvironmentId, PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts";
import type { DocumentPickerAsset } from "expo-document-picker";

import { prepareTurnAttachments } from "./attachmentUpload";
import {
  createComposerFileAttachment,
  removePersistedComposerAttachmentFile,
} from "./composerImages";
import { beginForegroundHandoff } from "./foreground-handoff";

/** Null when the user closes the picker. */
export async function pickModFile(): Promise<DocumentPickerAsset | null> {
  const { getDocumentAsync } = await import("expo-document-picker");
  const endHandoff = beginForegroundHandoff();
  try {
    // Pickers have no shared type for .jar, so the server checks what the file is.
    const result = await getDocumentAsync({ copyToCacheDirectory: true });
    return result.canceled ? null : (result.assets[0] ?? null);
  } finally {
    endHandoff();
  }
}

/** Uploads the file and returns its pending attachment id. */
export async function uploadModFile(
  environmentId: EnvironmentId,
  file: DocumentPickerAsset,
): Promise<string> {
  const attachment = await createComposerFileAttachment({
    uri: file.uri,
    name: file.name.trim() || "mod.jar",
    mimeType: "application/java-archive",
    sizeBytes: file.size ?? null,
    maxBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  });
  try {
    const uploaded = await prepareTurnAttachments({ environmentId, attachments: [attachment] });
    const id = uploaded.status === "ready" ? uploaded.pendingAttachmentIds[0] : undefined;
    if (id === undefined) throw new Error("Upload failed");
    return id;
  } finally {
    await removePersistedComposerAttachmentFile(attachment.fileUri);
  }
}
