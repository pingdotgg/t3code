import { chatMarkdownImageSources } from "@t3tools/shared/markdownPipeline";
import { describe, expect, it } from "vite-plus/test";

import { classifyGuestUploads, guestHostImageType, repliesShowImage } from "./guestAttachments.ts";

describe("guest host images", () => {
  it.each([
    ["![a](/w/a.png)", "/w/a.png", "image/png"],
    ["![a](</w/my shot.jpg>)", "/w/my shot.jpg", "image/jpeg"],
    ["![a](file:///w/url%20form.png)", "/w/url form.png", "image/png"],
    ["![a](C:\\w\\win.png)", "C:\\w\\win.png", "image/png"],
    // Shown as a link, in code, or not at all: the guest sees no image, so none loads.
    ["[a](/w/link.png)", "/w/link.png", null],
    ["```\n![a](/w/code.png)\n```", "/w/code.png", null],
    ["![a](/w/a.png)", "/a.png", null],
    ["![a](//host/s/x.png)", "//host/s/x.png", null],
    ["![a](/w/a.svg)", "/w/a.svg", null],
  ])("%j serves %j as %j", (text, path, type) => {
    const served =
      guestHostImageType(path) !== null &&
      repliesShowImage(path, [{ text }], (reply) => chatMarkdownImageSources(reply.text));
    expect(served ? guestHostImageType(path) : null).toBe(type);
  });
});

describe("classifyGuestUploads", () => {
  const jpegHeader = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);

  it("accepts a guest JPEG labelled image/jpeg as an image", () => {
    expect(
      classifyGuestUploads([
        { name: "photo.jpg", contentType: "image/jpeg", sizeBytes: 4, header: jpegHeader },
      ]),
    ).toEqual({
      ok: true,
      attachments: [{ type: "image", name: "photo.jpg", mimeType: "image/jpeg", sizeBytes: 4 }],
    });
  });

  it("accepts a guest JPEG labelled image/jpg as image/jpeg", () => {
    expect(
      classifyGuestUploads([
        { name: "photo.jpg", contentType: "image/jpg", sizeBytes: 4, header: jpegHeader },
      ]),
    ).toEqual({
      ok: true,
      attachments: [{ type: "image", name: "photo.jpg", mimeType: "image/jpeg", sizeBytes: 4 }],
    });
  });
});
