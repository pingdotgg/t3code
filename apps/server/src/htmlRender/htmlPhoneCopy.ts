import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { htmlRenderEmbeddedImages, replaceHtmlRenderImages } from "@t3tools/shared/htmlRender";

import { HTML_PHONE_COPY_SUFFIX, htmlPhoneCopyPath } from "../attachmentPaths.ts";

const MIN_PAGE_BYTES = 200_000;
// Published pages stay below it. Somebody can upload a far larger HTML file as an attachment.
const MAX_PAGE_BYTES = 64 * 1024 * 1024;
/** A copy has to save at least this share of the page to be worth its disk space. */
const MAX_COPY_RATIO = 0.8;
const MAX_COPIES_BYTES = 256 * 1024 * 1024;

/** A PNG announces an animation in a chunk before its first picture. */
const isAnimatedPng = (bytes: Buffer) => {
  for (let at = 8; at + 8 <= bytes.length; at += bytes.readUInt32BE(at) + 12) {
    const type = bytes.toString("latin1", at + 4, at + 8);
    if (type === "acTL" || type === "IDAT") return type === "acTL";
  }
  return false;
};

// A canvas would keep only the first frame. A WebP announces an animation in its header flags.
const isAnimated = (image: string) => {
  const bytes = Buffer.from(image.slice(image.indexOf(",") + 1), "base64");
  if (image.startsWith("data:image/png")) return isAnimatedPng(bytes);
  return bytes.toString("latin1", 8, 16) === "WEBPVP8X" && (bytes[20]! & 2) !== 0;
};

/** One large image of a stored page, by the number its phone copy gave it. */
export const readHtmlPageImage = Effect.fn("HtmlPhoneCopy.readPageImage")(function* (
  pagePath: string,
  number: number,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  if (Number((yield* fileSystem.stat(pagePath)).size) > MAX_PAGE_BYTES) return null;
  const image = htmlRenderEmbeddedImages(yield* fileSystem.readFileString(pagePath))[number];
  if (image === undefined) return null;
  const start = image.indexOf(",") + 1;
  return {
    mimeType: image.slice("data:".length, image.indexOf(";")),
    bytes: new Uint8Array(Buffer.from(image.slice(start), "base64")),
  };
});

/** Deletes the oldest copies until `bytes` more fit. Their pages stay, and phones then load those. */
const makeRoom = Effect.fn("HtmlPhoneCopy.makeRoom")(function* (directory: string, bytes: number) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const names = yield* fileSystem.readDirectory(directory);
  const copies = yield* Effect.forEach(
    names.filter((name) => name.endsWith(HTML_PHONE_COPY_SUFFIX)),
    (name) => {
      const file = path.join(directory, name);
      return fileSystem.stat(file).pipe(
        Effect.map((info) => [
          {
            file,
            size: Number(info.size),
            madeAt: Option.match(info.mtime, { onNone: () => 0, onSome: (at) => at.getTime() }),
          },
        ]),
        Effect.orElseSucceed(() => []),
      );
    },
  );
  let total = bytes;
  for (const copy of copies.flat().toSorted((left, right) => right.madeAt - left.madeAt)) {
    total += copy.size;
    if (total > MAX_COPIES_BYTES) yield* fileSystem.remove(copy.file, { force: true });
  }
});

/**
 * Stores a copy of a published page whose large images are at most as wide as a phone draws them.
 * A page never changes under its attachment id, so neither does its copy.
 */
export const makeHtmlPhoneCopy = Effect.fn("HtmlPhoneCopy.make")(function* <E, R>(
  pagePath: string,
  shrink: (
    images: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<string | null> | undefined, E, R>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const copyPath = htmlPhoneCopyPath(pagePath);
  if (copyPath === null || Number((yield* fileSystem.stat(pagePath)).size) < MIN_PAGE_BYTES) return;
  const html = yield* fileSystem.readFileString(pagePath);
  const images = htmlRenderEmbeddedImages(html).filter((image) => !isAnimated(image));
  const smaller = images.length === 0 ? undefined : yield* shrink(images);
  if (smaller === undefined) return;
  const copy = replaceHtmlRenderImages(
    html,
    new Map(
      images.flatMap((image, index) => {
        const small = smaller[index];
        return small ? [[image, small] as const] : [];
      }),
    ),
  );
  const copyBytes = Buffer.byteLength(copy);
  if (copyBytes > Buffer.byteLength(html) * MAX_COPY_RATIO) return;
  yield* makeRoom(path.dirname(copyPath), copyBytes);
  yield* writeFileStringAtomically({ filePath: copyPath, contents: copy });
  // The thread may have been deleted meanwhile, with nothing left to clean up this copy.
  if (!(yield* fileSystem.exists(pagePath))) yield* fileSystem.remove(copyPath, { force: true });
});
