import { Editor } from "@tiptap/core";
import { TaskList } from "@tiptap/extension-task-list";
import { TextSelection } from "@tiptap/pm/state";
import StarterKit from "@tiptap/starter-kit";
import { describe, expect, it } from "vite-plus/test";

import {
  buildDocJson,
  buildTiptapContent,
  ComposerBlockExtensions,
  ComposerCodeBlockExtension,
  ComposerListExtensions,
  ComposerTaskItemExtension,
  serializeEditorDoc,
  splitOrLiftListItem,
} from "@t3tools/client-runtime/composer-editor/rich-text-doc";

// ProseMirror's DOM observer can flush on a timer after a test ends, which
// throws once its DOM is gone, so every editor is acquired with `using`.
function makeEditor(value: string): Editor & Disposable {
  const editor = new Editor({
    extensions: [
      StarterKit.configure({
        bulletList: false,
        orderedList: false,
        listItem: false,
        codeBlock: false,
        blockquote: false,
        heading: false,
        horizontalRule: false,
        trailingNode: false,
        listKeymap: false,
      }),
      ...ComposerListExtensions,
      TaskList,
      ComposerTaskItemExtension,
      ComposerCodeBlockExtension,
      ...ComposerBlockExtensions,
    ],
    content: buildDocJson(value, (name) => ({ label: name, description: null })),
  });
  return Object.assign(editor, { [Symbol.dispose]: () => editor.destroy() });
}

function placeCaret(editor: Editor, text: string, offset = 0) {
  let caret = -1;
  editor.state.doc.descendants((node, pos) => {
    if (caret < 0 && node.isText && node.text!.includes(text)) {
      caret = pos + node.text!.indexOf(text) + offset;
    }
  });
  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, caret)));
}

function storedDraft(editor: Editor) {
  const stored = serializeEditorDoc(editor.state.doc).value;
  using reloaded = makeEditor(stored);
  expect(reloaded.state.doc.toString()).toBe(editor.state.doc.toString());
  return stored;
}

describe("Backspace at the start of a line", () => {
  it.each([["p\n```ts\nl1\n```", "p\nl1"]])(
    "removes the fence of %j rather than joining its code up",
    (value, expected) => {
      using editor = makeEditor(value);
      placeCaret(editor, "l1");
      editor.commands.keyboardShortcut("Backspace");
      expect(storedDraft(editor)).toBe(expected);
    },
  );

  // Markdown only lets a numbered list that starts at 1 interrupt a line of text.
  it.each([
    ["1. a\n2. b\n3. c", "b", "1. a\n\nb\n\n3. c"],
    ["1. a\n2. b\n3. c", "a", "a\n\n2. b\n3. c"],
  ])(
    "sends the numbered items left under a line lifted out of %j as a list",
    (value, line, expected) => {
      using editor = makeEditor(value);
      placeCaret(editor, line);
      editor.commands.keyboardShortcut("Backspace");
      expect(storedDraft(editor)).toBe(expected);
    },
  );

  it.each([
    [
      "1. Plan\n   1. First\n   2. Second\n   3. Third\n2. Next",
      "Second",
      "1. Plan\n   1. First\n2. Second\n   1. Third\n3. Next",
    ],
    [
      "1. Plan\n   1. First\n   2. Second\n   3. Third",
      "First",
      "1. Plan\n2. First\n   1. Second\n   2. Third",
    ],
    [
      "1. Plan\n   1) First\n   2) Second\n   3) Third",
      "Second",
      "1. Plan\n   1) First\n2. Second\n   1) Third",
    ],
    [
      "9. Plan\n   1. First\n   2. Second\n   3. Third\n      - Deep",
      "Second",
      "9. Plan\n   1. First\n10. Second\n    1. Third\n       - Deep",
    ],
    [
      "- Plan\n  1. First\n  2. Second\n  3. Third",
      "Second",
      "- Plan\n  1. First\n- Second\n  1. Third",
    ],
    ["1. Plan\n   3. Third\n   4. Fourth", "Third", "1. Plan\n2. Third\n   1. Fourth"],
  ])("restarts adopted nested ordered items when Backspace lifts %j", (value, line, expected) => {
    using editor = makeEditor(value);
    placeCaret(editor, line);
    const event = new KeyboardEvent("keydown", {
      key: "Backspace",
      bubbles: true,
      cancelable: true,
    });
    expect(editor.view.someProp("handleKeyDown", (fn) => fn(editor.view, event))).toBe(true);
    expect(storedDraft(editor)).toBe(expected);
    let adoptedStart: number | undefined;
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === "orderedList" && editor.state.doc.resolve(pos).depth > 0) {
        adoptedStart = node.attrs.start;
      }
    });
    expect(adoptedStart).toBe(1);
  });

  it("keeps an existing nested ordered start when Backspace lifts an item that already owns one", () => {
    using editor = makeEditor("1. Plan\n   1. First\n   2. Second\n      5. Keep\n   3. Third");
    placeCaret(editor, "Second");
    const event = new KeyboardEvent("keydown", {
      key: "Backspace",
      bubbles: true,
      cancelable: true,
    });
    expect(editor.view.someProp("handleKeyDown", (fn) => fn(editor.view, event))).toBe(true);
    let start: number | undefined;
    editor.state.doc.descendants((node) => {
      if (node.type.name === "orderedList" && node.firstChild?.textContent === "Keep") {
        start = node.attrs.start;
      }
    });
    expect(start).toBe(5);
    expect(serializeEditorDoc(editor.state.doc).value).toContain("5. Keep");
  });
});

