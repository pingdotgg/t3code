import { describe, expect, it } from "@effect/vitest";

import { lagCheck } from "./video.ts";

describe("lagCheck", () => {
  it("fails when the recording is missing", async () => {
    const result = await lagCheck(
      "tabs return with the list (video)",
      {
        video: "__missing-video-for-lag-check-test__.mp4",
        nav: { x: 0, y: 0, width: 100, height: 100 },
        chrome: { x: 0, y: 100, width: 100, height: 100 },
        viewportWidth: 100,
      },
      "unused-evidence.png",
    );

    expect(result.check).toEqual({
      name: "tabs return with the list (video)",
      pass: false,
      detail: "no recording; not checked",
    });
  });
});
