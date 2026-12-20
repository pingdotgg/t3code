import { describe, expect, it } from "vite-plus/test";

import { parseBase64DataUrl } from "./imageMime.ts";

describe("imageMime", () => {
  it("parses base64 data URL with mime parameters", () => {
    expect(parseBase64DataUrl("data:image/png;charset=utf-8;base64,SGVsbG8=")).toEqual({
      mimeType: "image/png",
      base64: "SGVsbG8=",
    });
  });

  it("accepts base64 with one or two trailing padding characters", () => {
    expect(parseBase64DataUrl("data:image/png;base64,SGVsbA==")).toEqual({
      mimeType: "image/png",
      base64: "SGVsbA==",
    });
    expect(parseBase64DataUrl("data:image/png;base64,SGVsbG8h")).toEqual({
      mimeType: "image/png",
      base64: "SGVsbG8h",
    });
    expect(parseBase64DataUrl("data:image/png;base64,AB==")).toEqual({
      mimeType: "image/png",
      base64: "AB==",
    });
    const chunked = `${"A".repeat(65_538)}==`;
    expect(parseBase64DataUrl(`data:image/png;base64,${chunked}`)).toEqual({
      mimeType: "image/png",
      base64: chunked,
    });
    const spaced = `${"A".repeat(65_536)}\nAAAA`;
    expect(parseBase64DataUrl(`data:image/png;base64,${spaced}`)).toEqual({
      mimeType: "image/png",
      base64: "A".repeat(65_540),
    });
    expect(parseBase64DataUrl(`data:image/png;base64,${"A".repeat(65_532)}=AAAAAAA`)).toBeNull();
    expect(parseBase64DataUrl(`data:image/png;base64,${"A".repeat(65_535)}!AAAA`)).toBeNull();
    expect(parseBase64DataUrl(`data:image/png;base64,${"A".repeat(65_532)}    AAAA`)).toEqual({
      mimeType: "image/png",
      base64: "A".repeat(65_536),
    });
  });
});
