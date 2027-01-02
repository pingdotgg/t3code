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
      content: {
        type: "doc",
        content: text
          .split("\n")
          .map((line) => ({ type: "paragraph", content: [{ type: "text", text: line }] })),
      },
    });
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.atEnd(editor.state.doc)));
    return editor;
  }

  function hardBreakEditor(text: string) {
    const content = text
      .split("\n")
      .flatMap((line, index) => [
        ...(index > 0 ? [{ type: "hardBreak" }] : []),
        { type: "text", text: line },
      ]);
    const editor = new Editor({
      extensions,
      content: { type: "doc", content: [{ type: "paragraph", content }] },
    });
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.atEnd(editor.state.doc)));
    return editor;
  }

  function convert(editor: Editor) {
    return convertCodeFenceOnEnter(editor.state, (tr) => editor.view.dispatch(tr));
  }

  it.each([
    ["```ts", "```", "ts"],
    ["~~~py", "~~~", "py"],
  ])("turns %s into a code block", (text, fence, language) => {
    const editor = paragraphEditor(text);
    expect(convert(editor)).toBe(true);
    const block = editor.state.doc.firstChild!;
    expect(block.type.name).toBe("codeBlock");
    expect(block.attrs).toMatchObject({ fence, language, close: `\n${fence}` });
    expect(block.textContent).toBe("");
    expect(editor.state.selection.from).toBe(1);

    const map = serializeEditorDoc(editor.state.doc);
    const caret = flatToMarkdown(map, pmToFlat(map, editor.state.selection.from));
    expect(caret).toBe(`${text}\n`.length);
  });

  it.each([
    ["text ``` ", "text", "```", ""],
    ["check this ~~~py ", "check this", "~~~", "py"],
    ["text \\ ~~~py", "text \\", "~~~", "py"],
    ["use ```foo``` ```ts", "use ```foo```", "```", "ts"],
    ['use <span title="```"> ```ts', 'use <span title="```">', "```", "ts"],
    [`text \`\`\`${"a".repeat(98)}`, "text", "```", "a".repeat(98)],
    [`text \`\`\`${" ".repeat(100)}`, "text", "```", ""],
  ])(
    "splits trailing fence in %j into preceding paragraph %j and %s(%s) code block",
    (text, prefix, fence, language) => {
      const editor = paragraphEditor(text);
      expect(convert(editor)).toBe(true);
      expect(editor.state.doc.childCount).toBe(2);
      const before = editor.state.doc.child(0);
      const block = editor.state.doc.child(1);
      expect(before.type.name).toBe("paragraph");
      expect(before.textContent).toBe(prefix);
      expect(block.type.name).toBe("codeBlock");
      expect(block.attrs).toMatchObject({ fence, language, close: `\n${fence}` });
      expect(block.textContent).toBe("");
      expect(editor.state.selection.from).toBe(before.nodeSize + 1);
      editor.view.dispatch(editor.state.tr.insertText("const x = 1"));
      expect(serializeEditorDoc(editor.state.doc).value).toBe(
        `${prefix}\n${fence}${language}\nconst x = 1\n${fence}`,
      );
    },
  );

  it("preserves preceding inline chips and marks when opening a trailing code fence", () => {
    const editor = new Editor({
      extensions,
      content: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "see " },
              {
                type: "composer-mention",
                attrs: { path: "README.md", source: "@README.md" },
              },
              { type: "text", text: " " },
              { type: "text", text: "now", marks: [{ type: "bold" }] },
              { type: "text", text: " " },
              { type: "text", text: "foo", marks: [{ type: "code" }] },
              { type: "text", text: "  ```ts " },
            ],
          },
        ],
      },
    });
    const endPos = 1 + editor.state.doc.firstChild!.content.size;
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, endPos)),
    );

    expect(convert(editor)).toBe(true);
    expect(editor.state.doc.childCount).toBe(2);
    const before = editor.state.doc.child(0);
    const block = editor.state.doc.child(1);
    expect(block.type.name).toBe("codeBlock");
    expect(block.attrs).toMatchObject({ fence: "```", language: "ts", close: "\n```" });
    expect(editor.state.selection.from).toBe(before.nodeSize + 1);
    editor.view.dispatch(editor.state.tr.insertText("x"));
    expect(serializeEditorDoc(editor.state.doc).value).toBe(
      "see @README.md **now** `foo`\n```ts\nx\n```",
    );
  });

  it("ignores fence runs in earlier code-marked text", () => {
    const editor = new Editor({
      extensions,
      content: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "~~~", marks: [{ type: "code" }] },
              { type: "text", text: " ~~~py" },
            ],
          },
        ],
      },
    });
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.atEnd(editor.state.doc)));
    expect(convert(editor)).toBe(true);
    expect(editor.state.doc.lastChild!.attrs).toMatchObject({ fence: "~~~", language: "py" });
  });

  it("keeps marked prefix characters outside an adjacent unmarked opening fence", () => {
    const editor = new Editor({
      extensions,
      content: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "text " },
              { type: "text", text: "`", marks: [{ type: "bold" }] },
              { type: "text", text: "```ts" },
            ],
          },
        ],
      },
    });
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.atEnd(editor.state.doc)));

    expect(convert(editor)).toBe(true);
    expect(editor.state.doc.childCount).toBe(2);
    const before = editor.state.doc.child(0);
    const block = editor.state.doc.child(1);
    expect(before.textContent).toBe("text `");
    expect(block.type.name).toBe("codeBlock");
    expect(block.attrs).toMatchObject({ fence: "```", language: "ts", close: "\n```" });
    editor.view.dispatch(editor.state.tr.insertText("x"));
    expect(serializeEditorDoc(editor.state.doc).value).toBe("text **`**\n```ts\nx\n```");
  });

  it.each([
    ["```js\nx\n````\n```ts", "```", "ts"],
    ["~~~js\nx\n~~~\ntext ```ts", "```", "ts"],
    ["```js\nx\n```\ntext ~~~py", "~~~", "py"],
    ["hello~~~\ncheck this ~~~py", "~~~", "py"],
    ["~~~js\n~~~not-a-close\n~~~\ntext ~~~py", "~~~", "py"],
    ["```js\n```not-a-close\n```\ntext ```ts", "```", "ts"],
  ])("opens the trailing fence in %j after earlier lines", (text, fence, language) => {
    for (const editor of [paragraphEditor(text), hardBreakEditor(text)]) {
      expect(convert(editor)).toBe(true);
      expect(editor.state.doc.lastChild!.attrs).toMatchObject({ fence, language });
    }
  });

  it.each([
    "~~~js\ntext ```ts",
    "```js\ntext ~~~ts",
    "~~~js\n```\ntext ```ts",
    "```js\n~~~\ntext ~~~ts",
  ])("keeps a different trailing delimiter inside the open fence in %j", (text) => {
    for (const editor of [paragraphEditor(text), hardBreakEditor(text)]) {
      const before = editor.state.doc.toJSON();
      expect(convert(editor)).toBe(false);
      expect(editor.state.doc.toJSON()).toEqual(before);
    }
  });

  it("leaves a longer closing fence after hard breaks untouched", () => {
    const editor = hardBreakEditor("```js\nx\n````");
    expect(convert(editor)).toBe(false);
  });

  it.each([
    "use ```foo``` ",
    "use ```foo```` ```ts",
    "````md\nsee ```ts",
    "~~~js\n~~~not-a-close\ntext ~~~py",
    "use ```foo ```",
    "fix this: ```ts\nconst x = 1\nfoo()```",
    "use ```ts for typescript",
    "text \\```",
    "text \\~~~py",
    "hello~~~",
  ])("leaves %j untouched so Enter can send normally", (text) => {
    const editor = paragraphEditor(text);
    const before = editor.state.doc.toJSON();
    expect(convert(editor)).toBe(false);
    expect(editor.state.doc.toJSON()).toEqual(before);
  });
});
