export function draftHeadingLayout(
  headerInset: number,
  viewportHeight: number,
  availablePadding: number,
) {
  // UIKit reports intermediate bar insets during the push. Position the heading against
  // the visible screen while the scroll viewport still clears the measured bar and composer.
  return {
    paddingTop: Math.min(
      Math.max(24, (viewportHeight + headerInset) / 3 - headerInset),
      Math.max(0, availablePadding),
    ),
    keyboardDismissMode: "interactive" as const,
    useSpacers: false,
  };
}
