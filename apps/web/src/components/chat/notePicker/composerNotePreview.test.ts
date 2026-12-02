import { EnvironmentId, IssueTrackerKind, ProjectId, type IssueDetail } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { NoteChipRef } from "~/lib/noteContext";
import { composerNotePreview, noteImageFiles } from "./composerNotePreview";

const ref: NoteChipRef = {
  environmentId: EnvironmentId.make("notes-environment"),
  projectId: ProjectId.make("widgets-project"),
  tracker: "notes",
  host: "notes",
  scope: "local",
  key: "release-checklist",
  title: "Review the checklist",
};
const screenshot = { name: "zebra.png", mimeType: "image/png", sizeBytes: 64 };
const diagram = { name: "architecture.svg", mimeType: "image/svg+xml", sizeBytes: 128 };
const checklist = { name: "checklist.pdf", mimeType: "application/pdf", sizeBytes: 1 };
const detail: IssueDetail = {
  projectId: ref.projectId,
  tracker: IssueTrackerKind.make("notes"),
  host: "notes",
  scope: "local",
  key: "release-checklist",
  displayKey: "release-checklist",
  title: "Tighten the release checklist",
  url: "https://example.test/notes/release-checklist",
  repository: "acme/widgets",
  body: "Verify the rollback steps.",
  state: { category: "closed", name: "Done" },
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  closedAt: null,
  author: null,
  assignees: [],
  labels: [],
  commentCount: 0,
  projectTitle: "Widgets",
  writable: true,
  capabilities: {
    create: true,
    edit: true,
    comment: false,
    labels: false,
    assignees: false,
    reactions: false,
    templates: false,
    linkedPullRequests: false,
    events: false,
    search: false,
    attachments: true,
  },
  viewerPermissions: {
    setState: true,
    comment: false,
    edit: true,
    labels: false,
    assignees: false,
  },
  states: [],
  viewer: null,
  attachments: [screenshot, checklist, diagram],
  comments: [],
  commentsCursor: null,
  events: [],
  linkedPullRequests: [],
};

describe("note image files", () => {
  it("includes different image formats in attachment order and excludes PDFs", () => {
    expect(noteImageFiles(detail)).toEqual([screenshot, diagram]);
  });

  it("requires the image/ prefix at the start of the MIME type", () => {
    expect(
      noteImageFiles({
        ...detail,
        attachments: [
          { ...checklist, mimeType: "image" },
          { ...checklist, mimeType: "application/x-image/png" },
          { ...checklist, mimeType: "Image/png" },
          diagram,
        ],
      }),
    ).toEqual([diagram]);
  });

  it.each([{ attachments: [] }, { attachments: undefined }])(
    "returns no images for attachments %j",
    ({ attachments }) => {
      expect(noteImageFiles({ ...detail, attachments })).toEqual([]);
    },
  );

  it.each([undefined, null])("returns no images for detail %s", (missing) => {
    expect(noteImageFiles(missing)).toEqual([]);
  });
});

describe("composer note previews", () => {
  it("uses live detail and maps each image URL by filename", () => {
    const urls = new Map([
      ["architecture.svg", "https://example.test/diagram"],
      ["checklist.pdf", "https://example.test/pdf"],
      ["zebra.png", "https://example.test/screenshot"],
    ]);

    expect(composerNotePreview(ref, detail, urls)).toEqual({
      key: "release-checklist",
      title: "Tighten the release checklist",
      state: { category: "closed", name: "Done", closeReason: "completed" },
      repository: "acme/widgets",
      body: "Verify the rollback steps.",
      truncated: false,
      images: [
        { id: "zebra.png", name: "zebra.png", previewUrl: "https://example.test/screenshot" },
        {
          id: "architecture.svg",
          name: "architecture.svg",
          previewUrl: "https://example.test/diagram",
        },
      ],
      sentAt: null,
    });
  });

  it("keeps image entries when their URLs are missing or null", () => {
    expect(composerNotePreview(ref, detail, new Map([["zebra.png", null]])).images).toEqual([
      { id: "zebra.png", name: "zebra.png", previewUrl: null },
      { id: "architecture.svg", name: "architecture.svg", previewUrl: null },
    ]);
  });

  it("keeps an open note's state when the repository, body, and images are empty", () => {
    expect(
      composerNotePreview(
        ref,
        {
          ...detail,
          state: { category: "open", name: "Open" },
          repository: undefined,
          body: "",
          attachments: [],
        },
        new Map(),
      ),
    ).toEqual({
      key: "release-checklist",
      title: "Tighten the release checklist",
      state: { category: "open", name: "Open" },
      repository: null,
      body: "",
      truncated: false,
      images: [],
      sentAt: null,
    });
  });

  it.each([undefined, null])("falls back to the chip when detail is %s", (missing) => {
    expect(composerNotePreview(ref, missing, new Map([["zebra.png", "/unrelated"]]))).toEqual({
      key: "release-checklist",
      title: "Review the checklist",
      state: null,
      repository: null,
      body: "",
      truncated: false,
      images: [],
      sentAt: null,
    });
  });
});
