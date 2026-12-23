import { describe, expect, it } from "vite-plus/test";

import { fitImageAttachmentSize, isTruncatedJpeg } from "./imageAttachmentSize.ts";

describe("fitImageAttachmentSize", () => {
  it("scales the longest edge down to the limit", () => {
    expect(fitImageAttachmentSize({ width: 4000, height: 2000 })).toEqual({
      width: 2000,
      height: 1000,
    });
  });
});

describe("isTruncatedJpeg", () => {
  // SOI, an APP1 segment whose thumbnail has its own end marker, SOS, then escaped scan data.
  const cutOff = [
    0xff, 0xd8, 0xff, 0xe1, 0x00, 0x06, 0xff, 0xd8, 0xff, 0xd9, 0xff, 0xda, 0x00, 0x02, 0x12, 0xff,
    0x00, 0x34, 0xff, 0xd0, 0x56,
  ];

  it.each([
    ["a cut-off JPEG with an embedded thumbnail", cutOff, true],
    ["a motion photo with video after the end marker", [...cutOff, 0xff, 0xd9, 0x00, 0x01], false],
  ])("reads %s", (_, bytes, expected) => {
    expect(isTruncatedJpeg(new Uint8Array(bytes))).toBe(expected);
  });
});
