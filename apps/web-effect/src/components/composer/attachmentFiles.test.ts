import { assert, it } from "@effect/vitest";

import {
  classifyComposerAttachmentFile,
  clipboardImageNotReady,
  composerImageFile,
} from "./attachmentFiles.ts";

it("reports a Universal Clipboard photo that has not arrived yet (#47834)", () => {
  const photo = new File(["png"], "image.png", { type: "image/png" });
  const empty = new File([], "image.png", { type: "image/png" });
  const emptyText = new File([], "notes.txt", { type: "text/plain" });
  const emptyPsd = new File([], "art.psd", { type: "image/vnd.adobe.photoshop" });
  const paste = { types: ["Files"], files: [], folders: [], unreadyImages: 0 };
  // Chromium offers the image item but has no bytes for it yet.
  assert.isTrue(clipboardImageNotReady({ ...paste, unreadyImages: 1 }));
  assert.isTrue(clipboardImageNotReady({ ...paste, files: [empty] }));
  assert.isFalse(clipboardImageNotReady({ ...paste, files: [photo] }));
  assert.isFalse(clipboardImageNotReady({ ...paste, files: [empty, photo] }));
  // These keep their own errors.
  assert.isFalse(clipboardImageNotReady({ ...paste, files: [emptyText] }));
  assert.isFalse(clipboardImageNotReady({ ...paste, files: [emptyPsd] }));
  // A Finder copy names its files as text, and HTML beside an image pastes as usual.
  assert.isFalse(
    clipboardImageNotReady({ ...paste, types: ["text/plain", "Files"], files: [empty] }),
  );
  assert.isFalse(
    clipboardImageNotReady({ ...paste, types: ["text/html", "Files"], unreadyImages: 1 }),
  );
});

it("attaches a JFIF photo with a generic type as an image, as apps/web (#54293)", () => {
  assert.strictEqual(classifyComposerAttachmentFile({ name: "photo.jfif", type: "" }), "image");
  assert.strictEqual(
    classifyComposerAttachmentFile({ name: "photo.jfif", type: "application/octet-stream" }),
    "image",
  );
});

it("attaches images, HEIC photos too, with any generic MIME type as images typed by their extension, as apps/web (#61099, #64010)", () => {
  for (const type of ["binary/octet-stream", "application/unknown"]) {
    assert.strictEqual(classifyComposerAttachmentFile({ name: "photo.HEIC", type }), "image");
    const file = new File(["png"], "screenshot.png", { type });
    assert.strictEqual(classifyComposerAttachmentFile(file), "image");
    assert.strictEqual(composerImageFile(file)?.type, "image/png");
  }
});
