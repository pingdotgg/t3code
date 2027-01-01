// oxlint-disable-next-line effecttsgo/node-builtin-import -- reads one binary test fixture.
import * as NodeFS from "node:fs";
import JSZip from "jszip";
import { openRtf, openNotebook, openDocument } from "./extendedDocumentPreview";
import { openEpub } from "./epubPreview";
import { unlockOpenDocument } from "./openDocumentEncryption";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { describe, expect, it, vi } from "vite-plus/test";
import { buildFileReviewComment } from "~/reviewCommentContext";
import {
  type FileCommentAnnotationEntry,
  type FileCommentLineAnnotation,
  INITIAL_QUEUED_EDIT_SESSION_STATE,
  createRestoredFileCommentResolver,
  filterFileCommentAnnotations,
  promptFileCommentEntries,
  reconcileThreadFileCommentAnnotations,
  remapFileCommentAnnotations,
  restoreFileCommentAnnotations,
  syncFileCommentAnnotations,
  syncQueuedEditSessions,
} from "./fileCommentAnnotations";
import { resolveEditorSelectedLineRange } from "./FileSelectionToolbar";
import {
  resolveFilePreviewPath,
  shouldShowFileExplorer,
  workspaceAssetResource,
} from "./filePreviewMode";

describe("file comment annotations", () => {
  it("restores this file's comments under their last line, without quotes", () => {
    const comment = (id: string, filePath: string, startLine: number, text: string) =>
      buildFileReviewComment({ id, filePath, startLine, endLine: 3, text, contents: "a\nb\nc\n" });

    expect(
      restoreFileCommentAnnotations(
        [
          comment("range", "a.ts", 1, "First"),
          comment("quote", "a.ts", 3, ""),
          comment("other-file", "b.ts", 3, "Elsewhere"),
          { ...comment("diff", "a.ts", 3, "In a diff"), sectionId: "turn:1" },
          comment("single", "a.ts", 3, "Second"),
          { ...comment("changed", "a.ts", 3, "Code changed"), diff: "old" },
        ],
        "a.ts",
        "a\nb\nc\n",
      ),
    ).toEqual([
      {
        lineNumber: 3,
        metadata: {
          entries: [
            {
              id: "range",
              kind: "comment",
              startLine: 1,
              endLine: 3,
              text: "First",
            },
            {
              id: "single",
              kind: "comment",
              startLine: 3,
              endLine: 3,
              text: "Second",
            },
          ],
        },
      },
    ]);
  });

  it("syncs newly arrived comments without shifting an open draft's index or overwriting remapped entries", () => {
    const draft: FileCommentLineAnnotation = {
      lineNumber: 2,
      metadata: {
        entries: [{ id: "draft", kind: "draft", startLine: 2, endLine: 2, text: "" }],
      },
    };
    const remapped: FileCommentLineAnnotation = {
      lineNumber: 3,
      metadata: {
        entries: [{ id: "sent", kind: "comment", startLine: 3, endLine: 3, text: "Sent note" }],
      },
    };
    const current = [draft, remapped];
    const staleRollback = buildFileReviewComment({
      id: "sent",
      filePath: "a.ts",
      startLine: 1,
      endLine: 1,
      text: "Sent note",
      contents: "one\ntwo\nthree",
    });
    expect(syncFileCommentAnnotations(current, [staleRollback], "a.ts", "one\ntwo\nthree")).toBe(
      current,
    );

    const external = buildFileReviewComment({
      id: "external",
      filePath: "a.ts",
      startLine: 1,
      endLine: 1,
      text: "Check line 1",
      contents: "one\ntwo\nthree",
    });
    const sameLine = buildFileReviewComment({
      id: "same-line",
      filePath: "a.ts",
      startLine: 2,
      endLine: 2,
      text: "Check line 2",
      contents: "one\ntwo\nthree",
    });
    expect(
      syncFileCommentAnnotations(
        current,
        [staleRollback, external, sameLine],
        "a.ts",
        "one\ntwo\nthree",
      ),
    ).toEqual([
      {
        lineNumber: 2,
        metadata: {
          entries: [
            draft.metadata.entries[0]!,
            { id: "same-line", kind: "comment", startLine: 2, endLine: 2, text: "Check line 2" },
          ],
        },
      },
      remapped,
      {
        lineNumber: 1,
        metadata: {
          entries: [
            { id: "external", kind: "comment", startLine: 1, endLine: 1, text: "Check line 1" },
          ],
        },
      },
    ]);
  });

  const annotated = (startLine: number, endLine: number, lineNumber = endLine) => [
    {
      lineNumber,
      metadata: {
        entries: [{ id: "comment", kind: "comment" as const, startLine, endLine, text: "Check" }],
      },
    },
  ];
  // Every line of the file is "line N"; the comment covers lines 3 to 5.
  const contents = Array.from({ length: 8 }, (_, index) => `line ${index + 1}`).join("\n");

  it.each([
    ["a line inserted above", [[1, 0, 1, 0, "new\n"]], [4, 6]],
    ["Enter at the start of the first line", [[2, 0, 2, 0, "\n"]], [4, 6]],
    ["Enter inside the last line", [[4, 2, 4, 2, "\n"]], [3, 6]],
    ["Enter after the last line", [[4, 6, 4, 6, "\n"]], [3, 5]],
    ["a line deleted inside", [[3, 0, 4, 0, ""]], [3, 4]],
    ["its first line deleted from the line above", [[1, 6, 2, 6, ""]], [3, 4]],
    ["its last line deleted", [[4, 0, 5, 0, ""]], [3, 4]],
    ["whole lines replaced by more", [[3, 0, 5, 0, "a\nb\nc\n"]], [3, 6]],
    ["a replacement that ends inside the first line", [[0, 0, 2, 2, "a\nb\nc\n"]], [4, 6]],
    ["the end deleted with the line below", [[4, 2, 5, 2, ""]], [3, 5]],
    [
      "edits above, inside and below",
      [
        [0, 0, 0, 0, "a\n"],
        [3, 0, 3, 0, "b\n"],
        [7, 0, 7, 0, "c\n"],
      ],
      [4, 7],
    ],
    ["the commented lines deleted from the line above", [[1, 6, 4, 6, ""]], null],
    ["fewer lines pasted over it and the line above", [[1, 0, 5, 0, "merged\n"]], null],
    ["more lines pasted over it and the line above", [[1, 0, 5, 0, "a\nb\nc\nd\ne\n"]], [3, 5]],
    ["the commented lines deleted whole", [[2, 0, 5, 0, ""]], null],
  ] as const)("maps a comment range through %s", (_label, edits, expected) => {
    const current = annotated(3, 5);
    // Lines are "line N" and a break, seven characters each.
    const offsetAt = (line: number, character: number) => line * 7 + character;
    const changes = edits.map(([startLine, startCharacter, endLine, endCharacter, text]) => ({
      range: {
        start: { line: startLine, character: startCharacter },
        end: { line: endLine, character: endCharacter },
      },
      start: offsetAt(startLine, startCharacter),
      end: offsetAt(endLine, endCharacter),
      text,
    }));
    const edited = changes.reduceRight(
      (text, change) => text.slice(0, change.start) + change.text + text.slice(change.end),
      contents,
    );
    const editedText = {
      charAt: (offset: number) => edited.charAt(offset),
      positionAt: (offset: number) => ({ line: edited.slice(0, offset).split("\n").length - 1 }),
    };
    expect(remapFileCommentAnnotations(current, current, changes, editedText)).toEqual(
      expected ? annotated(expected[0], expected[1]) : [],
    );
  });

  const commentEntry = (
    id: string,
    targetKey: string,
    startLine: number,
    endLine = startLine,
    text = id,
  ): FileCommentAnnotationEntry => ({ id, kind: "comment", targetKey, startLine, endLine, text });
  const draftEntry = (id: string, line: number): FileCommentAnnotationEntry => ({
    id,
    kind: "draft",
    startLine: line,
    endLine: line,
    text: "",
  });
  const group = (
    lineNumber: number,
    ...entries: FileCommentAnnotationEntry[]
  ): FileCommentLineAnnotation => ({
    lineNumber,
    metadata: { entries },
  });
  const editedDoc = (text: string) => ({
    charAt: (offset: number) => text.charAt(offset),
    positionAt: (offset: number) => ({ line: text.slice(0, offset).split("\n").length - 1 }),
  });
  const isQueuedTarget = (key: string) => key.startsWith("queued");

  it("keeps live inactive comments, drops cancelled queued edits, and preserves other sent comments across unrelated queued edits", () => {
    const original = "one\ntwo\nthree\n";
    const shifted = "\none\ntwo\nthree\n";
    const commentA = buildFileReviewComment({
      id: "comment-a",
      filePath: "a.ts",
      startLine: 2,
      endLine: 2,
      text: "Note A",
      contents: original,
    });
    const commentB = buildFileReviewComment({
      id: "comment-b",
      filePath: "a.ts",
      startLine: 3,
      endLine: 3,
      text: "Note B",
      contents: original,
    });
    const queuedOnly = buildFileReviewComment({
      id: "queued-only",
      filePath: "a.ts",
      startLine: 2,
      endLine: 2,
      text: "Queued note",
      contents: original,
    });

    // Switching main -> queued keeps main's live comment tracked (hidden on queued) and adds queued's comment.
    const initial = restoreFileCommentAnnotations([commentA], "a.ts", original, "main");
    const onQueued = reconcileThreadFileCommentAnnotations({
      current: initial,
      activeTargetKey: "queued-1",
      liveCommentsByTarget: { main: [commentA], "queued-1": [queuedOnly] },
      sendingCommentsByTarget: {},
      sentCommentIds: new Set(),
      relativePath: "a.ts",
      contents: original,
      isQueuedEditTarget: isQueuedTarget,
    });
    expect(onQueued.annotations).toEqual([
      group(
        2,
        commentEntry("comment-a", "main", 2, 2, "Note A"),
        commentEntry("queued-only", "queued-1", 2, 2, "Queued note"),
      ),
    ]);
    expect(
      promptFileCommentEntries(
        onQueued.annotations[0]!.metadata.entries,
        new Set(["queued-only"]),
        "queued-1",
      ),
    ).toEqual([commentEntry("queued-only", "queued-1", 2, 2, "Queued note")]);

    // Cancelling queued drops queued's comment so a later edit + reopen cannot bypass fileReviewCommentMatches.
    const afterCancel = reconcileThreadFileCommentAnnotations({
      current: onQueued.annotations,
      activeTargetKey: "main",
      liveCommentsByTarget: { main: [commentA] },
      sendingCommentsByTarget: {},
      sentCommentIds: onQueued.sentCommentIds,
      relativePath: "a.ts",
      contents: original,
      isQueuedEditTarget: isQueuedTarget,
    });
    expect(afterCancel.annotations).toEqual([
      group(2, commentEntry("comment-a", "main", 2, 2, "Note A")),
    ]);
    const reopenedAfterEdit = reconcileThreadFileCommentAnnotations({
      current: afterCancel.annotations,
      activeTargetKey: "queued-1",
      liveCommentsByTarget: { main: [commentA], "queued-1": [queuedOnly] },
      sendingCommentsByTarget: {},
      sentCommentIds: afterCancel.sentCommentIds,
      relativePath: "a.ts",
      contents: "one\nchanged\nthree\n",
      isQueuedEditTarget: isQueuedTarget,
    });
    expect(
      reopenedAfterEdit.annotations
        .flatMap(({ metadata }) => metadata.entries)
        .some((entry) => entry.id === "queued-only"),
    ).toBe(false);

    // Two sent comments shifted to L3 & L4: opening queued-1, cancelling it, and opening queued-2
    // keeps comment-b tracked at L4 and reclaims it cleanly onto queued-2.
    const bothSent = [
      group(3, commentEntry("comment-a", "main", 3, 3, "Note A")),
      group(4, commentEntry("comment-b", "main", 4, 4, "Note B")),
    ];
    const openQueued1 = reconcileThreadFileCommentAnnotations({
      current: bothSent,
      activeTargetKey: "queued-1",
      liveCommentsByTarget: { "queued-1": [commentA] },
      sendingCommentsByTarget: {},
      sentCommentIds: new Set(["comment-a", "comment-b"]),
      relativePath: "a.ts",
      contents: shifted,
      isQueuedEditTarget: isQueuedTarget,
    });
    expect(openQueued1.annotations).toEqual([
      group(3, commentEntry("comment-a", "queued-1", 3, 3, "Note A")),
      group(4, commentEntry("comment-b", "main", 4, 4, "Note B")),
    ]);
    expect([...openQueued1.sentCommentIds]).toEqual(["comment-b"]);

    const cancelQueued1 = reconcileThreadFileCommentAnnotations({
      current: openQueued1.annotations,
      activeTargetKey: "main",
      liveCommentsByTarget: {},
      sendingCommentsByTarget: {},
      sentCommentIds: openQueued1.sentCommentIds,
      relativePath: "a.ts",
      contents: shifted,
      isQueuedEditTarget: isQueuedTarget,
    });
    expect(cancelQueued1.annotations).toEqual([
      group(4, commentEntry("comment-b", "main", 4, 4, "Note B")),
    ]);

    const openQueued2 = reconcileThreadFileCommentAnnotations({
      current: cancelQueued1.annotations,
      activeTargetKey: "queued-2",
      liveCommentsByTarget: { "queued-2": [commentB] },
      sendingCommentsByTarget: {},
      sentCommentIds: cancelQueued1.sentCommentIds,
      relativePath: "a.ts",
      contents: shifted,
      isQueuedEditTarget: isQueuedTarget,
    });
    expect(openQueued2.annotations).toEqual([
      group(4, commentEntry("comment-b", "queued-2", 4, 4, "Note B")),
    ]);
    expect(openQueued2.sentCommentIds.size).toBe(0);
  });

  it("never resurrects cancelled queued-edit comments or draft forms on undo, and restores reclaimed ranges without duplicates", () => {
    const original = "one\ntwo\nthree\nfour\n";
    const noopChange = [
      {
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
        start: 0,
        end: 0,
        text: "",
      },
    ];
    const resolveEmpty = createRestoredFileCommentResolver({
      activeTargetKey: "main",
      liveCommentsByTarget: {},
      sendingCommentsByTarget: {},
      sentCommentIds: new Set(),
      relativePath: "a.ts",
      isQueuedEditTarget: isQueuedTarget,
    });

    // Undo history containing a cancelled queued-edit comment and an old draft form restores neither.
    const cancelledHistory = [
      group(2, commentEntry("queued-c", "queued-1", 2, 2, "Cancelled")),
      group(3, draftEntry("ghost-draft", 3)),
    ];
    expect(
      remapFileCommentAnnotations(
        cancelledHistory,
        [],
        noopChange,
        editedDoc(original),
        resolveEmpty,
      ),
    ).toEqual([]);

    // Undo after reclaiming a shrunk multi-line comment onto a queued edit restores full L2-L3 without duplicates.
    const preDeleteSnapshot = [group(3, commentEntry("range-c", "main", 2, 3, "Span"))];
    const reclaimedCurrent = [group(2, commentEntry("range-c", "queued-1", 2, 2, "Span"))];
    const queuedComment = buildFileReviewComment({
      id: "range-c",
      filePath: "a.ts",
      startLine: 2,
      endLine: 3,
      text: "Span",
      contents: original,
    });
    const resolveQueuedLive = createRestoredFileCommentResolver({
      activeTargetKey: "queued-1",
      liveCommentsByTarget: { "queued-1": [queuedComment] },
      sendingCommentsByTarget: {},
      sentCommentIds: new Set(),
      relativePath: "a.ts",
      isQueuedEditTarget: isQueuedTarget,
    });
    expect(
      remapFileCommentAnnotations(
        preDeleteSnapshot,
        reclaimedCurrent,
        noopChange,
        editedDoc(original),
        resolveQueuedLive,
      ),
    ).toEqual([group(3, commentEntry("range-c", "queued-1", 2, 3, "Span"))]);

    // Deleting a sent comment's line before opening its queued edit and then undoing transfers it onto the queued edit.
    expect(
      remapFileCommentAnnotations(
        preDeleteSnapshot,
        [],
        noopChange,
        editedDoc(original),
        resolveQueuedLive,
      ),
    ).toEqual([group(3, commentEntry("range-c", "queued-1", 2, 3, "Span"))]);
  });

  it("preserves empty group slots before an open draft when filtering out an earlier comment", () => {
    const comment = group(1, commentEntry("c1", "main", 1, 1, "Earlier"));
    const draft = group(2, draftEntry("d1", 2));
    const afterDelete = filterFileCommentAnnotations(
      [comment, draft],
      (entry) => entry.id !== "c1",
    );
    expect(afterDelete).toEqual([group(1), draft]);
    // Once the draft itself is removed, empty slots compact away.
    expect(filterFileCommentAnnotations(afterDelete, (entry) => entry.id !== "d1")).toEqual([]);
  });

  it("does not duplicate a comment on delete + sync + undo when submitted and synced entries share canonical identity", () => {
    const doc = "dup\ndup\nend\n";
    const comment = buildFileReviewComment({
      id: "c1",
      filePath: "a.ts",
      startLine: 1,
      endLine: 1,
      text: "Fix dup",
      contents: doc,
    });
    const beforeDelete = [group(1, commentEntry("c1", "main", 1, 1, "Fix dup"))];
    const deleteChange = [
      {
        range: { start: { line: 0, character: 0 }, end: { line: 1, character: 0 } },
        start: 0,
        end: 4,
        text: "",
      },
    ];
    const afterDeleteText = "dup\nend\n";
    const afterDelete = remapFileCommentAnnotations(
      beforeDelete,
      beforeDelete,
      deleteChange,
      editedDoc(afterDeleteText),
    );
    expect(afterDelete).toEqual([]);

    // Sync re-adds the comment on the identical surviving line 1.
    const resynced = syncFileCommentAnnotations(
      afterDelete,
      [comment],
      "a.ts",
      afterDeleteText,
      "main",
    );
    expect(resynced).toHaveLength(1);

    // Undoing restores `beforeDelete` via editorAnnotations; matching canonical key prevents duplicates.
    const undoChange = [
      {
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
        start: 0,
        end: 0,
        text: "dup\n",
      },
    ];
    expect(remapFileCommentAnnotations(beforeDelete, resynced, undoChange, editedDoc(doc))).toEqual(
      beforeDelete,
    );
  });

  it("splits shared-group entries whose endLines diverge and keeps an open draft at its existing index", () => {
    const edited = "line 1\n\n\nline 3\n";
    const editChange = [
      {
        range: { start: { line: 1, character: 0 }, end: { line: 1, character: 0 } },
        start: 7,
        end: 7,
        text: "\n",
      },
    ];
    const editedText = editedDoc(edited);

    // Hidden L1-L2 entry + visible L2 entry share lineNumber 2; Enter at start of blank L2 diverges them.
    const sharedComments = [
      group(
        2,
        commentEntry("span", "inactive", 1, 2, "Span"),
        commentEntry("single", "active", 2, 2, "Blank line"),
      ),
    ];
    expect(
      remapFileCommentAnnotations(sharedComments, sharedComments, editChange, editedText),
    ).toEqual([
      group(2, commentEntry("span", "inactive", 1, 2, "Span")),
      group(3, commentEntry("single", "active", 3, 3, "Blank line")),
    ]);

    // When a shared group contains an open draft that moves to L3, the draft stays at index 0.
    const sharedWithDraft = [
      group(2, commentEntry("span", "main", 1, 2, "Span"), draftEntry("draft", 2)),
    ];
    expect(
      remapFileCommentAnnotations(sharedWithDraft, sharedWithDraft, editChange, editedText),
    ).toEqual([
      group(3, draftEntry("draft", 3)),
      group(2, commentEntry("span", "main", 1, 2, "Span")),
    ]);
  });

  it("remaps reclaimed and submitted comments accurately across undo, redo, and undo again", () => {
    const original = "one\ntwo\nthree\nfour\n";
    const insertedTop = "\none\ntwo\nthree\nfour\n";
    const insertTopChange = [
      {
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
        start: 0,
        end: 0,
        text: "\n",
      },
    ];
    const removeTopChange = [
      {
        range: { start: { line: 0, character: 0 }, end: { line: 1, character: 0 } },
        start: 0,
        end: 1,
        text: "",
      },
    ];

    // Single-line reclaimed comment: Enter at top moved L2 -> L3, reclaimed onto queued-1.
    const mainBefore = commentEntry("single-c", "main", 2, 2, "Single");
    const editBefore = [group(2, mainBefore)];
    const editAfter = [group(3, mainBefore)];
    const reclaimedAtL3 = [
      group(3, { ...commentEntry("single-c", "queued-1", 3, 3, "Single"), queuedEditSession: 1 }),
    ];

    const afterUndo = remapFileCommentAnnotations(
      editBefore,
      reclaimedAtL3,
      removeTopChange,
      editedDoc(original),
      undefined,
      { isUndo: true },
    );
    expect(afterUndo).toEqual([
      group(2, { ...commentEntry("single-c", "queued-1", 2, 2, "Single"), queuedEditSession: 1 }),
    ]);

    const afterRedo = remapFileCommentAnnotations(
      editAfter,
      afterUndo,
      insertTopChange,
      editedDoc(insertedTop),
      undefined,
      { isUndo: false },
    );
    expect(afterRedo).toEqual([
      group(3, { ...commentEntry("single-c", "queued-1", 3, 3, "Single"), queuedEditSession: 1 }),
    ]);

    const afterUndoAgain = remapFileCommentAnnotations(
      editBefore,
      afterRedo,
      removeTopChange,
      editedDoc(original),
      undefined,
      { isUndo: true },
    );
    expect(afterUndoAgain).toEqual([
      group(2, { ...commentEntry("single-c", "queued-1", 2, 2, "Single"), queuedEditSession: 1 }),
    ]);

    // Multi-line reclaimed comment: L2-L3 shrunk by deleting L2, then undo -> redo -> undo.
    const deletedL2 = "one\nthree\nfour\n";
    const deleteL2Change = [
      {
        range: { start: { line: 1, character: 0 }, end: { line: 2, character: 0 } },
        start: 4,
        end: 8,
        text: "",
      },
    ];
    const restoreL2Change = [
      {
        range: { start: { line: 1, character: 0 }, end: { line: 1, character: 0 } },
        start: 4,
        end: 4,
        text: "two\n",
      },
    ];
    const rangeMainBefore = commentEntry("range-c", "main", 2, 3, "Span");
    const rangeBefore = [group(3, rangeMainBefore)];
    const rangeAfter = [group(2, rangeMainBefore)];
    const reclaimedRange = [
      group(2, { ...commentEntry("range-c", "queued-1", 2, 2, "Span"), queuedEditSession: 1 }),
    ];

    const rangeUndo = remapFileCommentAnnotations(
      rangeBefore,
      reclaimedRange,
      restoreL2Change,
      editedDoc(original),
      undefined,
      { isUndo: true },
    );
    expect(rangeUndo).toEqual([
      group(3, { ...commentEntry("range-c", "queued-1", 2, 3, "Span"), queuedEditSession: 1 }),
    ]);

    const rangeRedo = remapFileCommentAnnotations(
      rangeAfter,
      rangeUndo,
      deleteL2Change,
      editedDoc(deletedL2),
      undefined,
      { isUndo: false },
    );
    expect(rangeRedo).toEqual([
      group(2, { ...commentEntry("range-c", "queued-1", 2, 2, "Span"), queuedEditSession: 1 }),
    ]);

    const rangeUndoAgain = remapFileCommentAnnotations(
      rangeBefore,
      rangeRedo,
      restoreL2Change,
      editedDoc(original),
      undefined,
      { isUndo: true },
    );
    expect(rangeUndoAgain).toEqual([
      group(3, { ...commentEntry("range-c", "queued-1", 2, 3, "Span"), queuedEditSession: 1 }),
    ]);

    // Submitted draft comment: draft on L2 -> Enter at top -> submit -> undo -> redo -> undo.
    const draftBefore = draftEntry("submitted-d", 2);
    const submittedAtL3 = [group(3, commentEntry("submitted-d", "main", 3, 3, "Submitted"))];
    const submittedUndo = remapFileCommentAnnotations(
      [group(2, draftBefore)],
      submittedAtL3,
      removeTopChange,
      editedDoc(original),
      undefined,
      { isUndo: true },
    );
    expect(submittedUndo).toEqual([
      group(2, commentEntry("submitted-d", "main", 2, 2, "Submitted")),
    ]);

    const submittedRedo = remapFileCommentAnnotations(
      [group(3, draftBefore)],
      submittedUndo,
      insertTopChange,
      editedDoc(insertedTop),
      undefined,
      { isUndo: false },
    );
    expect(submittedRedo).toEqual([
      group(3, commentEntry("submitted-d", "main", 3, 3, "Submitted")),
    ]);
  });

  it("maps through edits on metadata-less undo when editorAnnotations shifts the same current entry", () => {
    const original = "const one = 1;\nconst two = 2;\nconst three = 3;\n";
    const insertedTop = `\n${original}`;
    const removeTopChange = [
      {
        range: { start: { line: 0, character: 0 }, end: { line: 1, character: 0 } },
        start: 0,
        end: 1,
        text: "",
      },
    ];
    const insertTopChange = [
      {
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
        start: 0,
        end: 0,
        text: "\n",
      },
    ];

    // Comment was added after inserting a top blank line, so @pierre/diffs had no pre-edit snapshot
    // and passes the exact same entry object with a shifted lineNumber on undo.
    const addedAtL3 = commentEntry("added-after-edit", "main", 3, 3, "Track line two");
    const current = [group(3, addedAtL3)];
    const editorShiftedOnUndo = [group(2, addedAtL3)];

    const afterUndo = remapFileCommentAnnotations(
      editorShiftedOnUndo,
      current,
      removeTopChange,
      editedDoc(original),
      undefined,
      { isUndo: true },
    );
    expect(afterUndo).toEqual([
      group(2, commentEntry("added-after-edit", "main", 2, 2, "Track line two")),
    ]);

    const afterRedo = remapFileCommentAnnotations(
      [group(3, afterUndo[0]!.metadata.entries[0]!)],
      afterUndo,
      insertTopChange,
      editedDoc(insertedTop),
      undefined,
      { isUndo: false },
    );
    expect(afterRedo).toEqual([
      group(3, commentEntry("added-after-edit", "main", 3, 3, "Track line two")),
    ]);
  });

  it("rejects pre-cancel queued-edit undo snapshots after cancel and reopen via session tokens", () => {
    const original = "one\ntwo\nthree\n";
    const comment = buildFileReviewComment({
      id: "queued-c",
      filePath: "a.ts",
      startLine: 2,
      endLine: 2,
      text: "Check two",
      contents: original,
    });

    // Open session 1, cancel, reopen -> session 2.
    const session1 = syncQueuedEditSessions(
      INITIAL_QUEUED_EDIT_SESSION_STATE,
      "queued-1",
      { "queued-1": [comment] },
      {},
      isQueuedTarget,
    );
    expect(session1.activeSessions.get("queued-1")).toBe(1);

    const afterCancel = syncQueuedEditSessions(session1, "main", {}, {}, isQueuedTarget);
    expect(afterCancel.activeSessions.has("queued-1")).toBe(false);

    const session2 = syncQueuedEditSessions(
      afterCancel,
      "queued-1",
      { "queued-1": [comment] },
      {},
      isQueuedTarget,
    );
    expect(session2.activeSessions.get("queued-1")).toBe(2);

    const snapshotFromSession1: FileCommentAnnotationEntry = {
      ...commentEntry("queued-c", "queued-1", 2, 2, "Check two"),
      queuedEditSession: 1,
    };
    // Same-session undo accepts the snapshot.
    const resolveSession1 = createRestoredFileCommentResolver({
      activeTargetKey: "queued-1",
      liveCommentsByTarget: { "queued-1": [comment] },
      sendingCommentsByTarget: {},
      sentCommentIds: new Set(),
      queuedEditSessions: session1.activeSessions,
      relativePath: "a.ts",
      isQueuedEditTarget: isQueuedTarget,
    });
    expect(resolveSession1(snapshotFromSession1)).toEqual(snapshotFromSession1);

    // Reopened session 2 rejects the stale session-1 snapshot.
    const resolveSession2 = createRestoredFileCommentResolver({
      activeTargetKey: "queued-1",
      liveCommentsByTarget: { "queued-1": [comment] },
      sendingCommentsByTarget: {},
      sentCommentIds: new Set(),
      queuedEditSessions: session2.activeSessions,
      relativePath: "a.ts",
      isQueuedEditTarget: isQueuedTarget,
    });
    expect(resolveSession2(snapshotFromSession1)).toBeNull();

    // Non-queued pre-reclaim sent comment still transfers cleanly and receives the current session.
    const preReclaimSent = commentEntry("queued-c", "main", 2, 2, "Check two");
    expect(resolveSession2(preReclaimSent)).toEqual({
      ...commentEntry("queued-c", "queued-1", 2, 2, "Check two"),
      queuedEditSession: 2,
    });
  });
});

