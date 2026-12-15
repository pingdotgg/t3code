// SVG pictures, which only an image element decodes. Workers have none, so the window rasterizes them for the worker.

/** The longest side a decoded picture keeps: enough for a full-width page or slide on a high-density screen. */
export const maxImageSide = 2560;

export type VectorSize = { readonly width: number; readonly height: number };

/**
 * An SVG picture the worker cannot decode, which the window rasterizes at `size`, or at its own capped size when
 * absent. When `tile` is set alongside `size`, the raster covers both `size` and the picture's capped natural size.
 */
export type VectorRequest = {
  readonly asset: string;
  readonly blob: Blob;
  readonly size: VectorSize | undefined;
  readonly tile?: boolean | undefined;
};

/** A rasterized SVG picture and its natural size, or none when the window could not decode it either. */
export type VectorBitmap = {
  readonly asset: string;
  readonly bitmap: ImageBitmap | undefined;
  readonly size?: VectorSize | undefined;
};

export function cappedVectorSize(natural: VectorSize): VectorSize {
  const shrink = Math.min(1, maxImageSide / Math.max(natural.width, natural.height));
  return {
    width: Math.max(1, Math.round(natural.width * shrink)),
    height: Math.max(1, Math.round(natural.height * shrink)),
  };
}

export function vectorRasterSize(
  request: Pick<VectorRequest, "size" | "tile">,
  natural: VectorSize | undefined,
): VectorSize | undefined {
  if (!natural) return request.size;
  const intrinsic = cappedVectorSize(natural);
  if (!request.size) return intrinsic;
  if (!request.tile) return request.size;
  return {
    width: Math.max(request.size.width, intrinsic.width),
    height: Math.max(request.size.height, intrinsic.height),
  };
}

export function intrinsicTileScale(
  intrinsic: VectorSize | undefined,
  bitmap: VectorSize | undefined,
): { readonly x: number; readonly y: number } | undefined {
  if (
    !intrinsic ||
    !bitmap ||
    intrinsic.width <= 0 ||
    intrinsic.height <= 0 ||
    bitmap.width <= 0 ||
    bitmap.height <= 0 ||
    (intrinsic.width === bitmap.width && intrinsic.height === bitmap.height)
  )
    return undefined;
  return { x: intrinsic.width / bitmap.width, y: intrinsic.height / bitmap.height };
}

/** Rasterizes a worker's SVG picture in the window. */
export async function rasterize(request: VectorRequest): Promise<VectorBitmap> {
  const url = URL.createObjectURL(request.blob);
  const image = new Image();
  image.src = url;
  try {
    await image.decode();
    const natural =
      image.naturalWidth > 0 && image.naturalHeight > 0
        ? { width: image.naturalWidth, height: image.naturalHeight }
        : undefined;
    const size = vectorRasterSize(request, natural);
    if (!size) return { asset: request.asset, bitmap: undefined };
    return {
      asset: request.asset,
      bitmap: await createImageBitmap(image, {
        resizeWidth: size.width,
        resizeHeight: size.height,
        resizeQuality: "high",
      }),
      ...(natural ? { size: natural } : {}),
    };
  } catch {
    return { asset: request.asset, bitmap: undefined };
  } finally {
    URL.revokeObjectURL(url);
  }
}
