import type { Editor } from "@tiptap/core";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../test/render";

import {
  ComposerPromptEditorTiptap as ComposerPromptEditor,
  type ComposerPromptEditorProps,
} from "./components/ComposerPromptEditorTiptap";
import { serializeEditorDoc } from "@t3tools/client-runtime/composer-editor/rich-text-doc";
import { readComposerVimMode, whenComposerVimReady } from "./composer-vim";

vi.mock(import("./state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig, DEFAULT_KEYBINDINGS } =
    await import("@t3tools/shared/keybindings");
  return {
    ...(await original()),
    primaryServerKeybindingsAtom: Atom.make(compileResolvedKeybindingsConfig(DEFAULT_KEYBINDINGS)),
  };
});

function Composer({
  value,
  richTextEnabled = true,
  vimrc = "",
  onCommandKeyDown = () => false,
}: {
  value: string;
  richTextEnabled?: boolean;
  vimrc?: string;
  onCommandKeyDown?: ComposerPromptEditorProps["onCommandKeyDown"];
}) {
  const [prompt, setPrompt] = useState({ value, cursor: value.length });
  return (
    <ComposerPromptEditor
      editorRef={{ current: null }}
      value={prompt.value}
      cursor={prompt.cursor}
      richTextEnabled={richTextEnabled}
      vimModeEnabled
      vimrc={vimrc}
      contextRecords={new Map()}
      skills={[]}
      disabled={false}
      placeholder=""
      onChange={(nextValue, nextCursor) => setPrompt({ value: nextValue, cursor: nextCursor })}
      onPaste={() => {}}
      onCommandKeyDown={onCommandKeyDown}
    />
  );
}

async function mountVimComposer(props: Parameters<typeof Composer>[0]) {
  await using stack = new AsyncDisposableStack();
  const screen = stack.use(await render(<Composer {...props} />));
  const element = screen.container.querySelector<HTMLElement & { editor: Editor }>(".tiptap");
  if (!element) throw new Error("Composer did not mount");
  const { editor } = element;
  await whenComposerVimReady(editor.view);
  await act(async () => {
    // Tiptap's focus command waits a frame; keys typed before then would land on the page.
    editor.view.focus();
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
  });
  const environment = stack.move();
  return Object.assign(screen, {
    [Symbol.asyncDispose]: () => environment.disposeAsync(),
    editor,
    value: () => serializeEditorDoc(editor.state.doc).value,
    mode: () => readComposerVimMode(editor.state),
    chips: () => {
      const paths: string[] = [];
      editor.state.doc.descendants((node) => {
        if (node.type.name === "composer-mention") paths.push(String(node.attrs.path));
      });
      return paths;
    },
  });
}

it("edits with normal mode commands and undoes each one whole", async () => {
  await using screen = await mountVimComposer({ value: "one two three" });
  await userEvent.keyboard("{Escape}");
  expect(screen.mode()).toBe("normal");
  await userEvent.keyboard("0dw");
  expect(screen.value()).toBe("two three");
  await userEvent.keyboard("A four{Escape}");
  expect(screen.value()).toBe("two three four");
  await userEvent.keyboard("u");
  expect(screen.value()).toBe("two three");
  await userEvent.keyboard("u");
  expect(screen.value()).toBe("one two three");
  await userEvent.keyboard("{Control>}r{/Control}");
  expect(screen.value()).toBe("two three");
});

it("deletes and puts whole lines, keeping a chip", async () => {
  await using screen = await mountVimComposer({ value: "first here\nsecond" });
  await act(async () => {
    screen.editor.commands.insertContentAt(7, [
      { type: "composer-mention", attrs: { path: "src/app.ts", source: "[app.ts](src/app.ts)" } },
      { type: "text", text: " " },
    ]);
  });
  expect(screen.chips()).toEqual(["src/app.ts"]);
  await userEvent.keyboard("{Escape}gg");
  await userEvent.keyboard("ddp");
  expect(screen.value()).toBe("second\nfirst [app.ts](src/app.ts) here");
  expect(screen.chips()).toEqual(["src/app.ts"]);
});

it("keeps a heading when its line is yanked and put", async () => {
  await using screen = await mountVimComposer({ value: "# Title\n\nbody" });
  await userEvent.keyboard("{Escape}ggyyGp");
  expect(screen.value()).toBe("# Title\n\nbody\n# Title");
});

it("lets an open menu claim Escape, sends on Enter, and types nothing in normal mode", async () => {
  let escapes = 0;
  // The first Escape closes an open menu.
  const onCommandKeyDown = vi.fn<NonNullable<ComposerPromptEditorProps["onCommandKeyDown"]>>(
    (key) => key === "Escape" && ++escapes === 1,
  );
  await using screen = await mountVimComposer({ value: "draft", onCommandKeyDown });
  await userEvent.keyboard("{Escape}");
  expect(screen.mode()).toBe("insert");
  await userEvent.keyboard("{Escape}");
  expect(screen.mode()).toBe("normal");
  await userEvent.keyboard("zq{Enter}");
  expect(screen.value()).toBe("draft");
  expect(onCommandKeyDown).toHaveBeenLastCalledWith("Enter", expect.anything(), true);
});

it("returns to insert mode when focus leaves", async () => {
  await using screen = await mountVimComposer({ value: "draft" });
  await userEvent.keyboard("{Escape}");
  expect(screen.mode()).toBe("normal");
  await act(async () => {
    screen.editor.view.dom.blur();
  });
  expect(screen.mode()).toBe("insert");
});

