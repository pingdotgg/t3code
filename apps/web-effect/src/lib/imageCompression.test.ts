import { assert, describe, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

import { fileNameForMimeType, prepareImageForAttachment } from "./imageCompression.ts";

describe("fileNameForMimeType", () => {
  // Attachment names allow at most 255 characters, and ".webp" is one longer than ".png".
  it("keeps the name of a PNG converted to WebP within the limit", () => {
    assert.strictEqual(
      fileNameForMimeType(`${"a".repeat(251)}.png`, "image/webp"),
      `${"a".repeat(250)}.webp`,
    );
    assert.strictEqual(
      fileNameForMimeType(`${"a".repeat(249)}😀.png`, "image/webp"),
      `${"a".repeat(249)}.webp`,
    );
  });
});

describe("prepareImageForAttachment", () => {
  it.each([false, true])(
    "attaches a file with no image header only if it decodes: %s, as apps/web (#53677)",
    async (decodes) => {
      vi.stubGlobal("createImageBitmap", async () => {
        if (!decodes) throw new Error("The source image could not be decoded.");
        return { width: 800, height: 600, close: () => {} };
      });
      try {
        const original = new File(["<!doctype html><title>404</title>"], "shot.png", {
          type: "image/png",
        });
        assert.deepStrictEqual(
          await prepareImageForAttachment(original, 10 * 1024 * 1024),
          decodes
            ? { ok: true, file: original, recompressed: false }
            : { ok: false, reason: "unreadable" },
        );
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it("rejects a PNG whose header reads but whose data fails to decode, as apps/web (#53877)", async () => {
    vi.stubGlobal("createImageBitmap", async () => {
      throw new Error("The source image could not be decoded.");
    });
    try {
      // A PNG signature and IHDR for 800x600, cut off before any image data.
      const header = new Uint8Array([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0,
        0x03, 0x20, 0, 0, 0x02, 0x58, 8, 6, 0, 0, 0,
      ]);
      const truncated = new File([header], "shot.png", { type: "image/png" });
      assert.deepStrictEqual(await prepareImageForAttachment(truncated, 10 * 1024 * 1024), {
        ok: false,
        reason: "unreadable",
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
