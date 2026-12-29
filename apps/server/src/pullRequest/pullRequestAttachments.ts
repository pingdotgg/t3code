import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import { mediaMimeTypeFromExtension } from "@t3tools/shared/mediaPreview";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Equal from "effect/Equal";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { canReadThreadAttachment } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";

class AttachmentError extends Schema.TaggedError<AttachmentError>()("AttachmentError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

const matchesMedia = (bytes: Uint8Array, mime: string) => {
  if (mime === "video/webm")
    return bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3;
  if (mime === "video/mp4" || mime === "video/quicktime") {
    return new TextDecoder().decode(bytes.subarray(4, 8)) === "ftyp";
  }
  return imageMimeTypeFromBytes(bytes) === mime;
};

// Snapshot and check the whole batch before any upload or push. Providers never open agent paths.
export const makeAttachmentReader = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const owned = canReadThreadAttachment(fs, attachmentsDir);
  return Effect.fn("readPullRequestAttachments")(function* (
    threadId: string,
    root: string,
    files: readonly string[] | undefined,
  ) {
    if (files === undefined) return undefined;
    const unreadable = (cause: unknown) =>
      new AttachmentError({ message: "Could not read the PR attachment or its workspace.", cause });
    const workspace = yield* fs.realPath(root).pipe(Effect.mapError(unreadable));
    let remaining = 100 * 1024 * 1024;
    return yield* Effect.forEach(files, (file) =>
      Effect.gen(function* () {
        const resolved = yield* fs.realPath(path.resolve(root, file));
        if (!isWithinRoot(path, resolved, workspace) && !(yield* owned(threadId, resolved))) {
          return yield* new AttachmentError({
            message: "Use a file in this thread's workspace or its own attachments.",
          });
        }
        const name = path.basename(resolved);
        const mimeType = mediaMimeTypeFromExtension(path.extname(name));
        if (!mimeType || !/\.(?:png|jpe?g|gif|webp|mp4|mov|webm)$/i.test(name)) {
          return yield* new AttachmentError({
            message: "Attach a PNG, JPEG, GIF, WebP, MP4, MOV or WebM file.",
          });
        }
        const stat = yield* fs.stat(resolved);
        const limit = mimeType.startsWith("image/")
          ? Math.min(remaining, 10 * 1024 * 1024)
          : remaining;
        if (stat.type !== "File" || stat.size <= 0 || stat.size > limit) {
          return yield* new AttachmentError({
            message: "Use nonempty files up to 10 MiB per image and 100 MiB total.",
          });
        }
        // Check the open file as well. A link could have changed since realPath.
        const handle = yield* fs.open(resolved);
        const opened = yield* handle.stat;
        if (
          opened.dev !== stat.dev ||
          !Equal.equals(opened.ino, stat.ino) ||
          (yield* fs.realPath(resolved)) !== resolved
        ) {
          return yield* new AttachmentError({
            message: "The attachment changed while opening it.",
          });
        }
        const bytes = new Uint8Array(Number(stat.size));
        let offset = 0;
        while (offset < bytes.length) {
          const read = yield* handle.read(bytes.subarray(offset));
          if (read === 0) break;
          offset += read;
        }
        if (offset !== bytes.length || !matchesMedia(bytes, mimeType)) {
          return yield* new AttachmentError({
            message: "The PR attachment does not match its format or size limit.",
          });
        }
        remaining -= bytes.length;
        return { path: file, name, mimeType, bytes };
      }).pipe(
        Effect.scoped,
        Effect.catchTags({ PlatformError: (cause) => Effect.fail(unreadable(cause)) }),
      ),
    );
  });
});