describe("blocks that a list item or quote cannot hold", () => {
  it("puts lines pasted at the end of an item after the list", () => {
    using editor = makeEditor("- a");
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.atEnd(editor.state.doc)));
    const lines = buildTiptapContent("one\ntwo", (name) => ({ label: name, description: null }));
    editor.commands.insertContent(lines);
    expect(storedDraft(editor)).toBe("- a\n\none\ntwo");
  });
});

describe("editing a pasted diff", () => {
  it("keeps a line inside the hunk literal and turns one after it into a list", () => {
    using editor = makeEditor("@@ -1,2 +1,2 @@\n fn\n-before\n+after\nitem\nprose");
    placeCaret(editor, "-before", 1);
    editor.view.dispatch(editor.state.tr.insertText("  "));
    placeCaret(editor, "item");
    editor.view.dispatch(editor.state.tr.insertText("- "));
    expect(storedDraft(editor)).toBe("@@ -1,2 +1,2 @@\n fn\n-  before\n+after\n- item\n\nprose");
  });
});

describe("Enter in a list item", () => {
  it.each([
    [
      "- first\n- [x] middle\n  - child\n- last",
      "- first\n- [ ] \n- [x] middle\n  - child\n- last",
    ],
    ["+ [X]\tab", "+ [ ]\t\n+ [X]\tab"],
  ])("keeps the checked item on the original line for %j", (value, expected) => {
    using editor = makeEditor(value);
    placeCaret(editor, value.includes("middle") ? "middle" : "ab", 0);
    expect(splitOrLiftListItem(editor, () => true)).toBe(true);
    expect(storedDraft(editor)).toBe(expected);
  });

  it.each([
    [
      "8. Plan\n9. Build\n   - Test\n     - Deep",
      "8. Plan\n9. \n10. Build\n    - Test\n      - Deep",
    ],
    [
      "- Root\n\t8. Plan\n\t9. Build\n\t    - Test",
      "- Root\n\t8. Plan\n\t9. \n\t10. Build\n\t     - Test",
    ],
    ["1. Plan\n10. Build\n   - Test", "1. Plan\n2. \n3. Build\n   - Test"],
  ])("keeps nested items under the sibling it renumbers in %j", (value, expected) => {
    using editor = makeEditor(value);
    placeCaret(editor, "Plan", 4);
    expect(splitOrLiftListItem(editor, () => true)).toBe(true);
    expect(storedDraft(editor)).toBe(expected);
  });

  it.each([
    ["9. Build\n   - Test", "9. Bu\n10. ild\n    - Test"],
    ["99. Build\n    - Test\n      - Deep", "99. Bu\n100. ild\n     - Test\n       - Deep"],
    ["9. Build\n   5. Keep\n   6. Next", "9. Bu\n10. ild\n    5. Keep\n    6. Next"],
  ])("keeps nested items under the item it splits off as 10 in %j", (value, expected) => {
    using editor = makeEditor(value);
    placeCaret(editor, "Build", 2);
    expect(splitOrLiftListItem(editor, () => true)).toBe(true);
    expect(storedDraft(editor)).toBe(expected);
  });

  it.each([
    ["* [x] done", "* [x] done\n* [ ] "],
    ["* [x] parent\n  * [x] ", "* [x] parent\n* "],
    ["* [ ] ", ""],
  ])("continues or leaves the task list from %j", (value, expected) => {
    using editor = makeEditor(value);
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.atEnd(editor.state.doc)));
    expect(splitOrLiftListItem(editor, () => true)).toBe(true);
    expect(storedDraft(editor)).toBe(expected);
  });

  it.each([
    [
      "1. Plan\n   1. First\n   2. \n   3. Third\n2. Next",
      "1. Plan\n   1. First\n2. \n   1. Third\n3. Next",
    ],
    ["1. Plan\n   1) First\n   2) \n   3) Third", "1. Plan\n   1) First\n2. \n   1) Third"],
    [
      "9. Plan\n   1. First\n   2. \n   3. Third\n      - Deep",
      "9. Plan\n   1. First\n10. \n    1. Third\n       - Deep",
    ],
    ["1. Plan\n   3. \n   4. Fourth", "1. Plan\n2. \n   1. Fourth"],
    ["1. First\n2. \n3. Third", "1. First\n\n3. Third"],
  ])("restarts remaining nested ordered items when Enter lifts %j", (value, expected) => {
    using editor = makeEditor(value);
    let caret = -1;
    editor.state.doc.descendants((node, pos) => {
      if (caret < 0 && node.type.name === "paragraph" && node.content.size === 0) caret = pos + 1;
    });
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, caret)),
    );
    expect(splitOrLiftListItem(editor, () => true)).toBe(true);
    expect(storedDraft(editor)).toBe(expected);
  });

  it("keeps an existing nested ordered start on multi-item lifts and empty checkbox items", () => {
    const keepStart = (editor: Editor) => {
      let start: number | undefined;
      editor.state.doc.descendants((node) => {
        if (node.type.name === "orderedList" && node.firstChild?.textContent === "Keep") {
          start = node.attrs.start;
        }
      });
      return start;
    };

    using ranged = makeEditor("1. Plan\n   1. \n      5. Keep\n   2. Middle\n   3. Third");
    let from = -1;
    let to = -1;
    ranged.state.doc.descendants((node, pos) => {
      if (from < 0 && node.type.name === "paragraph" && node.content.size === 0) from = pos + 1;
      if (to < 0 && node.isText && node.text === "Middle") to = pos + node.nodeSize;
    });
    ranged.view.dispatch(
      ranged.state.tr.setSelection(TextSelection.create(ranged.state.doc, from, to)),
    );
    expect(splitOrLiftListItem(ranged, () => true)).toBe(true);
    expect(keepStart(ranged)).toBe(5);
    expect(serializeEditorDoc(ranged.state.doc).value).toContain("5. Keep");

    using task = makeEditor("1. Plan\n   1. [ ] \n      5. Keep\n   2. Third");
    placeCaret(task, "[ ]", 4);
    expect(splitOrLiftListItem(task, () => true)).toBe(true);
    expect(keepStart(task)).toBe(5);
    expect(serializeEditorDoc(task.state.doc).value).toContain("5. Keep");
  });
});
