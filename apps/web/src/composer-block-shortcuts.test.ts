import { Editor, type Extensions } from "@tiptap/core";
import { redo, undo } from "@tiptap/pm/history";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import StarterKit from "@tiptap/starter-kit";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import {
  buildDocJson,
  ComposerBlockExtensions,
  ComposerCodeBlockExtension,
  ComposerListExtensions,
  ComposerTaskItemExtension,
  ComposerTaskListExtension,
  serializeEditorDoc,
} from "@t3tools/client-runtime/composer-editor/rich-text-doc";

const mac = typeof navigator !== "undefined" && /Mac|iP(hone|[oa]d)/.test(navigator.platform);

function chord(spec: string) {
  const parts = spec.split("-");
  const key = parts.pop()!;
  const has = (name: string) => parts.includes(name);
  const base = key.length === 1 ? key.toUpperCase() : key;
  return {
    key: has("Shift") && /^\d$/.test(key) ? "!@#$%^&*("[Number(key) - 1]! : key,
    keyCode: base.length === 1 ? base.charCodeAt(0) : 0,
    shiftKey: has("Shift"),
    altKey: has("Alt"),
    metaKey: has("Mod") && mac,
    ctrlKey: has("Mod") && !mac,
    preventDefault() {},
    stopPropagation() {},
  } as unknown as KeyboardEvent;
}

function createEditor(value: string, extra: Extensions = []) {
  const editor = new Editor({
    extensions: [
      StarterKit.configure({
        blockquote: false,
        bulletList: false,
        codeBlock: false,
        heading: false,
        horizontalRule: false,
        listItem: false,
        orderedList: false,
        trailingNode: false,
        listKeymap: false,
      }),
      ComposerCodeBlockExtension,
      ...ComposerBlockExtensions,
      ...ComposerListExtensions,
      ComposerTaskListExtension,
      ComposerTaskItemExtension,
      ...extra,
    ],
    content: buildDocJson(value, (name) => ({ label: name, description: null })),
  });
  // Headless editors need the plugins installed explicitly because there is no mounted view.
  editor.view.updateState(editor.state.reconfigure({ plugins: editor.extensionManager.plugins }));
  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.atEnd(editor.state.doc)));
  onTestFinished(() => editor.destroy());
  return editor;
}

function expectViewMatchesMarkdown(editor: Editor) {
  const markdown = serializeEditorDoc(editor.state.doc).value;
  const rebuilt = editor.schema.nodeFromJSON(
    buildDocJson(markdown, (name) => ({ label: name, description: null })),
  );
  expect(editor.state.doc.toString()).toBe(rebuilt.toString());
}

function press(value: string, spec: string, caret?: number) {
  const editor = createEditor(value);
  if (caret !== undefined) {
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, caret)),
    );
  }
  const event = chord(spec);
  const before = editor.state.doc;
  const handled = editor.extensionManager.plugins.some((plugin) =>
    plugin.props.handleKeyDown?.call(plugin, editor.view, event),
  );
  return {
    handled,
    changed: !editor.state.doc.eq(before),
    value: serializeEditorDoc(editor.state.doc).value,
  };
}

describe("modified Backspace in a list", () => {
  it("joins a line after a numbered list into its last item, like Backspace", () => {
    // Position 8 is the start of "b", below the list.
    expect(press("1. a\n\nb", "Backspace", 8).value).toBe("1. ab");
    expect(press("1. a\n\nb", "Mod-Backspace", 8).value).toBe("1. ab");
  });
});

