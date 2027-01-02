import { describe, expect, it } from "vite-plus/test";
import { Editor, Node } from "@tiptap/core";
import { newlineInCode } from "@tiptap/pm/commands";
import { TextSelection } from "@tiptap/pm/state";

import {
  indentCodeBlock,
  convertCodeFenceOnEnter,
  exitCodeBlockOnClosingFence,
  exitCodeBlockOnTrailingBlankLines,
  indentedNewlineInCodeBlock,
  pairPastedCodeFence,
} from "@t3tools/client-runtime/composer-editor/code-block";
import StarterKit from "@tiptap/starter-kit";

import {
  buildTiptapContent,
  ComposerCodeBlockExtension,
  ComposerListExtensions,
  flatToMarkdown,
  pmToFlat,
  serializeEditorDoc,
} from "@t3tools/client-runtime/composer-editor/rich-text-doc";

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
});

describe("exitCodeBlockOnClosingFence", () => {
  const exit = (editor: Editor) =>
    exitCodeBlockOnClosingFence(editor.state, (tr) => editor.view.dispatch(tr));

  it.each([
    ["after code", "const a = 1\n```"],
    ["on the first line", "```"],
  ])("ends the block at a closing fence typed %s and starts a line after it", (_, code) => {
    const editor = codeEditor(code);
    editor.view.dispatch(editor.state.tr.setNodeAttribute(0, "language", "ts"));
    expect(exit(editor)).toBe(true);
    editor.view.dispatch(editor.state.tr.insertText("explain this"));
    expect(serializeEditorDoc(editor.state.doc).value).toBe(`\`\`\`ts\n${code}\nexplain this`);
  });
});

describe("indentCodeBlock", () => {
  it("indents every line a selection touches", () => {
    const editor = codeEditor("one\ntwo\nthree", { from: 1, to: 9 });
    indentCodeBlock(editor.state, "in", (tr) => editor.view.dispatch(tr));
    expect(textOf(editor)).toBe("  one\n  two\n  three");
  });

  it("outdents every line a selection touches", () => {
    const editor = codeEditor("  one\n  two", { from: 2, to: 9 });
    indentCodeBlock(editor.state, "out", (tr) => editor.view.dispatch(tr));
    expect(textOf(editor)).toBe("one\ntwo");
  });

  it.each([
    ["LF", "```\na\n\nb\n```", "```\n  a\n\n  b\n```"],
    ["CRLF", "```\r\na\r\n\r\nb\r\n```", "```\r\n  a\r\n\r\n  b\r\n```"],
  ])("leaves %s blank lines empty when indenting imported code", (_, raw, sent) => {
    const editor = new Editor({
      extensions,
      content: { type: "doc", content: buildTiptapContent(raw, () => null, { blocks: true }) },
    });
    const code = editor.state.doc.firstChild!.textContent;
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 1, 1 + code.length)),
    );
    indentCodeBlock(editor.state, "in", (tr) => editor.view.dispatch(tr));
    expect(serializeEditorDoc(editor.state.doc).value).toBe(sent);
  });

  it("reports handled when outdenting can go no further, so Tab never escapes the editor", () => {
    const editor = codeEditor("one\ntwo", { from: 0, to: 7 });
    expect(indentCodeBlock(editor.state, "out", (tr) => editor.view.dispatch(tr))).toBe(true);
    expect(textOf(editor)).toBe("one\ntwo");
  });

  it.each([
    ["  a\n  b", 2, 5, "out", "a\nb", 0, 2],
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
    ["```ts", "```", "ts"],
    ["~~~py", "~~~", "py"],
  ])("turns %s into a code block", (text, fence, language) => {
    const editor = paragraphEditor(text);
    expect(convertCodeFenceOnEnter(editor.state, (tr) => editor.view.dispatch(tr))).toBe(true);
    const block = editor.state.doc.firstChild!;
    expect(block.type.name).toBe("codeBlock");
    expect(block.attrs).toMatchObject({ fence, language, close: `\n${fence}` });
    expect(block.textContent).toBe("");
    expect(editor.state.selection.from).toBe(1);

    const map = serializeEditorDoc(editor.state.doc);
    const caret = flatToMarkdown(map, pmToFlat(map, editor.state.selection.from));
    expect(caret).toBe(`${text}\n`.length);
  });

  function literalEditor(lines: ReadonlyArray<string>, caretLine: number) {
    const editor = new Editor({
      extensions,
      content: {
        type: "doc",
        content: lines.map((text) => ({
          type: "paragraph",
          content: text ? [{ type: "text", text }] : [],
        })),
      },
    });
    const caret = lines.slice(0, caretLine + 1).reduce((at, line) => at + line.length + 2, -1);
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, caret)),
    );
    return editor;
  }

  it.each([
    ["the opening fence", 1],
    ["the closing fence", 4],
  ])("joins the text between two fences when Enter completes %s", (_, caretLine) => {
    const editor = literalEditor(["before", "```ts", "one", "", "```", "after"], caretLine);
    expect(convertCodeFenceOnEnter(editor.state, (tr) => editor.view.dispatch(tr))).toBe(true);
    const block = editor.state.doc.child(1);
    expect(block.type.name).toBe("codeBlock");
    expect(block.textContent).toBe("one\n");
    expect(serializeEditorDoc(editor.state.doc).value).toContain("before\n```ts\none\n\n```\n");
    expect(editor.state.doc.lastChild!.textContent).toBe("after");
  });

  it.each(["# install", "---\ntitle: x", "- a\n- b", "> quoted", "---\n"])(
    "keeps the Markdown markers of %j between two fences",
    (body) => {
      const editor = literalEditor(["```", "", "```"], 0);
      const blocks = buildTiptapContent(body, () => null, { blocks: true });
      editor.commands.insertContentAt({ from: 5, to: 7 }, blocks);
      editor.commands.setTextSelection(4);
      convertCodeFenceOnEnter(editor.state, (tr) => editor.view.dispatch(tr));
      expect(editor.state.doc.childCount).toBe(1);
      expect(editor.state.doc.textContent).toBe(body);
    },
  );

  it("starts a new block below an earlier one that was pasted without its closing fence", () => {
    const editor = literalEditor(["now the log:", "```"], 1);
    const pasted = buildTiptapContent("```ts\nconst a = 1;", () => null, { blocks: true });
    editor.commands.insertContentAt(0, pasted);
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    convertCodeFenceOnEnter(editor.state, (tr) => editor.view.dispatch(tr));
    editor.view.dispatch(editor.state.tr.insertText("log"));
    expect(serializeEditorDoc(editor.state.doc).value).toBe(
      "```ts\nconst a = 1;\n```\nnow the log:\n```\nlog\n```",
    );
  });

  it("keeps the prose pasted below a closing fence", () => {
    // The paste parser reads the pasted closer as an opening fence that holds the prose.
    const editor = literalEditor(["```", "code"], 1);
    const pasted = buildTiptapContent("```\nprose\nmore", () => null, { blocks: true });
    editor.commands.insertContentAt(editor.state.doc.content.size, pasted);
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    editor.view.dispatch(pairPastedCodeFence(editor.state)!);
    expect(editor.state.doc.childCount).toBe(3);
    expect(serializeEditorDoc(editor.state.doc).value).toBe("```\ncode\n```\nprose\nmore");
  });
});
