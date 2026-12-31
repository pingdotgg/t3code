import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES } from "@t3tools/contracts/chatAttachment";
import type { OrchestrationV2MessageMediaSizes } from "@t3tools/contracts/orchestrationV2";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import {
  classifyMarkdownImageSource,
  markdownImageSizeKey,
  viewedImageMarkdownSource,
} from "@t3tools/shared/markdownLinks";
import { toolOutputImages } from "@t3tools/shared/toolOutput";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { createDeterministicAttachmentId } from "../attachmentStore.ts";
import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import * as ServerConfig from "../config.ts";
import { inferImageExtension } from "../imageMime.ts";
import { toHostDrivePath } from "../workspace/hostDrivePath.ts";
import { cloneFile, HEADER_IMAGE_EXTENSIONS, readImageDimensionsFromHeader } from "./MediaFile.ts";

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
  function* (item: Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>, cwd: string) {
    const viewed = viewedImageMarkdownSource(item.viewedImagePath!);
    const source = classifyMarkdownImageSource(viewed, cwd);
    if (source._tag !== "WorkspaceFile") return null;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const file = yield* toHostDrivePath(source.path);
    // The asset route refuses these files, so nothing read from them is kept either.
    if (yield* (yield* makeIsServerInternalPath)(file)) return null;
    const folderOf = (key: string) =>
      path.join(attachmentsDir, createDeterministicAttachmentId(item.threadId, key)!);
    const part = `${folderOf(item.id)}.part`;
    const clone = yield* cloneFile(file, part, PROVIDER_SEND_TURN_MAX_IMAGE_BYTES);
    const received = toolOutputImages(item.output).find((image) => image.data);
    if (!clone && !received) return null;
    // A file unchanged since the call began is what the tool read, at full quality.
    const callStart = received ? Number(item.startedAt?.epochMilliseconds) : Infinity;
    const isRead = clone !== null && clone.changedAt <= callStart;
    if (!isRead) yield* fileSystem.writeFile(part, Buffer.from(received!.data!, "base64"));
    const { name, ext } = path.parse(file);
    // Clients show the file's name and open a workspace file by its path; see `mediaFileReference`.
    const inside = path.relative(cwd, file);
    const original = /^\.\.|^([a-z]:)?[\\/]/i.test(inside) ? "" : `workspace/${inside}`;
    const folder = path.join(folderOf((isRead && clone.revision) || item.id), original);
    const copy = path.join(folder, name + (isRead ? ext : inferImageExtension(received!)));
    if (yield* fileSystem.exists(copy)) return yield* Effect.as(fileSystem.remove(part), copy);
    yield* fileSystem.makeDirectory(folder, { recursive: true });
    return yield* Effect.as(fileSystem.rename(part, copy), copy);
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
