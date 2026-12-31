const PENDING_USER_INPUT_MAX_HEIGHT = 560;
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
  /**
   * Set for a question: it may grow past the default limit, leaving `reserve` above it. The room
   * is counted with the keyboard at `restingKeyboardHeight`, so it stays put while the keyboard moves.
   */
  readonly growth?: { readonly reserve: number; readonly restingKeyboardHeight: number };
}): number {
  "worklet";
  const keyboardHeight = Math.max(0, input.keyboardHeight);
  const roomAboveKeyboard =
    input.windowHeight -
    Math.max(0, input.navigationHeaderHeight) -
    Math.max(0, input.composerOverlapHeight) -
    PENDING_USER_INPUT_VERTICAL_GAP;
  const availableHeight = roomAboveKeyboard - keyboardHeight;

  const defaultHeight = Math.min(
    PENDING_USER_INPUT_MAX_HEIGHT,
    Math.max(PENDING_USER_INPUT_MIN_HEIGHT, availableHeight),
  );
  if (input.growth === undefined) return defaultHeight;
  return Math.max(
    defaultHeight,
    roomAboveKeyboard -
      Math.max(keyboardHeight, input.growth.restingKeyboardHeight) -
      Math.max(0, input.growth.reserve),
  );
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
