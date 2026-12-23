import { describe, expect, it } from "vite-plus/test";

import { handoffRequestDisplay } from "./handoffRequest.ts";

describe("handoffRequestDisplay", () => {
  it("shows an accepted move that failed as not moved, with the reason", () => {
    const accepted = { handoffStatus: "accepted", acceptedLabel: "Box" } as const;
    expect(handoffRequestDisplay(accepted, "local")).toEqual({
      kind: "answered",
      accepted: true,
      label: "Accepted for Box",
    });
    expect(handoffRequestDisplay({ ...accepted, failure: "A message arrived." }, "local")).toEqual({
      kind: "answered",
      accepted: false,
      label: "Could not move to Box · A message arrived.",
    });
  });
});
