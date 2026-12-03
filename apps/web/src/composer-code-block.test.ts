import { describe, expect, it } from "vite-plus/test";
import { Editor, getSchema, Node } from "@tiptap/core";
import { newlineInCode } from "@tiptap/pm/commands";
import { history, undo } from "@tiptap/pm/history";
import { EditorState, TextSelection, type Transaction } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";

import {
  indentCodeBlock,
  convertCodeFenceOnEnter,
  exitCodeBlockOnClosingFence,
  exitCodeBlockOnTrailingBlankLines,
  indentedNewlineInCodeBlock,
} from "./composer-code-block";
import StarterKit from "@tiptap/starter-kit";

import {
  buildTiptapContent,
  ComposerCodeBlockExtension,
  ComposerListExtensions,
  serializeEditorDoc,
} from "./composer-rich-text-doc";
import {
  COMPOSER_UNDO_GROUP_DELAY,
  type ComposerChangeKind,
  groupUndoByChangeKind,
} from "./composer-undo-grouping";

const extensions = [
  StarterKit.configure({ codeBlock: false, trailingNode: false }),
  ComposerCodeBlockExtension,
  ...ComposerListExtensions,
  Node.create({
    name: "composer-mention",
    group: "inline",
    inline: true,
    atom: true,
    addAttributes: () => ({ path: { default: "" }, source: { default: "" } }),
  }),
];

function codeEditor(code: string, at?: { from: number; to?: number }) {
  const editor = new Editor({
    extensions,
    content: {
      type: "doc",
      content: [{ type: "codeBlock", content: [{ type: "text", text: code }] }],
    },
  });
  const start = 1;
  const from = start + (at?.from ?? code.length);
  const to = start + (at?.to ?? at?.from ?? code.length);
  editor.view.dispatch(
    editor.state.tr.setSelection(TextSelection.create(editor.state.doc, from, to)),
  );
  return editor;
}

const textOf = (editor: Editor) => editor.state.doc.textContent;

describe("indentedNewlineInCodeBlock", () => {
  it("carries the current indentation onto the new line", () => {
    const editor = codeEditor("function f() {\n  body()");
    const handled = indentedNewlineInCodeBlock(editor.state, (tr) => editor.view.dispatch(tr));
    expect(handled).toBe(true);
    expect(textOf(editor)).toBe("function f() {\n  body()\n  ");
  });

  it("indents from the line the caret is on, not the last line", () => {
    const editor = codeEditor("    deep()\nflush()", { from: 10 });
    indentedNewlineInCodeBlock(editor.state, (tr) => editor.view.dispatch(tr));
    expect(textOf(editor)).toBe("    deep()\n    \nflush()");
  });
});

function pressEnter(editor: Editor) {
  const dispatch = (tr: Parameters<typeof editor.view.dispatch>[0]) => editor.view.dispatch(tr);
  return (
    exitCodeBlockOnTrailingBlankLines(editor.view) ||
    indentedNewlineInCodeBlock(editor.state, dispatch) ||
    newlineInCode(editor.state, dispatch)
  );
}

describe("exitCodeBlockOnTrailingBlankLines", () => {
  it("leaves the block once two blank lines end it", () => {
    const editor = codeEditor("flush()");
    pressEnter(editor);
    pressEnter(editor);
    expect(editor.state.doc.childCount).toBe(1);
    pressEnter(editor);
    expect(editor.state.doc.firstChild?.textContent).toBe("flush()");
    expect(editor.state.selection.$from.parent.type.name).toBe("paragraph");
  });

  it.each([
    ["an open", "```ts\r\n😀\r\n\r\n", "😀\r\n\r\n", "```ts\r\n😀\n```\n"],
    ["a closed", "```ts\r\n😀\r\n\r\n\r\n```", "😀\r\n\r\n\r", "```ts\r\n😀\r\n```\n"],
  ])("leaves %s fence whose imported text ends in two CRLF blank lines", (_, raw, code, sent) => {
    const editor = new Editor({
      extensions,
      content: { type: "doc", content: buildTiptapContent(raw, () => null, { blocks: true }) },
    });
    expect(editor.state.doc.firstChild?.textContent).toBe(code);
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 1 + code.length)),
    );
    expect(exitCodeBlockOnTrailingBlankLines(editor.view)).toBe(true);
    expect(editor.state.selection.$from.parent.type.name).toBe("paragraph");
    expect(serializeEditorDoc(editor.state.doc).value).toBe(sent);
  });

  it("closes an unclosed fence on the way out", () => {
    const editor = codeEditor("flush()");
    editor.view.dispatch(editor.state.tr.setNodeAttribute(0, "close", ""));
    pressEnter(editor);
    pressEnter(editor);
    pressEnter(editor);
    expect(editor.state.doc.firstChild?.attrs.close).toBe("\n```");
  });

  it.each([
    ["a closed", "\n```"],
    ["an open", ""],
  ])("reverses exiting a code block with %s fence in a single undo", (_, close) => {
    const schema = getSchema(extensions);
    let previous: ComposerChangeKind | null = null;
    let state = EditorState.create({
      schema,
      doc: schema.node("doc", null, [schema.node("codeBlock", { close }, [schema.text("a\n\n")])]),
      plugins: [history({ newGroupDelay: COMPOSER_UNDO_GROUP_DELAY })],
    });
    const dispatch = (tr: Transaction) => {
      previous = groupUndoByChangeKind(tr, previous);
      state = state.apply(tr);
    };
    dispatch(state.tr.setSelection(TextSelection.atEnd(state.doc)));
    const view = {
      get state() {
        return state;
      },
      dispatch,
    } as EditorView;

    const before = state;

    expect(exitCodeBlockOnTrailingBlankLines(view)).toBe(true);
    expect(state.doc.childCount).toBe(2);
    undo(state, dispatch);
    expect(state.doc.eq(before.doc)).toBe(true);
    expect(state.selection.eq(before.selection)).toBe(true);
  });
});

