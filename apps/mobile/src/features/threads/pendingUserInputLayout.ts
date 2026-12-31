/** Approvals and other composer panels stop here; a question may use all the room there is. */
export const COMPOSER_PANEL_MAX_HEIGHT = 560;
const PENDING_USER_INPUT_MIN_HEIGHT = 160;
const PENDING_USER_INPUT_VERTICAL_GAP = 12;

export const ESTIMATED_KEYBOARD_HEIGHT = 336;

/** Card transitions and feed insets must share timing to avoid drift. */
export const USER_INPUT_TOGGLE_DURATION_MS = 220;

export function derivePendingUserInputMaxHeight(input: {
  readonly windowHeight: number;
  readonly keyboardHeight: number;
  readonly navigationHeaderHeight: number;
  readonly composerOverlapHeight: number;
}): number {
  "worklet";
  const availableHeight =
    input.windowHeight -
    Math.max(0, input.keyboardHeight) -
    Math.max(0, input.navigationHeaderHeight) -
    Math.max(0, input.composerOverlapHeight) -
    PENDING_USER_INPUT_VERTICAL_GAP;

  return Math.max(PENDING_USER_INPUT_MIN_HEIGHT, availableHeight);
}

/**
 * Past the panel height, a question leaves room for the scroll-to-end button above it. Never
 * depend on whether the button shows: resizing the card moves the feed's end, which toggles it.
 */
export function deriveQuestionCardMaxHeight(room: number, scrollButtonCoverage: number): number {
  "worklet";
  return Math.max(Math.min(COMPOSER_PANEL_MAX_HEIGHT, room), room - scrollButtonCoverage);
}

// Card padding, border and the gaps around the question text and the footer.
const QUESTION_CARD_SPACING = 60;
const QUESTION_TEXT_MIN_HEIGHT = 80;
const NEXT_QUESTION_PEEK = 40;

/** A long question scrolls in the room its answers leave, so they stay in view. */
export function deriveQuestionTextMaxHeight(input: {
  readonly cardMaxHeight: number;
  readonly footerHeight: number;
  readonly answersHeight: number;
  readonly hasNext: boolean;
}): number {
  "worklet";
  return Math.max(
    QUESTION_TEXT_MIN_HEIGHT,
    input.cardMaxHeight -
      input.footerHeight -
      input.answersHeight -
      QUESTION_CARD_SPACING -
      (input.hasNext ? NEXT_QUESTION_PEEK : 0),
  );
}
