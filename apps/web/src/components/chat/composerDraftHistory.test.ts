import { closeHistory, history, redo, redoDepth, undo, undoDepth } from "@tiptap/pm/history";
import { Schema } from "@tiptap/pm/model";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  clearAllComposerDraftHistory,
  clearComposerDraftHistory,
  getOrCreateComposerDraftPayloads,
  restoreComposerDraftEditorState,
  saveComposerDraftEditorState,
} from "./composerDraftHistory";

function createTestSchema(): Schema {
  return new Schema({
    nodes: {
      doc: { content: "paragraph+" },
      paragraph: { content: "text*" },
      text: { group: "inline" },
    },
  });
}

function createEditorState(schema: Schema, text = ""): EditorState {
  const paragraph = text
    ? schema.nodes.paragraph!.create(null, schema.text(text))
    : schema.nodes.paragraph!.create();
  return EditorState.create({
    doc: schema.nodes.doc!.create(null, [paragraph]),
    plugins: [history()],
  });
}

function replaceText(state: EditorState, nextText: string): EditorState {
  const { schema } = state;
  const paragraph = nextText
    ? schema.nodes.paragraph!.create(null, schema.text(nextText))
    : schema.nodes.paragraph!.create();
  const nextDoc = schema.nodes.doc!.create(null, [paragraph]);
  const tr = closeHistory(state.tr.replaceWith(0, state.doc.content.size, nextDoc.content));
  const updated = state.apply(tr);
  return updated.apply(
    updated.tr.setSelection(TextSelection.create(updated.doc, updated.doc.content.size - 1)),
  );
}

function applyUndo(state: EditorState): EditorState {
  let next = state;
  undo(state, (tr) => {
    next = state.apply(tr);
  });
  return next;
}

function applyRedo(state: EditorState): EditorState {
  let next = state;
  redo(state, (tr) => {
    next = state.apply(tr);
  });
  return next;
}

afterEach(() => {
  clearAllComposerDraftHistory();
});

