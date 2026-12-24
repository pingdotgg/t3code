// oxlint-disable-next-line effecttsgo/node-builtin-import -- Read and validate a bounded snapshot through one non-following file handle.
import * as NodeFSP from "node:fs/promises";
import * as NodeBuffer from "node:buffer";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type ChatAttachment,
  ChatAttachmentId,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
} from "@t3tools/contracts/chatAttachment";
import { imageMimeType, imageMimeTypeFromBytes } from "@t3tools/shared/image";
import * as Schema from "effect/Schema";

import {
  attachmentFileExtension,
  parseAttachmentFileExtension,
  parseThreadSegmentFromAttachmentId,
  resolveAttachmentPath,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";

export class MuseAttachmentError extends Schema.TaggedError<MuseAttachmentError>()(
  "MuseAttachmentError",
  {
    message: Schema.String,
  },
) {}
const invalid = (message: string) => new MuseAttachmentError({ message });

const isId = Schema.is(ChatAttachmentId);
const textTypes = new Map([
  [".txt", "text/plain"],
  [".md", "text/markdown"],
  [".csv", "text/csv"],
]);

function matchesType(attachment: ChatAttachment, bytes: Buffer) {
  const { name, type, mimeType } = attachment;
  if (type === "image") {
    return (
      parseAttachmentFileExtension(attachment.id) === null &&
      imageMimeType({ name, mimeType: "" }) === mimeType &&
      imageMimeTypeFromBytes(bytes) === mimeType
    );
  }
  const extension = attachmentFileExtension(name);
  if (type !== "file" || parseAttachmentFileExtension(attachment.id) !== extension.slice(1)) {
    return false;
  }
  if (extension === ".pdf") {
    return mimeType === "application/pdf" && bytes.subarray(0, 5).equals(Buffer.from("%PDF-"));
  }
  return (
    (textTypes.get(extension) === mimeType || (extension === ".md" && mimeType === "text/plain")) &&
    NodeBuffer.isUtf8(bytes) &&
    !bytes.includes(0)
  );
}

async function snapshot(file: string, size: number) {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = NodeFSP.constants;
  const before = await NodeFSP.lstat(file);
  if (!before.isFile() || before.nlink !== 1 || before.size !== size) {
    throw new Error("Invalid stored attachment");
  }
  const handle = await NodeFSP.open(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino || stat.nlink !== 1) {
      throw new Error("Stored attachment changed");
    }
    const { buffer, bytesRead } = await handle.read({ buffer: Buffer.alloc(size + 1) });
    if (bytesRead !== size) throw new Error("Stored attachment size changed");
    return buffer.subarray(0, size);
  } finally {
    await handle.close();
  }
}

export async function loadMuseAttachments(
  attachmentsDir: string,
  threadId: ThreadId,
  attachments: readonly ChatAttachment[],
) {
  if (
    attachments.length > 10 ||
    attachments.some(
      ({ sizeBytes }) =>
        !Number.isSafeInteger(sizeBytes) ||
        sizeBytes < 1 ||
        sizeBytes > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
    ) ||
    attachments.reduce((total, file) => total + file.sizeBytes, 0) > 20 * 1024 * 1024
  ) {
    throw invalid("Muse accepts up to 10 nonempty attachments, 10 MiB each and 20 MiB total.");
  }
  const segment = toSafeThreadAttachmentSegment(threadId);
  const ids = new Set<string>();
  const files = [];
  for (const attachment of attachments) {
    const { id, name, sizeBytes, mimeType } = attachment;
    if (
      !segment ||
      !isId(id) ||
      parseThreadSegmentFromAttachmentId(id) !== segment ||
      ids.has(id) ||
      /[\\/:\p{Cc}]/u.test(name) ||
      name.length > 255
    ) {
      throw invalid("Choose valid attachments from this T4 thread for Muse.");
    }
    ids.add(id);
    const file = resolveAttachmentPath({ attachmentsDir, attachment });
    const buffer = file ? await snapshot(file, sizeBytes).catch(() => null) : null;
    if (!buffer) throw invalid("A T4 attachment is missing or changed. Attach it again.");
    if (!matchesType(attachment, buffer)) {
      throw invalid(
        "Use PNG, JPEG, GIF, WebP, PDF or UTF-8 TXT, MD or CSV files with matching types for Muse.",
      );
    }
    files.push({ name, mimeType, buffer });
  }
  return files;
}
