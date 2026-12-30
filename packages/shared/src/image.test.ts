import { describe, expect, it } from "vite-plus/test";

import { imageMimeType, isSvgAttachment, isWholeImage } from "./image.ts";

describe("isSvgAttachment", () => {
  it("recognizes SVG previews without promoting them to provider images", () => {
    for (const mimeType of [
      "image/svg+xml",
      "IMAGE/SVG+XML; charset=utf-8",
      "",
      "application/octet-stream",
    ]) {
      const attachment = { name: "diagram.SVG", mimeType };
      expect(isSvgAttachment(attachment)).toBe(true);
      expect(imageMimeType(attachment)).toBeNull();
    }
    expect(isSvgAttachment({ name: "diagram.svg", mimeType: "application/pdf" })).toBe(false);
    expect(isSvgAttachment({ name: "photo.png", mimeType: "image/png" })).toBe(false);
  });
});

describe("isWholeImage", () => {
  it("rejects a cut-off image and a page in its place", () => {
    const png = Uint8Array.from(
      atob(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      ),
      (char) => char.charCodeAt(0),
    );
    expect(isWholeImage(png)).toBe(true);
    expect(isWholeImage(png.subarray(0, -20))).toBe(false);
    expect(isWholeImage(new TextEncoder().encode("Access denied"))).toBe(false);
  });
});

describe("imageMimeType", () => {
  it("infers JPEG for a .jfif photo with missing or generic metadata", () => {
    expect(imageMimeType({ name: "photo.JFIF", mimeType: "" })).toBe("image/jpeg");
    expect(imageMimeType({ name: "photo.jfif", mimeType: "application/octet-stream" })).toBe(
      "image/jpeg",
    );
  });

  it("reads the legacy image/jpg label as JPEG", () => {
    expect(imageMimeType({ name: "photo", mimeType: "image/jpg" })).toBe("image/jpeg");
  });
});
