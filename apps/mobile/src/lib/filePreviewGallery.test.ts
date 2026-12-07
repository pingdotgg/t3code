import { describe, expect, it, vi } from "vite-plus/test";
import { ComposerContextId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { DraftComposerAttachment } from "./composerImages";
import { composerImageGallery } from "./composerImageGallery";
import { contextImageGallery } from "./contextImageGallery";
import {
  mergeConversationImageGallery,
  messageImageGallery,
  threadFeedImageGallery,
} from "../features/threads/messageImageGallery";
import type { ThreadFeedRow } from "../features/threads/pending-thread-feed";
import { filePreviewGallery, filePreviewKey } from "./filePreviewGallery";

vi.mock("./uuid", () => ({}));

describe("image preview groups", () => {
  it.each([true])(
    "keeps one entry per image through upload and delivery (file: %s)",
    (fileBacked) => {
      const environmentId = EnvironmentId.make("test");
      const context = { environmentId, threadId: ThreadId.make("thread"), workspaceRoot: null };
      const attachments: DraftComposerAttachment[] = ["a", "b"].map((id) => ({
        id,
        type: "image",
        name: `${id}.png`,
        mimeType: "image/png",
        sizeBytes: 3,
        previewUri: `data:image/png;base64,${id}`,
        ...(fileBacked ? { fileUri: `file:///documents/${id}.png` } : {}),
      }));
      const delivered = (id: string) =>
        messageImageGallery(
          {
            text: "",
            attachments: [
              {
                type: "image",
                id: `uploaded-${id}`,
                name: `${id}.png`,
                mimeType: "image/png",
                sizeBytes: 3,
              },
            ],
          },
          context,
        )[0]!;
      const local = composerImageGallery(attachments, environmentId);
      const uploading = composerImageGallery(
        [{ ...attachments[0]!, uploadedAttachmentId: "uploaded-a" }, attachments[1]!],
        environmentId,
      );
      const uploaded = composerImageGallery(
        attachments.map((attachment) => ({
          ...attachment,
          uploadedAttachmentId: `uploaded-${attachment.id}`,
        })),
        environmentId,
      );
      for (const [selected, gallery] of [
        [local[0]!, local],
        [delivered("a"), uploading],
        [uploading[1]!, uploading],
        [delivered("a"), uploaded],
        [delivered("a"), [...uploaded, delivered("a"), delivered("b")]],
        [delivered("a"), [delivered("a"), delivered("b")]],
      ] as const) {
        const result = filePreviewGallery(selected, gallery);
        expect(result).toHaveLength(2);
        expect(result.map(filePreviewKey)).toEqual([...new Set(gallery.map(filePreviewKey))]);
      }
      expect(composerImageGallery(attachments)).toEqual(local);
    },
  );

  it("gives every remote image page its own media actions", () => {
    const environmentId = EnvironmentId.make("test");
    const ids = ["a", "b"];
    const galleries = [
      messageImageGallery(
        {
          text: "",
          attachments: ids.map((id) => ({
            type: "image" as const,
            id: `uploaded-${id}`,
            name: `${id}.png`,
            mimeType: "image/png",
            sizeBytes: 3,
          })),
        },
        { environmentId, threadId: ThreadId.make("thread"), workspaceRoot: null },
      ),
      composerImageGallery(
        ids.map((id) => ({
          id,
          type: "image",
          name: `${id}.png`,
          mimeType: "image/png",
          sizeBytes: 3,
          previewUri: `data:image/png;base64,${id}`,
          uploadedAttachmentId: `uploaded-${id}`,
        })),
        environmentId,
      ),
      contextImageGallery(
        ids.map((id) => ({
          version: 1,
          kind: "image",
          contextId: ComposerContextId.make(`context-${id}`),
          label: `Screenshot ${id}`,
          attachmentId: `uploaded-${id}`,
          name: `${id}.png`,
          mimeType: "image/png",
          sizeBytes: 3,
        })),
        [],
        environmentId,
      ),
    ];

    for (const gallery of galleries) {
      expect(filePreviewGallery(gallery[0]!, gallery)[1]?.actionsSource).toEqual({
        name: "b.png",
        mimeType: "image/png",
        environmentId,
        resource: {
          _tag: "attachment",
          attachmentId: "uploaded-b",
          fileName: "b.png",
          mimeType: "image/png",
        },
      });
    }
  });

  it("collects user and agent images across a conversation in chronological order", () => {
    const environmentId = EnvironmentId.make("test");
    const threadId = ThreadId.make("thread");
    const context = { environmentId, threadId, workspaceRoot: "/repo" };
    const feed = [
      {
        type: "message",
        id: "m1",
        createdAt: "2026-01-01T00:00:00Z",
        message: {
          id: "m1",
          role: "user",
          text: "Here is the bug screenshot",
          createdAt: "2026-01-01T00:00:00Z",
          streaming: false,
          attachments: [
            {
              type: "image",
              id: "user-att-1",
              name: "bug.png",
              mimeType: "image/png",
              sizeBytes: 100,
            },
            {
              type: "file",
              id: "user-pdf-1",
              name: "spec.pdf",
              mimeType: "application/pdf",
              sizeBytes: 200,
            },
          ],
        },
      },
      {
        type: "viewed-images",
        id: "v1",
        createdAt: "2026-01-01T00:00:05Z",
        images: [
          { path: "/repo/before.png", pending: false },
          { path: "/repo/in-flight.png", pending: true },
        ],
      },
      {
        type: "sent-message",
        id: "s1",
        createdAt: "2026-01-01T00:00:08Z",
        text: "![mid-turn](https://example.com/mid.png)",
      },
      {
        type: "message",
        id: "m2",
        createdAt: "2026-01-01T00:00:10Z",
        message: {
          id: "m2",
          role: "assistant",
          text: "Fixed layout:\n![after](https://example.com/after.png)",
          createdAt: "2026-01-01T00:00:10Z",
          streaming: false,
          attachments: [
            {
              type: "image",
              id: "agent-att-1",
              name: "diff.png",
              mimeType: "image/png",
              sizeBytes: 120,
            },
          ],
        },
      },
    ] as unknown as readonly ThreadFeedRow[];

    const gallery = threadFeedImageGallery(feed, context);
    expect(gallery).toHaveLength(5);
    expect(gallery.map((item) => ("uri" in item ? item.uri : item.name))).toEqual([
      "bug.png",
      "before.png",
      "https://example.com/mid.png",
      "diff.png",
      "https://example.com/after.png",
    ]);

    const selected = gallery[3]!;
    const merged = mergeConversationImageGallery({ ...selected, gallery: [selected] }, gallery);
    expect(merged.gallery).toHaveLength(5);
    expect(merged.gallery?.map(filePreviewKey)).toEqual(gallery.map(filePreviewKey));

    const toolOutputImage = {
      kind: "image" as const,
      name: "tool.png",
      uri: "https://example.com/tool.png",
    };
    const mergedWithToolOutput = mergeConversationImageGallery(
      { ...toolOutputImage, gallery: [toolOutputImage] },
      gallery,
    );
    expect(mergedWithToolOutput.gallery).toHaveLength(6);
    expect(mergedWithToolOutput.gallery?.at(-1)).toEqual(toolOutputImage);
  });
});