describe("exitCodeBlockOnClosingFence", () => {
  const exit = (editor: Editor) =>
    exitCodeBlockOnClosingFence(editor.state, (tr) => editor.view.dispatch(tr));

  it("ends the block at a typed closing fence and starts a line after it", () => {
    const editor = codeEditor("const a = 1\n```");
    editor.view.dispatch(editor.state.tr.setNodeAttribute(0, "language", "ts"));
    expect(exit(editor)).toBe(true);
    editor.view.dispatch(editor.state.tr.insertText("explain this"));
    expect(serializeEditorDoc(editor.state.doc).value).toBe(
      "```ts\nconst a = 1\n```\nexplain this",
    );
  });

  it("moves the lines after the fence out of the block", () => {
    const editor = codeEditor("a\n```\nb", { from: "a\n```".length });
    expect(exit(editor)).toBe(true);
    expect(serializeEditorDoc(editor.state.doc).value).toBe("```\na\n```\n\nb");
    expect(editor.state.selection.$from.parent.type.name).toBe("paragraph");
    expect(editor.state.selection.$from.parent.textContent).toBe("");
  });

  it.each([
    ["with following text", "```\na\r\n\r\nb", "```\na\r\n```\r\n\nb"],
    ["at the block end", "```\na\n\r", "```\na\n```\r\n"],
  ])("exits at a typed fence immediately before CR %s", (_, raw, expected) => {
    const editor = new Editor({
      extensions,
      content: { type: "doc", content: buildTiptapContent(raw, () => null, { blocks: true }) },
    });
    const position = 1 + editor.state.doc.firstChild!.textContent.indexOf("\n") + 1;
    editor.view.dispatch(editor.state.tr.insertText("```", position));
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, position + 3)),
    );

    expect(exit(editor)).toBe(true);
    expect(serializeEditorDoc(editor.state.doc).value).toBe(expected);
    expect(editor.state.selection.$from.parent.type.name).toBe("paragraph");
    expect(editor.state.selection.$from.parent.textContent).toBe("");
  });

  it.each([
    ["a line that cannot close the fence", "a\n``", undefined],
    ["a caret before the end of the line", "a\n```", { from: "a\n``".length }],
  ])("ignores %s", (_, code, at) => {
    expect(exit(codeEditor(code, at))).toBe(false);
  });
});

