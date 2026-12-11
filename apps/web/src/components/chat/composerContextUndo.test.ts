<<<<<<< HEAD
import {
  ChatAttachmentId,
  ComposerContextId,
  SlackChannelId,
  type PreviewAnnotationPayload,
  type SlackContextRecord,
} from "@t3tools/contracts";
||||||| 163c174803
import {
  ChatAttachmentId,
  ComposerContextId,
  type PreviewAnnotationPayload,
} from "@t3tools/contracts";
=======
import { type PreviewAnnotationPayload } from "@t3tools/contracts";
>>>>>>> 48308f146c
import { describe, expect, it } from "vite-plus/test";

import type { ComposerImageAttachment } from "../../composerDraftStore";
import { buildMessageContext, previewAnnotationContextId } from "../../lib/composerContextRecords";
import {
  reconcileAttachmentContextReferences,
  reconcileRetainedRecords,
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
});

describe("reconcileRetainedRecords", () => {
  const slack: SlackContextRecord = {
    version: 1,
    kind: "slack",
    contextId: ComposerContextId.make("slack_C0000000001"),
    label: "#deploys",
    channelId: SlackChannelId.make("C0000000001"),
    permalink: "https://example.slack.com/archives/C0000000001",
  };

  it("restores a deleted Slack record with its identity after undo", () => {
    const retained = new Map<string, SlackContextRecord>();
    const removed = reconcileRetainedRecords({
      referencedContextIds: new Set(),
      live: [slack],
      retained,
    });
    expect(removed).toEqual({ next: [], changed: true });

    const restored = reconcileRetainedRecords({
      referencedContextIds: new Set([slack.contextId]),
      live: [],
      retained,
    });
    expect(restored).toEqual({ next: [slack], changed: true });
    expect(restored.next[0]).toMatchObject({
      contextId: slack.contextId,
      label: slack.label,
      permalink: slack.permalink,
    });
  });

  it("returns the live records untouched without scanning references when nothing is held", () => {
    class UniterableSet extends Set<string> {
      override [Symbol.iterator](): never {
        throw new Error("referenced ids scanned");
      }
    }
    const live: ReadonlyArray<SlackContextRecord> = [];
    const result = reconcileRetainedRecords({
      referencedContextIds: new UniterableSet(["slack_C0000000001"]),
      live,
      retained: new Map(),
    });
    expect(result).toEqual({ next: [], changed: false });
    expect(result.next).toBe(live);
  });

  it("leaves a still-referenced record alone", () => {
    const retained = new Map<string, SlackContextRecord>();
    expect(
      reconcileRetainedRecords({
        referencedContextIds: new Set([slack.contextId]),
        live: [slack],
        retained,
      }),
    ).toEqual({ next: [slack], changed: false });
    expect(retained.size).toBe(0);
  });
});
