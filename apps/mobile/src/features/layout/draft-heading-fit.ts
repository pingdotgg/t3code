export function draftHeadingFits(availableHeight: number, headingHeight: number | null) {
  return headingHeight === null || headingHeight <= availableHeight;
}
