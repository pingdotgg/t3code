import { describe, expect, it } from "vite-plus/test";

import { isStaleProcessSignalMessage } from "./processSignal.ts";

describe("isStaleProcessSignalMessage", () => {
  it("recognizes current and legacy stale-process responses", () => {
    expect(isStaleProcessSignalMessage("Process 1 is not a live descendant.")).toBe(true);
    expect(
      isStaleProcessSignalMessage("Process 1 no longer matches the selected process identity."),
    ).toBe(true);
    expect(
      isStaleProcessSignalMessage("Process 1 is not a signalable T3 backend descendant."),
    ).toBe(false);
  });
});
