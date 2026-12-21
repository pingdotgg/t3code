// Both mobile gesture APIs report translation in density-independent points.
export function isRightwardDrag(x: number, y: number): boolean {
  return x > 2 * Math.abs(y);
}

export function isPromptSuggestionSwipe(x: number, y: number): boolean {
  return x >= 48 && isRightwardDrag(x, y);
}
