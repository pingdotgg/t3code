import { expect, it } from "vite-plus/test";

import { isConfirmedThreadDeletion } from "./threadDeletion.ts";

it("keeps a delayed new-thread creation open while its first message is pending", () => {
  expect(
    isConfirmedThreadDeletion({
      status: "deleted",
      hasPendingOrHeldFirstMessage: true,
      hasThreadShell: false,
    }),
  ).toBe(false);
});

it("keeps a newly created thread open while its shell still exists", () => {
  expect(
    isConfirmedThreadDeletion({
      status: "deleted",
      hasPendingOrHeldFirstMessage: false,
      hasThreadShell: true,
    }),
  ).toBe(false);
});

it("confirms a remote deletion after creation evidence is gone", () => {
  expect(
    isConfirmedThreadDeletion({
      status: "deleted",
      hasPendingOrHeldFirstMessage: false,
      hasThreadShell: false,
    }),
  ).toBe(true);
});
