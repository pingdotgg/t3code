export function draftHeadingLayout(headerInset: number, viewportHeight: number) {
  // UIKit reports intermediate bar insets during the push. Position the heading against
  // the visible screen while the scroll viewport still clears the measured bar and composer.
  return {
    paddingTop: Math.max(24, (viewportHeight + headerInset) / 3 - headerInset),
    keyboardDismissMode: "interactive" as const,
    useSpacers: false,
  };
}
