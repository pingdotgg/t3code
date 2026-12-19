import { describe, expect, it } from "vite-plus/test";

import { canPopOutPreview } from "./serverPictureInPicture.ts";

describe("canPopOutPreview", () => {
  it("offers a streamed tab's pop-out only where the browser floats video, but always its close", () => {
    expect(canPopOutPreview({ desktopHosted: false, poppedOut: false, supported: false })).toBe(
      false,
    );
    expect(canPopOutPreview({ desktopHosted: false, poppedOut: false, supported: true })).toBe(
      true,
    );
    expect(canPopOutPreview({ desktopHosted: false, poppedOut: true, supported: false })).toBe(
      true,
    );
    expect(canPopOutPreview({ desktopHosted: true, poppedOut: false, supported: false })).toBe(
      true,
    );
  });
});
