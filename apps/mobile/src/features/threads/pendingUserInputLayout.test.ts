import { describe, expect, it } from "vite-plus/test";

import {
  derivePendingUserInputMaxHeight,
  deriveQuestionTextMaxHeight,
} from "./pendingUserInputLayout";

const tallScreen = {
  windowHeight: 1032,
  keyboardHeight: 0,
  navigationHeaderHeight: 80,
  composerOverlapHeight: 20,
};

describe("derivePendingUserInputMaxHeight", () => {
  it("lets a question use the free room on a tall screen", () => {
    const cardMaxHeight = derivePendingUserInputMaxHeight({
      ...tallScreen,
      growth: { reserve: 58, restingKeyboardHeight: 0 },
    });
    expect(cardMaxHeight).toBe(862);
    expect(
      deriveQuestionTextMaxHeight({
        cardMaxHeight,
        footerHeight: 44,
        answersHeight: 337,
        hasNext: true,
      }),
    ).toBe(381);
  });

  it("never gives a question less than the default limit", () => {
    const withKeyboard = (keyboardHeight: number, restingKeyboardHeight: number) =>
      derivePendingUserInputMaxHeight({
        ...tallScreen,
        keyboardHeight,
        growth: { reserve: 58, restingKeyboardHeight },
      });
    expect(withKeyboard(320, 320)).toBe(560);
    expect(withKeyboard(500, 500)).toBe(420);
  });

  it("holds one limit for the whole keyboard animation", () => {
    const frame = (keyboardHeight: number) =>
      derivePendingUserInputMaxHeight({
        ...tallScreen,
        windowHeight: 1366,
        keyboardHeight,
        growth: { reserve: 58, restingKeyboardHeight: 320 },
      });
    expect([1, 80, 160, 240, 320].map(frame)).toEqual([876, 876, 876, 876, 876]);
  });

  it("keeps the default limit without a question", () => {
    expect(derivePendingUserInputMaxHeight(tallScreen)).toBe(560);
  });
});
