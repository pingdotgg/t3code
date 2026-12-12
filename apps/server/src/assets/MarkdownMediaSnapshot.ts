// oxlint-disable-next-line effecttsgo/node-builtin-import -- a synchronous sha256 names snapshots, as attachment ids are named
import * as NodeCrypto from "node:crypto";

import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES, type ThreadId } from "@t3tools/contracts";
import { hostPreviewMimeTypeFromExtension } from "@t3tools/shared/filePreview";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { openMediaFile, readMediaFileBytes } from "./MediaFile.ts";

// A message stores only the path it embeds, so a copy keeps the image after the file is gone.
const SNAPSHOT_DIRECTORY = "markdown-media";
const SNAPSHOT_KEY_PATTERN = /^[0-9a-f]{32}\.[a-z0-9]{1,10}$/;

const shortDigest = (value: string) =>
  NodeCrypto.createHash("sha256").update(value).digest("hex").slice(0, 32);

const threadSnapshotDirectory = Effect.fn("MarkdownMediaSnapshot.threadDirectory")(function* (
  threadId: ThreadId,
) {
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  return path.join(config.attachmentsDir, SNAPSHOT_DIRECTORY, shortDigest(threadId));
});

/** Null for anything but an image, which is all a snapshot is taken of. */
const markdownMediaSnapshotKey = Effect.fn("MarkdownMediaSnapshot.key")(function* (
  requestedPath: string,
) {
  const path = yield* Path.Path;
  const extension = path.extname(requestedPath).toLowerCase();
  if (!hostPreviewMimeTypeFromExtension(extension)?.startsWith("image/")) return null;
  const key = `${shortDigest(requestedPath)}${extension}`;
  return SNAPSHOT_KEY_PATTERN.test(key) ? key : null;
});

export const markdownMediaSnapshotPath = Effect.fn("MarkdownMediaSnapshot.path")(function* (
  threadId: ThreadId,
  key: string,
) {
  if (!SNAPSHOT_KEY_PATTERN.test(key)) return null;
  const path = yield* Path.Path;
  return path.join(yield* threadSnapshotDirectory(threadId), key);
});

/** The thread's copy of the image a message showed at `requestedPath`, when one was taken. */
export const findMarkdownMediaSnapshot = Effect.fn("MarkdownMediaSnapshot.find")(function* (
  threadId: ThreadId,
  requestedPath: string,
) {
  const key = yield* markdownMediaSnapshotKey(requestedPath);
  const snapshotPath = key === null ? null : yield* markdownMediaSnapshotPath(threadId, key);
  if (key === null || snapshotPath === null) return null;
  const fileSystem = yield* FileSystem.FileSystem;
  const info = yield* fileSystem.stat(snapshotPath).pipe(Effect.option);
  return Option.isSome(info) && info.value.type === "File" ? { key, path: snapshotPath } : null;
});

/** Copies the file unless the copy already matches its size and modification time. */
export const captureMarkdownMediaSnapshot = Effect.fn("MarkdownMediaSnapshot.capture")(
  function* (input: {
    readonly threadId: ThreadId;
    readonly requestedPath: string;
    readonly canonicalFile: string;
  }) {
    const key = yield* markdownMediaSnapshotKey(input.requestedPath);
    const target = key === null ? null : yield* markdownMediaSnapshotPath(input.threadId, key);
    if (target === null) return;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const file = yield* openMediaFile(input.canonicalFile);
        if (file === null || file.info.size > BigInt(PROVIDER_SEND_TURN_MAX_IMAGE_BYTES)) return;
        const sourceMtime = Number(file.info.mtimeMs);
        const existing = yield* fileSystem.stat(target).pipe(Effect.option);
        if (
          Option.isSome(existing) &&
          existing.value.size === file.info.size &&
          Option.getOrUndefined(existing.value.mtime)?.getTime() === sourceMtime
        ) {
          return;
        }
        const bytes = yield* readMediaFileBytes(input.canonicalFile, file, Number(file.info.size));
        if (bytes === null) return;
        yield* fileSystem.makeDirectory(path.dirname(target), { recursive: true });
        // Written beside the target and renamed, so a reader never sees a partial copy.
        const partial = `${target}.${NodeCrypto.randomUUID()}.partial`;
        yield* fileSystem.writeFile(partial, bytes).pipe(
          Effect.andThen(fileSystem.utimes(partial, sourceMtime / 1000, sourceMtime / 1000)),
          Effect.andThen(fileSystem.rename(partial, target)),
          Effect.onError(() => fileSystem.remove(partial, { force: true }).pipe(Effect.ignore)),
        );
      }),
    );
  },
);

export const removeThreadMarkdownMediaSnapshots = Effect.fn("MarkdownMediaSnapshot.removeThread")(
  function* (threadId: ThreadId) {
    const fileSystem = yield* FileSystem.FileSystem;
    yield* fileSystem.remove(yield* threadSnapshotDirectory(threadId), {
      recursive: true,
      force: true,
    });
  },
);
