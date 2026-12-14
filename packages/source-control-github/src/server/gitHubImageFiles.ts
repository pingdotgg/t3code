// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect FileSystem lacks no-follow opens and descriptor identity checks.
import * as NodeFSP from "node:fs/promises";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Validate paths with the same host semantics as the native file open.
import * as NodePath from "node:path";

import { imageMimeType, imageMimeTypeFromBytes } from "@t3tools/shared/image";
import { isNetworkPath } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_BYTES = 20 * 1024 * 1024;

interface PullRequestImage {
  readonly name: string;
  readonly contentType: string;
  readonly bytes: Uint8Array;
}

class ImageFileError extends Schema.TaggedError<ImageFileError>()("ImageFileError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

const isImageFileError = Schema.is(ImageFileError);

async function readImageBytes(path: string, name: string, remaining: number) {
  const before = await NodeFSP.lstat(path, { bigint: true });
  if (!before.isFile()) {
    throw new ImageFileError({
      message: `${name} must be a regular file. Symlinks are unsupported.`,
    });
  }

  // Windows lacks these flags, so also verify that we opened the file we inspected.
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = NodeFSP.constants;
  await using file = await NodeFSP.open(path, O_RDONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0));
  const info = await file.stat({ bigint: true });
  const changed = () => new ImageFileError({ message: `Image changed while reading ${name}.` });
  if (!info.isFile() || info.dev !== before.dev || info.ino !== before.ino) throw changed();
  const size = Number(info.size);
  if (size > MAX_IMAGE_BYTES) {
    throw new ImageFileError({ message: `${name} exceeds the 10 MiB image limit.` });
  }
  if (size > remaining) {
    throw new ImageFileError({ message: "Pull request images exceed the 20 MiB total limit." });
  }

  // A growing file must never cause a read beyond the checked size.
  const bytes = new Uint8Array(size);
  for (let offset = 0; offset < size;) {
    const { bytesRead } = await file.read(bytes, offset, size - offset, offset);
    if (bytesRead === 0) throw changed();
    offset += bytesRead;
  }
  const after = await file.stat({ bigint: true });
  if (after.size !== info.size || after.mtimeNs !== info.mtimeNs) throw changed();
  return bytes;
}

export const readPullRequestImages = Effect.fn("GitHub.readPullRequestImages")(function* (
  paths: readonly string[],
): Effect.fn.Return<readonly PullRequestImage[], Error> {
  if (paths.length < 1 || paths.length > 10) {
    return yield* new ImageFileError({ message: "Provide between 1 and 10 pull request images." });
  }
  const names = new Set<string>();
  const images: PullRequestImage[] = [];
  let remaining = MAX_TOTAL_BYTES;
  for (const path of paths) {
    if (isNetworkPath(path) || !NodePath.isAbsolute(path)) {
      return yield* new ImageFileError({ message: "Provide absolute paths to local images." });
    }
    const name = NodePath.basename(path);
    if (names.has(name)) {
      return yield* new ImageFileError({ message: `Duplicate image filename ${name}.` });
    }
    names.add(name);
    const contentType = imageMimeType({ name, mimeType: "" });
    if (!contentType) {
      return yield* new ImageFileError({
        message: `Expected a PNG, JPEG, GIF or WebP image for ${name}.`,
      });
    }
    const bytes = yield* Effect.tryPromise({
      try: () => readImageBytes(path, name, remaining),
      catch: (cause) =>
        isImageFileError(cause)
          ? cause
          : new ImageFileError({ message: `Could not read image ${name}.`, cause }),
    });
    if (imageMimeTypeFromBytes(bytes) !== contentType) {
      return yield* new ImageFileError({
        message: `Image contents do not match the extension of ${name}.`,
      });
    }
    remaining -= bytes.length;
    images.push({ name, contentType, bytes });
  }
  return images;
});
