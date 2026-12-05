export function wholeUploadPercent(progress: number): number {
  const bounded = Math.max(0, Math.min(1, Number.isFinite(progress) ? progress : 0));
  const nearestPercent = Math.round(bounded * 100);
  // `bounded * 100` undercounts exact ratios (0.57 * 100 = 56.99…), so compare in ratio space.
  return bounded < nearestPercent / 100 ? nearestPercent - 1 : nearestPercent;
}