describe("indentCodeBlock", () => {
  it("indents every line a selection touches", () => {
    const editor = codeEditor("one\ntwo\nthree", { from: 1, to: 9 });
    indentCodeBlock(editor.state, "in", (tr) => editor.view.dispatch(tr));
    expect(textOf(editor)).toBe("  one\n  two\n  three");
  });

  it("leaves the line a selection ends at the start of", () => {
    const editor = codeEditor("one\ntwo", { from: 0, to: 4 });
    indentCodeBlock(editor.state, "in", (tr) => editor.view.dispatch(tr));
    expect(textOf(editor)).toBe("  one\ntwo");
  });

  it("outdents every line a selection touches", () => {
    const editor = codeEditor("  one\n  two", { from: 2, to: 9 });
    indentCodeBlock(editor.state, "out", (tr) => editor.view.dispatch(tr));
    expect(textOf(editor)).toBe("one\ntwo");
  });

  it.each([
    ["one\ntwo", "    one\n    two", 5],
    ["\none\ntwo", "\n    one\n    two", 1],
  ])("keeps the selection across the shifted lines in %s", (code, expected, from) => {
    const editor = codeEditor(code, { from: 0, to: code.length });
    indentCodeBlock(editor.state, "in", (tr) => editor.view.dispatch(tr));
    indentCodeBlock(editor.state, "in", (tr) => editor.view.dispatch(tr));
    expect(textOf(editor)).toBe(expected);
    expect(editor.state.selection.from).toBe(from);
  });

  it("reports handled when outdenting can go no further, so Tab never escapes the editor", () => {
    const editor = codeEditor("one\ntwo", { from: 0, to: 7 });
    expect(indentCodeBlock(editor.state, "out", (tr) => editor.view.dispatch(tr))).toBe(true);
    expect(textOf(editor)).toBe("one\ntwo");
  });

  it.each([
    ["  a\n  b", 2, 5, "out", "a\nb", 0, 2],
    ["  a\n  b", 5, 2, "out", "a\nb", 2, 0],
    ["one\ntwo", 7, 0, "in", "  one\n  two", 11, 2],
  ] as const)(
    "maps selection endpoints when shifting %j from %i to %i %s",
    (code, anchor, head, direction, expected, nextAnchor, nextHead) => {
      const editor = codeEditor(code, { from: anchor, to: head });
      indentCodeBlock(editor.state, direction, (tr) => editor.view.dispatch(tr));
      expect(textOf(editor)).toBe(expected);
      expect(editor.state.selection.anchor - 1).toBe(nextAnchor);
      expect(editor.state.selection.head - 1).toBe(nextHead);
    },
  );
});

describe("selections across two identical fences", () => {
  function twoBlockEditor() {
    const block = { type: "codeBlock", content: [{ type: "text", text: "  a" }] };
    const editor = new Editor({ extensions, content: { type: "doc", content: [block, block] } });
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 2, 7)),
    );
    return editor;
  }

  it("leaves Tab and Enter alone rather than editing through the boundary", () => {
    const editor = twoBlockEditor();
    const before = editor.getJSON();
    expect(indentCodeBlock(editor.state, "in", (tr) => editor.view.dispatch(tr))).toBe(false);
    expect(indentedNewlineInCodeBlock(editor.state, (tr) => editor.view.dispatch(tr))).toBe(false);
    expect(editor.getJSON()).toEqual(before);
  });
});

describe("convertCodeFenceOnEnter", () => {
  function paragraphEditor(text: string) {
    const editor = new Editor({
      extensions,
      content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] },
    });
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 1 + text.length)),
    );
    return editor;
  }

  it.each([
    ["```", "```", ""],
    ["```ts", "```", "ts"],
    ["~~~py", "~~~", "py"],
    ["````", "````", ""],
    ["```ts title=example", "```", "ts title=example"],
    ["``` js", "```", " js"],
  ])("turns %s into a code block", (text, fence, language) => {
    const editor = paragraphEditor(text);
    expect(convertCodeFenceOnEnter(editor.state, (tr) => editor.view.dispatch(tr))).toBe(true);
    const block = editor.state.doc.firstChild!;
    expect(block.type.name).toBe("codeBlock");
    expect(block.attrs).toMatchObject({ fence, language, close: `\n${fence}` });
    expect(block.textContent).toBe("");
    expect(editor.state.selection.from).toBe(1);
  });

  it.each(["``", "text ```", "```a`b"])("leaves %s alone", (text) => {
    const editor = paragraphEditor(text);
    expect(convertCodeFenceOnEnter(editor.state, (tr) => editor.view.dispatch(tr))).toBe(false);
  });

  it("refuses to open a fence inside a list item", () => {
    const text = "```ts";
    const editor = new Editor({
      extensions,
      content: {
        type: "doc",
        content: [
          {
            type: "bulletList",
            content: [
              {
                type: "listItem",
                content: [{ type: "paragraph", content: [{ type: "text", text }] }],
              },
            ],
          },
        ],
      },
    });
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 3 + text.length)),
    );
    const before = editor.getJSON();
    expect(convertCodeFenceOnEnter(editor.state, (tr) => editor.view.dispatch(tr))).toBe(false);
    expect(editor.getJSON()).toEqual(before);
  });

  it("keeps a chip's source in the info string", () => {
    const editor = new Editor({
      extensions,
      content: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "```ts " },
              { type: "composer-mention", attrs: { path: "a.md", source: "@a.md" } },
            ],
          },
        ],
      },
    });
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.atEnd(editor.state.doc)));
    expect(convertCodeFenceOnEnter(editor.state, (tr) => editor.view.dispatch(tr))).toBe(true);
    expect(editor.state.doc.firstChild?.attrs.language).toBe("ts @a.md");
  });
});
