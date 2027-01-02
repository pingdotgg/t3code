import type { PreviewAnnotationPayload } from "@t3tools/contracts/ipc";
import { describe, expect, it } from "vite-plus/test";

import type { ComposerImageAttachment } from "../../composerDraftStore";
import {
  buildMessageContext,
  imageContextReference,
  previewAnnotationContextId,
} from "../../lib/composerContextRecords";
import {
  imageIdsToEvictForRestore,
  reconcileAttachmentContextReferences,
  seedChippedImageContextIds,
  type RetainedAttachmentContextPayloads,
} from "./composerContextUndo";

const binary = new File(["binary"], "context.png", { type: "image/png" });
const image = {
  type: "image",
  id: "annotation-1",
  name: "annotation.png",
  mimeType: "image/png",
  sizeBytes: binary.size,
  previewUrl: "blob:annotation",
  file: binary,
} satisfies ComposerImageAttachment;
const annotation = {
  id: "annotation-1",
  pageUrl: "https://example.com",
  pageTitle: "Example",
  comment: "Fix this",
  elements: [],
  regions: [],
  strokes: [],
  styleChanges: [],
  screenshot: {
    dataUrl: "data:image/png;base64,YmluYXJ5",
    width: 1,
    height: 1,
    cropRect: { x: 0, y: 0, width: 1, height: 1 },
  },
  createdAt: "2026-01-01T00:00:00.000Z",
} satisfies PreviewAnnotationPayload;

const pastedBinary = new File(["png"], "pasted.png", { type: "image/png" });
const pastedImage = {
  type: "image",
  id: "pasted-1",
  name: "pasted.png",
  mimeType: "image/png",
  sizeBytes: pastedBinary.size,
  previewUrl: "blob:pasted",
  file: pastedBinary,
} satisfies ComposerImageAttachment;
const pastedContextId = imageContextReference(pastedImage).contextId;

function retention(): RetainedAttachmentContextPayloads {
  return {
    files: new Map(),
    images: new Map(),
    chippedImageContextIds: new Set(),
    previewAnnotations: new Map(),
    restoredQueuedImageIds: new Set(),
  };
}

describe("reconcileAttachmentContextReferences", () => {
  it("restores an annotation and its screenshot attachment after undo", () => {
    const retained = retention();
    const removed = reconcileAttachmentContextReferences({
      referencedContextIds: new Set(),
      files: [],
      images: [image],
      previewAnnotations: [annotation],
      retained,
    });
    expect(removed.annotationIdsToRemove).toEqual(["annotation-1"]);
    // A screenshot image belongs to its annotation chip and never carries a chip of its own.
    expect(removed.imageIdsToRemove).toEqual([]);

    const restored = reconcileAttachmentContextReferences({
      referencedContextIds: new Set([previewAnnotationContextId(annotation.id)]),
      files: [],
      images: [],
      previewAnnotations: [],
      retained,
    });
    expect(restored.annotationsToRestore).toEqual([{ annotation, image }]);
    expect(restored.annotationsToRestore[0]?.annotation.screenshot?.dataUrl).toBe(
      "data:image/png;base64,YmluYXJ5",
    );
    expect(restored.annotationsToRestore[0]?.image?.file).toBe(binary);
    expect(
      buildMessageContext({
        terminalContexts: [],
        reviewComments: [],
        previewAnnotations: restored.annotationsToRestore.map((entry) => entry.annotation),
        attachments: [
          {
            attachment: restored.annotationsToRestore[0]!.image!,
            attachmentId: "uploaded-screenshot",
          },
        ],
      })?.records,
    ).toEqual([
      expect.objectContaining({
        kind: "preview-annotation",
        screenshotContextId: "image_annotation-1",
      }),
      expect.objectContaining({
        kind: "image",
        contextId: "image_annotation-1",
        attachmentId: "uploaded-screenshot",
      }),
    ]);
  });

  it("removes a draft image whose chip is deleted and restores it on undo", () => {
    const retained = retention();
    reconcileAttachmentContextReferences({
      referencedContextIds: new Set([pastedContextId]),
      files: [],
      images: [pastedImage],
      previewAnnotations: [],
      retained,
    });

    const removed = reconcileAttachmentContextReferences({
      referencedContextIds: new Set(),
      files: [],
      images: [pastedImage],
      previewAnnotations: [],
      retained,
    });
    expect(removed.imageIdsToRemove).toEqual([pastedImage.id]);

    const restored = reconcileAttachmentContextReferences({
      referencedContextIds: new Set([pastedContextId]),
      files: [],
      images: [],
      previewAnnotations: [],
      retained,
    });
    expect(restored.imagesToRestore).toEqual([pastedImage]);
    expect(restored.imagesToRestore[0]?.file).toBe(pastedBinary);
  });

  it("removes a loaded draft's image chip when its deletion is the first edit", () => {
    const retained = retention();
    seedChippedImageContextIds(retained, [pastedImage], new Set([pastedContextId]));
    const removed = reconcileAttachmentContextReferences({
      referencedContextIds: new Set(),
      files: [],
      images: [pastedImage],
      previewAnnotations: [],
      retained,
    });
    expect(removed.imageIdsToRemove).toEqual([pastedImage.id]);
  });

  it("keeps an image pasted into a composer with no text, which never gets a chip", () => {
    const retained = retention();
    const kept = reconcileAttachmentContextReferences({
      referencedContextIds: new Set(),
      files: [],
      images: [pastedImage],
      previewAnnotations: [],
      retained,
    });
    expect(kept.imageIdsToRemove).toEqual([]);
    expect(retained.images.size).toBe(0);
  });
});

describe("imageIdsToEvictForRestore", () => {
  const limit = 3;
  const pasted = (id: string) => ({ ...pastedImage, id }) satisfies ComposerImageAttachment;

  it("frees one slot from the newest images when undo restores an image at the limit", () => {
    expect(
      imageIdsToEvictForRestore({
        images: [pasted("a"), pasted("b"), pasted("c")],
        removedImageIds: [],
        fileCount: 0,
        restoreCount: 1,
        limit,
      }),
    ).toEqual(["c"]);
  });

  it("frees nothing when the composer has room", () => {
    expect(
      imageIdsToEvictForRestore({
        images: [pasted("a"), pasted("b")],
        removedImageIds: [],
        fileCount: 0,
        restoreCount: 1,
        limit,
      }),
    ).toEqual([]);
  });

  it("counts files against the limit and ignores images that are already leaving", () => {
    expect(
      imageIdsToEvictForRestore({
        images: [pasted("a"), pasted("b"), pasted("c")],
        removedImageIds: ["c"],
        fileCount: 1,
        restoreCount: 1,
        limit,
      }),
    ).toEqual(["b"]);
  });
});
