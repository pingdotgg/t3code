import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import {
  htmlRenderEmbeddedImages,
  htmlRenderPhoneImage,
  replaceHtmlRenderImages,
} from "@t3tools/shared/htmlRender";

import { htmlPhoneCopyPath } from "../attachmentPaths.ts";

/** A smaller page loads fast enough on a slow line as it is. */
export const MIN_PHONE_COPY_PAGE_LENGTH = 200_000;
/** A copy has to save at least this share of the page to be worth its disk space. */
const MAX_COPY_RATIO = 0.8;
// 64 KiB of image, where a format says whether it is an animation.
const IMAGE_HEAD_LENGTH = 87_380;

// A canvas would keep only the first frame. Browsers go by an image's bytes, not its declared type.
const isStill = (image: string) => {
  const data = image.indexOf(",") + 1;
  const bytes = Buffer.from(image.slice(data, data + IMAGE_HEAD_LENGTH), "base64");
  const head = bytes.toString("latin1", 0, 16);
  if (head.startsWith("GIF8")) return false;
  // A WebP announces an animation in its header flags.
  if (head.endsWith("WEBPVP8X")) return ((bytes[20] ?? 2) & 2) === 0;
  if (!head.startsWith("\x89PNG")) return true;
  // A PNG announces one in a chunk before its first picture.
  for (let at = 8; at + 8 <= bytes.length; at += bytes.readUInt32BE(at) + 12) {
    const type = bytes.toString("latin1", at + 4, at + 8);
    if (type === "acTL" || type === "IDAT") return type === "IDAT";
  }
  return false;
};

/** A published page's phone copy, where one was made. Every way to serve a page chooses with this. */
export const existingHtmlPhoneCopy = Effect.fn("HtmlPhoneCopy.existing")(function* (
  pagePath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const copyPath = htmlPhoneCopyPath(pagePath);
  if (copyPath === null) return null;
  return (yield* fileSystem.exists(copyPath).pipe(Effect.orElseSucceed(() => false)))
    ? copyPath
    : null;
});

/**
 * Stores a copy of a published page whose large images are compressed for a slow line.
 * A page never changes under its attachment id, so neither does its copy, and both are
 * deleted together.
 */
export const makeHtmlPhoneCopy = Effect.fn("HtmlPhoneCopy.make")(function* <E, R>(
  pagePath: string,
  shrink: (
    images: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<string | null> | undefined, E, R>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const copyPath = htmlPhoneCopyPath(pagePath);
  if (copyPath === null) return;
  const html = yield* fileSystem.readFileString(pagePath);
  const stills = htmlRenderEmbeddedImages(html).flatMap((image, index) =>
    isStill(image) ? [{ image, index }] : [],
  );
  if (stills.length === 0) return;
  const smaller = yield* shrink(stills.map(({ image }) => image));
  if (smaller === undefined) return;
  const copy = replaceHtmlRenderImages(
    html,
    new Map(
      stills.flatMap(({ image, index }, at) => {
        const small = smaller[at];
        const named = small ? htmlRenderPhoneImage(index, small) : null;
        return named === null ? [] : [[image, named] as const];
      }),
    ),
  );
  if (copy.length > html.length * MAX_COPY_RATIO) return;
  yield* writeFileStringAtomically({ filePath: copyPath, contents: copy });
  // The thread may have been deleted meanwhile, with nothing left to clean up this copy.
  if (!(yield* fileSystem.exists(pagePath))) yield* fileSystem.remove(copyPath, { force: true });
});
