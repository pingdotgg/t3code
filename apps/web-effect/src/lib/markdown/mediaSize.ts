import * as Schema from "effect/Schema";

/** The inline size of a chat image or video, in Effect UI's camelCase style properties. */
export const MediaSize = Schema.Struct({
  width: Schema.optional(Schema.String),
  height: Schema.optional(Schema.String),
  aspectRatio: Schema.optional(Schema.String),
  maxWidth: Schema.optional(Schema.String),
  maxHeight: Schema.optional(Schema.String),
});
export type MediaSize = typeof MediaSize.Type;

const parseDimension = (value: string | null | undefined): number =>
  Number(typeof value === "string" ? value.trim().replace(/px$/i, "") : value);

/**
 * apps/web authoredImageSizeStyle: the size an `<img width height>` asks for, inside chat's
 * 30rem bounds. With both, the height cap folds into the width bound: `max-height` alone would
 * not feed back through `aspect-ratio` once `width` is definite.
 */
export function authoredMediaSize(
  width: string | null | undefined,
  height: string | null | undefined,
  maxHeightRem = 30,
): MediaSize | null {
  const parsedWidth = parseDimension(width);
  const parsedHeight = parseDimension(height);
  const hasWidth = Number.isFinite(parsedWidth) && parsedWidth > 0;
  const hasHeight = Number.isFinite(parsedHeight) && parsedHeight > 0;
  if (hasWidth && hasHeight) {
    return {
      width: `${parsedWidth}px`,
      height: "auto",
      aspectRatio: `${parsedWidth} / ${parsedHeight}`,
      maxWidth: `min(100%, 30rem, ${(maxHeightRem * parsedWidth) / parsedHeight}rem)`,
    };
  }
  if (hasWidth) return { maxWidth: `min(100%, 30rem, ${parsedWidth}px)` };
  if (hasHeight) return { maxHeight: `min(30rem, ${parsedHeight}px)` };
  return null;
}