describe("resolveFilePreviewPath", () => {
  it.each([
    ["/repo/project", null],
    ["/repo/project/src/main.ts", "/repo/project/src/main.ts"],
  ])("opens %s in the appropriate workspace surface", (path, expected) => {
    const relativePath = resolveFilePreviewPath(path, "/repo/project");
    expect(relativePath).toBe(expected);
    if (expected === null) {
      expect(
        shouldShowFileExplorer({ relativePath, explorerOpen: false, attachmentOpen: false }),
      ).toBe(true);
    }
  });
});

describe("workspaceAssetResource", () => {
  const input = {
    kind: "workspace-file" as const,
    threadRef: {
      environmentId: "env" as ScopedThreadRef["environmentId"],
      threadId: "thread-1" as ScopedThreadRef["threadId"],
    },
    workspaceRoot: "/repo",
    absolutePath: "/repo/docs/index.html",
  };

  // regression: #21067 images outside the workspace load through the host media resource
  it("serves a file outside the workspace as host media and keeps workspace files on workspace access", () => {
    expect(
      workspaceAssetResource({ ...input, absolutePath: "/tmp/screenshots/shot.png", draft: false }),
    ).toEqual({ _tag: "media-file", threadId: "thread-1", path: "/tmp/screenshots/shot.png" });
    expect(workspaceAssetResource({ ...input, draft: false })).toEqual({
      _tag: "workspace-file",
      threadId: "thread-1",
      path: "/repo/docs/index.html",
    });
  });

  it("names the workspace root for a draft, which the server cannot resolve from a thread", () => {
    expect(workspaceAssetResource({ ...input, draft: true })).toEqual({
      _tag: "draft-workspace-file",
      cwd: "/repo",
      path: "/repo/docs/index.html",
    });
    expect(
      workspaceAssetResource({ ...input, absolutePath: "/tmp/screenshots/shot.png", draft: true }),
    ).toEqual({ _tag: "draft-workspace-file", cwd: "/repo", path: "/tmp/screenshots/shot.png" });
  });
});

