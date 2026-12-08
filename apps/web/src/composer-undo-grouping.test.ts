import { getSchema } from "@tiptap/core";
import { history, redo, undo } from "@tiptap/pm/history";
import { EditorState, TextSelection, type Transaction } from "@tiptap/pm/state";
import StarterKit from "@tiptap/starter-kit";
import { describe, expect, it } from "vite-plus/test";

import {
  ComposerImageHistoryStep,
  extractComposerImageHistoryChanges,
  type ComposerImageHistoryChange,
  type RetainedComposerImage,
} from "./composer-image-history";
import {
  COMPOSER_UNDO_GROUP_DELAY,
  type ComposerChangeKind,
  groupUndoByChangeKind,
  markAsClipboardEdit,
} from "./composer-undo-grouping";

const schema = getSchema([StarterKit]);

function composer(text = "") {
  let clock = 0;
  let previous: ComposerChangeKind | null = null;
  let state = EditorState.create({
    schema,
    doc: schema.node("doc", null, [
      schema.node("paragraph", null, text ? [schema.text(text)] : []),
    ]),
    plugins: [history({ newGroupDelay: COMPOSER_UNDO_GROUP_DELAY })],
  });
  const imageChanges: ComposerImageHistoryChange[][] = [];
  const dispatch = (tr: Transaction) => {
    tr.setTime(clock);
    previous = groupUndoByChangeKind(tr, previous);
    state = state.apply(tr);
    if (tr.getMeta("history$") != null) {
      const changes = extractComposerImageHistoryChanges([tr]);
      if (changes.length > 0) imageChanges.push(changes);
    }
  };
  dispatch(state.tr.setSelection(TextSelection.atEnd(state.doc)));
  const api = {
    text: () => state.doc.textContent,
    wait: (ms: number) => ((clock += ms), api),
    type: (s: string, gap = 80) => {
      for (const ch of s) {
        clock += gap;
        dispatch(state.tr.insertText(ch));
      }
      return api;
    },
    backspace: (n: number) => {
      for (let i = 0; i < n; i += 1) {
        clock += 80;
        const at = state.selection.from;
        dispatch(state.tr.delete(at - 1, at));
      }
      return api;
    },
    // The custom paste path bypasses ProseMirror's clipboard tagging.
    paste: (s: string) => {
      clock += 80;
      dispatch(markAsClipboardEdit(state.tr.insertText(s), "paste"));
      return api;
    },
    cut: (n: number) => {
      clock += 80;
      const at = state.selection.from;
      dispatch(markAsClipboardEdit(state.tr.delete(at - n, at), "cut"));
      return api;
    },
    rewrite: (next: string) => {
      clock += 80;
      dispatch(
        state.tr.replaceWith(
          0,
          state.doc.content.size,
          schema.node("paragraph", null, [schema.text(next)]),
        ),
      );
      dispatch(state.tr.setSelection(TextSelection.atEnd(state.doc)));
      return api;
    },
    compose: (s: string) => {
      const start = state.selection.from;
      for (let i = 1; i <= s.length; i += 1) {
        clock += 80;
        dispatch(
          state.tr.insertText(s.slice(0, i), start, start + i - 1).setMeta("composition", 1),
        );
      }
      return api;
    },
    surround: (from: number, to: number, open: string, close: string) => {
      clock += 80;
      dispatch(state.tr.setSelection(TextSelection.create(state.doc, from, to)));
      clock += 80;
      const tr = state.tr.insertText(close, to).insertText(open, from);
      tr.setSelection(TextSelection.create(tr.doc, from + open.length, to + open.length));
      dispatch(tr);
      return api;
    },
    moveTo: (pos: number) => {
      clock += 80;
      dispatch(state.tr.setSelection(TextSelection.create(state.doc, pos)));
      return api;
    },
    imageStep: (change: ComposerImageHistoryChange) => {
      clock += 80;
      const tr = state.tr.step(new ComposerImageHistoryStep(change));
      dispatch(markAsClipboardEdit(tr, change.kind === "remove" ? "cut" : "paste"));
      return api;
    },
    lastImageChanges: () => imageChanges.at(-1),
    undo: () => (undo(state, dispatch), api),
    redo: () => (redo(state, dispatch), api),
  };
  return api;
}

describe("composer undo grouping", () => {
  it("starts a new step when typing turns into deleting, and back", () => {
    const editor = composer().type("hello world").backspace(5).type("there");
    expect(editor.text()).toBe("hello there");
    expect(editor.undo().text()).toBe("hello ");
    expect(editor.undo().text()).toBe("hello world");
    expect(editor.undo().text()).toBe("");
  });

  it("gives a paste its own step", () => {
    const editor = composer().type("see ").paste("pasted text").type(" ok");
    expect(editor.undo().text()).toBe("see pasted text");
    expect(editor.undo().text()).toBe("see ");
  });

  it("interleaves shelf-only image adds and drawing replacements with text undo/redo", () => {
    const originalFile = new File(["orig"], "shot.png", { type: "image/png" });
    const drawnFile = new File(["drawn"], "shot.png", { type: "image/png" });
    const original: RetainedComposerImage = {
      id: "img-1",
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: originalFile.size,
      file: originalFile,
      index: 0,
    };
    const drawn: RetainedComposerImage = {
      ...original,
      sizeBytes: drawnFile.size,
      file: drawnFile,
    };
    const editor = composer()
      .imageStep({ kind: "add", targetKey: "draft-1", images: [original] })
      .imageStep({ kind: "replace", targetKey: "draft-1", previous: original, next: drawn })
      .type("hello");

    expect(editor.undo().text()).toBe("");
    expect(editor.lastImageChanges()).toBeUndefined();

    expect(editor.undo().lastImageChanges()).toEqual([
      { kind: "replace", targetKey: "draft-1", previous: drawn, next: original },
    ]);
    expect(editor.undo().lastImageChanges()).toEqual([
      { kind: "remove", targetKey: "draft-1", images: [original] },
    ]);
    expect(editor.redo().lastImageChanges()).toEqual([
      { kind: "add", targetKey: "draft-1", images: [original] },
    ]);
    expect(editor.redo().lastImageChanges()).toEqual([
      { kind: "replace", targetKey: "draft-1", previous: original, next: drawn },
    ]);
    expect(editor.redo().text()).toBe("hello");
  });
});
