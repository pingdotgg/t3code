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
