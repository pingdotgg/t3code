import type { OrchestrationV2MessageMediaSizes } from "@t3tools/contracts/orchestrationV2";
import {
  classifyMarkdownImageSource,
  markdownImageSizeKey,
  viewedImageMarkdownSource,
} from "@t3tools/shared/markdownLinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { toHostDrivePath } from "../workspace/hostDrivePath.ts";
import {
  HEADER_IMAGE_EXTENSIONS,
  openMediaFile,
  readImageDimensionsFromHeader,
  readImageDimensionsFromOpenFile,
} from "./MediaFile.ts";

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

/**
 * The image a tool opened, from the path the tool reported: its pixel size, and its file kept open
 * for the caller's scope, null when it cannot be opened.
 */
export const openViewedImage = Effect.fn("MessageMediaSizes.openViewedImage")(function* (
  viewedPath: string,
  workspaceRoot: string,
) {
  // The clients' own rule. It refuses network paths, which Windows would sign in to.
  const source = classifyMarkdownImageSource(viewedImageMarkdownSource(viewedPath), workspaceRoot);
  if (source._tag !== "WorkspaceFile") return null;
  const fileSystem = yield* FileSystem.FileSystem;
  const hostPath = yield* toHostDrivePath(source.path);
  const canonicalPath = yield* fileSystem
    .realPath(hostPath)
    .pipe(Effect.orElseSucceed(() => hostPath));
  const file = yield* openMediaFile(canonicalPath).pipe(Effect.orElseSucceed(() => null));
  const dimensions = file && (yield* readImageDimensionsFromOpenFile(canonicalPath, file));
  return { canonicalPath, file, dimensions };
});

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
