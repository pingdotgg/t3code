// Below this (keyboard up on iPad, phone landscape) the heading cannot fit above the composer.
const SHORT_VIEWPORT_HEIGHT = 380;
const HEADING_MARGIN = 24;
/** The heading at the default text size (125) fits above a four-line draft; a taller one may not. */
export const DEFAULT_HEADING_HEIGHT = 128;

/**
 * Places the new chat heading between the header and the composer. `composerHeight` leaves out the
 * pickers that stand in for a heading that does not fit, or showing them would change the answer.
 */
export function draftHeadingLayout(input: {
  /** From below the header to the bottom of the screen. */
  readonly bodyHeight: number;
  readonly keyboardHeight: number;
  readonly composerHeight: number;
  /** What the composer stands on: the keyboard or the bottom bar. */
  readonly composerBottom: number;
  /** Null until the heading is measured, and while it is no taller than `DEFAULT_HEADING_HEIGHT`. */
  readonly headingHeight: number | null;
}) {
  const coveredHeight = input.composerBottom + input.composerHeight;
  const spare = input.bodyHeight - coveredHeight - (input.headingHeight ?? 0);
  const isTall = input.bodyHeight - input.keyboardHeight >= SHORT_VIEWPORT_HEIGHT;
  // Larger text takes the room of the margins before the heading gives way to the pickers.
  const bottomInset = Math.min(
    input.keyboardHeight + input.composerHeight + HEADING_MARGIN,
    coveredHeight + Math.max(0, spare),
  );
  const margins = Math.max(0, input.bodyHeight - bottomInset - (input.headingHeight ?? 0));
  return {
    isTall,
    isVisible: isTall && (input.headingHeight === null || spare >= 0),
    bottomInset,
    paddingTop: Math.min(HEADING_MARGIN, margins),
    paddingBottom: Math.min(HEADING_MARGIN, Math.max(0, margins - HEADING_MARGIN)),
  };
}
