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

export class ImageFileError extends Schema.TaggedError<ImageFileError>()("ImageFileError", {
  reason: Schema.Literals([
    "not-regular",
    "changed",
    "too-large",
    "total-size",
    "count",
    "path",
    "duplicate",
    "unsupported",
    "read",
    "mismatch",
  ]),
  filename: Schema.optionalKey(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    switch (this.reason) {
      case "not-regular":
        return `${this.filename} must be a regular file. Symlinks are unsupported.`;
      case "changed":
        return `Image changed while reading ${this.filename}.`;
      case "too-large":
        return `${this.filename} exceeds the 10 MiB image limit.`;
      case "total-size":
        return "Pull request images exceed the 20 MiB total limit.";
      case "count":
        return "Provide between 1 and 10 pull request images.";
      case "path":
        return "Provide absolute paths to local images.";
      case "duplicate":
        return `Duplicate image filename ${this.filename}.`;
      case "unsupported":
        return `Expected a PNG, JPEG, GIF or WebP image for ${this.filename}.`;
      case "read":
        return `Could not read image ${this.filename}.`;
      case "mismatch":
        return `Image contents do not match the extension of ${this.filename}.`;
    }
  }
}

const isImageFileError = Schema.is(ImageFileError);

async function readImageBytes(path: string, name: string, remaining: number) {
  const before = await NodeFSP.lstat(path, { bigint: true });
  if (!before.isFile()) {
    throw new ImageFileError({ reason: "not-regular", filename: name });
  }

  // Windows lacks these flags, so also verify that we opened the file we inspected.
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = NodeFSP.constants;
  await using file = await NodeFSP.open(path, O_RDONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0));
  const info = await file.stat({ bigint: true });
  const changed = () => new ImageFileError({ reason: "changed", filename: name });
  if (!info.isFile() || info.dev !== before.dev || info.ino !== before.ino) throw changed();
  const size = Number(info.size);
  if (size > MAX_IMAGE_BYTES) {
    throw new ImageFileError({ reason: "too-large", filename: name });
  }
  if (size > remaining) {
    throw new ImageFileError({ reason: "total-size", filename: name });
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
): Effect.fn.Return<readonly PullRequestImage[], ImageFileError> {
  if (paths.length < 1 || paths.length > 10) {
    return yield* new ImageFileError({ reason: "count" });
  }
  const names = new Set<string>();
  const images: PullRequestImage[] = [];
  let remaining = MAX_TOTAL_BYTES;
  for (const path of paths) {
    if (isNetworkPath(path) || !NodePath.isAbsolute(path)) {
      return yield* new ImageFileError({ reason: "path" });
    }
    const name = NodePath.basename(path);
    if (names.has(name)) {
      return yield* new ImageFileError({ reason: "duplicate", filename: name });
    }
    names.add(name);
    const contentType = imageMimeType({ name, mimeType: "" });
    if (!contentType) {
      return yield* new ImageFileError({ reason: "unsupported", filename: name });
    }
    const bytes = yield* Effect.tryPromise({
      try: () => readImageBytes(path, name, remaining),
      catch: (cause) =>
        isImageFileError(cause)
          ? cause
          : new ImageFileError({ reason: "read", filename: name, cause }),
    });
    if (imageMimeTypeFromBytes(bytes) !== contentType) {
      return yield* new ImageFileError({ reason: "mismatch", filename: name });
    }
    remaining -= bytes.length;
    images.push({ name, contentType, bytes });
  }
  return images;
});
