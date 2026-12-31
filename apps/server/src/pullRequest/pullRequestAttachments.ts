import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import { mediaMimeTypeFromExtension } from "@t3tools/shared/mediaPreview";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { openMediaFile } from "../assets/MediaFile.ts";
import { isResolvedThreadAttachment } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";

class AttachmentError extends Schema.TaggedError<AttachmentError>()("AttachmentError", {
  path: Schema.String,
  reason: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    return `Cannot attach ${this.path}. ${this.reason}`;
  }
}

// Older QuickTime movies have no ftyp. Follow top-level atom sizes past the media to moov.
function hasMovieAtom(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  let at = 0;
  for (let count = 0; count < 48 && at + 8 <= bytes.length; count++) {
    const size = view.getUint32(at);
    const header = size === 1 ? 16 : 8;
    const remaining = bytes.length - at;
    if (header > remaining) return false;
    const length = size === 1 ? Number(view.getBigUint64(at + 8)) : size || remaining;
    if (length < header || length > remaining) return false;
    if (view.getUint32(at + 4) === 0x6d6f6f76) return length >= header + 8;
    at += length;
  }
  return false;
}

const matchesMedia = (bytes: Uint8Array, mime: string) => {
  if (mime === "video/webm")
    return bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3;
  if (mime === "video/mp4" || mime === "video/quicktime") {
    return (
      new TextDecoder().decode(bytes.subarray(4, 8)) === "ftyp" ||
      (mime === "video/quicktime" && hasMovieAtom(bytes))
    );
  }
  return imageMimeTypeFromBytes(bytes) === mime;
};

// Snapshot and check the whole batch before any upload or push. Providers never open agent paths.
export const makeAttachmentReader = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  return Effect.fn("readPullRequestAttachments")(function* (
    threadId: string,
    root: string,
    files: readonly string[] | undefined,
  ) {
    if (files === undefined) return undefined;
    const workspace = yield* fs
      .realPath(root)
      .pipe(
        Effect.mapError(
          (cause) =>
            new AttachmentError({ path: "files", reason: "Could not read the workspace.", cause }),
        ),
      );
    let remaining = 100 * 1024 * 1024;
    return yield* Effect.forEach(files, (file, index) => {
      const label = `#${index + 1} (${path
        .basename(file)
        .replace(/[\r\n]/g, " ")
        .slice(0, 128)})`;
      const unreadable = (cause: unknown) =>
        new AttachmentError({ path: label, reason: "Could not read the file.", cause });
      return Effect.gen(function* () {
        const resolved = yield* fs.realPath(path.resolve(root, file));
        if (!isWithinRoot(path, resolved, workspace)) {
          const directory = yield* fs
            .realPath(attachmentsDir)
            .pipe(Effect.orElseSucceed(() => null));
          if (!directory || !isResolvedThreadAttachment(threadId, resolved, directory)) {
            return yield* new AttachmentError({
              path: label,
              reason: "Use a file in this thread's workspace or its own attachments.",
            });
          }
        }
        const name = path.basename(resolved);
        const mimeType = mediaMimeTypeFromExtension(path.extname(name));
        if (!mimeType || !/\.(?:png|jpe?g|gif|webp|mp4|mov|webm)$/i.test(name)) {
          return yield* new AttachmentError({
            path: label,
            reason: "Attach a PNG, JPEG, GIF, WebP, MP4, MOV or WebM file.",
          });
        }
        const opened = yield* openMediaFile(resolved).pipe(Effect.mapError(unreadable));
        if (!opened) {
          return yield* new AttachmentError({
            path: label,
            reason: "The file changed or is not a regular file.",
          });
        }
        const limit = mimeType.startsWith("image/")
          ? Math.min(remaining, 10 * 1024 * 1024)
          : remaining;
        const size = opened.info.size;
        if (size <= 0 || size > limit) {
          return yield* new AttachmentError({
            path: label,
            reason: "Use nonempty files up to 10 MiB per image and 100 MiB total.",
          });
        }
        const bytes = new Uint8Array(Number(size));
        let offset = 0;
        while (offset < bytes.length) {
          const { bytesRead } = yield* Effect.tryPromise({
            try: () => opened.handle.read(bytes, offset, bytes.length - offset, offset),
            catch: unreadable,
          });
          if (bytesRead === 0) break;
          offset += bytesRead;
        }
        if (offset !== bytes.length || !matchesMedia(bytes, mimeType)) {
          return yield* new AttachmentError({
            path: label,
            reason: "The PR attachment does not match its format or size limit.",
          });
        }
        remaining -= bytes.length;
        return { path: file, name, mimeType, bytes };
      }).pipe(
        Effect.scoped,
        Effect.catchTags({ PlatformError: (cause) => Effect.fail(unreadable(cause)) }),
      );
    });
  });
});
