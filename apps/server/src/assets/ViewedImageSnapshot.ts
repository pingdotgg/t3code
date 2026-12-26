import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES } from "@t3tools/contracts/chatAttachment";
import {
  classifyMarkdownImageSource,
  viewedImageMarkdownSource,
} from "@t3tools/shared/markdownLinks";
import { MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH, toolOutputImages } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { resolveAttachmentRelativePath } from "../attachmentPaths.ts";
import {
  createDeterministicAttachmentId,
  resolveAttachmentPathById,
  viewedImageStableKey,
} from "../attachmentStore.ts";
import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import * as ServerConfig from "../config.ts";
import { inferImageExtension, SAFE_IMAGE_FILE_EXTENSIONS } from "../imageMime.ts";
import { toHostDrivePath } from "../workspace/hostDrivePath.ts";
import { openMediaFile, readUnchangedMediaFile } from "./MediaFile.ts";

const readHostImage = Effect.fn("ViewedImageSnapshot.readHostImage")(function* (
  canonicalPath: string,
) {
  const path = yield* Path.Path;
  const extension = path.extname(canonicalPath).toLowerCase();
  if (!SAFE_IMAGE_FILE_EXTENSIONS.has(extension)) return null;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const file = yield* openMediaFile(canonicalPath);
      if (file === null || file.info.size > BigInt(PROVIDER_SEND_TURN_MAX_IMAGE_BYTES)) return null;
      const bytes = yield* readUnchangedMediaFile(canonicalPath, file);
      // A copy or a move can keep an old mtime, but not the ctime.
      const changedAtMs = Math.max(Number(file.info.mtimeMs), Number(file.info.ctimeMs));
      return bytes && { bytes, extension, changedAtMs };
    }),
  );
});

function receivedImage(output: unknown) {
  const image = toolOutputImages(output)[0];
  return image?.data === undefined || image.data.length > MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH
    ? null
    : {
        bytes: Buffer.from(image.data, "base64"),
        extension: inferImageExtension({ mimeType: image.mimeType }),
      };
}

/**
 * Keeps the picture a tool opened, because agents rewrite and delete the files they look at.
 * Returns its attachment id, which is the same for the same picture in one thread.
 */
export const snapshotViewedImage = Effect.fn("ViewedImageSnapshot.snapshot")(function* (input: {
  readonly threadId: ThreadId;
  readonly viewedPath: string;
  readonly output: unknown;
  readonly startedAt: DateTime.Utc | null;
  readonly workspaceRoot: string;
}) {
  // The clients' own rule. It refuses network paths, which Windows would sign in to.
  const source = classifyMarkdownImageSource(
    viewedImageMarkdownSource(input.viewedPath),
    input.workspaceRoot,
  );
  if (source._tag !== "WorkspaceFile") return undefined;
  const fileSystem = yield* FileSystem.FileSystem;
  const hostPath = yield* toHostDrivePath(source.path);
  const canonicalPath = yield* fileSystem
    .realPath(hostPath)
    .pipe(Effect.orElseSucceed(() => hostPath));
  // The live asset route refuses these files, so neither they nor the provider's copy is kept.
  const isServerInternalPath = yield* makeIsServerInternalPath;
  if (yield* isServerInternalPath(canonicalPath)) return undefined;
  const file = yield* readHostImage(canonicalPath).pipe(Effect.orElseSucceed(() => null));
  // Clients draw a .svg path as SVG, which a provider's raster copy is not.
  const received = /\.svg$/i.test(source.path) ? null : receivedImage(input.output);
  // Providers shrink what they send the model, so prefer the file while it is surely the one read.
  const fileIsUnchanged =
    file !== null &&
    input.startedAt !== null &&
    file.changedAtMs <= DateTime.toEpochMillis(input.startedAt);
  const image = fileIsUnchanged ? file : (received ?? file);
  if (image === null || image.bytes.byteLength === 0) return undefined;

  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const attachmentId = createDeterministicAttachmentId(
    input.threadId,
    viewedImageStableKey(image.bytes),
  );
  if (attachmentId === null) return undefined;
  if (resolveAttachmentPathById({ attachmentsDir, attachmentId }) !== null) return attachmentId;
  const random = yield* SecureRandom.SecureRandom;
  const fileName = `${attachmentId}${image.extension}`;
  const finalPath = resolveAttachmentRelativePath({ attachmentsDir, relativePath: fileName });
  const partPath = resolveAttachmentRelativePath({
    attachmentsDir,
    relativePath: `${fileName}.${yield* random.uuidV4()}.part`,
  });
  if (finalPath === null || partPath === null) return undefined;
  yield* fileSystem.writeFile(partPath, image.bytes).pipe(
    Effect.andThen(fileSystem.rename(partPath, finalPath)),
    Effect.onError(() => fileSystem.remove(partPath, { force: true }).pipe(Effect.ignore)),
  );
  return attachmentId;
});
