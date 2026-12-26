interface Size {
  readonly width: number;
  readonly height: number;
}

/**
 * A chat message's only video: its own shape, never enlarged past its natural size. A clip thinner
 * than `minSide`, the client's play button, sits unscaled inside that minimum.
 */
export function loneVideoFrame(
  natural: Size,
  limits: { readonly maxWidth: number; readonly maxHeight: number; readonly minSide: number },
) {
  const scale = Math.min(1, limits.maxWidth / natural.width, limits.maxHeight / natural.height);
  const picture = { width: natural.width * scale, height: natural.height * scale };
  return {
    picture,
    width: Math.max(picture.width, limits.minSide),
    height: Math.max(picture.height, limits.minSide),
  };
}
