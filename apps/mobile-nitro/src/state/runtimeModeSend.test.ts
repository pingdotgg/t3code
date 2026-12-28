import { expect, it } from "vite-plus/test";

import { resolveRuntimeModeSend } from "./runtimeModeSend.ts";

it("steers with a pending pick and leaves the mode save for later", () => {
  expect(
    resolveRuntimeModeSend({
      pick: "full-access",
      threadMode: "approval-required",
      running: true,
      dispatchMode: "steer",
    }),
  ).toEqual({
    kind: "deliver",
    runtimeMode: "full-access",
    expectedRuntimeMode: "approval-required",
  });
});

it("queues a pending pick without waiting for the active run", () => {
  expect(
    resolveRuntimeModeSend({
      pick: "approval-required",
      threadMode: "full-access",
      running: true,
      dispatchMode: "queue",
    }),
  ).toEqual({
    kind: "deliver",
    runtimeMode: "approval-required",
    expectedRuntimeMode: "full-access",
  });
});

it("uses the send-time pick after a newer pick is released", () => {
  const pick: "auto" | undefined = "auto";
  const decision = resolveRuntimeModeSend({
    pick,
    threadMode: "full-access",
    running: true,
    dispatchMode: "queue",
  });
  expect(decision.runtimeMode).toBe("auto");
});

it("keeps an idle mode save as a separate decision when saving fails", () => {
  expect(
    resolveRuntimeModeSend({
      pick: "auto-accept-edits",
      threadMode: "approval-required",
      running: false,
      dispatchMode: "queue",
    }).kind,
  ).toBe("save");
});
