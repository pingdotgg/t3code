import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  ChatAttachmentId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
} from "@t3tools/contracts/chatAttachment";
import { uploadTooLargeMessage } from "@t3tools/client-runtime/state/attachments";
import * as Schema from "effect/Schema";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";
import {
  classifyComposerAttachmentFile,
  composerFileAttachmentMimeType,
  environmentFileUploadLimit,
  normalizeComposerImageFileMimeType,
} from "../components/chat/composerAttachmentFiles";
import type { ComposerFileAttachment, ComposerImageAttachment } from "../composerDraftStore";
import { MAX_COMPRESSIBLE_SOURCE_BYTES, prepareImageForAttachment } from "../lib/imageCompression";
import {
  awaitAttachmentUploads,
  readAttachmentUpload,
  releaseAttachmentUpload,
  releasePersistedAttachmentUpload,
  startAttachmentUpload,
  verifyStashedAttachmentUpload,
} from "../lib/attachmentUploadQueue";
import { attachmentUploadFailureText } from "../lib/attachmentUploadState";
import { randomUUID } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentServerConfigsAtom } from "../state/server";
import { readPreparedConnection } from "../state/session";

/** An upload the host holds, so it survives a reload. Every send copies it into the new chat. */
export const RoomFile = Schema.Struct({
  key: Schema.String,
  type: Schema.Literals(["image", "file"]),
  id: ChatAttachmentId,
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
});
export type RoomFile = typeof RoomFile.Type;

export function useRoomFiles(
  environmentId: EnvironmentId,
  files: readonly RoomFile[],
  update: (change: (files: readonly RoomFile[]) => readonly RoomFile[]) => void,
) {
  const gt = useGT();
  const m = useMessages();
  const [uploading, setUploading] = useState<readonly { key: string; name: string }[]>([]);
  const [problem, setProblem] = useState("");

  async function prepare(
    file: File,
  ): Promise<ComposerFileAttachment | ComposerImageAttachment | string> {
    const id = randomUUID();
    const name = (file.name.trim() || "file").slice(-255);
    const kind = classifyComposerAttachmentFile(file);
    if (kind === "image" && file.size > 0 && file.size <= MAX_COMPRESSIBLE_SOURCE_BYTES) {
      const image = await prepareImageForAttachment(
        normalizeComposerImageFileMimeType(file),
        PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
      );
      if (image.ok)
        return {
          type: "image",
          id,
          name: image.file.name,
          mimeType: image.file.type,
          sizeBytes: image.file.size,
          previewUrl: "",
          file: image.file,
        };
    }
    const { maxFileAttachmentBytes: max, indirectRoute } = environmentFileUploadLimit(
      appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId) ?? null,
      readPreparedConnection(environmentId),
    );
    if (max === null) return gt`This host does not accept files.`;
    if (file.size > max)
      return uploadTooLargeMessage({ name, sizeBytes: file.size }, max, indirectRoute, m);
    const mimeType = composerFileAttachmentMimeType(file);
    return {
      type: "file",
      id,
      name,
      mimeType,
      sizeBytes: file.size,
      file: new File([file], name, { type: mimeType, lastModified: file.lastModified }),
    };
  }

  async function upload(file: File) {
    const slot = { key: randomUUID(), name: file.name };
    setUploading((list) => [...list, slot]);
    try {
      const item = await prepare(file);
      if (typeof item === "string") return setProblem(item);
      startAttachmentUpload({ environmentId, image: item });
      await awaitAttachmentUploads([item.id]);
      const state = readAttachmentUpload(item.id);
      if (state?.status !== "ready") {
        setProblem(
          file.name +
            ": " +
            (state?.status === "failed"
              ? attachmentUploadFailureText(state, m)
              : gt`Not uploaded.`),
        );
        releaseAttachmentUpload(item.id);
        return;
      }
      const saved: RoomFile = {
        key: item.id,
        type: item.type,
        id: ChatAttachmentId.make(state.attachmentId),
        name: item.name,
        mimeType: item.mimeType,
        sizeBytes: item.sizeBytes,
      };
      update((list) => [...list, saved]);
    } catch {
      setProblem(file.name + ": " + gt`Not uploaded.`);
    } finally {
      setUploading((list) => list.filter((entry) => entry !== slot));
    }
  }

  function remove(list: readonly RoomFile[]) {
    for (const file of list)
      releasePersistedAttachmentUpload({ id: file.key, environmentId, attachmentId: file.id });
    update((current) => current.filter((file) => !list.some((gone) => gone.key === file.key)));
  }

  return {
    uploading,
    problem,
    remove,
    add(list: readonly File[]) {
      setProblem("");
      const room = PROVIDER_SEND_TURN_MAX_ATTACHMENTS - files.length - uploading.length;
      if (list.length > room) setProblem(gt`You can attach up to 100 files.`);
      for (const file of list.slice(0, Math.max(0, room))) void upload(file);
    },
    /** The host clears unsent uploads after a day. False means at least one is not there. */
    async check() {
      const states = await Promise.all(
        files.map((file) =>
          verifyStashedAttachmentUpload({ environmentId, attachmentId: file.id }),
        ),
      );
      const expired = files.filter((_, i) => states[i]?.status === "missing");
      if (expired.length) {
        update((list) => list.filter((file) => !expired.some((gone) => gone.key === file.key)));
        setProblem(
          gt`These files are no longer on the host. Add them again:` +
            " " +
            expired.map((file) => file.name).join(", "),
        );
      } else if (states.some((state) => state.status === "failed"))
        setProblem(gt`Could not check the attached files. Try again.`);
      return states.every((state) => state.status === "verified");
    },
  };
}
