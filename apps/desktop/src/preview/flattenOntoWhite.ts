/**
 * Composites a premultiplied 4-channel bitmap, such as `NativeImage.toBitmap()`, onto
 * white in place. Returns false, leaving it untouched, when it is already opaque.
 */
export const flattenBitmapOntoWhite = (bitmap: Uint8Array) => {
  let opaque = true;
  for (let index = 3; index < bitmap.length; index += 4) {
    if (bitmap[index] !== 255) {
      opaque = false;
      break;
    }
  }
  if (opaque) return false;
  // premultiplied channels gain the share of white the pixel leaves uncovered
  for (let index = 0; index < bitmap.length; index += 4) {
    const uncovered = 255 - bitmap[index + 3]!;
    bitmap[index] = bitmap[index]! + uncovered;
    bitmap[index + 1] = bitmap[index + 1]! + uncovered;
    bitmap[index + 2] = bitmap[index + 2]! + uncovered;
    bitmap[index + 3] = 255;
  }
  return true;
};
