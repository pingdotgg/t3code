/** A cross-origin image would taint the canvas and block reading it back, so test it alone. */
function isReadable(image: HTMLImageElement): boolean {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const context = canvas.getContext("2d");
  try {
    context?.drawImage(image, 0, 0, 1, 1);
    context?.getImageData(0, 0, 1, 1);
    return true;
  } catch {
    return false;
  }
}

/**
 * The image in a form a canvas can read back. Desktop serves workspace assets from the server's
 * origin, not the page's; the server answers with CORS headers, so a CORS load of the same URL
 * can be drawn.
 */
export async function readableImage(image: HTMLImageElement): Promise<HTMLImageElement | null> {
  if (isReadable(image)) return image;
  const corsImage = new Image();
  corsImage.crossOrigin = "anonymous";
  corsImage.src = image.currentSrc || image.src;
  try {
    await corsImage.decode();
  } catch {
    return null;
  }
  return isReadable(corsImage) ? corsImage : null;
}
