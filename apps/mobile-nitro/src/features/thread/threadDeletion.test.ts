import { expect, it } from "vite-plus/test";

import { isConfirmedThreadDeletion } from "@t3tools/client-runtime/state/thread-deletion";

it("keeps a never-loaded Nitro launch open while its first message is pending", () => {
  expect(
    isConfirmedThreadDeletion({
      status: "deleted",
      hasLoadedThread: false,
      hasPendingOrHeldFirstMessage: true,
      hasPreparingWorktree: false,
      hasWorktreeSetup: false,
    }),
  ).toBe(false);
});

it("confirms a loaded Nitro thread even while its first-message stand-in remains", () => {
  expect(
    isConfirmedThreadDeletion({
      status: "deleted",
      hasLoadedThread: true,
      hasPendingOrHeldFirstMessage: true,
      hasPreparingWorktree: true,
      hasWorktreeSetup: true,
    }),
  ).toBe(true);
});
