import { describe, expect, it } from "vite-plus/test";

import {
  createDraftHydrationTracker,
  mergeSavedDraftAttachmentGroup,
  mergeSavedDraftAttachments,
  reconcileHydratedDrafts,
} from "./savedDrafts.ts";

interface TestAttachment {
  readonly id: string;
  readonly name: string;
}

interface TestDraft {
  readonly text: string;
  readonly attachments: ReadonlyArray<TestAttachment>;
  readonly files?: {
    readonly environmentId: string;
    readonly attachments: ReadonlyArray<TestAttachment>;
  };
  readonly mode?: string;
}

const EMPTY_DRAFT: TestDraft = { text: "", attachments: [] };

describe("savedDrafts", () => {
  it("merges attachment groups with current values ahead of saved ones", () => {
    const current = {
      environmentId: "env-new",
      attachments: [{ id: "a", name: "a-new.png" }],
    };
    const saved = {
      environmentId: "env-old",
      attachments: [
        { id: "a", name: "a-old.png" },
        { id: "b", name: "b.png" },
      ],
    };

    expect(mergeSavedDraftAttachmentGroup(current, saved)).toEqual({
      environmentId: "env-new",
      attachments: [
        { id: "a", name: "a-new.png" },
        { id: "b", name: "b.png" },
      ],
    });
    expect(mergeSavedDraftAttachmentGroup(undefined, saved)).toBe(saved);
    expect(mergeSavedDraftAttachmentGroup(current, undefined)).toBe(current);
  });

  it("reconciles per-field replace, merge, and clear transitions without resurrecting discarded fields", () => {
    const tracker = createDraftHydrationTracker<keyof TestDraft>();
    // Text replaced only -> unseen saved attachments and mode stay intact.
    tracker.record("text-only", ["text"]);
    // Attachments merged only -> unseen saved text stays intact and attachments combine.
    tracker.record("attach-only", [["attachments", "merge"]]);
    // Content cleared then re-populated -> replace dominates subsequent merge so saved attachments stay gone.
    tracker.record("clear-then-attach", ["text", "attachments"]);
    tracker.record("clear-then-attach", [["attachments", "merge"]]);
    // Merge followed by replace -> replace dominates.
    tracker.record("merge-then-replace", [["text", "merge"]]);
    tracker.record("merge-then-replace", ["text"]);
    // Whole-draft clear removes persisted entry even when current map omits the key.
    tracker.clearDraft("cleared-empty");
    // Whole-draft clear followed by new edits keeps only the new edits.
    tracker.clearDraft("cleared-recreated");
    tracker.record("cleared-recreated", [["attachments", "merge"]]);
    // Partial clear leaving no current entry discards only cleared fields and keeps untouched ones.
    tracker.record("cleared-content", ["text", "attachments"]);

    const savedAttachment: TestAttachment = { id: "saved", name: "saved.png" };
    const newAttachment: TestAttachment = { id: "new", name: "new.png" };
    const saved: Record<string, TestDraft> = {
      untouched: { text: "keep me", attachments: [savedAttachment] },
      "text-only": { text: "old", attachments: [savedAttachment], mode: "plan" },
      "attach-only": { text: "saved text", attachments: [savedAttachment] },
      "clear-then-attach": { text: "old", attachments: [savedAttachment], mode: "plan" },
      "merge-then-replace": { text: "saved", attachments: [] },
      "cleared-empty": { text: "old", attachments: [savedAttachment], mode: "plan" },
      "cleared-recreated": { text: "old", attachments: [savedAttachment], mode: "plan" },
      "cleared-content": { text: "old", attachments: [savedAttachment], mode: "plan" },
    };
    const current: Record<string, TestDraft> = {
      "text-only": { text: "typed", attachments: [] },
      "attach-only": { text: "", attachments: [newAttachment] },
      "clear-then-attach": { text: "", attachments: [newAttachment] },
      "merge-then-replace": { text: "replaced", attachments: [] },
      "cleared-recreated": { text: "fresh", attachments: [newAttachment] },
      "new-only": { text: "brand new", attachments: [] },
    };

    const reconciled = reconcileHydratedDrafts({
      saved,
      current,
      edits: tracker.snapshot(),
      emptyDraft: EMPTY_DRAFT,
      mergeFields: {
        text: (savedText, currentText) => `${savedText}\n\n${currentText}`,
        attachments: (savedList, currentList) => mergeSavedDraftAttachments(currentList, savedList),
      },
      finalize: (draft) =>
        draft.text === "" && draft.attachments.length === 0 && draft.mode === undefined
          ? undefined
          : draft,
    });

    expect(reconciled).toEqual({
      untouched: { text: "keep me", attachments: [savedAttachment] },
      "text-only": { text: "typed", attachments: [savedAttachment], mode: "plan" },
      "attach-only": { text: "saved text", attachments: [newAttachment, savedAttachment] },
      "clear-then-attach": { text: "", attachments: [newAttachment], mode: "plan" },
      "merge-then-replace": { text: "replaced", attachments: [] },
      "cleared-recreated": { text: "fresh", attachments: [newAttachment] },
      "cleared-content": { text: "", attachments: [], mode: "plan" },
      "new-only": { text: "brand new", attachments: [] },
    });
    expect("cleared-empty" in reconciled).toBe(false);
  });

  it("deletes optional fields replaced with undefined and preserves unseen files when merged with undefined", () => {
    const savedFile: TestAttachment = { id: "saved", name: "saved.txt" };
    const saved: TestDraft = {
      text: "saved",
      attachments: [],
      files: { environmentId: "env", attachments: [savedFile] },
      mode: "plan",
    };

    const tracker = createDraftHydrationTracker<keyof TestDraft>();
    tracker.record("k", [["files", "merge"], "mode"]);

    expect(
      reconcileHydratedDrafts({
        saved: { k: saved },
        current: { k: { text: "", attachments: [] } },
        edits: tracker.snapshot(),
        emptyDraft: EMPTY_DRAFT,
        mergeFields: {
          files: (savedFiles, currentFiles) =>
            mergeSavedDraftAttachmentGroup(currentFiles, savedFiles),
        },
      }),
    ).toEqual({
      k: {
        text: "saved",
        attachments: [],
        files: { environmentId: "env", attachments: [savedFile] },
      },
    });
  });
});