describe("composerDraftHistory", () => {
  it("preserves same-schema undo and redo stacks per draft key", () => {
    const schema = createTestSchema();
    let stateA = createEditorState(schema, "First");
    stateA = replaceText(stateA, "Second");
    stateA = replaceText(stateA, "Third");
    stateA = applyUndo(stateA);
    expect(stateA.doc.textContent).toBe("Second");
    expect(undoDepth(stateA)).toBe(1);
    expect(redoDepth(stateA)).toBe(1);

    saveComposerDraftEditorState("thread-a", stateA, "rich");

    const freshB = createEditorState(schema, "Draft B");
    expect(
      restoreComposerDraftEditorState({
        draftKey: "thread-b",
        mode: "rich",
        expectedValue: "Draft B",
        serialize: (state) => state.doc.textContent,
        targetSchema: schema,
        targetPlugins: freshB.plugins,
      }),
    ).toBeNull();

    const restoredA = restoreComposerDraftEditorState({
      draftKey: "thread-a",
      mode: "rich",
      expectedValue: "Second",
      serialize: (state) => state.doc.textContent,
      targetSchema: schema,
      targetPlugins: freshB.plugins,
    });
    expect(restoredA).not.toBeNull();
    expect(undoDepth(restoredA!)).toBe(1);
    expect(redoDepth(restoredA!)).toBe(1);
    expect(applyUndo(restoredA!).doc.textContent).toBe("First");
    expect(applyRedo(restoredA!).doc.textContent).toBe("Third");
  });

  it("rehydrates multi-step undo and redo across different schema instances after remount", () => {
    const schema1 = createTestSchema();
    let state1 = createEditorState(schema1, "Draft one");
    state1 = replaceText(state1, "Draft two");
    state1 = replaceText(state1, "");
    state1 = applyUndo(state1);
    expect(state1.doc.textContent).toBe("Draft two");

    saveComposerDraftEditorState("draft-1", state1, "rich");

    const schema2 = createTestSchema();
    expect(schema2).not.toBe(schema1);
    const target = createEditorState(schema2);
    const restored = restoreComposerDraftEditorState({
      draftKey: "draft-1",
      mode: "rich",
      expectedValue: "Draft two",
      serialize: (state) => state.doc.textContent,
      targetSchema: schema2,
      targetPlugins: target.plugins,
    });
    expect(restored).not.toBeNull();
    expect(restored!.schema).toBe(schema2);
    expect(restored!.doc.textContent).toBe("Draft two");
    expect(undoDepth(restored!)).toBe(1);
    expect(redoDepth(restored!)).toBe(1);
    expect(applyUndo(restored!).doc.textContent).toBe("Draft one");
    expect(applyRedo(restored!).doc.textContent).toBe("");
  });

  it("invalidates stale history and releases retained payloads when external value or mode changes", () => {
    const schema = createTestSchema();
    const payloads = getOrCreateComposerDraftPayloads(
      "thread-a",
      () => new Map<string, string>([["file-1", "bytes"]]),
      (map) => map.clear(),
    );
    const edited = replaceText(createEditorState(schema, "Original"), "Edited");
    saveComposerDraftEditorState("thread-a", edited, "rich");

    const mismatch = restoreComposerDraftEditorState({
      draftKey: "thread-a",
      mode: "rich",
      expectedValue: "Externally changed",
      serialize: (state) => state.doc.textContent,
      targetSchema: schema,
      targetPlugins: edited.plugins,
    });
    expect(mismatch).toBeNull();
    expect(payloads.size).toBe(0);

    payloads.set("file-2", "bytes");
    saveComposerDraftEditorState("thread-a", edited, "rich");
    const modeMismatch = restoreComposerDraftEditorState({
      draftKey: "thread-a",
      mode: "plain",
      expectedValue: "Edited",
      serialize: (state) => state.doc.textContent,
      targetSchema: schema,
      targetPlugins: edited.plugins,
    });
    expect(modeMismatch).toBeNull();
    expect(payloads.size).toBe(0);
  });

  it("drops unedited drafts without clearing a companion question answer entry", () => {
    const schema = createTestSchema();
    const answerState = replaceText(createEditorState(schema, ""), "My answer");
    saveComposerDraftEditorState("thread-a\u0000answer", answerState, "rich");

    const uneditedDraft = createEditorState(schema, "Unedited");
    saveComposerDraftEditorState("thread-a", uneditedDraft, "rich");

    const restoredAnswer = restoreComposerDraftEditorState({
      draftKey: "thread-a\u0000answer",
      mode: "rich",
      expectedValue: "My answer",
      serialize: (state) => state.doc.textContent,
      targetSchema: schema,
      targetPlugins: answerState.plugins,
    });
    expect(restoredAnswer).not.toBeNull();
    expect(applyUndo(restoredAnswer!).doc.textContent).toBe("");

    clearComposerDraftHistory("thread-a");
    expect(
      restoreComposerDraftEditorState({
        draftKey: "thread-a\u0000answer",
        mode: "rich",
        expectedValue: "My answer",
        serialize: (state) => state.doc.textContent,
        targetSchema: schema,
        targetPlugins: answerState.plugins,
      }),
    ).toBeNull();
  });

  it("evicts the least recently used draft and releases its retained payloads", () => {
    const schema = createTestSchema();
    const payloadsA = getOrCreateComposerDraftPayloads(
      "thread-a",
      () => new Map<string, string>([["file-a", "bytes"]]),
      (map) => map.clear(),
      2,
    );
    const stateA = replaceText(createEditorState(schema, "A"), "A edited");
    const stateB = replaceText(createEditorState(schema, "B"), "B edited");
    const stateC = replaceText(createEditorState(schema, "C"), "C edited");

    saveComposerDraftEditorState("thread-a", stateA, "rich", 2);
    saveComposerDraftEditorState("thread-b", stateB, "rich", 2);
    saveComposerDraftEditorState("thread-c", stateC, "rich", 2);

    expect(payloadsA.size).toBe(0);
    expect(
      restoreComposerDraftEditorState({
        draftKey: "thread-a",
        mode: "rich",
        expectedValue: "A edited",
        serialize: (state) => state.doc.textContent,
        targetSchema: schema,
        targetPlugins: stateA.plugins,
      }),
    ).toBeNull();
    expect(
      restoreComposerDraftEditorState({
        draftKey: "thread-c",
        mode: "rich",
        expectedValue: "C edited",
        serialize: (state) => state.doc.textContent,
        targetSchema: schema,
        targetPlugins: stateC.plugins,
      }),
    ).not.toBeNull();
  });
});
