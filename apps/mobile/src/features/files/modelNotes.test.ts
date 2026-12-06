import type { ModelNote } from "@t3tools/client-runtime/model-preview/annotations";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("expo-file-system", () => ({
  Directory: class {
    create() {}
    list() {
      return [];
    }
  },
  File: class {
    exists = false;
    create() {}
    write() {}
    async text() {
      return JSON.stringify({ schemaVersion: 1, drafts: {} });
    }
  },
  FileMode: {},
  Paths: { document: { uri: "file:///documents" } },
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../lib/uuid", () => {
  let next = 0;
  return { uuidv4: () => `id-${++next}`, randomHex: () => "0000" };
});
vi.mock("../../state/assets", () => ({ assetEnvironment: {} }));
vi.mock("../../state/attachments", () => ({ attachmentEnvironment: {} }));
vi.mock("../../state/session", () => ({ environmentSession: {} }));
vi.mock("../../lib/attachmentUpload", () => ({
  releasePendingAttachmentUploads: async () => undefined,
}));
vi.mock("../sharing/incoming-share-storage", () => ({
  loadIncomingShareDrafts: async () => [],
}));

import {
  decodePersistedComposerState,
  getComposerDraftSnapshot,
  setComposerDraftText,
} from "../../state/use-composer-drafts";
import {
  addModelPin,
  draftModelAnnotations,
  draftModelNotes,
  editModelNote,
  modelNotesFile,
  newModelNotesEntry,
  removeModelAnnotation,
  modelCaptureNames,
  staleModelNotes,
  updateModelNotes,
  writeModelCapture,
  type ModelNotesEntry,
} from "./modelNotes";

const view = { position: [1, 2, 3], target: [0, 0, 0] } as const;
const capture = (pixel: string) => ({
  image: { dataUrl: `data:image/png;base64,${pixel}`, width: 1, height: 1 },
  view,
});
const note = (id: string, number: number, text: string): ModelNote => ({
  id,
  number,
  text,
  point: [1, 2, 3],
  normal: [0, 1, 0],
  stale: false,
});

let nextDraft = 0;
/** A draft key and the notes of one model whose first capture is about to land. */
function setup() {
  const draftKey = `env:thread-${++nextDraft}`;
  const file = modelNotesFile({ path: "parts/bracket.glb", attachmentKey: "" });
  const entry: ModelNotesEntry = {
    ...newModelNotesEntry({
      file,
      name: "bracket.glb",
      path: "parts/bracket.glb",
      revision: "r1",
      view,
    }),
    notes: [note("a", 1, "Lift the clamp 3 mm")],
    nextNumber: 2,
  };
  return { draftKey, file, entry };
}

const annotations = (draftKey: string) => draftModelAnnotations(getComposerDraftSnapshot(draftKey));
const saved = (draftKey: string, file: string) =>
  draftModelNotes(getComposerDraftSnapshot(draftKey), file);

describe("model notes in a composer draft", () => {
  it("writes numbered lines, the capture and the camera link into the draft together", () => {
    const { draftKey, file, entry } = setup();
    expect(writeModelCapture(draftKey, entry.annotationId, entry, capture("AAAA"))).toBe(true);
    const draft = getComposerDraftSnapshot(draftKey);
    const [annotation] = annotations(draftKey);
    expect(annotation?.record.comment).toBe("1. Lift the clamp 3 mm (at model point 1, 2, 3)");
    expect(annotation?.record.pageUrl).toBe("parts/bracket.glb#view=1,2,3,0,0,0");
    expect(annotation?.screenshot?.dataUrl).toBe("data:image/png;base64,AAAA");
    expect(collectComposerContextReferences(draft.text).map((ref) => ref.contextId)).toEqual([
      annotation?.record.contextId,
    ]);
    expect(saved(draftKey, file)?.notes).toEqual(entry.notes);
  });

  it("edits a line without touching the capture, and a new capture replaces the old one", () => {
    const { draftKey, entry } = setup();
    writeModelCapture(draftKey, entry.annotationId, entry, capture("AAAA"));
    const first = annotations(draftKey)[0]?.screenshot;
    editModelNote(draftKey, entry.annotationId, "a", "Lift the clamp 4 mm");
    expect(annotations(draftKey)[0]?.record.comment).toContain("Lift the clamp 4 mm");
    expect(annotations(draftKey)[0]?.screenshot).toBe(first);

    writeModelCapture(draftKey, entry.annotationId, null, capture("BBBB"));
    const draft = getComposerDraftSnapshot(draftKey);
    expect(draft.attachments).toHaveLength(1);
    expect(annotations(draftKey)[0]?.screenshot?.dataUrl).toBe("data:image/png;base64,BBBB");
  });

  it("keeps an edit made while a capture was running", () => {
    const { draftKey, file, entry } = setup();
    writeModelCapture(draftKey, entry.annotationId, entry, capture("AAAA"));
    // A pin is placed and its capture starts; the user edits and empties a line meanwhile.
    updateModelNotes(draftKey, entry.annotationId, (current) =>
      addModelPin(current, note("b", 0, "")),
    );
    editModelNote(draftKey, entry.annotationId, "a", "Lift the clamp 5 mm");
    editModelNote(draftKey, entry.annotationId, "b", null);
    writeModelCapture(draftKey, entry.annotationId, null, capture("BBBB"));
    expect(saved(draftKey, file)?.notes.map(({ id, text }) => [id, text])).toEqual([
      ["a", "Lift the clamp 5 mm"],
    ]);
    expect(saved(draftKey, file)?.nextNumber).toBe(3);
    expect(annotations(draftKey)[0]?.record.comment).toContain("Lift the clamp 5 mm");
  });

  it("numbers a pin from the latest notes, never reusing one", () => {
    const { draftKey, file, entry } = setup();
    writeModelCapture(draftKey, entry.annotationId, entry, capture("AAAA"));
    updateModelNotes(draftKey, entry.annotationId, (current) =>
      addModelPin(current, note("b", 0, "")),
    );
    updateModelNotes(draftKey, entry.annotationId, (current) =>
      addModelPin(current, note("c", 0, "")),
    );
    expect(saved(draftKey, file)?.notes.map(({ number }) => number)).toEqual([1, 2, 3]);
  });

  it("drops a capture that lands after its notes were removed or sent", () => {
    const { draftKey, file, entry } = setup();
    writeModelCapture(draftKey, entry.annotationId, entry, capture("AAAA"));
    removeModelAnnotation(draftKey, entry.annotationId);
    expect(writeModelCapture(draftKey, entry.annotationId, null, capture("BBBB"))).toBe(false);
    expect(annotations(draftKey)).toEqual([]);
    expect(saved(draftKey, file)).toBeNull();
    expect(getComposerDraftSnapshot(draftKey).attachments).toEqual([]);
  });

  it("keeps a changed file's notes and their text, marked stale", () => {
    const { draftKey, entry } = setup();
    writeModelCapture(draftKey, entry.annotationId, entry, capture("AAAA"));
    updateModelNotes(draftKey, entry.annotationId, (current) => staleModelNotes(current, "r2"));
    expect(annotations(draftKey)[0]?.record.comment).toBe(
      "1. Lift the clamp 3 mm (stale: placed on an earlier version of the model; the point may have moved)",
    );
  });

  it("removes the notes, their capture and their reference together", () => {
    const { draftKey, file, entry } = setup();
    writeModelCapture(draftKey, entry.annotationId, entry, capture("AAAA"));
    removeModelAnnotation(draftKey, entry.annotationId);
    const draft = getComposerDraftSnapshot(draftKey);
    expect(annotations(draftKey)).toEqual([]);
    expect(draft.attachments).toEqual([]);
    expect(draft.text.trim()).toBe("");
    expect(saved(draftKey, file)).toBeNull();
  });

  it("keeps the pins with the draft across a restart, so they can still go stale", () => {
    const { draftKey, file, entry } = setup();
    writeModelCapture(draftKey, entry.annotationId, entry, capture("AAAA"));
    setComposerDraftText(draftKey, `${getComposerDraftSnapshot(draftKey).text}check this`);
    const restored = decodePersistedComposerState(
      JSON.parse(
        JSON.stringify({
          schemaVersion: 1,
          drafts: { [draftKey]: getComposerDraftSnapshot(draftKey) },
        }),
      ),
    ).drafts[draftKey];
    expect(restored && draftModelNotes(restored, file)).toEqual(saved(draftKey, file));
    expect(
      restored && staleModelNotes(draftModelNotes(restored, file)!, "r2").notes[0]?.stale,
    ).toBe(true);
  });
});

describe("modelCaptureNames", () => {
  it("names the capture a sent model annotation carries, and nothing else", () => {
    const { draftKey, entry } = setup();
    writeModelCapture(draftKey, entry.annotationId, entry, capture("AAAA"));
    const draft = getComposerDraftSnapshot(draftKey);
    expect([...modelCaptureNames(draft.context)]).toEqual(
      draft.attachments.map((attachment) => attachment.name),
    );
  });
});
