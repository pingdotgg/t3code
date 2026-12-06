import { type PreviewAnnotationPayload } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { ComposerImageAttachment } from "../../composerDraftStore";
import { buildMessageContext, previewAnnotationContextId } from "../../lib/composerContextRecords";
import {
  reconcileAttachmentContextReferences,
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

function retention(): RetainedAttachmentContextPayloads {
  return { files: new Map(), previewAnnotations: new Map(), restoredQueuedImageIds: new Set() };
}

describe("reconcileAttachmentContextReferences", () => {
  it("restores an annotation with a fresh live blob URL after deletion revokes the original", async () => {
    const originalPreviewUrl = URL.createObjectURL(binary);
    const blobImage: ComposerImageAttachment = { ...image, previewUrl: originalPreviewUrl };
    const retained = retention();
    const removed = reconcileAttachmentContextReferences({
      referencedContextIds: new Set(),
      files: [],
      images: [blobImage],
      previewAnnotations: [annotation],
      retained,
    });
    expect(removed.annotationIdsToRemove).toEqual(["annotation-1"]);
    // Simulate removePreviewAnnotation revoking the deleted screenshot's object URL.
    URL.revokeObjectURL(originalPreviewUrl);
    await expect(fetch(originalPreviewUrl)).rejects.toThrow();

    const restored = reconcileAttachmentContextReferences({
      referencedContextIds: new Set([previewAnnotationContextId(annotation.id)]),
      files: [],
      images: [],
      previewAnnotations: [],
      retained,
    });
    const restoredEntry = restored.annotationsToRestore[0];
    const restoredPreviewUrl = restoredEntry?.image?.previewUrl ?? "";
    try {
      expect(restored.annotationsToRestore).toHaveLength(1);
      expect(restoredEntry?.annotation).toEqual(annotation);
      expect(restoredEntry?.annotation.screenshot?.dataUrl).toBe("data:image/png;base64,YmluYXJ5");
      expect(restoredEntry?.image?.file).toBe(binary);
      expect(restoredPreviewUrl).toMatch(/^blob:/);
      expect(restoredPreviewUrl).not.toBe(originalPreviewUrl);
      const fetched = await fetch(restoredPreviewUrl);
      expect(await fetched.text()).toBe("binary");
      expect(
        buildMessageContext({
          terminalContexts: [],
          reviewComments: [],
          previewAnnotations: restored.annotationsToRestore.map((entry) => entry.annotation),
          attachments: [
            {
              attachment: restoredEntry!.image!,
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
    } finally {
      if (restoredPreviewUrl.startsWith("blob:")) {
        URL.revokeObjectURL(restoredPreviewUrl);
      }
    }
  });
});
