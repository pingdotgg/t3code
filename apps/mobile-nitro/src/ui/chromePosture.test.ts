import { describe, expect, it } from "@effect/vitest";

import { parseIOSChromePosture, usesLargeIOSComposerControls } from "./chromePosture.logic.ts";

describe("chromePosture", () => {
  it("parses known iOS postures and falls back to phone", () => {
    expect(parseIOSChromePosture("pad")).toBe("pad");
    expect(parseIOSChromePosture("duo-folded")).toBe("duo-folded");
    expect(parseIOSChromePosture("duo-unfolded-portrait")).toBe("duo-unfolded-portrait");
    expect(parseIOSChromePosture("duo-unfolded-landscape")).toBe("duo-unfolded-landscape");
    expect(parseIOSChromePosture("unknown")).toBe("phone");
  });

  it("uses large composer controls on iPad and Duo unfolded portrait only", () => {
    expect(usesLargeIOSComposerControls("pad", true)).toBe(true);
    expect(usesLargeIOSComposerControls("pad", false)).toBe(true);
    expect(usesLargeIOSComposerControls("duo-unfolded-portrait", true)).toBe(true);
    expect(usesLargeIOSComposerControls("duo-unfolded-landscape", true)).toBe(false);
    expect(usesLargeIOSComposerControls("duo-folded", false)).toBe(false);
    expect(usesLargeIOSComposerControls("phone", false)).toBe(false);
  });
});
