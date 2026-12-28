import { createReviewPrompt } from "@t3tools/client-runtime/app-store";

// The 2.6.2 binaries do not include expo-store-review. Undefined history never records a run or an ask.
export const reviewPrompt = createReviewPrompt({
  load: () => undefined,
  save: () => undefined,
  requestReview: async () => undefined,
});
