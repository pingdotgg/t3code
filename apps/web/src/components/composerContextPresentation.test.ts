<<<<<<< HEAD
import {
  ChatAttachmentId,
  ComposerContextId,
  EnvironmentId,
  ProjectId,
  SlackChannelId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";
||||||| 163c174803
import { ChatAttachmentId, ComposerContextId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
=======
import { ChatAttachmentId, ComposerContextId, EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
>>>>>>> 48308f146c

import { composerFileNeedsReattach } from "~/composerDraftStore";
import {
  attachmentContextRecord,
  isSameComposerContextPayload,
} from "~/lib/composerContextRecords";
import { type NoteChipRef, noteContextReference } from "~/lib/noteContext";
import {
  ComposerContextReferenceChip,
  ComposerNoteContextsContext,
  composerContextRecordsFromDraft,
  composerNoteContextsFromDraft,
  uploadedContextRecordFromDraft,
} from "./composerContextPresentation";
import { SharedTooltipProvider } from "./ui/shared-tooltip";

vi.mock("gt-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("gt-react")>()),
  useMessages: () => (text: string) => text,
  useGT: () => (text: string) => text,
}));

describe("ComposerContextReferenceChip", () => {
  const renderNoteChip = (title: string, key = "NOTE-1") => {
    const note: NoteChipRef = {
      environmentId: EnvironmentId.make("env-1"),
      projectId: ProjectId.make("project-1"),
      tracker: "notes",
      host: TrimmedNonEmptyString.make("local"),
      scope: TrimmedNonEmptyString.make("workspace"),
      key: TrimmedNonEmptyString.make(key),
      title: TrimmedNonEmptyString.make(title),
    };
    return renderToStaticMarkup(
      createElement(
        SharedTooltipProvider,
        null,
        createElement(
          ComposerNoteContextsContext,
          { value: composerNoteContextsFromDraft([note]) },
          createElement(ComposerContextReferenceChip, {
            ...noteContextReference(note),
            label: note.key,
          }),
        ),
      ),
    );
  };

  it("renders an attached note with the notebook-pen icon, note tint, and title", () => {
    const html = renderNoteChip("Release checklist");
    expect(html).toContain("lucide-notebook-pen");
    expect(html).toContain("[--context-chip-accent:var(--context-chip-note)]");
    expect(html).toContain('data-slot="context-chip-label">Release checklist</span>');
  });

  it("labels a note titled by its generated id as Untitled note, never the id", () => {
    const html = renderNoteChip("2026-06-12-a1b2c3d4", "2026-06-12-a1b2c3d4");
    expect(html).toContain('data-slot="context-chip-label">Untitled note</span>');
    expect(html).not.toContain("2026-06-12-a1b2c3d4");
  });

  it("keeps a user title shaped like a generated id when the key differs", () => {
    const html = renderNoteChip("2026-06-12-planning", "2026-06-12-a1b2c3d4");
    expect(html).toContain('data-slot="context-chip-label">2026-06-12-planning</span>');
    expect(html).not.toContain("Untitled note");
  });
});

describe("composerContextRecordsFromDraft", () => {
<<<<<<< HEAD
  it("resolves each wire reference to its own backing draft even when producer ids collide", () => {
    const id = "same.id:1";
    const terminal = {
      id,
      threadId: ThreadId.make("t1"),
      terminalId: "default",
      terminalLabel: "Terminal",
      lineStart: 1,
      lineEnd: 1,
      text: "output",
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    const image = {
      type: "image" as const,
      id,
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 1,
      file: new File(["x"], "shot.png"),
      previewUrl: "blob:shot",
    };
    const file = {
      type: "file" as const,
      id,
      name: "file.txt",
      mimeType: "text/plain",
      sizeBytes: 1,
      file: null,
    };
    const slack = {
      version: 1,
      kind: "slack",
      contextId: ComposerContextId.make("slack_C0000000001"),
      label: "#deploys",
      channelId: SlackChannelId.make("C0000000001"),
    } as const;
    const draftRecords = composerContextRecordsFromDraft({
      terminalContexts: [terminal],
      images: [image],
      files: [file],
      slackContexts: [slack],
    });
    const message = buildMessageContext({
      terminalContexts: [terminal],
      reviewComments: [],
      previewAnnotations: [],
      attachments: [
        { attachment: image, attachmentId: "uploaded-image" },
        { attachment: file, attachmentId: "uploaded-file" },
      ],
    })!;
    expect(draftRecords.size).toBe(4);
    expect(draftRecords.get("slack_C0000000001")).toEqual({ kind: "slack", record: slack });
    for (const record of message.records) {
      expect(draftRecords.get(record.contextId)?.kind).toBe(record.kind);
    }
  });

||||||| 163c174803
  it("resolves each wire reference to its own backing draft even when producer ids collide", () => {
    const id = "same.id:1";
    const terminal = {
      id,
      threadId: ThreadId.make("t1"),
      terminalId: "default",
      terminalLabel: "Terminal",
      lineStart: 1,
      lineEnd: 1,
      text: "output",
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    const image = {
      type: "image" as const,
      id,
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 1,
      file: new File(["x"], "shot.png"),
      previewUrl: "blob:shot",
    };
    const file = {
      type: "file" as const,
      id,
      name: "file.txt",
      mimeType: "text/plain",
      sizeBytes: 1,
      file: null,
    };
    const draftRecords = composerContextRecordsFromDraft({
      terminalContexts: [terminal],
      images: [image],
      files: [file],
    });
    const message = buildMessageContext({
      terminalContexts: [terminal],
      reviewComments: [],
      previewAnnotations: [],
      attachments: [
        { attachment: image, attachmentId: "uploaded-image" },
        { attachment: file, attachmentId: "uploaded-file" },
      ],
    })!;
    expect(draftRecords.size).toBe(3);
    for (const record of message.records) {
      expect(draftRecords.get(record.contextId)?.kind).toBe(record.kind);
    }
  });

=======
>>>>>>> 48308f146c
  it("resolves existing queued attachments under their original wire context ids", () => {
    const environmentId = EnvironmentId.make("env-1");
    const imageContextId = ComposerContextId.make("image_local-shot");
    const fileContextId = ComposerContextId.make("file_local-notes");
    const imageId = ChatAttachmentId.make("server-shot");
    const fileId = ChatAttachmentId.make("server-notes");
    const source = {
      kind: "snap-shot" as const,
      capturedAt: "2026-11-22T14:00:00.000Z",
      appName: "Safari",
      windowTitle: "Example",
    };
    const imageAttachment = {
      type: "image" as const,
      id: imageId,
      name: "image.png",
      mimeType: "image/png",
      sizeBytes: 67,
      source,
    };
    const draftRecords = composerContextRecordsFromDraft({
      terminalContexts: [],
      environmentId,
      existingAttachments: [
        {
          attachment: imageAttachment,
          url: "http://127.0.0.1/assets/server-shot",
          contextIds: [imageContextId],
        },
        {
          attachment: {
            type: "file",
            id: fileId,
            name: "notes.txt",
            mimeType: "text/plain",
            sizeBytes: 12,
          },
          url: null,
          contextIds: [fileContextId],
        },
      ],
    });

    const imageEntry = draftRecords.get(imageContextId);
    expect(imageEntry).toMatchObject({
      kind: "image",
      record: {
        id: imageId,
        name: "image.png",
        previewUrl: "http://127.0.0.1/assets/server-shot",
        source,
      },
    });
    const uploadedImageRecord = uploadedContextRecordFromDraft(imageEntry!);
    expect(uploadedImageRecord).toMatchObject({
      kind: "image",
      contextId: imageContextId,
      attachmentId: imageId,
      source,
    });
    expect(
      isSameComposerContextPayload(
        uploadedImageRecord!,
        attachmentContextRecord({
          attachment: imageAttachment,
          attachmentId: imageId,
          contextId: imageContextId,
        }),
      ),
    ).toBe(true);

    const fileEntry = draftRecords.get(fileContextId);
    expect(fileEntry?.kind).toBe("file");
    if (fileEntry?.kind === "file") {
      expect(composerFileNeedsReattach(fileEntry.record)).toBe(false);
      expect(fileEntry.record.uploadEnvironmentId).toBe(environmentId);
    }
    expect(uploadedContextRecordFromDraft(fileEntry!)).toMatchObject({
      kind: "file",
      contextId: fileContextId,
      attachmentId: fileId,
    });
  });
});
