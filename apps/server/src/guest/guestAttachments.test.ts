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

it("allows owner-sized uploads only for full guests and still checks image signatures and totals", () => {
  const mib = 1024 * 1024;
  const file = {
    name: "data.txt",
    contentType: "text/plain",
    header: new Uint8Array(),
    sizeBytes: 50 * mib,
  };
  const image = {
    name: "a.jpg",
    contentType: "image/jpeg",
    header: Uint8Array.of(0xff, 0xd8, 0xff),
    sizeBytes: 10 * mib,
  };
  expect(classifyGuestUploads([file], "full").ok).toBe(true);
  const small = { ...file, sizeBytes: 1 };
  const copies = (count: number, upload: typeof file) =>
    Array.from({ length: count }, () => upload);
  const tooMany = { ok: false, reason: "too_many_files" };
  const tooLarge = { ok: false, reason: "too_large" };
  for (const permission of ["approval", "trusted"] as const) {
    expect(classifyGuestUploads([image], permission).ok).toBe(true);
    expect(classifyGuestUploads([image, small], permission)).toEqual(tooLarge);
    expect(classifyGuestUploads(copies(5, small), permission)).toEqual(tooMany);
  }
  const atLimit = [...copies(5, file), { ...file, sizeBytes: 6 * mib }];
  expect(classifyGuestUploads(atLimit, "full").ok).toBe(true);
  expect(classifyGuestUploads([...atLimit, small], "full")).toEqual(tooLarge);
  expect(classifyGuestUploads(copies(6, file), "full")).toEqual(tooLarge);
  expect(classifyGuestUploads(copies(100, small), "full").ok).toBe(true);
  expect(classifyGuestUploads(copies(101, small), "full")).toEqual(tooMany);
  expect(classifyGuestUploads(copies(8, image), "full").ok).toBe(true);
  expect(classifyGuestUploads(copies(9, image), "full")).toEqual(tooLarge);
  for (const upload of [
    { ...file, sizeBytes: 0 },
    { ...file, sizeBytes: 50 * mib + 1 },
    { ...image, sizeBytes: 10 * mib + 1 },
    { ...image, header: new Uint8Array() },
    { ...image, contentType: "image/svg+xml" },
  ]) {
    expect(classifyGuestUploads([upload], "full").ok).toBe(false);
  }
});

describe("classifyGuestUploads", () => {
  it.each(["image/jpeg", "image/jpg"])(
    "records a JPEG labelled %s as image/jpeg",
    (contentType) => {
      const header = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
      expect(
        classifyGuestUploads([{ name: "photo.jpg", contentType, sizeBytes: 4, header }]),
      ).toEqual({
        ok: true,
        attachments: [{ type: "image", name: "photo.jpg", mimeType: "image/jpeg", sizeBytes: 4 }],
      });
    },
  );
});
