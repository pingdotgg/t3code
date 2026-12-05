import { describe, expect, it } from "vite-plus/test";

import { wholeUploadPercent } from "./uploadProgress.ts";

describe("wholeUploadPercent", () => {
  it("shows exact whole percentages without rounding partial percentages up", () => {
    expect(
      [475136 / 1638400, 57 / 100, 475135 / 1638400, 0.2899999999999999].map(wholeUploadPercent),
    ).toEqual([29, 57, 28, 28]);
  });
});
