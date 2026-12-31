import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES } from "@t3tools/contracts/chatAttachment";
import type { OrchestrationV2MessageMediaSizes } from "@t3tools/contracts/orchestrationV2";
import {
  classifyMarkdownImageSource,
  markdownImageSizeKey,
  viewedImageMarkdownSource,
} from "@t3tools/shared/markdownLinks";
import { toolOutputImages } from "@t3tools/shared/toolOutput";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { chatAttachmentStableKey, createDeterministicAttachmentId } from "../attachmentStore.ts";
import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import * as ServerConfig from "../config.ts";
import { inferImageExtension } from "../imageMime.ts";
import { toHostDrivePath } from "../workspace/hostDrivePath.ts";
import { HEADER_IMAGE_EXTENSIONS, readImageDimensionsFromHeader } from "./MediaFile.ts";

// Later images in a reply that embeds more size themselves as their asset URLs arrive.
const MESSAGE_MEDIA_SIZES_MAX = 32;

/** The pixel size of a host image, or null when it is missing or its header gives none. */
const readHostImageSize = Effect.fn("MessageMediaSizes.readHostImageSize")(function* (
  filePath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  // The reader refuses non-canonical paths (`./`, symlinks); asset URLs resolve them first too.
  return yield* toHostDrivePath(filePath).pipe(
    Effect.flatMap((hostPath) => fileSystem.realPath(hostPath)),
    Effect.flatMap(readImageDimensionsFromHeader),
    Effect.orElseSucceed(() => null),
  );
});

/** The pixel size of the image a tool opened, from the path the tool reported. */
export const readViewedImageSize = Effect.fn("MessageMediaSizes.readViewedImageSize")(function* (
  viewedPath: string,
  workspaceRoot: string,
) {
  // The clients' own rule. It refuses network paths, which Windows would sign in to.
  const source = classifyMarkdownImageSource(viewedImageMarkdownSource(viewedPath), workspaceRoot);
  return source._tag === "WorkspaceFile" ? yield* readHostImageSize(source.path) : null;
});

/**
 * Copies the picture a tool opened, because agents rewrite and delete the files they look at.
 * Returns the copy's path, or null when the file itself has to do.
 */
export const keepViewedImage = Effect.fn("MessageMediaSizes.keepViewedImage")(
  function* (item: { threadId: ThreadId; viewedImagePath: string; output?: unknown }, cwd: string) {
    const source = classifyMarkdownImageSource(
      viewedImageMarkdownSource(item.viewedImagePath),
      cwd,
    );
    if (source._tag !== "WorkspaceFile") return null;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const file = path.parse(yield* toHostDrivePath(source.path));
    const filePath = path.format(file);
    // The asset route refuses these files, so nothing read from them is kept either.
    if (yield* (yield* makeIsServerInternalPath)(filePath)) return null;
    // The file may already hold the next picture, so prefer the one the provider returned.
    const received = toolOutputImages(item.output).find((image) => image.data);
    if (!received) {
      const { type, size } = yield* fileSystem.stat(filePath);
      if (type !== "File" || size > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) return null;
    }
    const bytes = received
      ? Buffer.from(received.data!, "base64")
      : yield* fileSystem.readFile(filePath);
    const key = chatAttachmentStableKey("viewed-image", 0, bytes);
    // Clients show the file's name, so the copy keeps it and its folder carries the id.
    const folder = path.join(attachmentsDir, createDeterministicAttachmentId(item.threadId, key)!);
    const copy = path.join(
      folder,
      file.name + (received ? inferImageExtension(received) : file.ext),
    );
    if (yield* fileSystem.exists(copy)) return copy;
    yield* fileSystem.makeDirectory(folder, { recursive: true });
    yield* fileSystem.writeFile(`${copy}.part`, bytes);
    yield* fileSystem.rename(`${copy}.part`, copy);
    return copy;
  },
  Effect.orElseSucceed(() => null),
);

/**
 * Reads the pixel sizes of the local images a finished message embeds, resolving relative paths
 * the way clients do. Missing or unreadable files are left out.
 */
export const readMessageMediaSizes = Effect.fn("MessageMediaSizes.read")(function* (
  markdown: string,
  workspaceRoot: string,
) {
  const path = yield* Path.Path;
  // Most replies embed no image; only those pay for the chat pipeline's parse.
  if (!/!\[|<img\b/i.test(markdown)) return undefined;
  const { chatMarkdownImageSources } = yield* Effect.promise(
    () => import("@t3tools/shared/markdownPipeline"),
  );
  // The renderer's own parse, so escapes, character references and theme variants key as clients see them.
  const files = [...new Set(chatMarkdownImageSources(markdown))]
    .flatMap((destination) => {
      const source = classifyMarkdownImageSource(destination, workspaceRoot);
      return source._tag === "WorkspaceFile" &&
        HEADER_IMAGE_EXTENSIONS.has(path.extname(source.path).toLowerCase())
        ? [{ key: markdownImageSizeKey(destination), path: source.path }]
        : [];
    })
    .slice(0, MESSAGE_MEDIA_SIZES_MAX);
  if (files.length === 0) return undefined;
  const read = yield* Effect.forEach(
    files,
    (file) =>
      readHostImageSize(file.path).pipe(
        Effect.map((size) => (size === null ? [] : [[file.key, size] as const])),
      ),
    { concurrency: 4 },
  );
  const entries = read.flat();
  const sizes: OrchestrationV2MessageMediaSizes | undefined =
    entries.length === 0 ? undefined : Object.fromEntries(entries);
  return sizes;
});
