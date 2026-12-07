import {
  EnvironmentId,
  ProjectId,
  type ComposerContextClipboardFragment,
} from "@t3tools/contracts";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  encodeComposerContextFragment,
} from "@t3tools/shared/composerContextClipboard";
import { describe, expect, it } from "vite-plus/test";

import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import {
  collectInlineContextIds,
  formatInlineContextReference,
} from "../../lib/composerContextReferences";
import { asKnownContextRecord } from "../../lib/composerContextRecords";
import {
  type NoteChipRef,
  noteContextId,
  noteContextReference,
  noteSnapshotRecords,
} from "../../lib/noteContext";
import { importPastedComposerText, readPastedComposerClipboard } from "../composerInlineTokenPaste";
import { referencedNoteContexts } from "./composerSend.logic";

const deviceB = EnvironmentId.make("2fe0776b-d123-4f14-a981-be09af770df4");
const noteOnB: NoteChipRef = {
  environmentId: deviceB,
  projectId: ProjectId.make("project-1"),
  tracker: "notes",
  host: "notes",
  scope: "notes",
  key: "c5f9e09701dbb420",
  title: "RuCode 0.1.35: SSH-launched servers on a shared host",
};
const reference = formatInlineContextReference(noteContextReference(noteOnB));

// Stands in for useComposerContextImport.importContextFragment, which skips every record
// asKnownContextRecord refuses; notes are among them, so a paste never imports one.
const importAsComposerDoes = (fragment: ComposerContextClipboardFragment) =>
  new Map(
    fragment.records.flatMap((record) =>
      asKnownContextRecord(record) ? [[record.contextId, record.contextId] as const] : [],
    ),
  );

const sentMessageFragment = encodeComposerContextFragment({
  version: 1,
  source: { environmentId: deviceB },
  records: [
    noteSnapshotRecords(noteOnB, {
      title: noteOnB.title,
      state: { category: "open", name: "Open" },
      repository: null,
      body: "body",
      attachments: [],
    }).note,
  ],
})!;

describe("a pasted note chip", () => {
  it.each([
    { source: "a composer (copy carries no note record)", fragment: null },
    {
      source: "a sent message (copy carries the note's payload record)",
      fragment: sentMessageFragment,
    },
  ])("flattens a note reference that has no chip behind it: $source", ({ fragment }) => {
    const pasted = importPastedComposerText(
      readPastedComposerClipboard({
        getData: (type) =>
          type === "text/plain"
            ? `See ${reference}`
            : type === COMPOSER_CONTEXT_CLIPBOARD_MIME
              ? (fragment ?? "")
              : "",
      }),
      importAsComposerDoes,
    );

    const target = DraftId.make(`note-chip-loss-${fragment === null ? "composer" : "sent"}`);
    const store = useComposerDraftStore.getState();
    store.setPrompt(target, pasted);
    const draft = store.getComposerDraft(target)!;

    const dangling = collectInlineContextIds(draft.prompt).filter(
      (id) =>
        id === noteContextId(noteOnB) && !draft.noteContexts.some((n) => noteContextId(n) === id),
    );
    // The send path reads only referencedNoteContexts, so a dangling reference is sent with no record.
    expect(referencedNoteContexts(draft)).toEqual([]);
    expect(dangling).toEqual([]);
    store.clearComposerContent(target);
  });
});
