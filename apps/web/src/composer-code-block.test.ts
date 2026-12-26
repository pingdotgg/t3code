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
  pairInsertedCodeFence,
} from "@t3tools/client-runtime/composer-editor/code-block";
import StarterKit from "@tiptap/starter-kit";

import {
  buildTiptapContent,
  ComposerCodeBlockExtension,
  ComposerListExtensions,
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

  it("ends the block at a typed closing fence and starts a line after it", () => {
    const editor = codeEditor("const a = 1\n```");
    editor.view.dispatch(editor.state.tr.setNodeAttribute(0, "language", "ts"));
    expect(exit(editor)).toBe(true);
    editor.view.dispatch(editor.state.tr.insertText("explain this"));
    expect(serializeEditorDoc(editor.state.doc).value).toBe(
      "```ts\nconst a = 1\n```\nexplain this",
    );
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
  });
});

describe("pairing code fences", () => {
  const line = (text: string) => ({
    type: "paragraph",
    ...(text ? { content: [{ type: "text", text }] } : {}),
  });
  const pastedOpener = { type: "codeBlock", attrs: { language: "ts", fence: "```", close: "" } };

  /** An editor with the caret at the end of top-level block `at`. */
  function fenceEditor(content: ReadonlyArray<object>, at: number) {
    const editor = new Editor({ extensions, content: { type: "doc", content: [...content] } });
    let end = 0;
    for (let index = 0; index <= at; index += 1) end += editor.state.doc.child(index).nodeSize;
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, end - 1)),
    );
    return editor;
  }
  const dispatchTo = (editor: Editor) => (tr: Parameters<typeof editor.view.dispatch>[0]) =>
    editor.view.dispatch(tr);
  const enter = (editor: Editor) => convertCodeFenceOnEnter(editor.state, dispatchTo(editor));
  const insert = (editor: Editor, text: string, source: "typing" | "paste") =>
    pairInsertedCodeFence(editor.state, text, source, dispatchTo(editor));
  const blocks = (editor: Editor) =>
    editor.state.doc.content.content.map((node) => `${node.type.name}:${node.textContent}`);
  const markdown = (editor: Editor) => serializeEditorDoc(editor.state.doc).value;

  // regression: #65693 Enter on the opening fence made an empty block above the code
  it("wraps the lines down to a closing fence when Enter completes the opening one", () => {
    const editor = fenceEditor([line("```ts"), line("const a = 1;"), line("b"), line("```")], 0);
    expect(enter(editor)).toBe(true);
    expect(blocks(editor)).toEqual(["codeBlock:const a = 1;\nb"]);
    expect(markdown(editor)).toBe("```ts\nconst a = 1;\nb\n```");
    expect(editor.state.selection.from).toBe(1);
  });

  it.each([
    ["a literal opening fence", line("```ts")],
    ["an opening fence pasted on its own", pastedOpener],
  ])("closes %s when Enter completes the closing fence", (_name, opener) => {
    const editor = fenceEditor([opener, line("one"), line("```")], 2);
    expect(enter(editor)).toBe(true);
    expect(blocks(editor)).toEqual(["codeBlock:one", "paragraph:"]);
    expect(markdown(editor)).toBe("```ts\none\n```\n");
    expect(editor.state.selection.$from.parent).toBe(editor.state.doc.lastChild);
  });

  it.each([
    ["the last typed marker", line("```ts"), "``", "`", "typing"],
    ["a pasted closing fence", pastedOpener, "", "```", "paste"],
  ] as const)(
    "wraps the lines on %s and leaves the block on the Enter after it",
    (_name, opener, typedSoFar, inserted, source) => {
      const editor = fenceEditor([opener, line("one"), line(typedSoFar), line("after")], 2);
      expect(insert(editor, inserted, source)).toBe(true);
      expect(blocks(editor)).toEqual(["codeBlock:one\n```", "paragraph:after"]);
      expect(markdown(editor)).toBe("```ts\none\n```\nafter");
      expect(exitCodeBlockOnClosingFence(editor.state, dispatchTo(editor))).toBe(true);
      expect(blocks(editor)).toEqual(["codeBlock:one", "paragraph:", "paragraph:after"]);
      expect(markdown(editor)).toBe("```ts\none\n```\n\nafter");
      expect(editor.state.selection.$from.parent).toBe(editor.state.doc.child(1));
    },
  );

  it("wraps the lines below a pasted opening fence", () => {
    const editor = fenceEditor([line(""), line("one"), line("~~~")], 0);
    expect(insert(editor, "~~~py", "paste")).toBe(true);
    expect(markdown(editor)).toBe("~~~py\none\n~~~");
  });

  it("wraps the lines down to a closing fence pasted on its own", () => {
    const pastedCloser = { type: "codeBlock", attrs: { language: "", fence: "```", close: "" } };
    const editor = fenceEditor([line("```ts"), line("one"), pastedCloser, line("after")], 0);
    expect(enter(editor)).toBe(true);
    expect(blocks(editor)).toEqual(["codeBlock:one", "paragraph:after"]);
    expect(markdown(editor)).toBe("```ts\none\n```\nafter");
  });

  it("leaves a typed opening fence literal until Enter, so it can take a language", () => {
    const editor = fenceEditor([line("``"), line("one"), line("```")], 0);
    expect(insert(editor, "`", "typing")).toBe(false);
  });

  it.each([
    ["finished", { close: "\n```" }, ""],
    ["filled", { close: "" }, "code"],
  ])("starts a new block below a %s one", (_name, attrs, code) => {
    const above = {
      type: "codeBlock",
      attrs: { fence: "```", ...attrs },
      ...(code ? { content: [{ type: "text", text: code }] } : {}),
    };
    const editor = fenceEditor([above, line("one"), line("``")], 2);
    expect(insert(editor, "`", "typing")).toBe(false);
    editor.view.dispatch(editor.state.tr.insertText("`"));
    expect(enter(editor)).toBe(true);
    expect(blocks(editor)).toEqual([`codeBlock:${code}`, "paragraph:one", "codeBlock:"]);
  });

  it("closes the first open fence above, as the sent Markdown is read", () => {
    const editor = fenceEditor([line("```a"), line("x"), line("```b"), line("y"), line("```")], 4);
    expect(enter(editor)).toBe(true);
    expect(markdown(editor)).toBe("```a\nx\n```b\ny\n```\n");
    expect(blocks(editor)).toEqual(["codeBlock:x\n```b\ny", "paragraph:"]);
  });

  it("needs a closing fence as long as the opening one", () => {
    const editor = fenceEditor([line("````"), line("one"), line("``")], 2);
    expect(insert(editor, "`", "typing")).toBe(false);
    editor.view.dispatch(editor.state.tr.insertText("``"));
    expect(enter(editor)).toBe(true);
    expect(markdown(editor)).toBe("````\none\n````\n");
  });
});
