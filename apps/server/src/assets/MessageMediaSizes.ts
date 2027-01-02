import type { AssetImageDimensions } from "@t3tools/contracts/assets";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import { hostPreviewMimeTypeFromExtension } from "@t3tools/shared/filePreview";
import {
  classifyMarkdownImageSource,
  markdownImageSizeKey,
  viewedImageMarkdownSource,
} from "@t3tools/shared/markdownLinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { toHostDrivePath } from "../workspace/hostDrivePath.ts";
import { keepImage, mediaCopyPath } from "./MediaCopies.ts";
import { readImageDimensionsFromHeader } from "./MediaFile.ts";

// Later images in a reply that embeds more show the file itself.
const MESSAGE_MEDIA_MAX = 32;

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

export type MessageMedia = Pick<OrchestrationV2ConversationMessage, "mediaSizes" | "mediaCopies">;

/**
 * Keeps the local images a finished message embeds and reads their pixel sizes, resolving relative
 * paths the way clients do. Missing or unreadable files are left out. Each image is added to
 * `media` once it is done, so a caller that stops waiting has the others.
 */
export const readMessageMedia = Effect.fn("MessageMediaSizes.read")(function* (
  message: { readonly threadId: string; readonly id: string; readonly text: string },
  workspaceRoot: string,
  media: {
    mediaSizes?: Record<string, AssetImageDimensions>;
    mediaCopies?: Record<string, string>;
  },
) {
  const path = yield* Path.Path;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  // Most replies embed no image; only those pay for the chat pipeline's parse.
  if (!/!\[|<img\b/i.test(message.text)) return;
  const { chatMarkdownImageSources } = yield* Effect.promise(
    () => import("@t3tools/shared/markdownPipeline"),
  );
  // The renderer's own parse, so escapes, character references and theme variants key as clients see them.
  const images = new Map<string, { readonly file: string; readonly keys: Array<string> }>();
  for (const destination of new Set(chatMarkdownImageSources(message.text))) {
    const source = classifyMarkdownImageSource(destination, workspaceRoot);
    if (source._tag !== "WorkspaceFile") continue;
    if (!hostPreviewMimeTypeFromExtension(path.extname(source.path))?.startsWith("image/"))
      continue;
    const image = images.get(path.normalize(source.path)) ?? { file: source.path, keys: [] };
    image.keys.push(markdownImageSizeKey(destination));
    images.set(path.normalize(source.path), image);
  }
  yield* Effect.forEach(
    [...images.values()].slice(0, MESSAGE_MEDIA_MAX),
    Effect.fnUntraced(function* ({ file, keys }) {
      const copy = yield* keepImage(message, file);
      if (copy !== null) for (const key of keys) (media.mediaCopies ??= {})[key] = copy;
      const size = yield* readHostImageSize((copy && mediaCopyPath(attachmentsDir, copy)) || file);
      if (size !== null) for (const key of keys) (media.mediaSizes ??= {})[key] = size;
    }),
    { concurrency: 4, discard: true },
  );
});
