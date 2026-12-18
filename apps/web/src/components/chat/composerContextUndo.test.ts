import { type PreviewAnnotationPayload } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { ComposerFileAttachment, ComposerImageAttachment } from "../../composerDraftStore";
import {
  buildMessageContext,
  fileContextReference,
  previewAnnotationContextId,
} from "../../lib/composerContextRecords";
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
  it("keeps standalone files when an inline file is removed and restored", () => {
    const file = (id: string): ComposerFileAttachment => ({
      type: "file",
      id,
      name: `${id}.txt`,
      mimeType: "text/plain",
      sizeBytes: 3,
      file: new File(["abc"], `${id}.txt`, { type: "text/plain" }),
    });
    const removed = file("removed");
    const kept = file("kept");
    const standalone = file("standalone");
    const before = new Set([
      fileContextReference(removed).contextId,
      fileContextReference(kept).contextId,
    ]);
    const after = new Set([fileContextReference(kept).contextId]);
    const shared = { images: [], previewAnnotations: [], retained: retention() };
    const edit = reconcileAttachmentContextReferences({
      ...shared,
      previousReferencedContextIds: before,
      referencedContextIds: after,
      files: [removed, kept, standalone],
    });
    expect(edit.filesToRemove).toEqual([removed.id]);
    const undo = reconcileAttachmentContextReferences({
      ...shared,
      previousReferencedContextIds: after,
      referencedContextIds: before,
      files: [kept, standalone],
      fromHistory: true,
    });
    expect(undo.filesToRemove).toEqual([]);
    expect(undo.filesToRestore).toEqual([removed]);
  });

  it("restores an annotation and its screenshot attachment after undo", () => {
    const retained = retention();
    const removed = reconcileAttachmentContextReferences({
      previousReferencedContextIds: new Set([previewAnnotationContextId(annotation.id)]),
      referencedContextIds: new Set(),
      files: [],
      images: [image],
      previewAnnotations: [annotation],
      retained,
    });
    expect(removed.annotationIdsToRemove).toEqual(["annotation-1"]);

    const restored = reconcileAttachmentContextReferences({
      previousReferencedContextIds: new Set(),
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
});
