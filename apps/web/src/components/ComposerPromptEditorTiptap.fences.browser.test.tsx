import { serializeEditorDoc } from "@t3tools/client-runtime/composer-editor/rich-text-doc";
import type { Editor } from "@tiptap/core";
import { createRef, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../test/render";
import {
  ComposerPromptEditorTiptap as ComposerPromptEditor,
  type ComposerPromptEditorHandle,
} from "./ComposerPromptEditorTiptap";

const editorRef = createRef<ComposerPromptEditorHandle>();

interface Modes {
  readonly richText: boolean;
  readonly literalText: boolean;
}

function Composer({
  value,
  onSend,
  modes,
}: {
  value: string;
  onSend: (prompt: string) => void;
  modes: Modes;
}) {
  const [prompt, setPrompt] = useState({ value, cursor: value.length });
  return (
    <ComposerPromptEditor
      editorRef={editorRef}
      value={prompt.value}
      cursor={prompt.cursor}
      richTextEnabled={modes.richText}
      literalText={modes.literalText}
      contextRecords={new Map()}
      skills={[]}
      disabled={false}
      placeholder=""
      onChange={(...args) => setPrompt({ value: args[0], cursor: args[1] })}
      onPaste={() => {}}
      onCommandKeyDown={(key, event) => {
        if (key !== "Enter" || event.shiftKey) return false;
        onSend(prompt.value);
        return true;
      }}
    />
  );
}

async function mount(value = "", modes: Modes = { richText: true, literalText: false }) {
  const sent: string[] = [];
  await using stack = new AsyncDisposableStack();
  const screen = stack.use(
    await render(<Composer value={value} modes={modes} onSend={(prompt) => sent.push(prompt)} />),
  );
  const element = screen.container.querySelector<HTMLElement & { editor: Editor }>(".tiptap")!;
  const { editor } = element;
  await act(async () => {
    editor.commands.focus("end");
  });
  await vi.waitFor(() => expect(document.activeElement).toBe(editor.view.dom));
  const owned = stack.move();
  return { editor, sent, [Symbol.asyncDispose]: () => owned[Symbol.asyncDispose]() };
}

/**
 * Types real keystrokes; a newline is Shift+Enter, which starts a line without sending. Shift+Enter on
 * an opening fence opens a block, so a literal opening fence comes from typing it last (literalOpening).
 */
async function type(text: string) {
  const lines = text.split("\n");
  for (const [index, line] of lines.entries()) {
    if (index > 0) await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
    if (line) await userEvent.keyboard(line.replace(/[{[]/g, "$&$&"));
  }
}

const enter = () => userEvent.keyboard("{Enter}");

/** The top-level blocks: a code block as `code(language):content`, anything else as its text. */
function blocks(editor: Editor): string[] {
  const found: string[] = [];
  editor.state.doc.forEach((node) => {
    found.push(
      node.type.name === "codeBlock"
        ? `code(${node.attrs.language}):${node.textContent}`
        : node.textContent,
    );
  });
  return found;
}

const value = (editor: Editor) => serializeEditorDoc(editor.state.doc).value;

/** Puts the caret at the end of the nth top-level block. */
async function caretAtEndOf(editor: Editor, block: number) {
  let position = 0;
  for (let index = 0; index < block; index += 1) position += editor.state.doc.child(index).nodeSize;
  await act(async () => {
    editor.commands.setTextSelection(position + editor.state.doc.child(block).nodeSize - 1);
  });
}

async function paste(editor: Editor, text: string) {
  const clipboardData = new DataTransfer();
  clipboardData.setData("text/plain", text);
  await act(async () => {
    editor.view.dom.dispatchEvent(new ClipboardEvent("paste", { clipboardData, cancelable: true }));
  });
}

/** Text below an empty first line, then the opening fence typed on that line and left literal. */
async function literalOpening(editor: Editor, below: string, open = "```") {
  await type(`\n${below}`);
  await caretAtEndOf(editor, 0);
  await type(open);
}

async function caretAtEnd(editor: Editor) {
  await caretAtEndOf(editor, editor.state.doc.childCount - 1);
}

describe("completing a pair", () => {
  it("Enter after an opening fence takes the text down to the closing fence", async () => {
    await using screen = await mount();
    const { editor, sent } = screen;
    await type("before\n\none\ntwo\nafter");
    await caretAtEndOf(editor, 3);
    await type("\n```");
    await caretAtEndOf(editor, 1);
    await type("```");
    await enter();
    expect(blocks(editor)).toEqual(["before", "code():one\ntwo", "after"]);
    expect(value(editor)).toBe("before\n```\none\ntwo\n```\nafter");
    expect(sent).toEqual([]);
  });

  it("typing the closing fence under a literal opening fence makes one block", async () => {
    await using screen = await mount();
    const { editor } = screen;
    await literalOpening(editor, "one\ntwo");
    await caretAtEnd(editor);
    await type("\n```");
    expect(blocks(editor)).toEqual(["code():one\ntwo", ""]);
    await type("after");
    expect(value(editor)).toBe("```\none\ntwo\n```\nafter");
  });

  it("typing the closing fence inside an open block ends the block", async () => {
    await using screen = await mount();
    const { editor } = screen;
    await type("before\n```\none\ntwo\n```");
    expect(blocks(editor)).toEqual(["before", "code():one\ntwo", ""]);
    await type("after");
    expect(value(editor)).toBe("before\n```\none\ntwo\n```\nafter");
  });

  it("Enter after a literal closing fence pairs it instead of opening a block", async () => {
    await using screen = await mount();
    const { editor, sent } = screen;
    await type("\none\n```");
    await caretAtEndOf(editor, 0);
    await type("```");
    await caretAtEnd(editor);
    await enter();
    expect(blocks(editor)).toEqual(["code():one", ""]);
    expect(value(editor).match(/```/g)).toHaveLength(2);
    expect(sent).toEqual([]);
  });

  it("an empty pair is one empty block", async () => {
    await using screen = await mount();
    await type("```\n```");
    expect(blocks(screen.editor)).toEqual(["code():", ""]);
  });

  it("an Enter straight after typing the closing fence does not send; the next one does", async () => {
    await using screen = await mount();
    await type("```\none\n```");
    await enter();
    expect(screen.sent).toEqual([]);
    await enter();
    expect(screen.sent).toEqual(["```\none\n```\n"]);
  });

  it("undo takes back the pairing and keeps the typed fence", async () => {
    await using screen = await mount();
    const { editor } = screen;
    await type("```\none\n```");
    await act(async () => {
      editor.commands.undo();
    });
    expect(blocks(editor)).toEqual(["code():one\n```"]);
  });
});

describe("fence forms", () => {
  it.each([
    { name: "a language tag", open: "```ts", close: "```", language: "ts" },
    { name: "tildes", open: "~~~", close: "~~~", language: "" },
    { name: "a longer fence", open: "````", close: "````", language: "" },
    { name: "an indented pair", open: "  ```", close: "  ```", language: "" },
    { name: "an indented closing fence", open: "```", close: "   ```", language: "" },
  ])("pairs $name", async ({ open, close, language }) => {
    await using screen = await mount();
    const { editor } = screen;
    await type(`before\n${open}\none\ntwo\n${close}`);
    await type("after");
    expect(blocks(editor).slice(0, 2)).toEqual(["before", `code(${language}):one\ntwo`]);
    expect(value(editor).startsWith(`before\n${open}\none\ntwo\n`)).toBe(true);
    expect(value(editor).endsWith("after")).toBe(true);
  });

  it.each([
    { name: "a tilde closer for backticks", open: "```", close: "~~~", language: "" },
    { name: "a shorter closer", open: "````", close: "```", language: "" },
  ])("keeps $name as code", async ({ open, close, language }) => {
    await using screen = await mount();
    const { editor } = screen;
    await type(`${open}\none\n${close}`);
    expect(blocks(editor)).toEqual([`code(${language}):one\n${close}`]);
  });

  it("keeps a fence written inside an open block of the other kind", async () => {
    await using screen = await mount();
    const { editor } = screen;
    await type("~~~\n```js\none\n```\n~~~");
    expect(blocks(editor)).toEqual(["code():```js\none\n```", ""]);
  });

  it("accepts a closing fence carried in by a deeper indent", async () => {
    await using screen = await mount();
    const { editor } = screen;
    await type("```\n    four\n```");
    expect(value(editor).replace(/\n$/, "")).toBe("```\n    four\n```");
    expect(blocks(editor)[0]).toBe("code():    four");
  });

  it("keeps a closing line above other code until Enter", async () => {
    await using screen = await mount("```\none\n\ntwo\n```");
    const { editor } = screen;
    await act(async () => {
      editor.commands.setTextSelection(1 + "one\n".length);
    });
    await type("```");
    expect(blocks(editor)).toEqual(["code():one\n```\ntwo"]);
  });

  it("reads a fence after text as text", async () => {
    await using screen = await mount();
    await type("see ```\none");
    expect(blocks(screen.editor)).toEqual(["see ```", "one"]);
  });

  it("pairs fences in order, leaving a later opening fence alone", async () => {
    await using screen = await mount();
    const { editor } = screen;
    await type("```\none\n```two\n```ts");
    expect(blocks(editor)).toEqual(["code():one", "two", "```ts"]);
  });
});

describe("what is between the fences", () => {
  it.each([
    "**bold** and _italic_ and `code`",
    "# not a heading",
    "- one\n- two",
    "> quoted",
    "1. first",
    "[label](https://example.com/issues/123)",
    "  indented",
    "a\n\nb",
  ])("keeps %j as written", async (body) => {
    await using screen = await mount();
    const { editor } = screen;
    await type(`\`\`\`\n${body}\n\`\`\``);
    expect(value(editor).replace(/\n$/, "")).toBe(`\`\`\`\n${body}\n\`\`\``);
    expect(blocks(editor)[0]).toBe(`code():${body}`);
  });
});

describe("paste", () => {
  it("pastes a whole fenced block as one block", async () => {
    await using screen = await mount();
    await paste(screen.editor, "```ts\none\n```");
    expect(blocks(screen.editor)).toEqual(["code(ts):one"]);
  });

  it("pasting the closing fence completes a literal opening one", async () => {
    await using screen = await mount();
    const { editor } = screen;
    await literalOpening(editor, "one\n");
    await caretAtEnd(editor);
    await paste(editor, "```");
    expect(blocks(editor)[0]).toBe("code():one");
  });

  it("pasting the rest of a block completes a literal opening fence", async () => {
    await using screen = await mount();
    const { editor } = screen;
    await type("```");
    await paste(editor, "\none\ntwo\n```");
    expect(blocks(editor)[0]).toBe("code():one\ntwo");
  });

  it("pasting the closing fence into an open block ends the block", async () => {
    await using screen = await mount();
    await type("```\none\n");
    await paste(screen.editor, "```");
    expect(blocks(screen.editor)[0]).toBe("code():one");
  });

  it("keeps Markdown pasted into an open block as code", async () => {
    await using screen = await mount();
    await type("````\n");
    await paste(screen.editor, "```js\none\n````");
    expect(blocks(screen.editor)).toEqual(["code():```js\none\n````"]);
  });

  it("pasting an opening fence above a literal closing one pairs them", async () => {
    await using screen = await mount();
    const { editor } = screen;
    await type("\none\n```");
    await caretAtEndOf(editor, 0);
    await paste(editor, "```");
    expect(blocks(editor)[0]).toBe("code():one");
  });
});

describe("restored drafts and reload", () => {
  it.each([
    "before\n```\none\n```\nafter",
    "```ts\none\n```",
    "~~~\none\n~~~",
    "````\n```\n````",
    "  ```\none\n  ```",
    "```\none\n   ```",
    "```\none\n````",
    "```\none\n```  ",
  ])("restores %j as a block and keeps its source", async (draft) => {
    await using screen = await mount(draft);
    expect(blocks(screen.editor).some((block) => block.startsWith("code"))).toBe(true);
    expect(value(screen.editor)).toBe(draft);
  });

  it("remounting with a typed pair gives the same blocks", async () => {
    let typed: string;
    let before: string[];
    {
      await using screen = await mount();
      await type("a\n```ts\none\n```\nb");
      typed = value(screen.editor);
      before = blocks(screen.editor);
    }
    await using again = await mount(typed);
    expect(blocks(again.editor)).toEqual(before);
  });
});

describe("where fences cannot pair", () => {
  it.each([
    { name: "rich text is off", props: { richText: false, literalText: false } },
    { name: "text is literal", props: { richText: true, literalText: true } },
  ])("leaves fences alone when $name", async ({ props }) => {
    await using screen = await mount("", props);
    await type("```\none\n```");
    expect(value(screen.editor)).toBe("```\none\n```");
    expect(blocks(screen.editor).some((block) => block.startsWith("code"))).toBe(false);
  });

  it.each([
    { name: "a list item", text: "- ```\none\n```" },
    { name: "a quote", text: "> ```\none\n```" },
  ])("leaves $name fence as typed", async ({ text }) => {
    await using screen = await mount();
    await type(text);
    expect(blocks(screen.editor).some((block) => block.startsWith("code"))).toBe(false);
  });

  it("does not pair across an existing block", async () => {
    await using screen = await mount("x\n```\ncode\n```");
    const { editor } = screen;
    await caretAtEndOf(editor, 0);
    await type("\n```ts");
    await enter();
    expect(value(editor)).toContain("```\ncode\n```");
  });
});

describe("review findings", () => {
  it.each(["Control", "Meta"])("%s+Enter straight after a closing fence sends", async (key) => {
    await using screen = await mount();
    await type("```\none\n```");
    await userEvent.keyboard(`{${key}>}{Enter}{/${key}}`);
    expect(screen.sent).toEqual(["```\none\n```\n"]);
  });

  it("puts the caret on a new line when a quote follows the pasted pair", async () => {
    await using screen = await mount();
    const { editor } = screen;
    await type("\none\n\n> quoted");
    await caretAtEndOf(editor, 2);
    await type("```");
    await caretAtEndOf(editor, 0);
    await paste(editor, "```");
    await type("X");
    expect(value(editor)).toBe("```\none\n```\nX\n> quoted");
  });

  it("keeps one empty line between paired fences", async () => {
    await using screen = await mount();
    const { editor } = screen;
    await type("\n\n```");
    await caretAtEndOf(editor, 0);
    await type("```");
    await enter();
    expect(value(editor).replace(/\n$/, "")).toBe("```\n\n```");
  });

  it("keeps one empty line typed inside an open block, until code replaces it", async () => {
    await using screen = await mount();
    const { editor } = screen;
    await type("```\n\n```");
    expect(value(editor).replace(/\n$/, "")).toBe("```\n\n```");
    await caretAtEndOf(editor, 0);
    await type("x");
    expect(value(editor).replace(/\n$/, "")).toBe("```\nx\n```");
  });

  it("keeps the empty line of a restored draft", async () => {
    await using screen = await mount("```\n\n```");
    expect(value(screen.editor)).toBe("```\n\n```");
  });

  it("keeps a closer typed deeper than the code as code", async () => {
    await using screen = await mount();
    const { editor } = screen;
    await type("```\none\n    ```");
    expect(blocks(editor)).toEqual(["code():one\n    ```"]);
  });

  it("pairs a pasted closer that has prose after it", async () => {
    await using screen = await mount();
    const { editor } = screen;
    await type("```");
    await paste(editor, "\ncode\n```\nprose");
    expect(blocks(editor)).toEqual(["code():code", "prose"]);
    expect(value(editor)).toBe("```\ncode\n```\nprose");
  });

  it("completing the opener above a closing fence takes Enter", async () => {
    await using screen = await mount();
    const { editor } = screen;
    await type("\none\n```");
    await caretAtEndOf(editor, 0);
    await type("```");
    expect(blocks(editor)).toEqual(["```", "one", "```"]);
  });
});

describe("second review findings", () => {
  it("pairs a typed closing fence straight away when one empty line is between", async () => {
    await using screen = await mount();
    const { editor } = screen;
    await type("\n\n");
    await caretAtEndOf(editor, 0);
    await type("```");
    await caretAtEndOf(editor, 2);
    await type("```");
    expect(blocks(editor)[0]).toBe("code():");
    expect(value(editor).startsWith("```\n\n```")).toBe(true);
  });

  it("pairs a pasted closing fence that has trailing spaces, and keeps them", async () => {
    await using screen = await mount();
    const { editor } = screen;
    await literalOpening(editor, "one\n");
    await caretAtEnd(editor);
    await paste(editor, "```  ");
    expect(blocks(editor)[0]).toBe("code():one");
    expect(value(editor).startsWith("```\none\n```  ")).toBe(true);
  });

  it("sends on Enter once the caret has been moved after a typed closer", async () => {
    await using screen = await mount();
    const { editor, sent } = screen;
    await type("```\none\n```");
    const caret = editor.state.selection.from;
    await act(async () => {
      editor.commands.setTextSelection(2);
    });
    await act(async () => {
      editor.commands.setTextSelection(caret);
    });
    await enter();
    expect(sent).toHaveLength(1);
  });
});

describe("third review findings", () => {
  it("closes an open block on a pasted closer longer than its fence", async () => {
    await using screen = await mount();
    const { editor } = screen;
    await type("```\none\n");
    await paste(editor, "````");
    expect(blocks(editor)[0]).toBe("code():one");
    expect(value(editor).startsWith("```\none\n````")).toBe(true);
  });

  it("keeps the indentation of a closer typed inside an open block", async () => {
    await using screen = await mount();
    const { editor } = screen;
    await type("```\none\n  ```");
    expect(blocks(editor)[0]).toBe("code():one");
    expect(value(editor).startsWith("```\none\n  ```")).toBe(true);
  });
});

describe("fourth review findings", () => {
  it.each([
    {
      name: "the editor was left and refocused",
      act: async (editor: Editor) => {
        await act(async () => editor.view.dom.blur());
        await act(async () => editor.view.dom.focus());
      },
    },
    {
      name: "the caret was clicked where it already was",
      act: async (editor: Editor) => {
        await userEvent.click(editor.view.dom.querySelector("p:last-child")!);
      },
    },
    { name: "an arrow key had nowhere to move", act: () => userEvent.keyboard("{ArrowDown}") },
    { name: "Escape was pressed", act: () => userEvent.keyboard("{Escape}") },
  ])("sends on Enter after a typed closer once $name", async ({ act: interrupt }) => {
    await using screen = await mount();
    await type("```\none\n```");
    await interrupt(screen.editor);
    await enter();
    expect(screen.sent).toHaveLength(1);
  });

  it("keeps a typed closer's indentation that matches a pasted line", async () => {
    await using screen = await mount();
    const { editor } = screen;
    await type("```\n");
    await paste(editor, "  one\n");
    await type("  ```");
    expect(value(editor).startsWith("```\n  one\n  ```")).toBe(true);
  });

  it("keeps a closer's indentation that was deleted and typed again", async () => {
    await using screen = await mount();
    const { editor } = screen;
    await type("```\n  one\n");
    await userEvent.keyboard("{Backspace}{Backspace}");
    await type("  ```");
    expect(value(editor).startsWith("```\n  one\n  ```")).toBe(true);
  });

  it("reads a typed four-space closer as code, though the line above is as deep", async () => {
    await using screen = await mount();
    const { editor } = screen;
    await type("```\n");
    await paste(editor, "    one\n");
    await type("    ```");
    expect(blocks(editor)[0]).toBe("code():    one\n    ```");
  });
});
