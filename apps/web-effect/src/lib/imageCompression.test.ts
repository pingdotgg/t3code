import { assert, describe, it } from "@effect/vitest";

import { fileNameForMimeType } from "./imageCompression.ts";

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
