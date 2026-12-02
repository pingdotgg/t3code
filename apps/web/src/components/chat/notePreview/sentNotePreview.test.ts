import {
  EnvironmentId,
  ProjectId,
  type ComposerContextRecord,
  type IssueSnapshotAttachment,
  type IssueSnapshotResult,
} from "@t3tools/contracts";
import {
  remapComposerContextAttachments,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { expect, it } from "vite-plus/test";

import { buildMessageContext } from "~/lib/composerContextRecords";
import { noteSnapshotRecords, type NoteChipRef } from "~/lib/noteContext";
import type { ChatImageAttachment } from "~/types";
import { sentNotePreview } from "./sentNotePreview";

const sentAt = "2026-06-18T13:07:00.000Z";
const ref: NoteChipRef = {
  environmentId: EnvironmentId.make("local"),
  projectId: ProjectId.make("widgets"),
  tracker: "notes",
  host: "notes",
  scope: "notes",
  key: "release-checklist-for-the-next-widget-version",
  title: "Release checklist draft",
};
const snapshot: IssueSnapshotResult = {
  title: "Confirm the release checklist",
  state: { category: "closed", name: "Done", closeReason: "completed" },
  repository: "acme/widgets",
  body: "Confirm the packaging checks before tagging.",
  attachments: [],
};
const diagram: IssueSnapshotAttachment = {
  attachmentId: "diagram",
  name: "release-diagram.png",
  kind: "image",
  mimeType: "image/png",
  sizeBytes: 25,
};
const logs: IssueSnapshotAttachment = {
  ...diagram,
  attachmentId: "logs",
  name: "logs.png",
};
const diagramAttachment: ChatImageAttachment = {
  type: "image",
  id: "diagram",
  name: "display-name.png",
  mimeType: "image/png",
  sizeBytes: 25,
};
const diagramImage = { ...diagramAttachment, previewUrl: "/assets/diagram" };

function preview(
  note: Pick<ComposerContextRecord, "contextId">,
  records: ReadonlyArray<ComposerContextRecord>,
  images: ReadonlyArray<ChatImageAttachment> = [],
) {
  return sentNotePreview({
    contextId: note.contextId,
    recordsById: new Map(records.map((record) => [record.contextId, record])),
    images,
    sentAt,
  });
}

it("uses the snapshot title, mapped state, repository, body and message send time even without images", () => {
  const { note } = noteSnapshotRecords(ref, snapshot);

  expect(preview(note, [note], [diagramImage])).toEqual({
    key: "release-checklist-for-the-next-widget-version",
    title: "Confirm the release checklist",
    state: { category: "closed", name: "Done", closeReason: "completed" },
    repository: "acme/widgets",
    body: "Confirm the packaging checks before tagging.",
    truncated: false,
    images: [],
    sentAt: "2026-06-18T13:07:00.000Z",
  });
});

it.each([
  { length: 0, expectedLength: 0, truncated: false },
  { length: 48_000, expectedLength: 48_000, truncated: false },
  { length: 48_001, expectedLength: 48_000, truncated: true },
])("preserves the saved body and truncation flag at $length characters", (test) => {
  const { note } = noteSnapshotRecords(ref, {
    ...snapshot,
    body: "x".repeat(test.length),
    state: { category: "open", name: "In progress" },
    repository: null,
  });

  expect(preview(note, [note])).toEqual({
    key: "release-checklist-for-the-next-widget-version",
    title: "Confirm the release checklist",
    state: { category: "open", name: "In progress" },
    repository: null,
    body: "x".repeat(test.expectedLength),
    truncated: test.truncated,
    images: [],
    sentAt: "2026-06-18T13:07:00.000Z",
  });
});

it("matches image URLs by attachment ID and keeps the snapshot's image names", () => {
  const { note, files } = noteSnapshotRecords(ref, { ...snapshot, attachments: [diagram, logs] });

  expect(
    preview(
      note,
      [...files, note],
      [{ ...diagramImage, id: "logs", previewUrl: "/assets/logs" }, diagramImage],
    )?.images,
  ).toEqual([
    { id: "diagram", name: "release-diagram.png", previewUrl: "/assets/diagram" },
    { id: "logs", name: "logs.png", previewUrl: "/assets/logs" },
  ]);
});

it.each([
  { scenario: "no matching attachment", images: [{ ...diagramImage, id: "unrelated" }] },
  { scenario: "a matching attachment without a URL", images: [diagramAttachment] },
  { scenario: "no message attachments", images: [] },
])("keeps a placeholder image with $scenario", ({ images }) => {
  const { note, files } = noteSnapshotRecords(ref, { ...snapshot, attachments: [diagram] });

  expect(preview(note, [note, ...files], images)?.images).toEqual([
    { id: "diagram", name: "release-diagram.png", previewUrl: null },
  ]);
});

it("excludes another note's image even when the notes share a slug prefix", () => {
  const { note, files } = noteSnapshotRecords(ref, { ...snapshot, attachments: [diagram] });
  const other = noteSnapshotRecords(
    { ...ref, key: `${ref.key}-follow-up` },
    { ...snapshot, attachments: [logs] },
  );

  expect(
    preview(
      note,
      [other.note, ...other.files, note, ...files],
      [{ ...diagramImage, id: "logs", previewUrl: "/assets/logs" }, diagramImage],
    )?.images,
  ).toEqual([{ id: "diagram", name: "release-diagram.png", previewUrl: "/assets/diagram" }]);
});

const remapped = (record: ComposerContextRecord, attachmentId: string): ComposerContextRecord =>
  ({ ...record, attachmentId }) as ComposerContextRecord;

it("keeps an image on its own note after the send gives the record a new attachment ID", () => {
  const { note, files } = noteSnapshotRecords(ref, { ...snapshot, attachments: [diagram] });
  const sentFiles = files.map((record) => remapped(record, "sent-diagram"));

  expect(sentFiles[0]?.contextId).toBe(files[0]?.contextId);
  expect(
    preview(
      note,
      [note, ...sentFiles],
      [{ ...diagramImage, id: "sent-diagram", previewUrl: "/assets/sent-diagram" }],
    )?.images,
  ).toEqual([
    { id: "sent-diagram", name: "release-diagram.png", previewUrl: "/assets/sent-diagram" },
  ]);
});

it("gives each note only its own images after the send gives the records new attachment IDs", () => {
  const first = noteSnapshotRecords(
    { ...ref, key: "alpha-checklist" },
    { ...snapshot, attachments: [diagram] },
  );
  const second = noteSnapshotRecords(
    { ...ref, key: "beta-checklist" },
    { ...snapshot, attachments: [logs] },
  );
  const records = [
    first.note,
    ...first.files.map((record) => remapped(record, "sent-1")),
    second.note,
    ...second.files.map((record) => remapped(record, "sent-2")),
  ];
  const images = [
    { ...diagramImage, id: "sent-1", previewUrl: "/assets/first" },
    { ...diagramImage, id: "sent-2", previewUrl: "/assets/second" },
  ];

  expect(preview(first.note, records, images)?.images).toEqual([
    { id: "sent-1", name: "release-diagram.png", previewUrl: "/assets/first" },
  ]);
  expect(preview(second.note, records, images)?.images).toEqual([
    { id: "sent-2", name: "logs.png", previewUrl: "/assets/second" },
  ]);
});

it("gives each note on one server only its own image, with real long ids and the records as a send builds them", () => {
  const realRef: NoteChipRef = {
    ...ref,
    environmentId: EnvironmentId.make("0b6f1f0e-4a52-4c1e-9d0f-2f3a6a1c7e55"),
  };
  const first = noteSnapshotRecords(
    { ...realRef, key: "release-checklist-for-the-next-widget-version" },
    { ...snapshot, attachments: [diagram] },
  );
  const second = noteSnapshotRecords(
    { ...realRef, key: "rollback-plan-for-the-previous-widget-version" },
    { ...snapshot, attachments: [logs] },
  );
  const sent = remapComposerContextAttachments(
    buildMessageContext({
      terminalContexts: [],
      reviewComments: [],
      previewAnnotations: [],
      notes: [first, second],
    }),
    [{ id: "diagram" }, { id: "logs" }],
    [{ id: "sent-1" }, { id: "sent-2" }],
  );
  const images = [
    { ...diagramImage, id: "sent-1", previewUrl: "/assets/first" },
    { ...diagramImage, id: "sent-2", previewUrl: "/assets/second" },
  ];

  expect(preview(first.note, sent?.records ?? [], images)?.images).toEqual([
    { id: "sent-1", name: "release-diagram.png", previewUrl: "/assets/first" },
  ]);
  expect(preview(second.note, sent?.records ?? [], images)?.images).toEqual([
    { id: "sent-2", name: "logs.png", previewUrl: "/assets/second" },
  ]);
});

it("excludes the note's file records and ordinary image records", () => {
  const { note, files } = noteSnapshotRecords(ref, {
    ...snapshot,
    attachments: [
      { ...diagram, kind: "file", name: "release-plan.pdf", mimeType: "application/pdf" },
      logs,
    ],
  });
  const ordinaryImage = {
    version: 1,
    kind: "image",
    contextId: toKindScopedComposerContextId("image", diagramImage.id),
    label: diagramImage.name,
    attachmentId: diagramImage.id,
    name: diagramImage.name,
    mimeType: diagramImage.mimeType,
    sizeBytes: diagramImage.sizeBytes,
  } satisfies ComposerContextRecord;

  expect(preview(note, [note, ...files, ordinaryImage], [diagramImage])?.images).toEqual([
    { id: "logs", name: "logs.png", previewUrl: null },
  ]);
});

it.each([null, "unreadable", { title: "Partial note" }])(
  "returns no preview for an unreadable payload (%j) even if its images are present",
  (payload) => {
    const { note, files } = noteSnapshotRecords(ref, { ...snapshot, attachments: [diagram] });

    expect(preview(note, [{ ...note, payload }, ...files], [diagramImage])).toBeUndefined();
  },
);

it("returns no preview when only the note's attachment records are present", () => {
  const { note, files } = noteSnapshotRecords(ref, { ...snapshot, attachments: [diagram] });

  expect(preview(note, files, [diagramImage])).toBeUndefined();
});
