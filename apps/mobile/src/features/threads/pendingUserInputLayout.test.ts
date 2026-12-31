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
    const cardMaxHeight = derivePendingUserInputMaxHeight({ ...tallScreen, growthReserve: 58 });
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
    expect(
      derivePendingUserInputMaxHeight({ ...tallScreen, keyboardHeight: 320, growthReserve: 58 }),
    ).toBe(560);
    expect(
      derivePendingUserInputMaxHeight({ ...tallScreen, keyboardHeight: 500, growthReserve: 58 }),
    ).toBe(420);
  });

  it("keeps the default limit without a question", () => {
    expect(derivePendingUserInputMaxHeight(tallScreen)).toBe(560);
  });
});
