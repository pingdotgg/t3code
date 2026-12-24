import type { PreviewViewportSetting } from "@t3tools/contracts/preview";

export async function commitViewportAndAspectRatio(
  setting: PreviewViewportSetting,
  aspectRatio: number | null,
  onChange: (setting: PreviewViewportSetting) => Promise<void>,
  onAspectRatioChange: (aspectRatio: number | null) => void,
): Promise<void> {
  await onChange(setting);
  onAspectRatioChange(aspectRatio);
}

/**
 * Keeps the ratio chosen at lock time while the viewport still rounds to it, so rounded sizes
 * do not drift the lock. A viewport changed elsewhere yields its own ratio, which callers store
 * as the new lock so later rounded resizes do not drift from it either.
 */
export function lockedViewportAspectRatio(
  lockedRatio: number | null,
  viewport: PreviewViewportSetting,
): number | null {
  if (lockedRatio === null || viewport._tag === "fill") return null;
  const { width, height } = viewport;
  return Math.round(width / lockedRatio) === height || Math.round(height * lockedRatio) === width
    ? lockedRatio
    : width / height;
}
