import {
  EnvironmentId,
  ProjectId,
  UnknownContextRecord,
  type IssueSnapshotAttachment,
  type IssueSnapshotResult,
} from "@t3tools/contracts";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { formatInlineContextReference } from "./composerContextReferences";
import {
  type NoteChipRef,
  noteChecklistDraft,
  noteChipFromRecord,
  noteContextReference,
  noteSnapshotRecords,
  noteStashRecord,
} from "./noteContext";

const isUnknownContextRecord = Schema.is(UnknownContextRecord);

const note = (key: string, title: string, projectId = "project-1"): NoteChipRef => ({
  environmentId: EnvironmentId.make("local"),
  projectId: ProjectId.make(projectId),
  tracker: "notes",
  host: "notes",
  scope: "notes",
  key,
  title,
});

const ref = note("2026-12-01-abc12345", "Chip title");

const snapshot = (overrides: Partial<IssueSnapshotResult> = {}): IssueSnapshotResult => ({
  title: "Fresh title",
  state: { category: "open", name: "In progress" },
  repository: "owner/repo",
  body: "Investigate the flaky login test.",
  attachments: [],
  ...overrides,
});

const attachment = (
  overrides: Partial<IssueSnapshotAttachment> & Pick<IssueSnapshotAttachment, "attachmentId">,
): IssueSnapshotAttachment => ({
  name: "file",
  mimeType: "application/octet-stream",
  sizeBytes: 10,
  kind: "file",
  ...overrides,
});

const payloadOf = (record: { readonly payload: unknown }) =>
  record.payload as Record<string, unknown>;

describe("noteSnapshotRecords", () => {
  it("carries the snapshot's identity, title, state, repository and text in the payload", () => {
    const { note: record, files } = noteSnapshotRecords(ref, snapshot());

    expect(record).toMatchObject({ version: 1, kind: "note", label: "Fresh title" });
    expect(payloadOf(record)).toEqual({
      tracker: "notes",
      host: "notes",
      scope: "notes",
      key: "2026-12-01-abc12345",
      title: "Fresh title",
      state: "In progress",
      repository: "owner/repo",
      text: "Investigate the flaky login test.",
      truncated: false,
      instruction: expect.stringContaining(
        'read_issue({"key":"2026-12-01-abc12345","projectId":"project-1"})',
      ),
    });
    expect(payloadOf(record).instruction).not.toContain("\n");
    expect(files).toEqual([]);
    expect(isUnknownContextRecord(record)).toBe(true);
  });

  it("answers the chip's inline reference, so the provider sees it beside the token", () => {
    const { note: record } = noteSnapshotRecords(ref, snapshot());
    const [token] = collectComposerContextReferences(
      formatInlineContextReference(noteContextReference(ref)),
    );
    expect(token).toMatchObject({ kind: "note", contextId: record.contextId });
  });

  it("sends a body of exactly 48 000 characters whole", () => {
    const body = "a".repeat(48_000);
    const payload = payloadOf(noteSnapshotRecords(ref, snapshot({ body })).note);
    expect(payload.text).toBe(body);
    expect(payload.truncated).toBe(false);
  });

  it("cuts a longer body to its first 48 000 characters and marks it truncated", () => {
    const { note: record } = noteSnapshotRecords(
      ref,
      snapshot({ body: `${"a".repeat(48_000)}TAIL` }),
    );
    expect(payloadOf(record).text).toBe("a".repeat(48_000));
    expect(payloadOf(record).truncated).toBe(true);
    expect(isUnknownContextRecord(record)).toBe(true);
  });

  it("cuts one character past the limit", () => {
    const payload = payloadOf(
      noteSnapshotRecords(ref, snapshot({ body: "b".repeat(48_001) })).note,
    );
    expect(payload.text).toBe("b".repeat(48_000));
    expect(payload.truncated).toBe(true);
  });

  it("cuts a body whose escaping would overflow the record further, rather than lose the record", () => {
    const { note: record } = noteSnapshotRecords(ref, snapshot({ body: "\n".repeat(40_000) }));
    const text = payloadOf(record).text as string;
    expect(JSON.stringify(record.payload).length).toBeLessThanOrEqual(64_000);
    expect(text.length).toBeLessThan(40_000);
    expect(text).toBe("\n".repeat(text.length));
    expect(payloadOf(record).truncated).toBe(true);
    expect(isUnknownContextRecord(record)).toBe(true);
  });

  it("still sends the title and state of an empty note without files", () => {
    const { note: record, files } = noteSnapshotRecords(
      ref,
      snapshot({ body: "", repository: null, state: { category: "closed", name: "Done" } }),
    );
    expect(payloadOf(record)).toMatchObject({
      title: "Fresh title",
      state: "Done",
      repository: null,
      text: "",
      truncated: false,
    });
    expect(files).toEqual([]);
    expect(isUnknownContextRecord(record)).toBe(true);
  });

  it("makes images of image files and file records of everything else, in order", () => {
    const { files } = noteSnapshotRecords(
      ref,
      snapshot({
        attachments: [
          attachment({
            attachmentId: "pending-1",
            name: "shot.png",
            mimeType: "image/png",
            sizeBytes: 2048,
          }),
          attachment({
            attachmentId: "pending-2",
            name: "spec.pdf",
            mimeType: "application/pdf",
            sizeBytes: 4096,
          }),
        ],
      }),
    );
    expect(files).toMatchObject([
      {
        kind: "image",
        attachmentId: "pending-1",
        name: "shot.png",
        mimeType: "image/png",
        sizeBytes: 2048,
      },
      {
        kind: "file",
        attachmentId: "pending-2",
        name: "spec.pdf",
        mimeType: "application/pdf",
        sizeBytes: 4096,
      },
    ]);
    expect(new Set(files.map((file) => file.contextId)).size).toBe(2);
  });
});

describe("noteContextReference", () => {
  it("names one chip per note, whichever project picked it", () => {
    const fromOtherProject = note("2026-12-01-abc12345", "Chip title", "project-2");
    expect(noteContextReference(fromOtherProject).contextId).toBe(
      noteContextReference(ref).contextId,
    );
    expect(noteContextReference(note("2026-12-01-zzz99999", "Chip title")).contextId).not.toBe(
      noteContextReference(ref).contextId,
    );
  });
});

describe("noteChecklistDraft", () => {
  it("writes one unchecked item per note, in the order given, each with its chip", () => {
    const beta = note("2026-12-02-bbbbbbbb", "Beta");
    const alpha = note("2026-12-01-aaaaaaaa", "Alpha");
    const draft = noteChecklistDraft([beta, alpha]);

    const lines = draft.text.split("\n");
    expect(lines).toHaveLength(2);
    expect(lines.map((line) => line.startsWith("- [ ] ["))).toEqual([true, true]);
    expect(
      lines.map((line) =>
        collectComposerContextReferences(line).map(({ kind, label }) => ({ kind, label })),
      ),
    ).toEqual([[{ kind: "note", label: "Beta" }], [{ kind: "note", label: "Alpha" }]]);
    expect(lines.map((line) => line.endsWith(")"))).toEqual([true, true]);
    expect(draft.notes).toEqual([beta, alpha]);
  });
});

describe("note stash records", () => {
  it("round-trip a chip, and a sent note's record yields none", () => {
    expect(noteChipFromRecord(noteStashRecord(ref))).toEqual(ref);
    expect(noteChipFromRecord(noteSnapshotRecords(ref, snapshot()).note)).toBeNull();
  });
});