describe("document preview contents", () => {
  const bytes = (text: string) => new TextEncoder().encode(text).buffer;

  it("decodes rich text formatting and Unicode without showing hidden destinations", () => {
    const result = openRtf(
      bytes(
        String.raw`{\rtf1\ansi{\fonttbl{\f0 Hidden font;}}Hello \b bold\b0\par Unicode: \u945?{\*\unknown hidden\_\emspace\zwj}{\comment begin body}{\bkmkstart AAAC}{\bkmkend AAAC}{\field{\*\fldinst HYPERLINK "https://example.com"}{\fldrslt visible}}}`,
      ),
    );
    expect(result.type).toBe("document");
    if (result.type !== "document") throw new Error("Expected document");
    const html = result.pages[0]!.html;
    expect(html.replaceAll(/<[^>]*>/g, "")).toBe("Hello boldUnicode: αvisible");
    expect(html).toContain("<strong>");
    expect(html).not.toContain("https:");
    const styled = openRtf(
      bytes(
        "{\\rtf1\\ansi\\b \\uc0\\u55357 \\u56960  Launch\\b0  \\i\\uc1\\u-10187?\\u-8904?\\i0}",
      ),
    );
    if (styled.type !== "document") throw new Error("Expected document");
    expect(styled.pages[0]!.html).toBe(
      "<p data-rtf-whitespace><strong>🚀 Launch</strong> <em>𝔸</em></p>",
    );
    const fallbacks = openRtf(bytes("{\\rtf1\\b\\uc1\\u-10179\\_\\uc0\\u-8576 }"));
    if (fallbacks.type !== "document") throw new Error("Expected document");
    expect(fallbacks.pages[0]!.html).toBe("<p data-rtf-whitespace><strong>🚀</strong></p>");
    const longFallback = openRtf(bytes(String.raw`{\rtf1\ansi\uc11\u945abcdefghijkZ}`));
    if (longFallback.type !== "document") throw new Error("Expected document");
    expect(longFallback.pages[0]!.html).toBe("<p data-rtf-whitespace>αZ</p>");
    const joined = openRtf(bytes(String.raw`{\rtf1\ansi kit 42-\zwnbo A}`));
    if (joined.type !== "document") throw new Error("Expected document");
    expect(joined.pages[0]!.html).toBe("<p data-rtf-whitespace>kit 42-\u2060A</p>");
    const escapedBreak = openRtf(bytes("{\\rtf1\\b A\\u66\\\nC\\par D}"));
    if (escapedBreak.type !== "document") throw new Error("Expected document");
    expect(escapedBreak.pages[0]!.html).toBe(
      "<p data-rtf-whitespace><strong>ABC</strong><br><strong>D</strong></p>",
    );
    const separators = openRtf(bytes(String.raw`{\rtf1\uc0 A\u8232 B\u8233 \pagebb C}`));
    if (separators.type !== "document") throw new Error("Expected document");
    expect(separators.pages.map((page) => page.html)).toEqual([
      "<p data-rtf-whitespace>A<br>B<br></p>",
      "<p data-rtf-whitespace>C</p>",
    ]);
    // \pard and \intbl can follow the lines they format, even past a hidden footnote.
    const lateTableProperties = openRtf(
      bytes(
        String.raw`{\rtf1\trowd\cellx2000\pard A\'0aB\line C{\v\footnote hidden}\intbl\par D\u10?E\cell\row F\'0a{\b G}\line H\pard\par}`,
      ),
    );
    if (lateTableProperties.type !== "document") throw new Error("Expected document");
    expect(lateTableProperties.pages[0]!.html).toBe(
      "<p data-rtf-whitespace>A B C D E\t<br>F\n<strong>G</strong><br>H<br></p>",
    );
    // A nested group's own table state stays out of the lines around it, and a text box keeps its own.
    const nestedTableState = openRtf(
      bytes(
        String.raw`{\rtf1\trowd\pard\intbl A\line B{\pard}\cell\row\pard {\shp{\*\shpinst{\shptxt\pard C\line D}}}{\intbl E\cell\row}\par}`,
      ),
    );
    if (nestedTableState.type !== "document") throw new Error("Expected document");
    expect(nestedTableState.pages[0]!.html).toBe(
      "<p data-rtf-whitespace>A B\t<br>C<br>DE\t<br><br></p>",
    );
    const textBoxParagraph = openRtf(
      bytes(String.raw`{\rtf1 A\line B{\shptxt inner\par}\intbl\cell\row}`),
    );
    if (textBoxParagraph.type !== "document") throw new Error("Expected document");
    expect(textBoxParagraph.pages[0]!.html).toBe("<p data-rtf-whitespace>A Binner<br>\t<br></p>");
    const boxPage = openRtf(
      bytes(String.raw`{\rtf1 A\line B{\shptxt C\page D\line E}F\line G\intbl\cell\row}`),
    );
    if (boxPage.type !== "document") throw new Error("Expected document");
    expect(boxPage.pages.map((page) => page.html)).toEqual([
      "<p data-rtf-whitespace>A<br>BC</p>",
      "<p data-rtf-whitespace>D<br>EF G\t<br></p>",
    ]);
    const unfinishedParagraph = openRtf(bytes(String.raw`{\rtf1 First\page Last\line}`));
    if (unfinishedParagraph.type !== "document") throw new Error("Expected document");
    expect(unfinishedParagraph.pages.map((page) => page.html)).toEqual([
      "<p data-rtf-whitespace>First</p>",
      "<p data-rtf-whitespace>Last<br></p>",
    ]);
    const underlines = openRtf(
      bytes(
        String.raw`{\rtf1\ansi{\ul single} {\uldb double\uldb0  plain} {\ulw words} {\uld dotted} {\ulwave wave} {\ulc1 color}}`,
      ),
    );
    if (underlines.type !== "document") throw new Error("Expected document");
    expect(underlines.pages[0]!.html).toBe(
      "<p data-rtf-whitespace><u>single</u> <u>double</u> plain <u>words</u> <u>dotted</u> <u>wave</u> color</p>",
    );
    const scripts = openRtf(
      bytes(
        String.raw`{\rtf1\ansi{\strike old} \strike on\strike0  off \striked1 dbl\striked0  plain x\super 2\nosupersub+H\sub 2\super+\nosupersub O {\sub scoped} \strike\super both\plain  reset}`,
      ),
    );
    if (scripts.type !== "document") throw new Error("Expected document");
    expect(scripts.pages[0]!.html).toBe(
      "<p data-rtf-whitespace><s>old</s> <s>on</s> off <s>dbl</s> plain x<sup>2</sup>+H<sub>2</sub><sup>+</sup>O <sub>scoped</sub> <sup><s>both</s></sup> reset</p>",
    );
    // Word starts each paragraph of a text box with \pard, even in a table cell.
    const cellTextBox = openRtf(
      bytes(
        String.raw`{\rtf1\ansi\trowd\cellx2000\cellx4000\pard\intbl Pears {\shp{\*\shpinst{\sp{\sn shapeType}{\sv 202}}{\shptxt\pard\plain Box one.\par \pard\plain Box two.}}}\cell 5\cell\row}`,
      ),
    );
    if (cellTextBox.type !== "document") throw new Error("Expected document");
    expect(cellTextBox.pages[0]!.html).toBe(
      "<p data-rtf-whitespace>Pears Box one. Box two.\t5\t<br></p>",
    );
  });

  it("shows LibreOffice's Symbol and Wingdings list bullets, however the marker names its font", () => {
    const result = openRtf(
      bytes(
        String.raw`{\rtf1\ansi\deff4{\fonttbl{\f4 Calibri;}{\f6 Wingdings;}{\f8 Symbol;}}{\listtext\pard\plain \rtlch\af8 \ltrch\dbch\af8 \u61623\'3f\tab}one\par{\listtext\pard\plain  \u61607\'3f\tab}two\par{\listtext\pard\plain \f6 \u-3929\'3f\tab}three\par body \u61623\'3f}`,
      ),
    );
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p data-rtf-whitespace>\u2022\tone<br> \u25aa\ttwo<br>\u25aa\tthree<br>body \uf0b7</p>",
    );
  });

  it("shows Word's own Symbol text and Symbol and Wingdings list bullets, written as symbol font bytes", () => {
    const result = openRtf(
      bytes(
        String.raw`{\rtf1\ansi\deff0{\fonttbl{\f0 Times New Roman;}{\f3\fcharset2 Symbol;}{\f10\fnil\fcharset2 Wingdings;}{\f11\fcharset0 Courier New;}{\f12\fcharset0 Symbol;}}{\listtext\pard\plain \f3\loch\af3\hich\f3 \'b7\tab}one\par{\listtext\pard\plain \f11 o\tab}two\par{\listtext\pard\plain \f10\loch\af10\hich\f10 \'a7\tab}three\par body {\f3 m\'b7<\\}{\f10 m}{\f12 m}}`,
      ),
    );
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p data-rtf-whitespace>\u2022\tone<br>o\ttwo<br>\u25aa\tthree<br>body \u03bc\u2022&lt;\u2234mm</p>",
    );
  });

  it("keeps unescaped high bytes in RTF list markers and text", () => {
    const source = String.raw`{\rtf1\ansi{\fonttbl{\f0 Arial;}{\f3\fcharset2 Symbol;}}{\listtext\f3 ${"\xb7"}\tab}one\par{\listtext\f0 ${"\x95"}\tab}two ${"\x80\xe9"}}`;
    const result = openRtf(Uint8Array.from(source, (char) => char.charCodeAt(0)).buffer);
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p data-rtf-whitespace>\u2022\tone<br>\u2022\ttwo \u20ac\u00e9</p>",
    );
  });

  it("shows characters LibreOffice saved in the Symbol font as the symbols, not private-use boxes", () => {
    const result = openRtf(
      bytes(
        String.raw`{\rtf1\ansi\deff0{\fonttbl{\f0\froman\fprq2\fcharset0 Times New Roman;}{\f1\froman\fprq2\fcharset2{\*\panose 05050102010706020507}Symbol;}{\f6\fnil\fprq2\fcharset2 Wingdings;}}Angle {\rtlch\af7\ltrch\hich\af1\dbch\af7\loch\f1 \u-3999\'3f} = 5{\loch\f1 \u-3919\'b1}2 {\f1 \u-3968\'3f} {\f6 \u-3999\'3f}}`,
      ),
    );
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p data-rtf-whitespace>Angle \u03b1 = 5\u00b12 \uf080 \uf061</p>",
    );
  });

  it("shows WordPad's Symbol list bullets, written in its older pntext markers", () => {
    const result = openRtf(
      bytes(
        String.raw`{\rtf1\ansi\deff0{\fonttbl{\f0\fswiss\fcharset0 Arial;}{\f1\fnil\fcharset2 Symbol;}}\pard{\pntext\f1\'B7\tab}{\*\pn\pnlvlblt\pnf1\pnindent0{\pntxtb\'B7}}\fi-720\li720 one\par{\pntext\f0 1.\tab}two\par}`,
      ),
    );
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe("<p data-rtf-whitespace>\u2022\tone<br>1.\ttwo<br></p>");
  });

  it("shows the characters Word saved as Symbol fields with an empty result", () => {
    const symbol = (code: string, result: string) =>
      String.raw`{\field{\*\fldinst SYMBOL ${code} \\s 12}{\fldrslt${result}}}`;
    const result = openRtf(
      bytes(
        String.raw`{\rtf1\ansi\deff0{\fonttbl{\f0 Times New Roman;}{\f3\fcharset2 Symbol;}}` +
          // Word wraps long lines inside the field code.
          String.raw`TdS ${symbol(String.raw`179 \\f "Symbol"`, String.raw`\f3\fs24`)} dQ, {\b ${symbol('109 \\\\f "S\r\nymbol"', String.raw`\f3\fs17`)}}-law, ` +
          // A result that writes its own character is not doubled, and hidden fields stay hidden.
          symbol(String.raw`179 \\f "Symbol"`, String.raw`\uc0\u8805`) +
          String.raw`{\v ${symbol(String.raw`98 \\f "Symbol"`, String.raw`\f3`)}} end}`,
      ),
    );
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p data-rtf-whitespace>TdS \u2265 dQ, <strong>\u03bc</strong>-law, \u2265 end</p>",
    );
  });

  it("shows ruby text saved as an RTF EQ field with an empty result", () => {
    const eq = (code: string, result = "{}") =>
      String.raw`{\field{\*\fldinst { EQ ${code}}}{\fldrslt ${result}}}`;
    const ruby = String.raw`\\* jc2 \\* "Font:Arial" \\* hps12 \\o\\ad(\\s\\up 10(\u12363\'3f\u12435\'3f),\u28450\'3f)`;
    const result = openRtf(
      bytes(
        String.raw`{\rtf1\ansi\deff0{\fonttbl{\f0 Arial;}{\f1\fcharset128 MS Mincho;}}A${eq(ruby)}B ` +
          // Centred ruby has no \a switch, and other runs can split the field code.
          String.raw`{\b ${eq(String.raw`\\* jc0 \\o(\\s\\up 11(}{\f1\fs12 \'82\'a9}{),}{\f1\b R&D}{)`)}} ` +
          // A result is not doubled, and hidden ruby and other equations stay out.
          String.raw`${eq(ruby, "shown")}{\v ${eq(ruby)}}${eq(String.raw`\\f(1,2)`)} ` +
          // A code with a break in it is left out and the text around it stays.
          String.raw`${eq(ruby.replace("),", String.raw`),\par `))}end` +
          // Many formatting words stay quick to read.
          eq(String.raw`\cs1\langfe1\insrsid1 `.repeat(60) + ruby, "shown") +
          "}",
      ),
    );
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p data-rtf-whitespace>A<ruby>漢<rt>かん</rt></ruby>B " +
        "<strong><ruby>R&amp;D<rt>か</rt></ruby></strong> shown endshown</p>",
    );
  });

  it("shows the text of LibreOffice placeholder fields saved as MACROBUTTON", () => {
    const result = openRtf(
      bytes(
        String.raw`{\rtf1\ansi Name: {\field{\*\fldinst MACROBUTTON  None ${"\r\n"} fill me}} {\field{\*\fldinst MACROBUTTON  None caf\u233\'e9 \u1048\'3f\u1084\'3f\u1103\'3f \u21517\'3f\u21069\'3f a \{b\} c\\d}} {\v{\field{\*\fldinst MACROBUTTON  None secret}}}{\field{\*\fldinst MACROBUTTON NoMacro [old]}{\fldrslt [shown]}}{\field{\*\fldinst MACROBUTTON NoMacro}{\fldrslt  once}}\par}`,
      ),
    );
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p data-rtf-whitespace>Name: fill me caf\u00e9 \u0418\u043c\u044f \u540d\u524d a {b} c\\d [shown] once<br></p>",
    );
  });

  it("shows the choice of an RTF drop-down or check box form field that caches no result", () => {
    const field = (form: string, result: string) =>
      String.raw`{\field{\*\fldinst { FORMDROPDOWN {\*\formfield{\fftype2${form}}}}}{\fldrslt ${result}}}`;
    const html = (source: string) => {
      const result = openRtf(bytes(String.raw`{\rtf1\ansi ${source}\par}`));
      if (result.type !== "document") throw new Error("Expected document");
      return result.pages[0]!.html;
    };
    expect(
      html(
        [
          `Colour ${field(String.raw`\ffhaslistbox1\ffres1{\*\ffl Red}{\*\ffl Gr\'fcn}`, "{}")}`,
          `size ${field(String.raw`\ffres25\ffdefres1{\*\ffl Small}{\*\ffl Large}`, "")}`,
          `cached ${field(String.raw`\ffres0{\*\ffl Old}{\*\ffl New}`, String.raw`{\b New}`)}`,
          `hidden {\\v${field(String.raw`\ffres0{\*\ffl secret}`, "")}}end`,
        ].join(", "),
      ),
    ).toBe(
      "<p data-rtf-whitespace>Colour Grün, size Large, cached <strong>New</strong>, hidden end<br></p>",
    );
    const box = (state: string) =>
      String.raw`{\field{\*\fldinst FORMCHECKBOX {\*\formfield{\fftype1${state}}}}{\fldrslt }}`;
    expect(
      html(
        [
          `Paid ${box(String.raw`\ffres1\ffdefres0`)}`,
          `sent ${box(String.raw`\ffres0\ffdefres1`)}`,
          `default ${box(String.raw`\ffres25\ffdefres1`)}${box("")}`,
        ].join(", "),
      ),
    ).toBe("<p data-rtf-whitespace>Paid ☒, sent ☐, default ☒☐<br></p>");
    // A damaged length in the cached result is reported, as it is outside a drop-down field.
    expect(() => html(field(String.raw`\ffres0{\*\ffl Red}`, String.raw`\bin-6 `))).toThrow(
      expect.objectContaining({ code: "rtf-binary-data" }),
    );
  });

  it("shows RTF runs that star their character style unless the style hides them", () => {
    const html = (source: string) => {
      const result = openRtf(bytes(source));
      if (result.type !== "document") throw new Error("Expected document");
      return result.pages[0]!.html;
    };
    // OpenOffice and StarWriter write `\*\csN` inside a text run, not only in the stylesheet.
    expect(
      html(
        String.raw`{\rtf1\ansi{\stylesheet{\*\cs7\b Strong;}}\pard\plain Payment due {\loch\i0\b0\*\cs7\cf0 within 14 days}.{\*\csother skipped}\par}`,
      ),
    ).toBe("<p data-rtf-whitespace>Payment due within 14 days.<br></p>");
    expect(
      html(
        String.raw`{\rtf1\ansi{\stylesheet{\*\cs8\v Hidden;}{\*\cs9\deleted Deleted;}{\*\cs10\sbasedon8 Based;}{\*\cs11\sbasedon8\v0 Shown;}}Total: {\*\cs8 draft }{\*\cs9 $500 }{\*\cs10 note }{\cs8\v0 $700}{\*\cs11  net}\cs8{ gone}\cs7 .}`,
      ),
    ).toBe("<p data-rtf-whitespace>Total: $700 net.</p>");
  });

  it("decodes Mac Cyrillic RTF text with the Microsoft CP10007 mapping", () => {
    const macCyrillic = String.raw`\'8f\'f0\'e8 \'a2\'b6\'ff`;
    for (const source of [
      String.raw`{\rtf1\ansi\ansicpg10007 ${macCyrillic}}`,
      String.raw`{\rtf1\ansi{\fonttbl{\f0\fcharset89 Mac;}}\f0 ${macCyrillic}}`,
      String.raw`{\rtf1\ansi{\fonttbl{\f0\cpg10007 Mac;}}\f0 ${macCyrillic}}`,
    ]) {
      const result = openRtf(bytes(source));
      if (result.type !== "document") throw new Error("Expected document");
      expect(result.pages[0]!.html).toBe("<p data-rtf-whitespace>При ¢∂¤</p>");
    }
  });

  it("decodes KOI8-R and KOI8-U RTF text from document and font code pages", () => {
    for (const [source, text] of [
      [String.raw`{\rtf1\ansi\ansicpg20866 \'f0\'d2\'c9}`, "При"],
      [String.raw`{\rtf1\ansi{\fonttbl{\f0\cpg20866 K;}}\f0 \'f0\'d2\'c9}`, "При"],
      [String.raw`{\rtf1\ansi\ansicpg21866 \'a6\'a7}`, "ії"],
      [String.raw`{\rtf1\ansi{\fonttbl{\f0\cpg21866 K;}}\f0 \'a6\'a7}`, "ії"],
    ] as const) {
      const result = openRtf(bytes(source));
      if (result.type !== "document") throw new Error("Expected document");
      expect(result.pages[0]!.html).toBe(`<p data-rtf-whitespace>${text}</p>`);
    }
  });

  it("decodes DOS PC-8 (437) and PC-850 RTF text like LibreOffice", () => {
    const dos = String.raw`R\'82sum\'82: Price 10\'9b`;
    for (const [source, text] of [
      [String.raw`{\rtf1\pc ${dos}}`, "Résumé: Price 10¢"],
      [String.raw`{\rtf1\ansi\ansicpg437 ${dos}}`, "Résumé: Price 10¢"],
      [String.raw`{\rtf1\pca ${dos}}`, "Résumé: Price 10ø"],
      [String.raw`{\rtf1\ansi\ansicpg850 ${dos}}`, "Résumé: Price 10ø"],
      [String.raw`{\rtf1\ansi{\fonttbl{\f0\cpg850 D;}}\f0 ${dos}}`, "Résumé: Price 10ø"],
    ] as const) {
      const result = openRtf(bytes(source));
      if (result.type !== "document") throw new Error("Expected document");
      expect(result.pages[0]!.html).toBe(`<p data-rtf-whitespace>${text}</p>`);
    }
  });

  it("keeps text boxes saved by Word versions before 97 in RTF previews", () => {
    // Before Word 97, a text box is a drawing object alone, without a \shp shape around it.
    const box = String.raw`{\*\do\dobxcolumn\dobypara\dodhgt8192\dptxbx\dptxbxmar36{\dptxbxtext \pard\plain \f4 Output\par 8 \tab 1\par }\dpx0\dpy0\dpxsize3780\dpysize1440\dplinehollow}`;
    const result = openRtf(bytes(String.raw`{\rtf1 Before\par ${box}After\par}`));
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p data-rtf-whitespace>Before<br>Output<br>8 \t1<br>After<br></p>",
    );
    // Later versions repeat a shape as a drawing object for older readers; it still shows once.
    const shape = openRtf(
      bytes(String.raw`{\rtf1 {\shp{\*\shpinst{\shptxt Output\par}}{\shprslt${box}}}After\par}`),
    );
    if (shape.type !== "document") throw new Error("Expected document");
    expect(shape.pages[0]!.html).toBe("<p data-rtf-whitespace>Output<br>After<br></p>");
  });

  it("keeps a UTF-8 U+FEFF that starts a formatted run", () => {
    for (const source of [
      String.raw`{\rtf1\ansi\ansicpg65001 A{\b \'ef\'bb\'bfB}}`,
      String.raw`{\rtf1\ansi{\fonttbl{\f0\cpg65001 U;}}\f0 A{\b \'ef\'bb\'bfB}}`,
      String.raw`{\rtf1\ansi\ansicpg65001{\fonttbl{\f0\fcharset1 U;}}\f0 A{\b \'ef\'bb\'bfB}}`,
    ]) {
      const result = openRtf(bytes(source));
      if (result.type !== "document") throw new Error("Expected document");
      expect(result.pages[0]!.html).toBe("<p data-rtf-whitespace>A<strong>\uFEFFB</strong></p>");
    }
  });

  it("resolves RTF font and document code pages", () => {
    for (const [source, text] of [
      [String.raw`{\rtf1\ansi{\fonttbl{\f0\fcharset1 A;}}\ansicpg1251\f0 \'cf\'f0\'e8}`, "При"],
      [String.raw`{\rtf1\ansi{\fonttbl{\f0\fcharset204\fcharset1 A;}}\ansicpg1250\f0 \'e8}`, "č"],
      [String.raw`{\rtf1\ansi\ansicpg1251{\fonttbl{\f0\fcharset0 A;}}\f0 \'cf\'f0\'e8}`, "Ïðè"],
      [String.raw`{\rtf1\ansi{\fonttbl{\f0\cpg1251\fcharset1 A;}}\f0 \'df}`, "Я"],
      [String.raw`{\rtf1\ansi{\fonttbl{\f0\cpg1251 A;}{\f0\fcharset0 B;}}\f0 \'df}`, "ß"],
      [String.raw`{\rtf1\ansi\ansicpg28595 \'bf\'e0\'d8}`, "При"],
      [String.raw`{\rtf1\ansi{\fonttbl{\f0\cpg28592 I;}}\f0 \'e8}`, "č"],
      [String.raw`{\rtf1\mac\ansicpg10001 \'93\'fa\'96\'7b\'a0ABC}`, "日本\u00a0ABC"],
    ] as const) {
      const result = openRtf(bytes(source));
      if (result.type !== "document") throw new Error("Expected document");
      expect(result.pages[0]!.html).toBe(`<p data-rtf-whitespace>${text}</p>`);
    }
  });

  it("reads saved notebook cells and preferred outputs without executing code", () => {
    const result = openNotebook(
      bytes(
        JSON.stringify({
          nbformat: 4,
          metadata: { language_info: { name: "python" } },
          cells: [
            { cell_type: "markdown", source: ["# Results"] },
            {
              cell_type: "markdown",
              source: ["![plot](attachment:plot.png)"],
              attachments: {
                "plot.png": { "image/png": ["iVBORw0KGgoAAAAN\n", "SUhEUgAAAAIAAAAB"] },
                "damaged.png": { "image/png": "not base64" },
                "large.png": { "image/png": "a".repeat(4 * 1024 * 1024 + 4) },
              },
            },
            {
              cell_type: "code",
              source: ["print(42)"],
              outputs: [
                { output_type: "stream", text: ["\n  "] },
                { output_type: "display_data", data: {} },
                { data: { "text/html": [""] } },
                { data: { "text/html": [], "text/plain": "array fallback" } },
                { data: { "text/html": "", "text/plain": "\u001b[1mstring fallback\u001b[0m" } },
                {
                  output_type: "display_data",
                  data: {
                    "text/html": [],
                    "text/plain": ["<IPython.core.display.HTML object>"],
                  },
                },
                { data: { "text/html": "  ", "text/plain": "space fallback" } },
                {
                  output_type: "display_data",
                  data: {
                    "text/html": "",
                    "text/plain": "<IPython.core.display.HTML object>",
                    "application/vnd.plotly.v1+json": { data: [] },
                  },
                },
                { output_type: "stream", text: ["\u001b[", "32m42\u001b[0m\n"] },
                {
                  output_type: "stream",
                  name: "stderr",
                  text: ["\r 10%|#         |", "\r100%|##########|\n", "done\r\n", "🚀 ready\rX\n"],
                },
                { data: { "text/html": ["<b>Results</b>"], "text/plain": ["Results"] } },
                {
                  data: {
                    "image/svg+xml": ['<svg xmlns="http://www.w3.org/2000/svg">', "<g/></svg>"],
                    "text/plain": "<graphviz.graphs.Digraph>",
                  },
                },
                {
                  data: {
                    "image/svg+xml": '<svg xmlns="http://www.w3.org/2000/svg"><g>',
                    "text/plain": "cut-off SVG label",
                  },
                },
                {
                  data: {
                    "image/png": "iVBORw0KGgoAAAANSUhEUgAAAAIAAAAB",
                    "text/plain": "cut-off PNG label",
                  },
                },
                {
                  data: {
                    "image/png": "iVBORw0KGgoAAAANSUhEUgAAAAIAAAAB",
                    "text/plain": "a".repeat(256_001),
                  },
                },
                { output_type: "display_data", data: { "text/markdown": ["| a |\n", "|---|"] } },
                { data: { "text/plain": "plain wins", "text/markdown": "**markdown**" } },
                {
                  data: {
                    "text/plain": "<IPython.core.display.Markdown object>",
                    "text/markdown": "**saved markdown**",
                  },
                },
                {
                  data: {
                    "text/plain": "<IPython.core.display.Markdown object>",
                    "text/markdown": " ",
                  },
                },
                {
                  data: {
                    "text/plain": "<IPython.core.display.Markdown object>",
                    "text/markdown": "a".repeat(256_001),
                  },
                },
                {
                  data: {
                    "text/plain": "<IPython.core.display.Math object>",
                    "text/latex": ["$\\displaystyle ", "x^2$"],
                  },
                },
                {
                  data: {
                    "text/plain": "<IPython.core.display.Latex object>",
                    "text/latex": "$y$",
                  },
                },
                { data: { "text/plain": "x**2", "text/latex": "$x^{2}$" } },
                { output_type: "display_data", data: { "text/latex": ["$$\\frac{a}", "{b}$$"] } },
                {
                  data: {
                    "text/plain": "<IPython.core.display.JSON object>",
                    "application/json": { rows: ["a", "b"] },
                  },
                },
                {
                  data: {
                    "text/plain": "<IPython.core.display.JSON object>",
                    "application/json": "a".repeat(256_001),
                  },
                },
                {
                  data: {
                    "text/plain": "<IPython.display.GeoJSON object>",
                    "application/geo+json": { type: "Point", coordinates: [90.4, 23.8] },
                  },
                },
                {
                  data: {
                    "text/plain": "<IPython.display.GeoJSON object>",
                    "application/geo+json": "a".repeat(256_001),
                  },
                },
                { output_type: "display_data", data: { "application/json": ["a", "b"] } },
                { data: { "text/plain": "", "text/markdown": "**ready**" } },
                {
                  data: {
                    "text/plain":
                      "\u001b[0m\u001b[2K\u001b[?25l\u001b]0;title\u0007\u001b]0;title\u001b\\",
                    "text/markdown": "ANSI fallback",
                  },
                },
                { output_type: "stream", name: "stdout", text: "Status: 10%" },
                { output_type: "stream", name: "stdout", text: ["\r", "Status: Done\n"] },
                { output_type: "stream", name: "stderr", text: "\rDiagnostic" },
                { output_type: "stream", name: "stdout", text: "Keep this" },
                { output_type: "display_data", data: { "text/plain": "Saved result" } },
                { output_type: "stream", name: "stdout", text: "\rNext" },
                {
                  output_type: "display_data",
                  data: { "text/plain": "\u001b]0;Analysis\u0007Finished\u001b]2;x\u001b\\" },
                },
                { output_type: "stream", name: "stdout", text: "\u001b]0;Run\u0007Streamed" },
              ],
            },
          ],
        }),
      ),
    );
    expect(result).toEqual({
      type: "notebook",
      language: "python",
      cells: [
        { kind: "markdown", source: "# Results", outputs: [] },
        {
          kind: "markdown",
          source: "![plot](attachment:plot.png)",
          images: new Map([["plot.png", "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAAB"]]),
          outputs: [],
        },
        {
          kind: "code",
          source: "print(42)",
          outputs: [
            { kind: "text", text: "array fallback" },
            { kind: "text", text: "string fallback" },
            { kind: "text", text: "space fallback" },
            { kind: "text", text: "<IPython.core.display.HTML object>" },
            { kind: "text", text: "42\n" },
            { kind: "text", text: "100%|##########|\ndone\nX ready\n" },
            { kind: "html", text: "<b>Results</b>" },
            {
              kind: "image",
              text: `data:image/svg+xml;charset=utf-8,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg"><g/></svg>')}`,
              fallback: "<graphviz.graphs.Digraph>",
            },
            { kind: "text", text: "cut-off SVG label" },
            {
              kind: "image",
              text: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAAB",
              fallback: "cut-off PNG label",
            },
            {
              kind: "image",
              text: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAAB",
              fallback: "",
            },
            { kind: "text", text: "| a |\n|---|" },
            { kind: "text", text: "plain wins" },
            { kind: "text", text: "**saved markdown**" },
            { kind: "text", text: "<IPython.core.display.Markdown object>" },
            { kind: "text", text: "<IPython.core.display.Markdown object>" },
            { kind: "text", text: "$\\displaystyle x^2$" },
            { kind: "text", text: "$y$" },
            { kind: "text", text: "x**2" },
            { kind: "text", text: "$$\\frac{a}{b}$$" },
            { kind: "text", text: '{"rows":["a","b"]}' },
            { kind: "text", text: "<IPython.core.display.JSON object>" },
            { kind: "text", text: '{"type":"Point","coordinates":[90.4,23.8]}' },
            { kind: "text", text: "<IPython.display.GeoJSON object>" },
            { kind: "text", text: '["a","b"]' },
            { kind: "text", text: "**ready**" },
            { kind: "text", text: "ANSI fallback" },
            { kind: "text", text: "Status: Done\n" },
            { kind: "text", text: "Diagnostic" },
            { kind: "text", text: "Keep this" },
            { kind: "text", text: "Saved result" },
            { kind: "text", text: "Next" },
            { kind: "text", text: "Finished" },
            { kind: "text", text: "Streamed" },
          ],
        },
      ],
    });
    for (const name of ["", "Питон"]) {
      const blank = { nbformat: 4, metadata: { language_info: { name } }, cells: [] };
      expect(openNotebook(bytes(JSON.stringify(blank)))).toMatchObject({ language: "text" });
    }
    const kernelspec = { name: "python3", display_name: "Python 3", language: "python" };
    for (const [metadata, language] of [
      [{ kernelspec }, "python"],
      [{ language_info: { name: "" }, kernelspec }, "python"],
      [{ language_info: { name: "python" }, kernelspec: { language: "r" } }, "python"],
      [{ kernelspec: { name: "Python3" } }, "python"],
      [{ kernelspec: { name: "julia-1.11", display_name: "Julia 1.11" } }, "julia"],
      [{ kernelspec: { name: "Julia" } }, "julia"],
      [{ language_info: { name: "python" }, kernelspec: { name: "julia-1.11" } }, "python"],
      [{ kernelspec: { name: "juliaish-1.0" } }, "text"],
      [{ kernelspec: { name: { toString: null } } }, "text"],
      [{ language_info: { name: { toString: null } }, kernelspec: { language: "r" } }, "r"],
    ] as const) {
      expect(
        openNotebook(bytes(JSON.stringify({ nbformat: 4, metadata, cells: [] }))),
      ).toMatchObject({ language });
    }
    // IPython traceback frames can omit trailing newlines or place ANSI resets after them.
    const failed = openNotebook(
      bytes(
        JSON.stringify({
          nbformat: 4,
          cells: [
            {
              cell_type: "code",
              source: "fail()",
              outputs: [
                {
                  output_type: "error",
                  traceback: [
                    "-----",
                    "ValueError    Traceback (most recent call last)",
                    "Cell In[1], line 4\n----> 4 fail()\n",
                    "Cell In[1], line 2, in fail()\n----> 2     raise ValueError()\n",
                    "ValueError: preview proof",
                  ],
                },
                {
                  output_type: "error",
                  traceback: [
                    "Traceback (most recent call last):\n",
                    "  Cell In[2], line 5\n    fail()\n",
                    "ValueError: preview proof\n",
                  ],
                },
                {
                  output_type: "error",
                  traceback: [
                    "\u001b[31mTraceback (most recent call last):\n\u001b[0m",
                    "\u001b[38:2::255:0:0mCell In[3], line 1\n----> 1 fail()\n\u001b[0m\u001b[39m",
                    "\u001b[31mValueError: preview proof\n\u001b]0;title\u0007",
                    "final entry",
                  ],
                },
                {
                  output_type: "error",
                  ename: "ZeroDivisionError",
                  evalue: "division by zero",
                  traceback: [],
                },
                {
                  output_type: "error",
                  evalue: "\u001b]0;title\u0007\u001b[31mbad input\u001b[0m",
                  traceback: [],
                },
                {
                  output_type: "error",
                  ename: "RuntimeError",
                  evalue: "kernel reset",
                  traceback: ["\u001b[31m\u001b[0m", "  \n"],
                },
              ],
            },
          ],
        }),
      ),
    );
    if (failed.type !== "notebook") throw new Error("Expected notebook");
    expect(failed.cells[0]!.outputs).toEqual([
      {
        kind: "text",
        text: "-----\nValueError    Traceback (most recent call last)\nCell In[1], line 4\n----> 4 fail()\nCell In[1], line 2, in fail()\n----> 2     raise ValueError()\nValueError: preview proof",
      },
      {
        kind: "text",
        text: "Traceback (most recent call last):\n  Cell In[2], line 5\n    fail()\nValueError: preview proof\n",
      },
      {
        kind: "text",
        text: "Traceback (most recent call last):\nCell In[3], line 1\n----> 1 fail()\nValueError: preview proof\nfinal entry",
      },
      { kind: "text", text: "ZeroDivisionError: division by zero" },
      { kind: "text", text: "bad input" },
      { kind: "text", text: "RuntimeError: kernel reset" },
    ]);
    expect(() => openNotebook(bytes('{"nbformat":3,"cells":[]}'))).toThrow(
      expect.objectContaining({ code: "notebook-unsupported" }),
    );
    expect(() =>
      openNotebook(
        bytes(JSON.stringify({ nbformat: 4, cells: Array.from({ length: 501 }, () => ({})) })),
      ),
    ).toThrow(expect.objectContaining({ code: "notebook-unsupported" }));
  });

  it("bounds repeated OpenDocument spreadsheet cells and keeps sheet names and values", async () => {
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:spreadsheet><table:table table:name="Budget"><table:table-row table:number-rows-repeated="999999999"><table:table-cell table:number-columns-repeated="999999999"><text:p>Research<text:s text:c="0"/> &amp; design</text:p></table:table-cell></table:table-row></table:table></office:spreadsheet></office:body></office:document-content>',
    );
    const result = await openDocument(archive, "ods");
    expect(result.type).toBe("ods");
    if (result.type !== "ods") throw new Error("Expected workbook");
    expect(result.sheets[0]!.name).toBe("Budget");
    expect(result.sheets[0]!.truncated).toBe(true);
    expect(result.sheets[0]!.rows).toHaveLength(500);
    expect(result.sheets[0]!.rows[0]).toHaveLength(50);
    expect(result.sheets[0]!.rows[0]![0]).toBe("Research & design");
    for (const invalid of ['table:number-columns-repeated="0"', 'text:c=""', 'text:c="-1"']) {
      const cell = invalid.startsWith("text:")
        ? `<table:table-cell><text:p>A<text:s ${invalid}/>B</text:p></table:table-cell>`
        : `<table:table-cell ${invalid}><text:p>A</text:p></table:table-cell>`;
      archive.file(
        "content.xml",
        `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:spreadsheet><table:table table:name="Budget"><table:table-row>${cell}</table:table-row></table:table></office:spreadsheet></office:body></office:document-content>`,
      );
      await expect(openDocument(archive, "ods")).rejects.toMatchObject({
        code: "repeated-content-invalid",
      });
    }
  });

  it("keeps raised and lowered numbers in ODS cells", async () => {
    // LibreOffice Calc saves a raised or lowered character as a span with an automatic text style.
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:automatic-styles><style:style style:name="T1" style:family="text"><style:text-properties style:text-position="super 58%"/></style:style><style:style style:name="T2" style:family="text"><style:text-properties style:text-position="sub 58%"/></style:style></office:automatic-styles><office:body><office:spreadsheet><table:table table:name="Units"><table:table-row><table:table-cell office:value-type="string"><text:p>10 m<text:span text:style-name="T1">2</text:span></text:p></table:table-cell><table:table-cell office:value-type="string"><text:p>H<text:span text:style-name="T2">2</text:span>O</text:p></table:table-cell></table:table-row></table:table></office:spreadsheet></office:body></office:document-content>',
    );
    const result = await openDocument(archive, "ods");
    if (result.type !== "ods") throw new Error("Expected workbook");
    expect(result.sheets[0]!.rows[0]).toEqual(["10 m²", "H₂O"]);
  });

  it("keeps a raised or lowered ODS number whose span ends in a space", async () => {
    // LibreOffice Calc keeps a space formatted with the number inside the same span.
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:automatic-styles><style:style style:name="T1" style:family="text"><style:text-properties style:text-position="super 58%"/></style:style><style:style style:name="T2" style:family="text"><style:text-properties style:text-position="sub 58%"/></style:style></office:automatic-styles><office:body><office:spreadsheet><table:table table:name="Units"><table:table-row><table:table-cell office:value-type="string"><text:p>10<text:span text:style-name="T1">6 </text:span>requests, H<text:span text:style-name="T2">2 </text:span>gas</text:p></table:table-cell></table:table-row></table:table></office:spreadsheet></office:body></office:document-content>',
    );
    const result = await openDocument(archive, "ods");
    if (result.type !== "ods") throw new Error("Expected workbook");
    expect(result.sheets[0]!.rows[0]).toEqual(["10⁶ requests, H₂ gas"]);
  });

  it("keeps raised and lowered ion charges in ODS cells", async () => {
    // LibreOffice Calc saves a raised charge such as the 2+ of Ca²⁺ as one span with a text style.
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:automatic-styles><style:style style:name="T1" style:family="text"><style:text-properties style:text-position="super 58%"/></style:style><style:style style:name="T2" style:family="text"><style:text-properties style:text-position="sub 58%"/></style:style><style:style style:name="T3" style:family="text"><style:text-properties style:text-position="0% 100%"/></style:style></office:automatic-styles><office:body><office:spreadsheet><table:table table:name="Ions"><table:table-row><table:table-cell office:value-type="string"><text:p>Ca<text:span text:style-name="T1">2+</text:span></text:p></table:table-cell><table:table-cell office:value-type="string"><text:p>Na<text:span text:style-name="T1">+</text:span></text:p></table:table-cell><table:table-cell office:value-type="string"><text:p>SO<text:span text:style-name="T2">4</text:span><text:span text:style-name="T1">2−</text:span></text:p></table:table-cell><table:table-cell office:value-type="string"><text:p>a<text:span text:style-name="T1"><text:span text:style-name="T3">+</text:span></text:span>b</text:p></table:table-cell><table:table-cell office:value-type="string"><text:p>x<text:span text:style-name="T1"><text:span text:style-name="T1">2</text:span><text:span text:style-name="T3">+</text:span></text:span>y</text:p></table:table-cell></table:table-row></table:table></office:spreadsheet></office:body></office:document-content>',
    );
    const result = await openDocument(archive, "ods");
    if (result.type !== "ods") throw new Error("Expected workbook");
    expect(result.sheets[0]!.rows[0]).toEqual(["Ca²⁺", "Na⁺", "SO₄²⁻", "a+b", "x²+y"]);
  });

  it("keeps ODS ruby readings apart from their cell text", async () => {
    const cells = [
      "<text:p><text:ruby><text:ruby-base>漢字</text:ruby-base><text:ruby-text>かんじ</text:ruby-text></text:ruby>の話</text:p>",
      "<text:p><text:ruby><text:ruby-base>東京</text:ruby-base><text:ruby-text> </text:ruby-text></text:ruby></text:p>",
    ].map((paragraph) => `<table:table-cell>${paragraph}</table:table-cell>`);
    const archive = new JSZip().file(
      "content.xml",
      `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:spreadsheet><table:table table:name="Words"><table:table-row>${cells.join("")}</table:table-row></table:table></office:spreadsheet></office:body></office:document-content>`,
    );
    const result = await openDocument(archive, "ods");
    if (result.type !== "ods") throw new Error("Expected workbook");
    expect(result.sheets[0]!.rows[0]).toEqual(["漢字(かんじ)の話", "東京"]);
  });

  // LibreOffice writes every index as the templates it was built from, then the built index.
  const indexes = [
    "table-of-content",
    "illustration-index",
    "table-index",
    "object-index",
    "user-index",
    "alphabetical-index",
    "bibliography",
  ].map(
    (name) =>
      `<text:${name}><text:${name}-source><text:index-title-template>Index</text:index-title-template><text:${name}-entry-template><text:index-entry-text/><text:index-entry-span>: </text:index-entry-span><text:index-entry-page-number/></text:${name}-entry-template></text:${name}-source><text:index-body><text:index-title><text:p>Index</text:p></text:index-title><text:p>Field notes: 1</text:p></text:index-body></text:${name}>`,
  );

  it("leaves out ODP objects on a layer hidden on screen", async () => {
    const ns =
      'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"';
    const frame = (layer: string, words: string) =>
      `<draw:frame draw:layer="${layer}"><draw:text-box><text:p>${words}</text:p></draw:text-box></draw:frame>`;
    const archive = new JSZip()
      .file(
        "styles.xml",
        `<office:document-styles ${ns}><office:styles/><office:master-styles><draw:layer-set><draw:layer draw:name="layout"/><draw:layer draw:name="Draft" draw:display="none"/><draw:layer draw:name="HandoutLayer" draw:display="printer"/></draw:layer-set></office:master-styles></office:document-styles>`,
      )
      .file(
        "content.xml",
        `<office:document-content ${ns}><office:body><office:presentation><draw:page draw:name="page1">${frame("layout", "Visible slide text")}${frame("Draft", "Draft note")}${frame("HandoutLayer", "Printed handout only")}</draw:page></office:presentation></office:body></office:document-content>`,
      );
    const result = await openDocument(archive, "odp");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages.map((page) => page.html)).toEqual(["<p>Visible slide text</p>"]);
  });

  it("shows the words typed on an ODP picture", async () => {
    // Impress saves them inside the picture, and an empty paragraph in a picture without any.
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const picture = (words: string) =>
      `<draw:frame><draw:image xlink:href="Pictures/photo.png" draw:mime-type="image/png">${words}</draw:image></draw:frame>`;
    const archive = new JSZip()
      .file("Pictures/photo.png", png, { base64: true })
      .file(
        "content.xml",
        `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:xlink="http://www.w3.org/1999/xlink"><office:body><office:presentation><draw:page draw:name="page1">${picture("<text:p>North entrance</text:p><text:p>Opens in May</text:p>")}${picture("<text:p/>")}</draw:page></office:presentation></office:body></office:document-content>`,
      );
    const result = await openDocument(archive, "odp");
    if (result.type !== "document") throw new Error("Expected document");
    const image = `<img src="data:image/png;base64,${png}" alt="">`;
    expect(result.pages.map((page) => page.html)).toEqual([
      `${image}<p>North entrance</p><p>Opens in May</p>${image}`,
    ]);
  });

  it("shows each ODP slide's name for a slide name field", async () => {
    // Impress saves the field as the placeholder "<slide-name>" and an unnamed slide as "page2".
    const field = "<loext:page-name>&lt;slide-name&gt;</loext:page-name>";
    const page = (name: string) =>
      `<draw:page draw:name="${name}"><draw:frame><draw:text-box><text:p>Name ${field}</text:p></draw:text-box></draw:frame></draw:page>`;
    const archive = new JSZip().file(
      "content.xml",
      `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:loext="urn:org:documentfoundation:names:experimental:office:xmlns:loext:1.0"><office:body><office:presentation>${page("Intro")}${page("page2")}</office:presentation></office:body></office:document-content>`,
    );
    const result = await openDocument(archive, "odp");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages.map((page) => page.html)).toEqual([
      "<p>Name Intro</p>",
      "<p>Name Slide 2</p>",
    ]);
  });

  it("keeps counting ODP list numbers across adjacent lists until the shape or cell ends", async () => {
    // LibreOffice saves a numbered list from a PowerPoint deck as two lists; Impress shows 1, 2, 3.
    const numbered = (name: string) =>
      `<text:list-style style:name="${name}"><text:list-level-style-number text:level="1" style:num-suffix="." style:num-format="1"/></text:list-style>`;
    const list = (style: string, ...words: string[]) =>
      `<text:list text:style-name="${style}">${words.map((word) => `<text:list-item><text:p>${word}</text:p></text:list-item>`).join("")}</text:list>`;
    const cell = (content: string) => `<table:table-cell>${content}</table:table-cell>`;
    const archive = new JSZip().file(
      "content.xml",
      `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"><office:automatic-styles>${numbered("L2")}${numbered("L3")}${numbered("L7").replace('text:level="1"', 'text:level="1" text:start-value="7"')}</office:automatic-styles><office:body><office:presentation><draw:page draw:name="Plan"><draw:frame><draw:text-box>${list("L2", "First")}${list("L3", "Second", "Third")}<text:p>Note</text:p>${list("L3", "Fresh")}${list("L3", "Fresh too").replace("<text:list ", '<text:list text:continue-numbering="false" ')}${list("L7", "Seven")}</draw:text-box></draw:frame><draw:custom-shape>${list("L3", "Shape")}</draw:custom-shape><draw:frame><table:table><table:table-row>${cell(list("L2", "A"))}${cell(list("L3", "B"))}</table:table-row></table:table></draw:frame></draw:page></office:presentation></office:body></office:document-content>`,
    );
    const result = await openDocument(archive, "odp");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]?.html).toBe(
      '<ol><li><p>First</p></li></ol><ol start="2"><li><p>Second</p></li><li><p>Third</p></li></ol><p>Note</p><ol start="4"><li><p>Fresh</p></li></ol><ol><li><p>Fresh too</p></li></ol><ol start="7"><li><p>Seven</p></li></ol><ol><li><p>Shape</p></li></ol><table><tr><td><ol><li><p>A</p></li></ol></td><td><ol><li><p>B</p></li></ol></td></tr></table>',
    );
  });

  it("restarts ODP list numbers when the number format changes in a text box", async () => {
    // Impress shows 1. 2. then a) b) then 1. for these lists, not 1. 2. then c) d).
    const numbered = (name: string, format: string, suffix: string) =>
      `<text:list-style style:name="${name}"><text:list-level-style-number text:level="1" style:num-suffix="${suffix}" style:num-format="${format}"/></text:list-style>`;
    const list = (style: string, ...words: string[]) =>
      `<text:list text:style-name="${style}">${words.map((word) => `<text:list-item><text:p>${word}</text:p></text:list-item>`).join("")}</text:list>`;
    const archive = new JSZip().file(
      "content.xml",
      `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"><office:automatic-styles>${numbered("L2", "1", ".")}${numbered("L3", "a", ")")}${numbered("L4", "1", ".")}</office:automatic-styles><office:body><office:presentation><draw:page draw:name="Plan"><draw:frame><draw:text-box>${list("L2", "One", "Two")}${list("L3", "Alpha", "Beta")}${list("L4", "Three")}</draw:text-box></draw:frame></draw:page></office:presentation></office:body></office:document-content>`,
    );
    const result = await openDocument(archive, "odp");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]?.html).toBe(
      '<ol><li><p>One</p></li><li><p>Two</p></li></ol><ol type="a"><li data-odf-prefix="" data-odf-suffix=")" data-odf-format="a"><p>Alpha</p></li><li data-odf-prefix="" data-odf-suffix=")" data-odf-format="a"><p>Beta</p></li></ol><ol><li><p>Three</p></li></ol>',
    );
  });

  it("reads odt text and rejects unsupported XML", async () => {
    const archive = new JSZip().file(
      "content.xml",
      `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:text><text:p>Field<text:s text:c="0"/> notes<text:note text:id="ftn1" text:note-class="footnote"><text:note-citation>1</text:note-citation><text:note-body>\n  <text:p>Sourced on site</text:p></text:note-body></text:note> today<text:note text:id="edn1" text:note-class="endnote"><text:note-citation>i</text:note-citation><text:note-body><text:h>Appendix</text:h></text:note-body></text:note></text:p>${indexes.join("")}</office:text></office:body></office:document-content>`,
    );
    const result = await openDocument(archive, "odt");
    expect(result.type).toBe("document");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toContain("Field notes");
    expect(result.pages[0]!.html).toBe(
      `<p>Field notes<sup>1</sup> today<sup>i</sup></p>${"<p>Index</p><p>Field notes: 1</p>".repeat(indexes.length)}<hr><p><sup>1</sup>Sourced on site</p><p><sup>i</sup></p><h2>Appendix</h2>`,
    );
    for (const source of [
      '<!DOCTYPE x [<!ENTITY external SYSTEM "file:///etc/passwd">]><x>&external;</x>',
      '<html><body><p title="<!--">x</p><!DOCTYPE x [<!ENTITY e "boom">]><b title="-->">&e;</b></body></html>',
      '<html><body><p title="<![CDATA[">x</p><!DOCTYPE x [<!ENTITY e "boom">]><b title="]]>">&e;</b></body></html>',
      '<!DOC<!DOCTYPE a>TYPE x [<!EN<!DOCTYPE a>TITY e "boom">]><x>&e;</x>',
      '<?test <![CDATA[ ?><!DOCTYPE html [<!ENTITY e "boom">]><html><body><pre><![CDATA[x]]></pre></body></html>',
      '<?test <!-- ?><!DOCTYPE html [<!ENTITY e "boom">]><html><body><!-- x --></body></html>',
      "<html><body>" + "<!--".repeat(80_000) + "</body></html>",
      "<html><body>" + "<![CDATA[".repeat(80_000) + "</body></html>",
      '<html><body><p prototype="x">x</p></body></html>',
    ]) {
      archive.file("content.xml", source);
      await expect(openDocument(archive, "odt")).rejects.toMatchObject({ code: "xml-invalid" });
    }
  });

  it("leaves Impress slide comments out of the ODP slide", async () => {
    // Impress saves a slide comment as officeooo:annotation and shows it only as a marker.
    const archive = new JSZip().file(
      "content.xml",
      `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:officeooo="http://openoffice.org/2009/office"><office:body><office:presentation><draw:page draw:name="page1"><draw:frame><draw:text-box><text:p>Slide text</text:p></draw:text-box></draw:frame><officeooo:annotation><dc:creator>Alice</dc:creator><dc:date>2026-12-01T10:00:00</dc:date><text:p>Fix this slide</text:p></officeooo:annotation></draw:page></office:presentation></office:body></office:document-content>`,
    );
    const result = await openDocument(archive, "odp");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe("<p>Slide text</p>");
  });

  it("keeps text formatting from the drawing style of an ODP shape", async () => {
    // Impress's Filled and Outlined drawing styles inherit bold text from its Shapes style.
    const ns =
      'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"';
    const archive = new JSZip()
      .file(
        "styles.xml",
        `<office:document-styles ${ns}><office:styles><style:style style:name="Graphic" style:family="graphic"/><style:style style:name="Shapes" style:family="graphic" style:parent-style-name="Graphic"><style:text-properties fo:font-size="18pt" fo:font-weight="bold"/></style:style><style:style style:name="Filled" style:family="graphic" style:parent-style-name="Shapes"><style:graphic-properties draw:fill="gradient"/></style:style><style:style style:name="Filled_20_Blue" style:display-name="Filled Blue" style:family="graphic" style:parent-style-name="Filled"><style:text-properties fo:color="#ffffff"/></style:style></office:styles></office:document-styles>`,
      )
      .file(
        "content.xml",
        `<office:document-content ${ns}><office:automatic-styles><style:style style:name="gr1" style:family="graphic" style:parent-style-name="Filled_20_Blue"><style:graphic-properties fo:min-height="0cm" fo:min-width="0cm"/><style:paragraph-properties style:writing-mode="lr-tb"/></style:style><style:style style:name="gr2" style:family="graphic"><style:text-properties style:text-underline-style="solid" style:text-line-through-style="solid" style:text-position="sub 58%"/></style:style><style:style style:name="P1" style:family="paragraph"><style:text-properties style:text-underline-style="none" style:text-line-through-style="none" style:text-position="0%"/></style:style></office:automatic-styles><office:body><office:presentation><draw:page draw:name="page1"><draw:custom-shape draw:style-name="gr1" draw:layer="layout"><text:p>Filled blue label</text:p><draw:enhanced-geometry draw:type="rectangle"/></draw:custom-shape><draw:custom-shape draw:style-name="gr2"><text:p>Old price</text:p><text:p text:style-name="P1">New price</text:p></draw:custom-shape></draw:page></office:presentation></office:body></office:document-content>`,
      );
    const result = await openDocument(archive, "odp");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<strong><p>Filled blue label</p></strong><p><sub><u><s>Old price</s></u></sub></p><p>New price</p>",
    );
  });

  it("keeps bold from the presentation style of an ODP title", async () => {
    // Impress's Sunset template makes titles bold in its title style, after the style's bullet list.
    const ns =
      'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0"';
    const archive = new JSZip()
      .file(
        "styles.xml",
        `<office:document-styles ${ns}><office:styles><style:style style:name="Sunset-title" style:family="presentation"><style:graphic-properties draw:fill="none"><text:list-style style:name="Sunset-title"><text:list-level-style-bullet text:level="1" text:bullet-char="●"><style:text-properties fo:font-size="45%"/></text:list-level-style-bullet></text:list-style></style:graphic-properties><style:text-properties fo:font-size="33pt" fo:font-style="normal" fo:font-weight="bold"/></style:style></office:styles></office:document-styles>`,
      )
      .file(
        "content.xml",
        `<office:document-content ${ns}><office:automatic-styles><style:style style:name="pr1" style:family="presentation" style:parent-style-name="Sunset-title"><style:graphic-properties fo:min-height="2.5cm"/></style:style></office:automatic-styles><office:body><office:presentation><draw:page draw:name="page1"><draw:frame presentation:style-name="pr1" draw:layer="layout" presentation:class="title"><draw:text-box><text:p>Quarterly results</text:p></draw:text-box></draw:frame></draw:page></office:presentation></office:body></office:document-content>`,
      );
    const result = await openDocument(archive, "odp");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe("<strong><p>Quarterly results</p></strong>");
  });

  it("leaves the code of an ODT script field out of the preview", async () => {
    // Writer saves Insert > Field > Script with its code inline, and shows only a field mark, not the code.
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:script="urn:oasis:names:tc:opendocument:xmlns:script:1.0"><office:body><office:text><text:p>Total <text:script script:language="JavaScript">alert(1)</text:script>end.</text:p><text:p><text:script script:language="JavaScript">alert(2)</text:script></text:p><text:p>Below</text:p></office:text></office:body></office:document-content>',
    );
    const result = await openDocument(archive, "odt");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe("<p>Total end.</p><p><br></p><p>Below</p>");
  });

  it("keeps the prefix, suffix and repeated letters of ODT list numbers, as in 1), (i) and bb)", async () => {
    // LibreOffice saves a Word list numbered "1)" or "(i)" with the brackets as the level's prefix and suffix.
    // Word itself saves lettered levels with style:num-letter-sync: z is followed by aa, bb, cc.
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:automatic-styles><text:list-style style:name="L1"><text:list-level-style-number text:level="1" style:num-suffix=")" style:num-format="1"/></text:list-style><text:list-style style:name="L2"><text:list-level-style-number text:level="1" style:num-prefix="(" style:num-suffix=")" style:num-format="i"/></text:list-style><text:list-style style:name="L3"><text:list-level-style-number text:level="1" style:num-suffix="." style:num-format="a"/></text:list-style><text:list-style style:name="L4"><text:list-level-style-number text:level="1" style:num-suffix=")" style:num-format="a" style:num-letter-sync="true"/></text:list-style></office:automatic-styles><office:body><office:text><text:list text:style-name="L1"><text:list-item><text:p>One</text:p></text:list-item></text:list><text:list text:style-name="L2"><text:list-item><text:p>Two</text:p></text:list-item></text:list><text:list text:style-name="L3"><text:list-item><text:p>Three</text:p></text:list-item></text:list><text:list text:style-name="L4"><text:list-item text:start-value="28"><text:p>Four</text:p></text:list-item></text:list></office:text></office:body></office:document-content>',
    );
    const result = await openDocument(archive, "odt");
    if (result.type !== "document") throw new Error("Expected document");
    // The browser's own markers always end in "."; a level that ends in "." keeps them.
    expect(result.pages[0]!.html).toBe(
      '<ol><li data-odf-prefix="" data-odf-suffix=")" data-odf-format="1"><p>One</p></li></ol><ol type="i"><li data-odf-prefix="(" data-odf-suffix=")" data-odf-format="i"><p>Two</p></li></ol><ol type="a"><li><p>Three</p></li></ol><ol type="a" data-odf-format="aa"><li value="28" data-odf-prefix="" data-odf-suffix=")" data-odf-format="a"><p>Four</p></li></ol>',
    );
  });

  it("shows ODT characters in the Symbol font as the symbols, not private-use boxes", async () => {
    // Writer saves Symbol characters as U+F020 to U+F0FF; a style names the font directly or through
    // a font-face declaration, which can be called something other than the family.
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"><office:font-face-decls><style:font-face style:name="Symbol1" svg:font-family="Symbol" style:font-charset="x-symbol"/></office:font-face-decls><office:automatic-styles><style:style style:name="T1" style:family="text"><style:text-properties fo:font-family="Symbol" style:font-pitch="variable" style:font-charset="x-symbol"/></style:style><style:style style:name="T2" style:family="text"><style:text-properties style:font-name="Symbol1"/></style:style><style:style style:name="T3" style:family="text"><style:text-properties style:font-name="Wingdings"/></style:style></office:automatic-styles><office:body><office:text><text:p text:style-name="Standard">Angle <text:span text:style-name="T1">\uf061</text:span> = 5<text:span text:style-name="T2">\uf0b1</text:span>2 <text:span text:style-name="T2"><text:span text:style-name="T3">\uf061</text:span>\uf0ae</text:span> \uf061</text:p></office:text></office:body></office:document-content>',
    );
    const result = await openDocument(archive, "odt");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p>Angle <span>\u03b1</span> = 5<span>\u00b1</span>2 <span><span>\uf061</span>\u2192</span> \uf061</p>",
    );
  });

  it("keeps the blank lines of empty ODT paragraphs", async () => {
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:automatic-styles><style:style style:name="T1" style:family="text"><style:text-properties text:display="none"/></style:style></office:automatic-styles><office:body><office:text><text:p>Dear team,</text:p><text:p/><text:p><text:soft-page-break/></text:p><text:p><text:bookmark text:name="_GoBack"/></text:p><text:p><text:span text:style-name="T2"/></text:p><text:p><text:span text:style-name="T1">Draft</text:span></text:p><text:p>Thanks</text:p><text:h text:outline-level="1"/></office:text></office:body></office:document-content>',
    );
    const result = await openDocument(archive, "odt");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p>Dear team,</p><p><br></p><p><br></p><p><br></p><p><br></p><p></p><p>Thanks</p><h1><br></h1>",
    );
  });

  it("keeps the blank line after a line break that ends an ODT paragraph", async () => {
    // Writer lays out a paragraph ending in Shift+Enter with one more, empty line; a <br> that ends a block draws nothing.
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"><office:automatic-styles><style:style style:name="T1" style:family="text"><style:text-properties fo:font-weight="bold"/></style:style></office:automatic-styles><office:body><office:text><text:p>Title<text:line-break/></text:p><text:p>Mid<text:line-break/>dle</text:p><text:p><text:span text:style-name="T1">Bold<text:line-break/></text:span></text:p><text:p><text:line-break/></text:p><text:p>A<draw:frame><draw:text-box><text:p>B<text:line-break/></text:p></draw:text-box></draw:frame></text:p></office:text></office:body></office:document-content>',
    );
    const result = await openDocument(archive, "odt");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p>Title<br><br></p><p>Mid<br>dle</p><p><span><strong>Bold<br></strong></span><br></p><p><br><br></p><p>A<p>B<br><br></p></p>",
    );
  });

  it("leaves ODT words without underline or strikethrough when their span turns them off", async () => {
    // T1 is how Writer turns the lines off; T2 is how Word does, by type alone.
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"><office:automatic-styles><style:style style:name="P1" style:family="paragraph" style:parent-style-name="Standard"><style:text-properties style:text-line-through-style="solid" style:text-line-through-type="single" style:text-underline-style="solid" style:text-underline-width="auto" style:text-underline-color="font-color"/></style:style><style:style style:name="T1" style:family="text"><style:text-properties style:text-line-through-style="none" style:text-line-through-type="none" style:text-underline-style="none"/></style:style><style:style style:name="T2" style:family="text"><style:text-properties style:text-line-through-type="none" style:text-underline-type="none"/></style:style></office:automatic-styles><office:body><office:text><text:p text:style-name="P1">Underlined <text:span text:style-name="T1">plain</text:span> end<text:span text:style-name="T2">Word</text:span></text:p><text:p text:style-name="P1">Outer <text:span><text:span text:style-name="T1">nested</text:span></text:span></text:p><text:p text:style-name="P1">word<text:note text:id="ftn1" text:note-class="footnote"><text:note-citation>1</text:note-citation><text:note-body><text:p>note</text:p></text:note-body></text:note></text:p></office:text></office:body></office:document-content>',
    );
    const result = await openDocument(archive, "odt");
    if (result.type !== "document") throw new Error("Expected document");
    // Text decorations reach every descendant in CSS, so plain spans must sit outside <u> and <s> at any depth.
    expect(result.pages[0]!.html).toBe(
      "<p><u><s>Underlined </s></u><span>plain</span><u><s> end</s></u><span>Word</span></p><p><u><s>Outer </s></u><span><span>nested</span></span></p><p><u><s>word</s></u><u><s><sup>1</sup></s></u></p><hr><p><sup>1</sup>note</p>",
    );
  });

  it("keeps ODT frame text out of the formatting of its paragraph, also through a link or its own span", async () => {
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" xmlns:xlink="http://www.w3.org/1999/xlink"><office:automatic-styles><style:style style:name="P2" style:family="paragraph"><style:text-properties fo:font-weight="bold"/></style:style><style:style style:name="T1" style:family="text"><style:text-properties fo:font-style="italic"/></style:style><style:style style:name="P1" style:family="paragraph" style:parent-style-name="Standard"><style:text-properties style:text-underline-style="solid" style:text-underline-width="auto" style:text-underline-color="font-color" fo:font-weight="bold"/></style:style><style:style style:name="fr1" style:family="graphic" style:parent-style-name="Frame"><style:graphic-properties style:vertical-pos="top" style:vertical-rel="paragraph-content" style:horizontal-pos="center" style:horizontal-rel="paragraph-content"/></style:style></office:automatic-styles><office:body><office:text><text:p text:style-name="P1"><draw:frame draw:style-name="fr1" draw:name="Frame1" text:anchor-type="paragraph" svg:width="1.9689in" draw:z-index="0"><draw:text-box fo:min-height="0in"><text:p text:style-name="Frame_20_contents">Inside frame</text:p></draw:text-box></draw:frame>Bold intro tail</text:p><text:p text:style-name="P2">Bold <text:a xlink:type="simple" xlink:href="https://example.com/">link <draw:frame draw:name="F1" text:anchor-type="as-char" svg:width="1in"><draw:text-box><text:p text:style-name="Frame_20_contents">In link</text:p></draw:text-box></draw:frame> more</text:a></text:p><text:p text:style-name="P2">Bold <text:span text:style-name="T1"><draw:frame draw:name="F2" text:anchor-type="as-char" svg:width="1in"><draw:text-box><text:p text:style-name="Frame_20_contents">In span</text:p></draw:text-box></draw:frame></text:span> end</text:p></office:text></office:body></office:document-content>',
    );
    const result = await openDocument(archive, "odt");
    if (result.type !== "document") throw new Error("Expected document");
    // Inside <strong> or <u>, the browser would rebuild them around the frame's own paragraph.
    expect(result.pages[0]!.html).toBe(
      "<p><p>Inside frame</p><strong><u>Bold intro tail</u></strong></p><p><strong>Bold link </strong><p>In link</p><strong> more</strong></p><p><strong>Bold </strong><span><p>In span</p></span><strong> end</strong></p>",
    );
  });

  it("keeps ODT frame text out of the formatting of the span it sits in", async () => {
    // Writer saves a text box anchored as a character inside the span of the text around it.
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"><office:automatic-styles><style:style style:name="T1" style:family="text"><style:text-properties fo:font-style="italic" fo:font-weight="bold"/></style:style><style:style style:name="fr1" style:family="graphic" style:parent-style-name="Frame"><style:graphic-properties style:vertical-pos="top" style:vertical-rel="baseline"/></style:style></office:automatic-styles><office:body><office:text><text:p text:style-name="Standard">Start <text:span text:style-name="T1">bold </text:span><text:span text:style-name="T1"><draw:frame draw:style-name="fr1" draw:name="Frame1" text:anchor-type="as-char" svg:width="2in" draw:z-index="0"><draw:text-box fo:min-height="0.3in"><text:p text:style-name="Standard">Inside frame</text:p></draw:text-box></draw:frame></text:span><text:span text:style-name="T1"><text:s/>after</text:span> end</text:p></office:text></office:body></office:document-content>',
    );
    const result = await openDocument(archive, "odt");
    if (result.type !== "document") throw new Error("Expected document");
    // Inside <strong> or <em>, the browser would rebuild them around the frame's own paragraph.
    expect(result.pages[0]!.html).toBe(
      "<p>Start <span><strong><em>bold </em></strong></span><span><p>Inside frame</p></span><span><strong><em><span data-odf-whitespace> </span>after</em></strong></span> end</p>",
    );
  });

  it("continues ODT numbering past markerless nested lists and inside them", async () => {
    const ns =
      'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"';
    const style =
      '<text:list-style style:name="Numbered"><text:list-level-style-number text:level="1" text:start-value="2" style:num-format="1"/><text:list-level-style-number text:level="2" style:num-format="a"/></text:list-style><text:list-style style:name="Fifth"><text:list-level-style-number text:level="2" text:start-value="5" style:num-format="a"/></text:list-style>';
    const nested =
      "<text:list><text:list-item><text:p>Subitem</text:p></text:list-item></text:list>";
    const archive = new JSZip().file(
      "content.xml",
      `<office:document-content ${ns}><office:automatic-styles>${style}</office:automatic-styles><office:body><office:text>
        <text:list text:style-name="Numbered">
          <text:list-item>${nested}</text:list-item>
          <text:list-item><text:p>Three</text:p></text:list-item>
          <text:list-item>${nested}</text:list-item>
          <text:list-item><text:p>Four</text:p></text:list-item>
        </text:list>
        <text:list text:style-name="Numbered" text:continue-numbering="true" xml:id="second">
          <text:list-item text:start-value="19">${nested}</text:list-item>
          <text:list-item><text:p>Five</text:p></text:list-item>
        </text:list>
        <text:list text:style-name="Numbered" text:continue-list="second" xml:id="third">
          <text:list-item><text:p>Six</text:p></text:list-item>
          <text:list-item text:start-value="7"><text:p>Seven</text:p>${nested}
          </text:list-item>
        </text:list>
        <text:p>Note</text:p>
        <text:list text:style-name="Numbered" text:continue-numbering="true">
          <text:list-item>${nested}</text:list-item>
        </text:list>
        <text:list text:style-name="Numbered">
          <text:list-item>${nested}${nested.replace("<text:list", '<text:list text:style-name="Fifth"')}</text:list-item>
        </text:list>
        <text:list text:style-name="Numbered" text:continue-list="third">
          <text:list-item>${nested}</text:list-item>
          <text:list-item><text:p>Eight</text:p>${nested}</text:list-item>
        </text:list>
      </office:text></office:body></office:document-content>`,
    );
    const result = await openDocument(archive, "odt");
    if (result.type !== "document") throw new Error("Expected document");
    const sublist = '<ol type="a"><li><p>Subitem</p></li></ol>';
    const continuedSublist = (start: number) => sublist.replace("<ol", `<ol start="${start}"`);
    expect(result.pages[0]!.html.replaceAll(/>\s+</g, "><").trim()).toBe(
      `<ol start="3">${sublist}<li><p>Three</p></li>${sublist}<li><p>Four</p></li></ol>` +
        `<ol start="5">${sublist}<li><p>Five</p></li></ol>` +
        `<ol start="6"><li><p>Six</p></li><li value="7"><p>Seven</p>${sublist}</li></ol><p>Note</p>` +
        `<ol start="8">${continuedSublist(2)}</ol>` +
        `<ol start="3">${sublist}${continuedSublist(5)}</ol>` +
        `<ol start="8">${continuedSublist(3)}<li><p>Eight</p>${sublist}</li></ol>`,
    );
  });

  it("starts an ODT sub-list again under a new item when Word marks it as continued", async () => {
    // Word saves text:continue-numbering="true" on every sub-list, also on the first one of an item.
    // The list in the text box shares the style and must not reset the count of the item around it.
    const sublist = (...names: string[]) =>
      `<text:list text:continue-numbering="true">${names.map((name) => `<text:list-item><text:p>${name}</text:p></text:list-item>`).join("")}</text:list>`;
    const box =
      '<draw:frame><draw:text-box><text:list text:style-name="LFO2" text:continue-numbering="true"><text:list-item><text:p>Boxed</text:p></text:list-item></text:list></draw:text-box></draw:frame>';
    const archive = new JSZip().file(
      "content.xml",
      `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"><office:automatic-styles><text:list-style style:name="LFO2"><text:list-level-style-number text:level="1" style:num-format="1"/><text:list-level-style-number text:level="2" style:num-format="i"/></text:list-style></office:automatic-styles><office:body><office:text><text:list text:style-name="LFO2"><text:list-item><text:p>One</text:p>${sublist("a", "b")}<text:p>Note${box}</text:p>${sublist("c")}</text:list-item><text:list-item><text:p>Two</text:p>${sublist("d")}</text:list-item></text:list><text:p>Break</text:p><text:list text:style-name="LFO2" text:continue-numbering="true"><text:list-item>${sublist("e")}</text:list-item><text:list-item><text:p>Three</text:p>${sublist("f")}</text:list-item></text:list></office:text></office:body></office:document-content>`,
    );
    const result = await openDocument(archive, "odt");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html.replace("<ol><li><p>Boxed</p></li></ol>", "")).toBe(
      '<ol><li><p>One</p><ol type="i"><li><p>a</p></li><li><p>b</p></li></ol><p>Note</p><ol start="3" type="i"><li><p>c</p></li></ol></li>' +
        '<li><p>Two</p><ol type="i"><li><p>d</p></li></ol></li></ol><p>Break</p>' +
        '<ol start="3"><ol start="2" type="i"><li><p>e</p></li></ol><li><p>Three</p><ol type="i"><li><p>f</p></li></ol></li></ol>',
    );
  });

  it("hides markers on an ODT list level whose number format is empty, but not on its sub-levels", async () => {
    const ns =
      'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"';
    const archive = new JSZip().file(
      "content.xml",
      `<office:document-content ${ns}><office:automatic-styles>
        <text:list-style style:name="Steps">
          <text:list-level-style-number text:level="1" style:num-format=""/>
          <text:list-level-style-number text:level="2" style:num-format="a"/>
        </text:list-style>
      </office:automatic-styles><office:body><office:text>
        <text:list text:style-name="Steps"><text:list-item><text:p>Note</text:p>
          <text:list><text:list-item><text:p>Letter</text:p></text:list-item></text:list>
        </text:list-item></text:list>
      </office:text></office:body></office:document-content>`.replaceAll(/>\s+</g, "><"),
    );
    const result = await openDocument(archive, "odt");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      '<ul data-odf-unmarked><li><p>Note</p><ol type="a"><li><p>Letter</p></li></ol></li></ul>',
    );
  });

  it("keeps an ODP slide's indented bullets at their own levels", async () => {
    const ns =
      'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"';
    const archive = new JSZip().file(
      "content.xml",
      `<office:document-content ${ns}><office:body><office:presentation><draw:page draw:name="Slide"><draw:frame><draw:text-box>
        <text:list>
          <text:list-item><text:soft-page-break/><text:list>
            <text:list-item><text:p>Indented first</text:p></text:list-item>
            <text:list-item><text:list><text:list-item><text:p>Deep</text:p></text:list-item></text:list></text:list-item>
          </text:list></text:list-item>
          <text:list-item><text:p>Top</text:p></text:list-item>
        </text:list>
      </draw:text-box></draw:frame></draw:page></office:presentation></office:body></office:document-content>`.replaceAll(
        />\s+</g,
        "><",
      ),
    );
    const result = await openDocument(archive, "odp");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages.map((page) => page.html)).toEqual([
      "<ul><ul><li><p>Indented first</p></li><ul><li><p>Deep</p></li></ul></ul><li><p>Top</p></li></ul>",
    ]);
  });

  it("keeps ODT footnote citations inline on styled paragraphs", async () => {
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"><office:automatic-styles><style:style style:name="P1" style:family="paragraph"><style:text-properties fo:font-weight="normal" fo:font-style="normal"/></style:style></office:automatic-styles><office:body><office:text><text:p>Body<text:note text:id="ftn1" text:note-class="footnote"><text:note-citation>1</text:note-citation><text:note-body><text:p text:style-name="P1">Note</text:p></text:note-body></text:note></text:p></office:text></office:body></office:document-content>',
    );
    const result = await openDocument(archive, "odt");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p>Body<sup>1</sup></p><hr><p data-odf-normal-weight data-odf-normal-style><sup>1</sup>Note</p>",
    );
  });

  it("shows the checkboxes of an ODT task list, also on nested and individually ticked items", async () => {
    const ns =
      'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"';
    const archive = new JSZip().file(
      "content.xml",
      `<office:document-content ${ns}><office:automatic-styles>
        <text:list-style style:name="Tasks">
          <text:list-level-style-bullet text:level="1" text:bullet-char="☐"/>
          <text:list-level-style-bullet text:level="2" text:bullet-char="☒"/>
        </text:list-style>
        <text:list-style style:name="Done"><text:list-level-style-bullet text:level="1" text:bullet-char="☑"/></text:list-style>
        <text:list-style style:name="Plain"><text:list-level-style-bullet text:level="1" text:bullet-char="•"/></text:list-style>
      </office:automatic-styles><office:body><office:text>
        <text:list text:style-name="Tasks">
          <text:list-item><text:p>Open</text:p>
            <text:list><text:list-item><text:p>Dropped</text:p></text:list-item></text:list>
          </text:list-item>
          <text:list-item text:style-override="Done"><text:p>Ticked</text:p></text:list-item>
          <text:list-item text:style-override="Plain"><text:p>Bullet</text:p></text:list-item>
        </text:list>
      </office:text></office:body></office:document-content>`.replaceAll(/>\s+</g, "><"),
    );
    const result = await openDocument(archive, "odt");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      '<ul><li data-odf-bullet="☐"><p>Open</p><ul><li data-odf-bullet="☒"><p>Dropped</p></li></ul></li>' +
        '<li data-odf-bullet="☑"><p>Ticked</p></li><li><p>Bullet</p></li></ul>',
    );
  });

  it("keeps an EPUB stylesheet imported with a media type under a linked stylesheet's media", async () => {
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        '<package><manifest><item id="a" href="one.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>',
      )
      .file(
        "one.xhtml",
        '<html><head><link rel="stylesheet" href="book.css" media="screen"/></head><body><p>Text</p></body></html>',
      )
      .file("book.css", '@import url("fonts.css") screen;\nh1{color:blue}')
      .file("fonts.css", '@namespace x "urn:x";x|p{color:red}');
    const page = await (await openEpub(archive)).page(0);
    expect(page.styles).toEqual([
      { css: '@namespace x "urn:x";@media screen{x|p{color:red}}', media: "screen" },
      { css: "\nh1{color:blue}", media: "screen" },
    ]);
  });

  it("reads EPUB chapters whose manifest media type is not lowercase", async () => {
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        '<package><manifest><item id="a" href="one.xhtml" media-type=" Application/XHTML+XML "/></manifest><spine><itemref idref="a"/></spine></package>',
      )
      .file(
        "one.xhtml",
        '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Chapter text</p></body></html>',
      );
    const page = await (await openEpub(archive)).page(0);
    expect(page.html).toContain("Chapter text");
  });

  it("preserves EPUB table column and column group spans", async () => {
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        '<package><manifest><item id="a" href="one.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>',
      )
      .file(
        "one.xhtml",
        '<html xmlns="http://www.w3.org/1999/xhtml"><body><table><colgroup><col span="2" style="width:100px"/><col style="width:300px"/></colgroup><colgroup span="2"/></table></body></html>',
      );
    const page = await (await openEpub(archive)).page(0);
    expect(page.html).toContain(
      '<colgroup><col span="2" style="width:100px"><col style="width:300px"></colgroup><colgroup span="2"></colgroup>',
    );
  });

  it("keeps EPUB table frame and rules", async () => {
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        '<package><manifest><item id="a" href="one.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>',
      )
      .file(
        "one.xhtml",
        '<html xmlns="http://www.w3.org/1999/xhtml"><body><table border="1" frame="hsides" rules="groups"><tbody><tr><td>a</td></tr></tbody></table></body></html>',
      );
    const page = await (await openEpub(archive)).page(0);
    expect(page.html).toContain('<table border="1" frame="hsides" rules="groups">');
  });

  it("renders only the first supported EPUB switch case or its fallback", async () => {
    const math = "http://www.w3.org/1998/Math/MathML";
    const svg = "http://www.w3.org/2000/svg";
    const ops = "http://www.idpf.org/2007/ops";
    const cml = "http://www.xml-cml.org/schema";
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        '<package><manifest><item id="a" href="one.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>',
      )
      .file(
        "one.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="${ops}" xmlns:ops="${ops}"><body>
          <epub:switch>
            <epub:case required-namespace="${math}"><math xmlns="${math}"><mpadded voffset="6pt"><mi>x</mi></mpadded></math></epub:case>
            <epub:case required-namespace="${svg}">skip second match</epub:case>
            <epub:default>skip math fallback</epub:default>
          </epub:switch>
          <ops:switch>
            <ops:case required-namespace="${svg}"><svg xmlns="${svg}"><switch><text>SVG switch</text></switch></svg></ops:case>
            <ops:default>skip SVG fallback</ops:default>
          </ops:switch>
          <epub:switch>
            <epub:case required-namespace="${cml}"><cml xmlns="${cml}">skip CML</cml></epub:case>
            <epub:default><span>CML fallback</span></epub:default>
          </epub:switch>
        </body></html>`,
      );
    const page = await (await openEpub(archive)).page(0);
    expect(page.html).toContain(
      `<math xmlns="${math}"><mpadded voffset="6pt"><mi>x</mi></mpadded></math>`,
    );
    expect(page.html).toContain(
      `<svg xmlns="${svg}"><switch><text>SVG switch</text></switch></svg>`,
    );
    expect(page.html).toContain("<span>CML fallback</span>");
    expect(page.html).not.toContain("skip ");
  });

  it("keeps EPUB ruby readings apart from their base text in titles", async () => {
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
          <item id="b" href="b.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml">第一章 <ruby>漢字<rt>かんじ</rt></ruby>の話</a></li>
          <li><a href="b.xhtml"><ruby><rb>旧</rb><rb>金</rb><rb>山</rb><rtc>San Francisco</rtc></ruby></a></li>
        </ol></nav></body></html>`,
      )
      .file(
        "a.xhtml",
        '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>First.</p></body></html>',
      )
      .file(
        "b.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>第二章 <ruby><rb>東京</rb><rtc><rt>とうきょう</rt></rtc></ruby>と<ruby>京都<rp>(</rp><rt>きょうと</rt><rp>)</rp><rtc>Kyoto</rtc></ruby></h1></body></html>`,
      );
    const book = await openEpub(archive);
    expect(book.contents).toEqual([
      { index: 0, title: "第一章 漢字(かんじ)の話" },
      { index: 1, title: "旧金山(San Francisco)" },
    ]);
    expect((await book.page(1)).title).toBe("第二章 東京(とうきょう)と京都(きょうと)(Kyoto)");
  });

  it("names EPUB chapters from only the matching branch of an epub:switch", async () => {
    const math = "http://www.w3.org/1998/Math/MathML";
    const pi = `<epub:switch><epub:case required-namespace="${math}"><math xmlns="${math}"><mi>π</mi></math></epub:case><epub:default>pi</epub:default></epub:switch>`;
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
          <item id="b" href="b.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml">Digits of ${pi}</a></li>
        </ol></nav></body></html>`,
      )
      .file(
        "a.xhtml",
        '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>First.</p></body></html>',
      )
      .file(
        "b.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><h1>Area and ${pi}</h1></body></html>`,
      );
    const book = await openEpub(archive);
    expect(book.contents).toEqual([{ index: 0, title: "Digits of π" }]);
    expect((await book.page(1)).title).toBe("Area and π");
  });

  it("keeps raised and lowered numbers in EPUB chapter titles", async () => {
    // Pandoc writes H~2~O and m^2^ headings into nav.xhtml as <sub> and <sup>.
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
          <item id="b" href="b.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml">Water is H<sub>2</sub>O</a></li>
          <li><a href="b.xhtml">Area in m<sup>2</sup> and Na<sup>+</sup>, 10<sup>6 </sup>rows</a></li>
        </ol></nav></body></html>`,
      )
      .file("a.xhtml", '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>One.</p></body></html>')
      .file(
        "b.xhtml",
        '<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Area in m<sup>2</sup></h1></body></html>',
      );
    const book = await openEpub(archive);
    expect(book.contents).toEqual([
      { index: 0, title: "Water is H₂O" },
      { index: 1, title: "Area in m² and Na⁺, 10⁶ rows" },
    ]);
    expect((await book.page(1)).title).toBe("Area in m²");
  });

  it("keeps raised and lowered MathML numbers in EPUB chapter titles", async () => {
    // Pandoc writes a $x^2 = 4$ heading into nav.xhtml as MathML, not as <sup>.
    const math = (body: string) =>
      `<math display="inline" xmlns="http://www.w3.org/1998/Math/MathML"><semantics>${body}<annotation encoding="application/x-tex">tex</annotation></semantics></math>`;
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
          <item id="b" href="b.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml">Solving ${math("<mrow><msup><mi>x</mi><mn>2</mn></msup><mo>=</mo><mn>4</mn></mrow>")} for ${math("<msqrt><mn>2</mn></msqrt>")} and ${math("<mfrac><mrow><mi>a</mi><mo>+</mo><mi>b</mi></mrow><mn>2</mn></mfrac>")}</a></li>
          <li><a href="b.xhtml">Terms ${math("<msub><mi>a</mi><mn>1</mn></msub>")}, ${math("<msup><mn>10</mn><mrow><mo>−</mo><mn>3</mn></mrow></msup>")}, ${math("<msup><mi>x</mi><mi>n</mi></msup>")} and ${math("<msup><mi>x</mi><mfrac><mn>1</mn><mn>2</mn></mfrac></msup>")}</a></li>
        </ol></nav></body></html>`,
      )
      .file("a.xhtml", '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>One.</p></body></html>')
      .file(
        "b.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Area in ${math("<msup><mi>m</mi><mn>2</mn></msup>")} of side ${math("<msqrt><mrow><mi>x</mi><mo>+</mo><mn>1</mn></mrow></msqrt>")}</h1></body></html>`,
      );
    const book = await openEpub(archive);
    expect(book.contents).toEqual([
      { index: 0, title: "Solving x²=4 for √2 and (a+b)/2" },
      { index: 1, title: "Terms a₁, 10⁻³, xn and x1/2" },
    ]);
    expect((await book.page(1)).title).toBe("Area in m² of side √(x+1)");
  });

  it("keeps the index of MathML roots in EPUB chapter titles", async () => {
    // Pandoc writes a $\sqrt[3]{125}$ heading into nav.xhtml and the chapter as <mroot>.
    const math = (body: string) =>
      `<math display="inline" xmlns="http://www.w3.org/1998/Math/MathML"><semantics>${body}<annotation encoding="application/x-tex">tex</annotation></semantics></math>`;
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
          <item id="b" href="b.xhtml" media-type="application/xhtml+xml"/>
          <item id="c" href="c.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/><itemref idref="b"/><itemref idref="c"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml">Cube root ${math("<mroot><mn>125</mn><mn>3</mn></mroot>")}</a></li>
          <li><a href="b.xhtml">Fourth root ${math("<mroot><mrow><mi>x</mi><mo>+</mo><mn>1</mn></mrow><mn>4</mn></mroot>")}</a></li>
        </ol></nav></body></html>`,
      )
      .file("a.xhtml", '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>One.</p></body></html>')
      .file(
        "b.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Side ${math("<mroot><mn>125</mn><mn>3</mn></mroot>")}</h1></body></html>`,
      )
      // An index that is itself a root is read once, not once per nesting level per level.
      .file(
        "c.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>${math(
          "<mroot><mn>2</mn>".repeat(40) + "<mn>3</mn>" + "</mroot>".repeat(40),
        )}</h1></body></html>`,
      );
    const book = await openEpub(archive);
    expect(book.contents).toEqual([
      { index: 0, title: "Cube root ³√125" },
      { index: 1, title: "Fourth root ⁴√(x+1)" },
    ]);
    expect((await book.page(1)).title).toBe("Side ³√125");
    expect((await book.page(2)).title).toBe(`${"2".repeat(39)}³√2`);
  });

  it("keeps MathML spaces between words and numbers in EPUB chapter titles", async () => {
    // Pandoc writes $5\,\mathrm{kg}$ and $10\,000$ headings with <mspace width="0.167em"/>.
    const math = (body: string) =>
      `<math display="inline" xmlns="http://www.w3.org/1998/Math/MathML"><semantics><mrow>${body}</mrow><annotation encoding="application/x-tex">tex</annotation></semantics></math>`;
    const kg =
      '<mn>5</mn><mspace width="0.167em" /><mrow><mi mathvariant="normal">k</mi><mi mathvariant="normal">g</mi></mrow>';
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
          <item id="b" href="b.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml">Lifting ${math(kg)} and ${math('<mn>10</mn><mspace width="0.167em" /><mn>000</mn>')} stars</a></li>
          <li><a href="b.xhtml">Case ${math('<mi>x</mi><mo>=</mo><mn>1</mn><mspace width="1em" /><mi>y</mi><mo>=</mo><mn>2</mn>')}</a></li>
        </ol></nav></body></html>`,
      )
      .file("a.xhtml", '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>One.</p></body></html>')
      // \quad and \thinspace keep a space between numbers; a zero, negative or missing width joins, and a space
      // beside an operator is left out, as in the document text.
      .file(
        "b.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>${math(
          '<mn>1</mn><mspace width="1em"/><mn>2</mn><mspace width="thinmathspace"/><mn>3</mn>' +
            '<mspace width="-0.167em"/><mn>4</mn><mspace width="0em"/><mn>5</mn><mspace/><mn>6</mn>' +
            '<mspace width="5e-1em"/><mn>7</mn>',
        )} ${math('<mi>a</mi><mspace width="0.167em"/><mo>+</mo><mspace width="0.167em"/><mi>b</mi>')} ${math('<mi>𝑥</mi><mspace width="1em"/><mi>𝑦</mi>')}</h1></body></html>`,
      );
    const book = await openEpub(archive);
    expect(book.contents).toEqual([
      { index: 0, title: "Lifting 5 kg and 10 000 stars" },
      { index: 1, title: "Case x=1 y=2" },
    ]);
    expect((await book.page(1)).title).toBe("1 2 3456 7 a+b 𝑥 𝑦");
  });

  it("keeps both MathML scripts of a number raised and lowered in EPUB chapter titles", async () => {
    // Pandoc writes $\mathrm{SO}_4^{2-}$ and $x_1^2$ headings into nav.xhtml as <msubsup>.
    const math = (body: string) =>
      `<math display="inline" xmlns="http://www.w3.org/1998/Math/MathML"><semantics>${body}<annotation encoding="application/x-tex">tex</annotation></semantics></math>`;
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml">Sulfate ${math('<msubsup><mrow><mi mathvariant="normal">S</mi><mi mathvariant="normal">O</mi></mrow><mn>4</mn><mrow><mn>2</mn><mo>−</mo></mrow></msubsup>')}, ${math("<msubsup><mi>x</mi><mn>1</mn><mn>2</mn></msubsup>")} and ${math("<msubsup><mi>x</mi><mi>i</mi><mn>2</mn></msubsup>")}</a></li>
        </ol></nav></body></html>`,
      )
      .file(
        "a.xhtml",
        '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>One.</p></body></html>',
      );
    const book = await openEpub(archive);
    expect(book.contents).toEqual([{ index: 0, title: "Sulfate SO₄²⁻, x₁² and xi2" }]);
  });

  it("keeps MathML binomials and matrix rows and cells apart in EPUB chapter titles", async () => {
    // Pandoc writes $\binom{6}{3}$ as a fraction without a bar between stretchy brackets.
    const binomial =
      '<math display="inline" xmlns="http://www.w3.org/1998/Math/MathML"><semantics><mrow><mo stretchy="true" form="prefix">(</mo><mfrac linethickness="0"><mn>6</mn><mn>3</mn></mfrac><mo stretchy="true" form="postfix">)</mo></mrow><annotation encoding="application/x-tex">\\binom{6}{3}</annotation></semantics></math>';
    // Pandoc writes $\begin{pmatrix}1 & 23\\ 4 & 5\end{pmatrix}$ this way.
    const matrix =
      '<math display="inline" xmlns="http://www.w3.org/1998/Math/MathML"><semantics><mrow><mo stretchy="true" form="prefix">(</mo><mtable><mtr><mtd><mn>1</mn></mtd><mtd><mn>23</mn></mtd></mtr><mtr><mtd><mn>4</mn></mtd><mtd><mn>5</mn></mtd></mtr></mtable><mo stretchy="true" form="postfix">)</mo></mrow><annotation encoding="application/x-tex">A</annotation></semantics></math>';
    // Its $\begin{aligned}a &= b\\ c &= d\end{aligned}$ closes the gap before each equals sign.
    const aligned =
      '<math display="inline" xmlns="http://www.w3.org/1998/Math/MathML"><mtable><mtr><mtd columnalign="right" style="text-align: right; padding-right: 0"><mi>a</mi></mtd><mtd columnalign="left" style="text-align: left; padding-left: 0"><mo>=</mo><mi>b</mi></mtd></mtr><mtr><mtd columnalign="right" style="text-align: right; padding-right: 0"><mi>c</mi></mtd><mtd columnalign="left" style="text-align: left; padding-left: 0"><mo>=</mo><mi>d</mi></mtd></mtr></mtable></math>';
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml">Choosing ${binomial} from ${matrix} when ${aligned}</a></li>
        </ol></nav></body></html>`,
      )
      .file(
        "a.xhtml",
        '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>One.</p></body></html>',
      );
    const book = await openEpub(archive);
    expect(book.contents).toEqual([
      { index: 0, title: "Choosing (6 3) from (1 23; 4 5) when a=b; c=d" },
    ]);
  });

  it("ignores formatting whitespace inside MathML scripts in EPUB chapter titles", async () => {
    const power = `<math xmlns="http://www.w3.org/1998/Math/MathML"><msup><mn>10</mn><mrow>
      <mo>−</mo>
      <mn>3</mn>
    </mrow></msup></math>`;
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml">Scale ${power}</a></li>
        </ol></nav></body></html>`,
      )
      .file(
        "a.xhtml",
        '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>One.</p></body></html>',
      );
    const book = await openEpub(archive);
    expect(book.contents).toEqual([{ index: 0, title: "Scale 10⁻³" }]);
  });

  it("leaves MathML annotations out of EPUB chapter titles", async () => {
    const math = (tex: string, body: string) =>
      `<math xmlns="http://www.w3.org/1998/Math/MathML"><semantics>${body}<annotation encoding="application/x-tex">${tex}</annotation></semantics></math>`;
    const energy = math(
      "E=mc^2",
      "<mrow><mi>E</mi><mo>=</mo><mi>m</mi><msup><mi>c</mi><mn>2</mn></msup></mrow>",
    );
    const pi = math("\\pi", "<mi>π</mi>");
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
          <item id="b" href="b.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml">Proof of ${energy}</a></li>
        </ol></nav></body></html>`,
      )
      .file(
        "a.xhtml",
        '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>First.</p></body></html>',
      )
      .file(
        "b.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Area and ${pi}</h1></body></html>`,
      );
    const book = await openEpub(archive);
    expect(book.contents).toEqual([{ index: 0, title: "Proof of E=mc²" }]);
    expect((await book.page(1)).title).toBe("Area and π");
  });

  it("keeps the HTML labels Mermaid and draw.io put in an SVG in EPUB pages and pictures", async () => {
    const label = (html: string) =>
      `<foreignObject width="120" height="42"><div xmlns="http://www.w3.org/1999/xhtml">${html}</div></foreignObject>`;
    const flowchart = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 42">${label('<p style="margin: 0">Show <br/>an error</p><script>alert(1)</script>')}${label('<input value="Field"/>')}<switch><foreignObject requiredExtensions="http://ns.adobe.com/AdobeIllustrator/10.0/"/><text>Artwork</text></switch></svg>`;
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        `<package><manifest><item id="a" href="a.xhtml" media-type="application/xhtml+xml"/><item id="b" href="flow.svg" media-type="image/svg+xml"/></manifest><spine><itemref idref="a"/></spine></package>`,
      )
      .file("flow.svg", flowchart)
      .file(
        "a.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml"><body><img src="flow.svg" alt="Flow"/>${flowchart}</body></html>`,
      );
    const book = await openEpub(archive);
    const { html, assets } = await book.page(0);
    const picture = await (await fetch(assets[0]!)).text();
    for (const url of assets) URL.revokeObjectURL(url);
    expect(html).toContain('<div><p style="margin: 0">Show <br>an error</p></div></foreignObject>');
    // The picture is its own XML document, so its HTML needs a namespace and closed tags.
    const xhtml = 'xmlns="http://www.w3.org/1999/xhtml"';
    expect(picture).toContain(
      `<div ${xhtml}><p style="margin: 0" ${xhtml}>Show <br ${xhtml}/>an error</p></div></foreignObject>`,
    );
    // The preview writes a bare "disabled" on form controls, which would break the whole picture.
    expect(html).toContain('<input value="Field" disabled>');
    expect(picture).not.toContain("<input");
    // Illustrator's private data comes before the artwork in a <switch>. Browsers must still skip it.
    for (const markup of [html, picture]) {
      expect(markup).toContain(
        '<switch><foreignObject requiredExtensions="http://ns.adobe.com/AdobeIllustrator/10.0/"></foreignObject><text>Artwork</text></switch>',
      );
      expect(markup).not.toContain("alert");
    }
  });

  it("leaves the metadata, description and style sheet of an inline SVG out of EPUB chapter titles", async () => {
    // Inkscape saves RDF metadata in every SVG, Sketch a description and Illustrator a style sheet;
    // the page shows none of them.
    const icon = (name: string) =>
      `<svg xmlns="http://www.w3.org/2000/svg" xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:cc="http://creativecommons.org/ns#" xmlns:dc="http://purl.org/dc/elements/1.1/" viewBox="0 0 10 10"><title>${name}</title><desc>Created with Sketch.</desc><metadata><rdf:RDF><cc:Work rdf:about=""><dc:format>image/svg+xml</dc:format></cc:Work></rdf:RDF></metadata><defs><style>.cls-1{fill:none}</style></defs><circle class="cls-1" cx="5" cy="5" r="4"/></svg>`;
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
          <item id="b" href="b.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml">${icon("Star")} Getting started</a></li>
        </ol></nav></body></html>`,
      )
      .file(
        "a.xhtml",
        '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>First.</p></body></html>',
      )
      .file(
        "b.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>${icon("Leaf")} Plants<script>init()</script><noscript>No JS</noscript><template>Tpl</template></h1></body></html>`,
      );
    const book = await openEpub(archive);
    // The SVG's own title names it, as an image's alt text does.
    expect(book.contents).toEqual([{ index: 0, title: "Star Getting started" }]);
    expect((await book.page(1)).title).toBe("Leaf Plants");
  });

  it("keeps the attributes that drawings and book styles need in EPUB pages", async () => {
    // Inkscape marks each text element with xml:space. Cairo glyphs show only with overflow="visible".
    // Without paint-order="stroke" the outline of a Plot label covers its letters.
    // Graphviz <SUP> needs baseline-shift, Visio vertical text writing-mode, Qt thin lines vector-effect.
    // Mermaid 12 box colours need data-look and data-color-id, Pandoc 2.0 to 2.3 line numbers data-line-number.
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        `<package><manifest><item id="a" href="a.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>`,
      )
      .file(
        "a.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml"><body><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 20"><text xml:space="preserve" x="0" y="15"><tspan x="0" y="15">Total:    42</tspan></text><symbol overflow="visible" id="glyph0-1"><path d="M 1 -6 L 7 0 Z"/></symbol><g stroke="white" paint-order="stroke" font-variant="tabular-nums"><text>Tokyo</text></g><text baseline-shift="super">6</text><text writing-mode="tb-rl">DataStore</text><path vector-effect="non-scaling-stroke" d="M0,0 L10,10"/><g data-look="neo" data-color-id="color-0"><path d="M0 0H9"/></g></svg><pre><code><a class="sourceLine" data-line-number="10">x = 1</a></code></pre><a data-epub-index="7">Note</a></body></html>`,
      );
    const book = await openEpub(archive);
    const { html } = await book.page(0);
    expect(html).toContain(
      '<text x="0" y="15" xml:space="preserve"><tspan x="0" y="15">Total:    42</tspan></text>',
    );
    expect(html).toContain('<symbol id="glyph0-1" overflow="visible">');
    expect(html).toMatch(/<g [^>]*paint-order="stroke"/);
    expect(html).toMatch(/<g [^>]*font-variant="tabular-nums"/);
    expect(html).toContain('<text baseline-shift="super">6</text>');
    expect(html).toContain('<text writing-mode="tb-rl">DataStore</text>');
    expect(html).toMatch(/<path [^>]*vector-effect="non-scaling-stroke"/);
    expect(html).toContain('<g data-look="neo" data-color-id="color-0">');
    expect(html).toContain('<a class="sourceLine" data-line-number="10">');
    // The reader follows links by its own data-epub-* attributes, so a book must not set them.
    expect(html).toContain("<a>Note</a>");
  });

  it("names an EPUB chapter from the alt text of an image heading", async () => {
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
          <item id="b" href="b.xhtml" media-type="application/xhtml+xml"/>
          <item id="img" href="prologue.png" media-type="image/png"/>
        </manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml">One</a></li>
        </ol></nav></body></html>`,
      )
      .file("a.xhtml", "<html><body><p>First.</p></body></html>")
      .file(
        "b.xhtml",
        `<html xmlns="http://www.w3.org/1999/xhtml"><head><title></title></head><body>
          <h1><img src="prologue.png" alt="Prologue"/></h1><p>It began at night.</p>
        </body></html>`,
      );
    const book = await openEpub(archive);
    // The chapter picker reads these three in order: the chapter's contents title, the page title
    // of the open chapter, then "Chapter N". The second chapter is missing from the contents.
    expect(book.contents).toEqual([{ index: 0, title: "One" }]);
    expect(book.chapters[1]?.title).toBeUndefined();
    expect((await book.page(1)).title).toBe("Prologue");
  });

  it("names EPUB contents links by the elements their aria-labelledby references", async () => {
    const archive = new JSZip()
      .file("META-INF/container.xml", '<container><rootfile full-path="book.opf"/></container>')
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
          <item id="b" href="b.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml" aria-labelledby="route north" aria-label="Map"><img alt="Map"/></a></li>
          <li><a href="b.xhtml" aria-labelledby="missing" aria-label="South">Map</a></li>
          <li><a href="a.xhtml#more" aria-labelledby="named">More</a></li>
        </ol></nav><span id="north">North</span><img id="route" aria-hidden="true" alt="Route"/>
        <span id="named" aria-label="Appendix">Ignored</span></body></html>`,
      )
      .file("a.xhtml", '<html><body><p id="more">First</p></body></html>')
      .file("b.xhtml", "<html><body>Second</body></html>");
    const book = await openEpub(archive);
    expect(book.contents).toEqual([
      { index: 0, title: "Route North" },
      { index: 1, title: "South" },
      { index: 0, anchor: "more", title: "Appendix" },
    ]);
    expect(book.chapters[0]?.title).toBe("Route North");
  });

  it("leaves aria-hidden icon text out of EPUB contents titles", async () => {
    // Material Symbols draws "menu_book" as an icon; the link's accessible name is "Chapter One".
    const archive = new JSZip()
      .file("META-INF/container.xml", '<container><rootfile full-path="book.opf"/></container>')
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml"><span aria-hidden="true" class="icon">menu_book</span> Chapter One</a></li>
        </ol></nav></body></html>`,
      )
      .file("a.xhtml", "<html><body><p>First</p></body></html>");
    const book = await openEpub(archive);
    expect(book.contents).toEqual([{ index: 0, title: "Chapter One" }]);
  });

  it("keeps hidden text inside a hidden element that names an EPUB contents link", async () => {
    const archive = new JSZip()
      .file("META-INF/container.xml", '<container><rootfile full-path="book.opf"/></container>')
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml" aria-labelledby="r">Map</a></li>
        </ol></nav><span id="r" aria-hidden="true">Route <b aria-hidden="true">North</b></span></body></html>`,
      )
      .file("a.xhtml", "<html><body><p>First</p></body></html>");
    const book = await openEpub(archive);
    expect(book.contents).toEqual([{ index: 0, title: "Route North" }]);
  });

  it("keeps a line break in an EPUB contents label as a space", async () => {
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
          <item id="b" href="b.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml">Chapter One<br/>The Beginning</a></li>
        </ol></nav></body></html>`,
      )
      .file("a.xhtml", "<html><body><p>First.</p></body></html>")
      .file("b.xhtml", "<html><body><h1>Chapter Two<br/>The Storm</h1></body></html>");
    const book = await openEpub(archive);
    expect(book.contents).toEqual([{ index: 0, title: "Chapter One The Beginning" }]);
    expect(book.chapters[0]?.title).toBe("Chapter One The Beginning");
    expect((await book.page(1)).title).toBe("Chapter Two The Storm");
  });

  it("cuts long EPUB titles before a flag or joined emoji that crosses the limit", async () => {
    const flagged = `${"a".repeat(118)}🇯🇵 tail`;
    const family = `${"b".repeat(117)}👨‍👩‍👧 tail`;
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        `<package><manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
          <item id="b" href="b.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>`,
      )
      .file(
        "nav.xhtml",
        `<html xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
          <li><a href="a.xhtml">${flagged}</a></li>
        </ol></nav></body></html>`,
      )
      .file("a.xhtml", "<html><body><p>First.</p></body></html>")
      .file("b.xhtml", `<html><body><h1>${family}</h1></body></html>`);
    const book = await openEpub(archive);
    expect(book.contents).toEqual([{ index: 0, title: "a".repeat(118) }]);
    expect((await book.page(1)).title).toBe("b".repeat(117));
  });

  it("applies an EPUB stylesheet imported with a supports() condition", async () => {
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        '<package><manifest><item id="a" href="one.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>',
      )
      .file(
        "one.xhtml",
        '<html><head><link rel="stylesheet" href="book.css"/></head><body><p>Text</p></body></html>',
      )
      .file("book.css", '@import "grid.css" supports(display: grid) screen;')
      .file("grid.css", '@import "print.css" supports(not (display: flex)) print;p{display:grid}')
      .file("print.css", "p{color:black}");
    const page = await (await openEpub(archive)).page(0);
    expect(page.styles).toEqual([
      {
        css: "@supports (display: grid){@supports (not (display: flex)){@media print{p{color:black}}}}",
        media: "screen",
      },
      { css: "@supports (display: grid){p{display:grid}}", media: "screen" },
    ]);
  });

  it("applies an EPUB stylesheet imported into a cascade layer", async () => {
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        '<package><manifest><item id="a" href="one.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>',
      )
      .file(
        "one.xhtml",
        '<html><head><link rel="stylesheet" href="book.css"/></head><body><p>Text</p></body></html>',
      )
      .file(
        "book.css",
        '@layer grid, base;\n@import "base.css" layer(base);\n@import "grid.css" layer supports(display: grid) screen;\n@import url("base.css")layer(base)screen;\n@import "base.css" layer(grid)supports(display: grid);\n@import "base.css" layer(wide)(min-width: 1px);',
      )
      .file("base.css", "p{color:navy}")
      .file("grid.css", '@layer/* ; { */cell;@import "cell.css" print;p{display:grid}')
      .file("cell.css", "p{margin:0}");
    const page = await (await openEpub(archive)).page(0);
    expect(page.styles).toEqual([
      { css: "@layer grid, base;", media: "" },
      { css: "@layer base{p{color:navy}}", media: "" },
      {
        css: "@supports (display: grid){@layer --t3-epub-anonymous-0{@layer/* ; { */cell;}}",
        media: "screen",
      },
      {
        css: "@supports (display: grid){@layer --t3-epub-anonymous-0{@media print{p{margin:0}}}}",
        media: "screen",
      },
      {
        css: "@supports (display: grid){@layer --t3-epub-anonymous-0{p{display:grid}}}",
        media: "screen",
      },
      { css: "@layer base{p{color:navy}}", media: "screen" },
      { css: "@supports (display: grid){@layer grid{p{color:navy}}}", media: "" },
      { css: "@layer wide{p{color:navy}}", media: "(min-width: 1px)" },
    ]);
  });

  it("reads EPUB stylesheets with many comments before a malformed @namespace without backtracking", async () => {
    const css = `@namespace x "urn:x";${"/* a */ ".repeat(3000)}@namespace`;
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        '<package><manifest><item id="a" href="one.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>',
      )
      .file(
        "one.xhtml",
        '<html><head><link rel="stylesheet" href="book.css"/></head><body><p>Text</p></body></html>',
      )
      .file("book.css", css);
    const page = await (await openEpub(archive)).page(0);
    expect(page.styles).toEqual([{ css, media: "" }]);
  });

  it("keeps EPUB data URL images and fonts that declare MIME parameters", async () => {
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==";
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        '<package><manifest><item id="a" href="one.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>',
      )
      .file(
        "one.xhtml",
        `<html><head><link rel="stylesheet" href="book.css"/></head><body><img alt="Kept" src="data:image/png;charset=utf-8;base64,${png}"/><img alt="Not base64" src="data:image/png;charset=utf-8,${png}"/><img alt="SVG" src="data:image/svg+xml;charset=utf-8;base64,PHN2Zz4="/></body></html>`,
      )
      .file(
        "book.css",
        '@font-face{src:url("data:font/woff2;charset=utf-8;base64,d09GMgAAAAAAAAAA")}',
      );
    const page = await (await openEpub(archive)).page(0);
    expect(page.assets).toHaveLength(1);
    expect(page.html).toContain(`alt="Kept" src="${page.assets[0]}"`);
    expect(page.html).toContain("Not base64SVG");
    expect(page.styles).toEqual([
      { css: '@font-face{src:url("data:font/woff2;base64,d09GMgAAAAAAAAAA")}', media: "" },
    ]);
    URL.revokeObjectURL(page.assets[0]!);
  });

  it("keeps EPUB data URL images with fragments or percent-encoded base64", async () => {
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==";
    const encoded = encodeURIComponent(png);
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        '<package><manifest><item id="a" href="one.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>',
      )
      .file(
        "one.xhtml",
        `<html><head><link rel="stylesheet" href="book.css"/></head><body>` +
          `<img alt="Fragment" src="data:image/png;base64,${png}#icon"/>` +
          `<img alt="Encoded" src="data:image/png; base64 ,${encoded}"/>` +
          `</body></html>`,
      )
      .file("book.css", `.bg{background:url("data:image/png;base64,${png}#iefix")}`);
    const page = await (await openEpub(archive)).page(0);
    const fragment = /alt="Fragment" src="([^"]+)"/.exec(page.html)?.[1];
    const encodedSrc = /alt="Encoded" src="([^"]+)"/.exec(page.html)?.[1];
    expect(page.assets).toHaveLength(2);
    expect(page.assets).toEqual(expect.arrayContaining([fragment, encodedSrc]));
    expect(page.styles).toEqual([{ css: `.bg{background:url("${fragment}")}`, media: "" }]);
    for (const url of page.assets) URL.revokeObjectURL(url);
  });

  it("keeps an EPUB video poster given as a data URL", async () => {
    const jpeg = Buffer.from(
      "ffd8ffe000104a46494600010100000100010000ffc0000b080001000101011100ffd9",
      "hex",
    ).toString("base64");
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        '<package><manifest><item id="a" href="one.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>',
      )
      .file("clip.mp4", new Uint8Array([0, 0, 0, 8, 0x66, 0x74, 0x79, 0x70]))
      .file(
        "one.xhtml",
        `<html><body><video src="clip.mp4" poster="data:image/jpeg;base64,${jpeg}"></video></body></html>`,
      );
    const page = await (await openEpub(archive)).page(0);
    const poster = /poster="([^"]+)"/.exec(page.html)?.[1];
    expect(poster).toBeDefined();
    expect(page.assets).toContain(poster);
    for (const url of page.assets) URL.revokeObjectURL(url);
  });

  it("shows an EPUB object image given as a data URL", async () => {
    const jpeg = Buffer.from(
      "ffd8ffe000104a46494600010100000100010000ffc0000b080001000101011100ffd9",
      "hex",
    ).toString("base64");
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        '<package><manifest><item id="a" href="one.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>',
      )
      .file(
        "one.xhtml",
        `<html><body><object data="data:image/jpeg;base64,${jpeg}" type="image/jpeg">Map</object></body></html>`,
      );
    const page = await (await openEpub(archive)).page(0);
    const src = /<img[^>]* src="([^"]+)"/.exec(page.html)?.[1];
    expect(src).toBeDefined();
    expect(page.assets).toContain(src);
    expect(page.html).toContain('alt="Map"');
    for (const url of page.assets) URL.revokeObjectURL(url);
  });

  it("keeps EPUB audio and video sources given as data URLs", async () => {
    const wav = Buffer.from("524946462400000057415645", "hex").toString("base64");
    const mp4 = Buffer.from("000000106674797069736f6d00000000", "hex").toString("base64");
    const m4a = Buffer.from("00000010667479704d34412000000000", "hex").toString("base64");
    const ogg = Buffer.from("4f67675300020000", "hex").toString("base64");
    const webm = Buffer.from("1a45dfa39f42868101", "hex").toString("base64");
    const mp3 = Buffer.from("49443303000000000000", "hex").toString("base64");
    const mp3Frame = Buffer.from("fffb9000", "hex").toString("base64");
    const webp = Buffer.from("524946462400000057454250", "hex").toString("base64");
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        '<package><manifest><item id="a" href="one.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>',
      )
      .file(
        "one.xhtml",
        `<html><body>
          <audio id="direct" src="data:audio/wav;base64,${wav}"></audio>
          <audio id="source"><source src="data:audio/x-wav;base64,${wav}" type="audio/wave"/><source src='data:audio/ogg; codecs="opus";base64,${ogg}'/><source src="data:audio/webm;base64,${webm}"/><source src="data:audio/mp3;base64,${mp3}"/><source src="data:audio/mpeg;base64,${mp3Frame}"/><source src="data:audio/x-m4a;base64,${m4a}"/><source src="data:audio/wav;base64,${webp}"/><source src="data:audio/wav;base64,${mp4}"/><source src="data:text/html;base64,PGI+eDwvYj4="/><source src="data:audio/wav,RIFF0000WAVE"/></audio>
          <video id="clip" src="data:video/mp4;codecs=avc1.42E01E%2Cmp4a.40.2;base64,${mp4}"><source src="data:video/webm;base64,${webm}"/></video>
        </body></html>`,
      );
    const page = await (await openEpub(archive)).page(0);
    expect(page.assets).toHaveLength(9);
    expect(page.html).toContain(`<audio id="direct" src="${page.assets[0]}" controls></audio>`);
    expect(page.html).toContain(`<source type="audio/wav" src="${page.assets[1]}">`);
    expect(page.html).toContain(
      `<video id="clip" src="${page.assets[7]}" controls playsinline><source src="${page.assets[8]}"></video>`,
    );
    expect(page.html.match(/<source\b/g)).toHaveLength(7);
    const types = await Promise.all(
      page.assets.map(async (url) => (await fetch(url)).headers.get("Content-Type")),
    );
    expect(types).toEqual([
      "audio/wav",
      "audio/wav",
      "audio/ogg",
      "audio/webm",
      "audio/mpeg",
      "audio/mpeg",
      "audio/mp4",
      "video/mp4",
      "video/webm",
    ]);
    for (const url of page.assets) URL.revokeObjectURL(url);
  });

  it("keeps EPUB data URL images declared as image/jpg", async () => {
    const jpeg = Buffer.from(
      "ffd8ffe000104a46494600010100000100010000ffc0000b080001000101011100ffd9",
      "hex",
    ).toString("base64");
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        '<package><manifest><item id="a" href="one.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>',
      )
      .file(
        "one.xhtml",
        `<html><body><img alt="Photo" src="data:image/jpg;base64,${jpeg}"/></body></html>`,
      );
    const page = await (await openEpub(archive)).page(0);
    expect(page.assets).toHaveLength(1);
    expect(page.html).toContain(`alt="Photo" src="${page.assets[0]}"`);
    URL.revokeObjectURL(page.assets[0]!);
  });

  it("opens a spine image chapter whose manifest type is image/jpg", async () => {
    const jpeg = Buffer.from(
      "ffd8ffe000104a46494600010100000100010000ffc0000b080001000101011100ffd9",
      "hex",
    );
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        '<package><manifest><item id="page" href="page.jpg" media-type="image/jpg"/></manifest><spine><itemref idref="page"/></spine></package>',
      )
      .file("page.jpg", jpeg);
    const page = await (await openEpub(archive)).page(0);
    expect(page.imagePage).toBe(true);
    expect(page.html).toBe(`<img src="${page.assets[0]}" alt="">`);
    expect(page.fixed).toEqual({ width: 1, height: 1 });
    URL.revokeObjectURL(page.assets[0]!);
  });

  it("renders image/jpg manifest resources without extensions and matching objects", async () => {
    const jpeg = Buffer.from(
      "ffd8ffe000104a46494600010100000100010000ffc0000b080001000101011100ffd9",
      "hex",
    );
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        '<package><manifest><item id="a" href="one.xhtml" media-type="application/xhtml+xml"/><item id="cover" href="cover" media-type="image/jpg"/><item id="banner" href="banner.jpg" media-type="image/jpg"/></manifest><spine><itemref idref="a"/></spine></package>',
      )
      .file(
        "one.xhtml",
        '<html><body><img alt="Cover" src="cover"/><object data="banner.jpg" type="image/jpg">Fallback</object></body></html>',
      )
      .file("cover", jpeg)
      .file("banner.jpg", jpeg);
    const page = await (await openEpub(archive)).page(0);
    expect(page.assets).toHaveLength(2);
    expect(page.html).toContain(`alt="Cover" src="${page.assets[0]}"`);
    expect(page.html).toContain(`alt="Fallback" src="${page.assets[1]}"`);
    expect(page.html).not.toContain(">Fallback<");
    for (const url of page.assets) URL.revokeObjectURL(url);
  });

  it("keeps EPUB data URL fonts declared with legacy font types", async () => {
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        '<package><manifest><item id="a" href="one.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>',
      )
      .file(
        "one.xhtml",
        '<html><head><link rel="stylesheet" href="book.css"/></head><body><p>Text</p></body></html>',
      )
      .file(
        "book.css",
        '@font-face{src:url("data:application/x-font-woff;charset=utf-8;base64,d09GRgAAAAAAAAAA"),url("data:font/truetype;charset=utf-8;base64,AAEAAAAAAAAAAAAA"),url("data:font/opentype;base64,T1RUTwAAAAAAAAAA")}',
      );
    const page = await (await openEpub(archive)).page(0);
    expect(page.styles).toEqual([
      {
        css: '@font-face{src:url("data:font/woff;base64,d09GRgAAAAAAAAAA"),url("data:font/ttf;base64,AAEAAAAAAAAAAAAA"),url("data:font/otf;base64,T1RUTwAAAAAAAAAA")}',
        media: "",
      },
    ]);
  });

  it("keeps EPUB data URL fonts and images labelled application/octet-stream", async () => {
    // Fontello's embedded CSS labels its icon font this way; browsers sniff generic data URLs.
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==";
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        '<package><manifest><item id="a" href="one.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>',
      )
      .file(
        "one.xhtml",
        `<html><head><link rel="stylesheet" href="book.css"/></head><body><img alt="Kept" src="data:application/octet-stream;base64,${png}"/></body></html>`,
      )
      .file(
        "book.css",
        "@font-face{src:url('data:application/octet-stream;base64,d09GRgAAAAAAAAAA') format('woff')}",
      );
    const page = await (await openEpub(archive)).page(0);
    expect(page.assets).toHaveLength(1);
    expect(page.html).toContain(`alt="Kept" src="${page.assets[0]}"`);
    expect(page.styles).toEqual([
      {
        css: "@font-face{src:url(\"data:font/woff;base64,d09GRgAAAAAAAAAA\") format('woff')}",
        media: "",
      },
    ]);
    URL.revokeObjectURL(page.assets[0]!);
  });

  it("reads EPUB chapters in spine order and removes active and remote content", async () => {
    const reversedList = '<ol reversed="reversed"><li>First</li><li>Second</li><li>Third</li></ol>';
    const metadata = Buffer.alloc(65_537);
    metadata.set([0xff, 0xe2, 0xff, 0xff]);
    const jpeg = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      ...Array.from({ length: 5 }, () => metadata),
      Buffer.from([0xff, 0xc0, 0, 11, 8, 0, 35, 0, 33]),
    ]);
    const archive = new JSZip()
      .file("Book/logo.jpg", jpeg)
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="Book/book.opf"/></rootfiles></container>',
      )
      .file(
        "Book/book.opf",
        '<package><manifest><item id="a" href="one.xhtml" media-type="application/xhtml+xml"/><item id=" b " href="two&amp;&#x26;&#38;.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref=" b "/><itemref idref=" a "/></spine></package>',
      )
      .file(
        "Book/one.xhtml",
        `<html><head><title>${"a".repeat(119)}🚀</title></head><body><h1>First chapter</h1>${reversedList}<img src="cover.png" alt="Cover"/><img src="logo.jpg" alt="Logo"/><img src="https://example.com/tracker.png"/><script>alert(1)</script><style>@import "https://example.com/style.css";</style></body></html>`,
      )
      .file(
        "Book/two&&&.xhtml",
        '<?xml-stylesheet href="a<b.css"?><!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.1//EN" "http://www.w3.org/TR/xhtml11/DTD/xhtml11.dtd"><html><head><title>Second</title></head><body><h1>Second chapter</h1><p>A&nbsp;B &copy; &mdash; &NotEqualTilde; &amp;lt;</p><p>Run <tt>make install</tt> with <acronym title="GNU Compiler Collection">GCC</acronym>.</p><center><p>Archive <strike>draft</strike> edition</p></center><pre><![CDATA[Use &amp; and &lt; literally]]></pre><pre><![CDATA[<!DOCTYPE html><!ENTITY author "Ada">]]></pre><!-- <!ENTITY note "x"> --><img src="cover.png" alt="&lt; &copy; &NotEqualTilde;"/></body></html>',
      )
      .file(
        "Book/cover.png",
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==",
          "base64",
        ),
      );
    const book = await openEpub(archive);
    const first = await book.page(0);
    const second = await book.page(1);
    expect([first.title, second.title]).toEqual(["Second", "a".repeat(119)]);
    expect(first.html).toContain("A\u00a0B © — ≂̸ &amp;lt;");
    expect(first.html).toContain(
      '<p>Run <tt>make install</tt> with <acronym title="GNU Compiler Collection">GCC</acronym>.</p>',
    );
    expect(first.html).toContain("<center><p>Archive <strike>draft</strike> edition</p></center>");
    expect(first.html).toContain("<pre>Use &amp;amp; and &amp;lt; literally</pre>");
    expect(first.html).toContain(
      "<pre>&lt;!DOCTYPE html&gt;&lt;!ENTITY author &quot;Ada&quot;&gt;</pre>",
    );
    expect(first.html).toContain('alt="&lt; © ≂̸"');
    expect(second.html).toContain(reversedList);
    expect(second.html).toContain(`src="${second.assets[0]}"`);
    expect(second.html).toContain(`alt="Logo" src="${second.assets[1]}"`);
    const image = await fetch(second.assets[0]!);
    expect(image.headers.get("Content-Type")).toBe("image/png");
    for (const url of [...first.assets, ...second.assets]) URL.revokeObjectURL(url);
    expect(second.html).not.toMatch(/https:|script|alert/);
  });
});