it.each([
  { value: "a **bold** c", keys: "0wx", expected: "a **old** c" },
  { value: "a **bold** c", keys: "0wdw", expected: "a c" },
  { value: "**bold** text", keys: "0yyp", expected: "**bold** text\n**bold** text" },
  { value: "- one", keys: "otwo{Escape}", expected: "- one\n- two" },
  { value: "```\na\nb\n```", keys: "ggjdd", expected: "```\na\n```" },
  { value: "one two", keys: "0cwthree{Escape}w.", expected: "three three" },
  { value: "one two", keys: "0cwthree{Escape}u", expected: "one two" },
  { value: "a **bold** c", keys: "0wcwnew{Escape}ux", expected: "a **old** c" },
  {
    value: "a **bold** c",
    keys: "0wcwnew{Escape}u{Control>}r{/Control}uu",
    expected: "a **bold** c",
  },
  { value: "hi 🚀 there", keys: "0yyp", expected: "hi 🚀 there\nhi 🚀 there" },
  { value: "# Title", keys: "ggOintro{Escape}", expected: "intro\n# Title" },
  { value: "**bold**\n```\ncode\n```", keys: "ggyyGp", expected: "**bold**\n```\ncode\nbold\n```" },
])(
  "edits $value with $keys as shown, keeping its Markdown whole",
  async ({ value, keys, expected }) => {
    await using screen = await mountVimComposer({ value });
    await userEvent.keyboard(`{Escape}${keys}`);
    expect(screen.value()).toBe(expected);
  },
);

it("applies a vimrc: a leader mapping, an insert mode escape, and problems by line", async () => {
  const vimrc = [
    'let mapleader = " "',
    "inoremap jk <Esc>",
    '" a comment',
    "nnoremap <leader>d dd",
    "set nosuchoption",
    "colorscheme desert",
  ].join("\n");
  await using screen = await mountVimComposer({ value: "one\ntwo", vimrc });
  await userEvent.keyboard("!jk");
  expect(screen.mode()).toBe("normal");
  expect(screen.value()).toBe("one\ntwo!");
  await userEvent.keyboard("gg d");
  expect(screen.value()).toBe("two!");
  const { applyVimrc } = await import("./vim/vimrc");
  expect(applyVimrc(vimrc).problems).toEqual([
    { line: 5, kind: "unknown-option", subject: "nosuchoption" },
    { line: 6, kind: "unsupported", subject: "colorscheme" },
  ]);
});

it("runs : commands and / searches from the prompt line, then returns to the draft", async () => {
  const onCommandKeyDown = vi.fn<NonNullable<ComposerPromptEditorProps["onCommandKeyDown"]>>(
    () => false,
  );
  await using screen = await mountVimComposer({ value: "one two one", onCommandKeyDown });
  await userEvent.keyboard("{Escape}:s/one/three/g{Enter}");
  expect(screen.value()).toBe("three two three");
  expect(document.activeElement).toBe(screen.editor.view.dom);
  expect(screen.mode()).toBe("normal");
  await userEvent.keyboard("0/two{Enter}");
  // The engine highlights matches a moment after the search.
  await vi.waitFor(() => {
    const matches = screen.editor.view.dom.querySelectorAll(".composer-vim-search");
    expect(Array.from(matches, (match) => match.textContent).join("")).toBe("two");
  });
  await userEvent.keyboard("{Escape}");
  expect(screen.editor.view.dom.querySelectorAll(".composer-vim-search")).toHaveLength(0);
  await userEvent.keyboard("x");
  expect(screen.value()).toBe("three wo three");
  await userEvent.keyboard(":registers{Enter}{Enter}");
  expect(onCommandKeyDown).not.toHaveBeenCalledWith("Enter", expect.anything(), expect.anything());
});

it("restores the full change on redo after undo collapses Markdown", async () => {
  await using screen = await mountVimComposer({ value: "a **bold** c" });
  await userEvent.keyboard("{Escape}0wcwnew{Escape}u");
  expect(screen.value()).toBe("a **bold** c");
  await userEvent.keyboard("{Control>}r{/Control}");
  expect(screen.value()).toBe("a new c");
  await userEvent.keyboard("u");
  expect(screen.value()).toBe("a **bold** c");
});

it("keeps lifecycle transitions safe with mappings, prefix replay, and bad vimrc lines", async () => {
  const vimrc = [
    'let g:mapleader = ","',
    "nnoremap i x",
    "nnoremap dx yy",
    "set langmap",
    "nnoremap :foo bar",
    "unmap nonexistent",
  ].join("\n");
  await using screen = await mountVimComposer({ value: "one two", vimrc });
  expect(screen.mode()).toBe("insert");
  expect(screen.value()).toBe("one two");
  await userEvent.keyboard("{Escape}0r");
  await act(async () => {
    screen.editor.view.dom.blur();
  });
  expect(screen.mode()).toBe("insert");
  expect(screen.value()).toBe("one two");
  await act(async () => {
    screen.editor.view.focus();
  });
  await userEvent.keyboard("{Escape}0dw");
  expect(screen.value()).toBe("two");
  const { applyVimrc } = await import("./vim/vimrc");
  expect(applyVimrc(vimrc).problems).toEqual([
    { line: 4, kind: "invalid-option-value", subject: "langmap" },
    { line: 5, kind: "unsupported", subject: ":foo" },
    { line: 6, kind: "no-such-mapping", subject: "nonexistent" },
  ]);
});
