import { describe, expect, it } from "vite-plus/test";

import { isStaleProcessSignalMessage } from "./processSignal.ts";

describe("isStaleProcessSignalMessage", () => {
  it("classifies identity mismatches as stale", () => {
    expect(isStaleProcessSignalMessage("Process 1 is not a live descendant.")).toBe(true);
    expect(
      isStaleProcessSignalMessage("Process 1 no longer matches the selected process identity."),
    ).toBe(true);
  });

  it("keeps signalability refusals out of the stale path", () => {
    expect(
      isStaleProcessSignalMessage("Process 1 is not a signalable T3 backend descendant."),
    ).toBe(false);
  });
});
