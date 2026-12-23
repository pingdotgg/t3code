import { resolveUserMessageDelivery } from "@t3tools/client-runtime/user-message";
import { describe, expect, it } from "vite-plus/test";

import { resolveUserMessageIntentBadge } from "./userMessageIntentBadge.ts";

// Messages with a context arrive as an object holding their source text.
const m = ((message: string | { readonly tree: string }) =>
  typeof message === "string" ? message : message.tree) as never;
const badge = (input: Parameters<typeof resolveUserMessageDelivery>[0]) =>
  resolveUserMessageIntentBadge(resolveUserMessageDelivery(input), m);

describe("resolveUserMessageIntentBadge", () => {
  it("labels nothing on a delivered message that was not a steer", () => {
    expect(badge({ intent: "turn_start", status: "completed", continuesSteer: false })).toBeNull();
  });

  it("says a queued message whose turn could not start was not sent", () => {
    expect(badge({ intent: "queued_turn", status: "failed", continuesSteer: false })).toEqual({
      label: null,
      problemLabel: "Not sent",
    });
  });

  it("says a steer stopped before it was read was cancelled, even in a run of steers", () => {
    expect(badge({ intent: "steer", status: "cancelled", continuesSteer: true })).toEqual({
      label: "Steer",
      problemLabel: "Cancelled",
    });
  });

  it("labels only the first steer of a run", () => {
    expect(badge({ intent: "steer", status: "completed", continuesSteer: false })).toEqual({
      label: "Steer",
    });
    expect(badge({ intent: "steer", status: "completed", continuesSteer: true })).toBeNull();
  });
});