describe("resolveEditorSelectedLineRange", () => {
  it("converts single, multi-line, trailing-column-0, backward, and multi selections", () => {
    expect(resolveEditorSelectedLineRange(undefined, 10)).toBeNull();
    expect(
      resolveEditorSelectedLineRange(
        [{ start: { line: 2, character: 4 }, end: { line: 2, character: 4 } }],
        10,
      ),
    ).toBeNull();
    expect(
      resolveEditorSelectedLineRange(
        [{ start: { line: 0, character: 2 }, end: { line: 0, character: 9 } }],
        10,
      ),
    ).toEqual({ startLine: 1, endLine: 1 });
    expect(
      resolveEditorSelectedLineRange(
        [{ start: { line: 1, character: 0 }, end: { line: 4, character: 0 } }],
        10,
      ),
    ).toEqual({ startLine: 2, endLine: 4 });
    expect(
      resolveEditorSelectedLineRange(
        [{ start: { line: 5, character: 3 }, end: { line: 2, character: 1 } }],
        10,
      ),
    ).toEqual({ startLine: 3, endLine: 6 });
    expect(
      resolveEditorSelectedLineRange(
        [
          { start: { line: 1, character: 0 }, end: { line: 2, character: 5 } },
          { start: { line: 6, character: 1 }, end: { line: 7, character: 0 } },
        ],
        10,
      ),
    ).toEqual({ startLine: 2, endLine: 7 });
  });
});

describe("unlockOpenDocument", () => {
  const fixture = NodeFS.readFileSync(
    new URL("../../../test/fixtures/file-passwords/locked.odt", import.meta.url),
  );

  it("unlocks the fixture identically with and without crypto.subtle, and rejects wrong passwords", async () => {
    const load = () => JSZip.loadAsync(fixture);
    const native = await load();
    await unlockOpenDocument(native, "open me");
    const expected = await native.file("content.xml")?.async("uint8array");
    expect(expected?.byteLength).toBeGreaterThan(0);

    vi.stubGlobal("crypto", undefined);
    try {
      const fallback = await load();
      await unlockOpenDocument(fallback, "open me");
      expect(await fallback.file("content.xml")?.async("uint8array")).toEqual(expected);
    } finally {
      vi.unstubAllGlobals();
    }

    await expect(unlockOpenDocument(await load(), "wrong")).rejects.toMatchObject({
      code: "password-incorrect",
    });
  });
});
