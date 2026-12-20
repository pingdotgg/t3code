import { describe, expect, it } from "vite-plus/test";

import { parseBase64DataUrl } from "./imageMime.ts";

describe("imageMime", () => {
  it("parses base64 data URL with mime parameters", () => {
    expect(parseBase64DataUrl("data:image/png;charset=utf-8;base64,SGVsbG8=")).toEqual({
      mimeType: "image/png",
      base64: "SGVsbG8=",
    });
    expect(parseBase64DataUrl("data:image/png;base64,SGVsbG8=")).toEqual({
      mimeType: "image/png",
      base64: "SGVsbG8=",
    });
  });

  it("rejects empty or parameter-only media types", () => {
    expect(parseBase64DataUrl("data:;charset=utf-8;base64,SGVsbG8=")).toBeNull();
    expect(parseBase64DataUrl("data:;base64,SGVsbG8=")).toBeNull();
    expect(parseBase64DataUrl("data: ;charset=utf-8;base64,SGVsbG8=")).toBeNull();
    expect(parseBase64DataUrl("data:charset=utf-8;base64,SGVsbG8=")).toBeNull();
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
    const chunked = `${"A".repeat(65_538)}==`;
    expect(parseBase64DataUrl(`data:image/png;base64,${chunked}`)).toEqual({
      mimeType: "image/png",
      base64: chunked,
    });
    expect(parseBase64DataUrl(`data:image/png;base64,${"A".repeat(65_532)}=AAAAAAA`)).toBeNull();
    expect(parseBase64DataUrl(`data:image/png;base64,${"A".repeat(65_535)}!AAAA`)).toBeNull();
    expect(parseBase64DataUrl(`data:image/png;base64,${"A".repeat(65_532)}    AAAA`)).toEqual({
      mimeType: "image/png",
      base64: "A".repeat(65_536),
    });
  });
});
