// Matches apps/mobile/src/lib/layout.ts (CHAT_CONTENT_MAX_WIDTH & ANDROID_READING_MAX_WIDTH).
export const CHAT_CONTENT_MAX_WIDTH = 960;
export const ANDROID_READING_MAX_WIDTH = 640;

export function computeThreadContentInsets(input: {
  readonly width: number;
  readonly safeLeft: number;
  readonly safeRight: number;
  readonly splitExpanded: boolean;
  readonly isAndroid: boolean;
}): {
  readonly left: number;
  readonly right: number;
  readonly contentWidth: number;
} {
  const usableWidth = Math.max(0, input.width - input.safeLeft - input.safeRight);
  const maxWidth = input.isAndroid
    ? ANDROID_READING_MAX_WIDTH
    : input.splitExpanded
      ? CHAT_CONTENT_MAX_WIDTH
      : null;
  const extra =
    maxWidth !== null && usableWidth > maxWidth ? Math.floor((usableWidth - maxWidth) / 2) : 0;
  return {
    left: input.safeLeft + extra,
    right: input.safeRight + extra,
    contentWidth: Math.max(0, usableWidth - extra * 2),
  };
}

export function viewedImageColumnWidth(embedWidth: number, gap: number): number {
  return Number.isFinite(embedWidth) && Number.isFinite(gap)
    ? Math.max(0, Math.floor((embedWidth - gap) / 2))
    : 0;
}

export function clampImageDisplaySize(
  width: number,
  source: { readonly width: number; readonly height: number } | undefined,
  maxSide = 480,
): { readonly width: number; readonly height: number } {
  const safeWidth = Number.isFinite(width) ? Math.max(0, width) : 0;
  const safeMaxSide = Number.isFinite(maxSide) ? Math.max(0, maxSide) : 0;
  const maxWidth = Math.min(safeWidth, safeMaxSide);
  if (
    source === undefined ||
    !Number.isFinite(source.width) ||
    !Number.isFinite(source.height) ||
    source.width <= 0 ||
    source.height <= 0
  ) {
    return { width: maxWidth, height: Math.round((maxWidth * 9) / 16) };
  }
  const scale = Math.min(
    1,
    safeWidth / source.width,
    safeMaxSide / source.width,
    safeMaxSide / source.height,
  );
  return {
    width: Math.round(source.width * scale),
    height: Math.round(source.height * scale),
  };
}

export function viewedImageCacheKey(
  environmentId: string,
  resource: { readonly _tag: string; readonly threadId?: string; readonly path: string },
): string {
  return `${environmentId}:${resource._tag}:${resource.threadId ?? ""}:${resource.path}`;
}
