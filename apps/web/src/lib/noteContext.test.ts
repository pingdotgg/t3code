import {
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  UnknownContextRecord,
  type IssueSnapshotAttachment,
  type IssueSnapshotResult,
  type ThreadIssueLink,
} from "@t3tools/contracts";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { formatInlineContextReference } from "./composerContextReferences";
import {
  decodeSentNote,
  isNoteIssueLink,
  isUntitledNote,
  type NoteChipRef,
  noteChecklistDraft,
  noteChipFromRecord,
  noteContextLabel,
  noteContextReference,
  noteIssueState,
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
      fileContextIds: [],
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

  it("labels a sent record with the key when the snapshot title is bracket-only", () => {
    const { note: record } = noteSnapshotRecords(ref, snapshot({ title: "[ ]" }));

    expect(record.label).toBe("2026-12-01-abc12345");
    expect(payloadOf(record).title).toBe("[ ]");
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
  it("formats a bracket-only title as an inline reference with the note key", () => {
    const bracketTitle = note("release-checklist", "[ ]");
    const [token] = collectComposerContextReferences(
      formatInlineContextReference(noteContextReference(bracketTitle)),
    );

    expect(token?.label).toBe("release-checklist");
  });

  it("uses the sanitized title as the reference and sent labels when text survives", () => {
    const titledNote = note("release-checklist", "[Release] checklist");
    const sent = noteSnapshotRecords(titledNote, snapshot({ title: "[Final] checklist" }));

    expect(noteContextReference(titledNote).label).toBe("Release checklist");
    expect(sent.note.label).toBe("Final checklist");
  });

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

describe("isUntitledNote", () => {
  it.each([
    { title: "", key: "2026-12-01-ab12cd34", expected: true },
    { title: "   ", key: "release-checklist", expected: true },
    { title: "2026-12-01-ab12cd34", key: "2026-12-01-ab12cd34", expected: true },
    { title: " 2026-12-01-ab12cd34 ", key: "2026-12-01-ab12cd34", expected: true },
    { title: "2026-12-01-planning", key: "2026-12-01-ab12cd34", expected: false },
    { title: "2026-12-01-ab12cd34", key: "2026-12-01-planning", expected: false },
    { title: "2026-12-01-weekly-planning", key: "2026-12-01-weekly-planning", expected: false },
    { title: "release-checklist", key: "release-checklist", expected: false },
    { title: "Plan the onboarding rework", key: "2026-12-01-ab12cd34", expected: false },
    { title: "2026-12-01 standup", key: "2026-12-01-ab12cd34", expected: false },
  ])("returns $expected for title $title with key $key", ({ title, key, expected }) => {
    expect(isUntitledNote(title, key)).toBe(expected);
  });
});

describe("noteContextLabel", () => {
  it.each([
    { title: "", key: "release-checklist", expected: "release-checklist" },
    { title: "\t\\[ ]\r\n", key: "[ release ]\\checklist", expected: "release checklist" },
    { title: "[x]", key: "release-checklist", expected: "x" },
    { title: "  [note]  ", key: "release-checklist", expected: "note" },
    { title: "[ ]", key: "", expected: "note" },
    { title: "x".repeat(200), key: "release-checklist", expected: "x".repeat(200) },
    { title: "x".repeat(201), key: "release-checklist", expected: "x".repeat(200) },
    { title: `${"x".repeat(199)}😀`, key: "release-checklist", expected: "x".repeat(199) },
  ])("labels $title with $expected", ({ title, key, expected }) => {
    expect(noteContextLabel(title, key)).toBe(expected);
  });
});

describe("decodeSentNote", () => {
  const sentRef = {
    ...note("release-checklist", "Old draft title"),
    host: "notes.example.test",
    scope: "acme/widgets",
  };
  const sentSnapshot: IssueSnapshotResult = {
    title: "[Tighten] the release checklist",
    state: { category: "open", name: "In progress" },
    repository: "acme/widgets",
    body: "    Review the build\n\nThen verify the checksums.\n",
    attachments: [],
  };
  const sentRecord = noteSnapshotRecords(sentRef, sentSnapshot).note;
  const sentPayload = payloadOf(sentRecord);

  it("returns the note identity alongside the raw snapshot title and body", () => {
    expect(decodeSentNote(sentRecord)).toStrictEqual({
      host: "notes.example.test",
      scope: "acme/widgets",
      key: "release-checklist",
      title: "[Tighten] the release checklist",
      state: "In progress",
      repository: "acme/widgets",
      text: "    Review the build\n\nThen verify the checksums.\n",
      truncated: false,
      fileContextIds: [],
    });
  });

  it("reads back the context ids of the note's file records, images and other files", () => {
    const { note: record, files } = noteSnapshotRecords(sentRef, {
      ...sentSnapshot,
      attachments: [
        { attachmentId: "a", name: "a.png", kind: "image", mimeType: "image/png", sizeBytes: 1 },
        {
          attachmentId: "b",
          name: "b.pdf",
          kind: "file",
          mimeType: "application/pdf",
          sizeBytes: 2,
        },
      ],
    });

    expect(files).toHaveLength(2);
    expect(decodeSentNote(record)?.fileContextIds).toEqual(files.map((file) => file.contextId));
  });

  it("keeps the file context ids when the body is cut to fit the payload limit", () => {
    const attachments = Array.from({ length: 20 }, (_, index) => ({
      attachmentId: `attachment-${index}`,
      name: `image-${index}.png`,
      kind: "image" as const,
      mimeType: "image/png",
      sizeBytes: 1,
    }));
    const { note: record, files } = noteSnapshotRecords(sentRef, {
      ...sentSnapshot,
      body: "\n".repeat(48_000),
      attachments,
    });

    expect(JSON.stringify(record.payload).length).toBeLessThanOrEqual(64_000);
    expect(decodeSentNote(record)?.fileContextIds).toEqual(files.map((file) => file.contextId));
  });

  it.each([
    { name: "absent", fileContextIds: undefined },
    { name: "null", fileContextIds: null },
    { name: "a string", fileContextIds: "image_x" },
    { name: "an object", fileContextIds: { 0: "image_x" } },
    { name: "a list with a non-string", fileContextIds: ["image_x", 1] },
  ])("reads $name file context ids as no files, never as a throw", ({ fileContextIds }) => {
    const payload = { ...sentPayload, fileContextIds };
    expect(decodeSentNote({ ...sentRecord, payload })).toMatchObject({
      title: "[Tighten] the release checklist",
      fileContextIds: [],
    });
  });

  it("decodes a snapshot without a tracker or an instruction", () => {
    const payload = {
      host: "notes.example.test",
      scope: "acme/widgets",
      key: "release-timing",
      title: "Record release timing",
      state: "Done",
      repository: null,
      text: "Record start and end times.",
      truncated: false,
    };
    expect(decodeSentNote({ ...sentRecord, payload })).toStrictEqual({
      ...payload,
      fileContextIds: [],
    });
  });

  it("preserves a null repository and an empty body", () => {
    const { note: record } = noteSnapshotRecords(sentRef, {
      ...sentSnapshot,
      repository: null,
      body: "",
    });
    expect(decodeSentNote(record)).toMatchObject({ repository: null, text: "", truncated: false });
  });

  it.each([
    { length: 48_000, truncated: false },
    { length: 48_001, truncated: true },
  ])(
    "decodes a $length-character snapshot with truncated set to $truncated",
    ({ length, truncated }) => {
      const { note: record } = noteSnapshotRecords(sentRef, {
        ...sentSnapshot,
        body: "x".repeat(length),
      });
      expect(decodeSentNote(record)).toMatchObject({ text: "x".repeat(48_000), truncated });
    },
  );

  it("returns no note for a missing record", () => {
    expect(decodeSentNote(undefined)).toBeUndefined();
  });

  it("rejects a non-note kind even if the payload has every note field", () => {
    expect(decodeSentNote({ ...sentRecord, kind: "future-note" })).toBeUndefined();
  });

  it("returns no note for a note record with no payload", () => {
    const { payload: _payload, ...withoutPayload } = sentRecord;
    expect(decodeSentNote(withoutPayload as UnknownContextRecord)).toBeUndefined();
  });

  it.each([
    { name: "null", payload: null },
    { name: "a number", payload: 0 },
    { name: "an array", payload: [] },
    { name: "an empty object", payload: {} },
    { name: "a JSON string", payload: JSON.stringify(sentPayload) },
  ])("rejects $name as the payload", ({ payload }) => {
    expect(decodeSentNote({ ...sentRecord, payload })).toBeUndefined();
  });

  it.each([
    { field: "host", value: undefined },
    { field: "scope", value: undefined },
    { field: "host", value: 0 },
    { field: "scope", value: null },
  ])("keeps the snapshot when $field is $value", ({ field, value }) => {
    const { [field]: _value, ...rest } = sentPayload;
    const payload = value === undefined ? rest : { ...rest, [field]: value };
    expect(decodeSentNote({ ...sentRecord, payload })).toMatchObject({
      [field]: "",
      title: "[Tighten] the release checklist",
      text: "    Review the build\n\nThen verify the checksums.\n",
    });
  });

  it.each(["key", "title", "state", "repository", "text", "truncated"])(
    "requires the %s field",
    (field) => {
      const { [field]: _value, ...payload } = sentPayload;
      expect(decodeSentNote({ ...sentRecord, payload })).toBeUndefined();
    },
  );

  it.each([
    { field: "key", value: 0 },
    { field: "title", value: null },
    { field: "state", value: { name: "Done" } },
    { field: "repository", value: false },
    { field: "text", value: ["body"] },
    { field: "truncated", value: "false" },
  ])("rejects the wrong type for $field", ({ field, value }) => {
    const payload = { ...sentPayload, [field]: value };
    expect(decodeSentNote({ ...sentRecord, payload })).toBeUndefined();
  });

  it("returns no note when reading an invalid payload fails", () => {
    const payload = {
      ...sentPayload,
      get title() {
        throw new Error("Unreadable title");
      },
    };
    expect(decodeSentNote({ ...sentRecord, payload })).toBeUndefined();
  });
});

describe("noteIssueState", () => {
  it("closes Done as completed", () => {
    expect(noteIssueState("Done")).toStrictEqual({
      category: "closed",
      name: "Done",
      closeReason: "completed",
    });
  });

  it.each(["Open", "In progress", "In review", "done", "Done ", " Done", "Done later", ""])(
    "keeps %j as the name of an open state",
    (name) => {
      expect(noteIssueState(name)).toStrictEqual({ category: "open", name });
    },
  );
});

describe("isNoteIssueLink", () => {
  const link: ThreadIssueLink = {
    tracker: IssueTrackerKind.make("notes"),
    host: "notes",
    scope: "notes",
    key: "release-checklist",
    projectId: ProjectId.make("widgets"),
    url: "file:///example/notes/release-checklist.md",
    source: "manual",
    linkedAt: "2026-12-01T12:00:00.000Z",
    displayKey: "release-checklist",
    title: "Tighten the release checklist",
  };

  it("identifies a note by its tracker even when its host differs", () => {
    expect(isNoteIssueLink({ ...link, host: "local" })).toBe(true);
  });

  it("rejects a GitHub link even when its host and scope match the notes tracker", () => {
    expect(isNoteIssueLink({ ...link, tracker: IssueTrackerKind.make("github") })).toBe(false);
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
