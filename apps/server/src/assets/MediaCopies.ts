// oxlint-disable effecttsgo/node-builtin-import -- a validated descriptor is copied, which FileSystem cannot do
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeStreamPromises from "node:stream/promises";

import { MediaCopyName } from "@t3tools/contracts/assets";
import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import { hostPreviewMimeTypeFromExtension } from "@t3tools/shared/filePreview";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import * as ServerConfig from "../config.ts";
import { toHostDrivePath } from "../workspace/hostDrivePath.ts";
import { openMediaFile } from "./MediaFile.ts";

class MediaCopyError extends Schema.TaggedError<MediaCopyError>()("MediaCopyError", {
  path: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to copy image '${this.path}'.`;
  }
}

const isMediaCopyName = Schema.is(MediaCopyName);
const hash = (value: string) =>
  NodeCrypto.createHash("sha256").update(value).digest("hex").slice(0, 32);

// Apart from attachments, which a connection without file access can load by id.
const COPIES_FOLDER = "media-copies";

/** Where a copy is, or null for anything that is not the name of one. */
export const mediaCopyPath = (attachmentsDir: string, name: string) =>
  isMediaCopyName(name) ? NodePath.join(attachmentsDir, COPIES_FOLDER, name) : null;

/**
 * Copies an image that a message shows, and returns the copy's name. Null for a file the asset
 * route would not serve as an image, or that is too large. The same message and path give one copy.
 */
export const keepImage = Effect.fn("MediaCopies.keepImage")(
  function* (message: { readonly threadId: string; readonly id: string }, filePath: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const isImage = (file: string) =>
      hostPreviewMimeTypeFromExtension(path.extname(file).toLowerCase())?.startsWith("image/");
    const extension = path.extname(filePath).toLowerCase();
    const name = `${hash(message.threadId)}-${hash(`${message.id}\0${filePath}`)}${extension}`;
    const copy = mediaCopyPath(attachmentsDir, name);
    if (copy === null) return null;
    // A finished reply can be sent again with more in it. Its image stays as first shown.
    if (yield* fileSystem.exists(copy)) return name;
    const isServerInternalPath = yield* makeIsServerInternalPath;
    const file = yield* fileSystem.realPath(yield* toHostDrivePath(filePath));
    if (!isImage(filePath) || !isImage(file) || (yield* isServerInternalPath(file))) return null;
    yield* fileSystem.makeDirectory(path.dirname(copy), { recursive: true });
    return yield* openMediaFile(file).pipe(
      Effect.flatMap((opened) => {
        if (opened === null || opened.info.size === 0n) return Effect.succeed(null);
        if (opened.info.size > BigInt(PROVIDER_SEND_TURN_MAX_FILE_BYTES)) {
          return Effect.succeed(null);
        }
        const { handle, info } = opened;
        // Runs that share a provider session can copy one image at the same time.
        const part = `${copy}.${NodeCrypto.randomUUID()}.part`;
        return Effect.tryPromise({
          try: () =>
            NodeStreamPromises.pipeline(
              handle.createReadStream({ start: 0, end: Number(info.size) - 1, autoClose: false }),
              NodeFS.createWriteStream(part),
            ),
          catch: (cause) => new MediaCopyError({ path: file, cause }),
        }).pipe(
          // A copy that is there stays: its URL is bound to that file. Not every disk has links.
          Effect.andThen(
            fileSystem
              .link(part, copy)
              .pipe(
                Effect.catch(() =>
                  Effect.flatMap(fileSystem.exists(copy), (isKept) =>
                    isKept ? Effect.void : fileSystem.rename(part, copy),
                  ),
                ),
              ),
          ),
          Effect.as(name),
          Effect.ensuring(fileSystem.remove(part, { force: true }).pipe(Effect.ignore)),
        );
      }),
      Effect.scoped,
    );
  },
  Effect.orElseSucceed(() => null),
);

/** Removes the copies of a thread that nothing shows any more, also those no message names. */
export const removeThreadCopies = Effect.fn("MediaCopies.removeThreadCopies")(function* (
  threadId: string,
  retained: ReadonlySet<string>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const directory = path.join(attachmentsDir, COPIES_FOLDER);
  const names = yield* fileSystem.readDirectory(directory).pipe(Effect.orElseSucceed(() => []));
  const prefix = `${hash(threadId)}-`;
  yield* Effect.forEach(
    names.filter((name) => name.startsWith(prefix) && !retained.has(name)),
    (name) => fileSystem.remove(path.join(directory, name), { force: true }),
    { discard: true },
  );
});
