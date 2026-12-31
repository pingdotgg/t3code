import { describe, expect, it } from "vite-plus/test";

import {
  derivePendingUserInputMaxHeight,
  deriveQuestionCardMaxHeight,
  deriveQuestionTextMaxHeight,
} from "./pendingUserInputLayout";

describe("question card height", () => {
  it("shows a whole question on a tall screen with free room above the card", () => {
    // 13-inch iPad in landscape, keyboard closed.
    const cardMaxHeight = derivePendingUserInputMaxHeight({
      windowHeight: 1032,
      keyboardHeight: 0,
      navigationHeaderHeight: 80,
      composerOverlapHeight: 20,
    });
    const fiveLineQuestionHeight = 115;

    expect(
      deriveQuestionTextMaxHeight({
        cardMaxHeight,
        footerHeight: 44,
        answersHeight: 377,
        hasNext: true,
      }),
    ).toBeGreaterThanOrEqual(fiveLineQuestionHeight);
  });

  it("leaves the scroll-to-end button room on a tall screen without shrinking a short card", () => {
    expect(deriveQuestionCardMaxHeight(920, 58)).toBe(862);
    expect(deriveQuestionCardMaxHeight(590, 58)).toBe(560);
    expect(deriveQuestionCardMaxHeight(300, 58)).toBe(300);
  });
});