describe("composer list normalization", () => {
  it.each([
    ["- a\nb\n- c", "- "],
    ["1. a\nb", "2. "],
  ])("joins the converted line into the neighbouring list in %j", (value, marker) => {
    const editor = createEditor(value);
    let paragraph = 0;
    editor.state.doc.forEach((node, pos) => {
      if (node.type.name === "paragraph") paragraph = pos + 1;
    });
    editor.view.dispatch(editor.state.tr.insertText(marker, paragraph));
    expect(editor.state.doc.childCount).toBe(1);
    expectViewMatchesMarkdown(editor);
  });

  it.each(["- ", "4. ", "- [ ] "])("converts %j inserted in front of existing text", (marker) => {
    const editor = createEditor("existing text");
    editor.view.dispatch(editor.state.tr.insertText(marker, 1));
    const list = editor.state.doc.firstChild!;
    expect(list.type.name).toBe(
      marker.includes("[") ? "taskList" : /^\d/.test(marker) ? "orderedList" : "bulletList",
    );
    expect(list.firstChild?.textContent).toBe("existing text");
    expect(serializeEditorDoc(editor.state.doc).value).toBe(`${marker}existing text`);
  });

  it.each(["a - b", "-x"])("leaves %j as a paragraph", (text) => {
    const editor = createEditor("");
    editor.view.dispatch(editor.state.tr.insertText(text));
    expect(editor.state.doc.firstChild?.type.name).toBe("paragraph");
    expect(editor.state.doc.textContent).toBe(text);
  });

  it.each([
    ["@@ -1,3 +1,3 @@\n fn\n\n-before\n+after", "@@ -1,3 +1,3 @@\n fn\n\n-  before\n+after"],
    // Cut off before the hunk's last lines.
    ["@@ -1,9 +1,9 @@\n fn\n\n-before", "@@ -1,9 +1,9 @@\n fn\n\n-  before"],
  ])("keeps a line below an empty context line literal in %j", (value, expected) => {
    const editor = createEditor(value);
    let position = 0;
    editor.state.doc.descendants((node, pos) => {
      if (node.text === "-before") position = pos + 1;
    });
    editor.view.dispatch(editor.state.tr.insertText("  ", position));
    expect(serializeEditorDoc(editor.state.doc).value).toBe(expected);
    expectViewMatchesMarkdown(editor);
  });

  it("keeps the dash gesture available until a task marker is complete", () => {
    const editor = createEditor("");
    for (const ch of "- [x]") {
      editor.view.dispatch(editor.state.tr.insertText(ch));
      expect(editor.state.doc.firstChild?.type.name).toBe("paragraph");
    }
    editor.view.dispatch(editor.state.tr.insertText(" "));
    expect(editor.state.doc.firstChild?.type.name).toBe("taskList");
    expect(editor.state.doc.firstChild?.firstChild?.attrs.checked).toBe(true);
  });

  it.each(["```\ncode\n```", "> quoted"])("does not convert paragraphs inside %j", (value) => {
    const editor = createEditor(value);
    let position = 0;
    editor.state.doc.descendants((node, pos) => {
      if (node.isText) position = pos;
    });
    const before: string[] = [];
    editor.state.doc.descendants((node) => {
      before.push(node.type.name);
    });
    editor.view.dispatch(editor.state.tr.insertText("- ", position));
    const after: string[] = [];
    editor.state.doc.descendants((node) => {
      after.push(node.type.name);
    });
    expect(after).toEqual(before);
    expect(editor.state.doc.textContent).toContain("- ");
  });

  it("waits for a non-composition transaction before changing paragraph structure", () => {
    const editor = createEditor("");
    editor.view.dispatch(editor.state.tr.insertText("- text").setMeta("composition", 1));
    expect(editor.state.doc.firstChild?.type.name).toBe("paragraph");
    editor.view.dispatch(editor.state.tr.insertText("日本語", 3, 7).setMeta("composition", 1));
    expect(editor.state.doc.firstChild?.type.name).toBe("paragraph");
    editor.view.dispatch(editor.state.tr.insertText("確定", 3, 6).setMeta("composition", 1));
    expect(editor.state.doc.firstChild?.type.name).toBe("paragraph");
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    for (const plugin of editor.state.plugins) {
      plugin.props.handleDOMEvents?.compositionend?.call(
        plugin,
        editor.view,
        new Event("compositionend") as CompositionEvent,
      );
    }
    vi.runAllTimers();
    expect(editor.state.doc.firstChild?.type.name).toBe("bulletList");
    expect(serializeEditorDoc(editor.state.doc).value).toBe("- 確定");
    expect(undo(editor.state, editor.view.dispatch)).toBe(true);
    expect(editor.state.doc.textContent).toBe("");
    expect(redo(editor.state, editor.view.dispatch)).toBe(true);
    expect(editor.state.doc.firstChild?.type.name).toBe("bulletList");
  });

  it.each([
    ["+ ", "bulletList"],
    ["1. ", "orderedList"],
  ])("keeps the typed %j when Backspace follows its list shortcut", (marker, list) => {
    const editor = createEditor("");
    for (const char of marker) {
      const { from, to } = editor.state.selection;
      const insert = () => editor.state.tr.insertText(char, from, to);
      const handled = editor.state.plugins.some((plugin) =>
        plugin.props.handleTextInput?.call(plugin, editor.view, from, to, char, insert),
      );
      if (!handled) editor.view.dispatch(editor.state.tr.insertText(char, from, to));
    }
    expect(editor.state.doc.firstChild?.type.name).toBe(list);
    const backspace = chord("Backspace");
    expect(
      editor.state.plugins.some((plugin) =>
        plugin.props.handleKeyDown?.call(plugin, editor.view, backspace),
      ),
    ).toBe(true);
    expect(editor.state.doc.firstChild?.type.name).toBe("paragraph");
    expect(editor.state.doc.textContent).toBe(marker);
  });

  it("forgets pending list positions when the editor switches to another draft", () => {
    const editor = createEditor("12345678901234567\n");
    editor.view.dispatch(editor.state.tr.insertText("-"));
    editor.view.updateState(
      EditorState.create({
        doc: editor.schema.nodeFromJSON(
          buildDocJson("", (name) => ({ label: name, description: null })),
        ),
        plugins: editor.state.plugins,
      }),
    );
    expect(() => {
      editor.view.dispatch(editor.state.tr.setSelection(TextSelection.atEnd(editor.state.doc)));
    }).not.toThrow();
    expect(serializeEditorDoc(editor.state.doc).value).toBe("");
  });
});
