import type { Editor } from "@tiptap/core";
import { detectPastedSecrets } from "@t3tools/client-runtime/secret-request";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, fakeTimers, render } from "../test/render";

import {
  ComposerPromptEditorTiptap as ComposerPromptEditor,
  type ComposerPromptEditorProps,
} from "./components/ComposerPromptEditorTiptap";
import { serializeEditorDoc } from "@t3tools/client-runtime/composer-editor/rich-text-doc";
import { composerVimController, readComposerVimMode } from "./composer-vim";

function Composer({
  value,
  draftKey = "",
  disabled = false,
  richTextEnabled = true,
  vimrc = "",
  onVimClipboardPaste = () => false,
  onCommandKeyDown = () => false,
}: {
  value: string;
  draftKey?: string;
  disabled?: boolean;
  richTextEnabled?: boolean;
  vimrc?: string;
  onVimClipboardPaste?: (text: string) => boolean;
  onCommandKeyDown?: ComposerPromptEditorProps["onCommandKeyDown"];
}) {
  const [prompt, setPrompt] = useState({ value, cursor: value.length });
  return (
    <ComposerPromptEditor
      editorRef={{ current: null }}
      draftKey={draftKey}
      value={prompt.value}
      cursor={prompt.cursor}
      richTextEnabled={richTextEnabled}
      vimModeEnabled
      vimrc={vimrc}
      onVimClipboardPaste={onVimClipboardPaste}
      contextRecords={new Map()}
      skills={[]}
      disabled={disabled}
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
  await vi.waitFor(() => expect(composerVimController(editor.view)).toBeDefined());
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

it.each([
  {
    value: "# Title\n- one\n- two\n- three",
    keys: "ggyyjjVp",
    expected: "# Title\n- one\n# Title\n- three",
  },
  { value: "# Title\n\nbody", keys: "ggyyGp", expected: "# Title\n\nbody\n# Title" },
  { value: "# Title", keys: "dd", expected: "" },
  { value: "# A", keys: "0xiB{Escape}", expected: "# B" },
  { value: "**bold**", keys: "0xux", expected: "**old**" },
  { value: "# Title\nfoo bar", keys: "gg0y$j0lp", expected: "# Title\nfoTitleo bar" },
  { value: "# Title\n- item1\nplain", keys: "ggyyjVp", expected: "# Title\n# Title\nplain" },
  { value: "# Title\nplain", keys: 'gg"ayyj"AyyG"ap', expected: "# Title\nplain\n# Title\nplain" },
  { value: "# Title\n---\nsecond", keys: "ggyyjp", expected: "# Title\n---\n# Title\nsecond" },
  {
    value: "# Title\nTitle",
    keys: 'gg"ayyj"byyG"ap"bp',
    expected: "# Title\nTitle\n# Title\nTitle",
  },
  {
    value: "# Title\n- one\n- two\n- three",
    keys: "ggyyjjp",
    expected: "# Title\n- one\n- two\n# Title\n- three",
  },
  { value: "a **bold** c", keys: "0wx", expected: "a **old** c" },
  { value: "a **bold** c", keys: "0wdw", expected: "a c" },
  { value: "**bold** text", keys: "0yyp", expected: "**bold** text\n**bold** text" },
  { value: "- one", keys: "otwo{Escape}", expected: "- one\n- two" },
  { value: "- one\n- two\n- three", keys: "ggj2>>", expected: "- one\n  - two\n  - three" },
  {
    value: "- one\n  - two\n- source",
    keys: "Gyykp",
    expected: "- one\n  - two\n  - source\n- source",
  },
  { value: "```\na\nb\n```", keys: "ggjdd", expected: "```\na\n```" },
  { value: "one two", keys: "0cwthree{Escape}w.", expected: "three three" },
  { value: "abc **bold** def", keys: "0wliZ{Escape}0.", expected: "Zabc **bZold** def" },
  { value: "one two", keys: "0cwthree{Escape}u", expected: "one two" },
  { value: "xABx", keys: "02lma:%s/x/yy/g{Enter}u{Control>}r{/Control}`ax", expected: "yyAyy" },
  { value: "a\nb\nca\nb\nc", keys: ":%s/a\\nb\\nc/x\\ny/{Enter}", expected: "x\nyx\ny" },
  { value: "a **bold** c", keys: "0wcwnew{Escape}ux", expected: "a **old** c" },
  {
    value: "a **bold** c",
    keys: "0wcwnew{Escape}u{Control>}r{/Control}uu",
    expected: "a **bold** c",
  },
  { value: "hi 🚀 there", keys: "0yyp", expected: "hi 🚀 there\nhi 🚀 there" },
  { value: "a🚀z", keys: "02x", expected: "z" },
  { value: "a🚀z", keys: "0lr!x", expected: "az" },
  { value: "a🚀", keys: "hx", expected: "🚀" },
  { value: "ab🚀!", keys: "$X", expected: "ab!" },
  { value: "ab🚀!", keys: "$dh", expected: "ab!" },
  { value: "ab🚀!", keys: "0llvd", expected: "ab!" },
  { value: "# Title", keys: "ggOintro{Escape}", expected: "intro\n# Title" },
  { value: "**bold**\n```\ncode\n```", keys: "ggyyGp", expected: "**bold**\n```\ncode\nbold\n```" },
  { value: "```\na\nb\n```\nafter", keys: "ggjdd", expected: "```\na\n```\nafter" },
  { value: "- one\n- two\n\npara", keys: "ggjdd", expected: "- one\n\npara" },
  { value: "a\nb", keys: "Gddp", expected: "a\nb" },
  { value: "plain\n# Heading", keys: 'Gdd"1p', expected: "plain\n# Heading" },
  { value: "# Title\n**bold**", keys: "ggyyjVpp", expected: "# Title\n# Title\n**bold**" },
  { value: "a **bold** c", keys: "gUU", expected: "A **BOLD** C" },
  { value: "a **bold** c", keys: "0w~", expected: "a **Bold** c" },
  { value: "a **bold** c", keys: "0wRxy{Escape}", expected: "a **xyld** c" },
  { value: "**bold**\nplain", keys: "ggyyjVp", expected: "**bold**\n**bold**" },
])(
  "edits $value with $keys as shown, keeping its Markdown whole",
  async ({ value, keys, expected }) => {
    await using screen = await mountVimComposer({ value });
    await userEvent.keyboard(`{Escape}${keys}`);
    expect(screen.value()).toBe(expected);
  },
);

it("applies leader and insert mappings without splitting emoji", async () => {
  const vimrc = [
    'let mapleader = " "',
    "inoremap jk <Esc>",
    "inoremap z 🚀<Left>X<Right>!",
    "nnoremap <leader>d dd",
  ].join("\n");
  await using screen = await mountVimComposer({ value: "one\ntwo", vimrc });
  await userEvent.keyboard("zjk");
  expect(screen.mode()).toBe("normal");
  expect(screen.value()).toBe("one\ntwoX🚀!");
  await userEvent.keyboard("gg d");
  expect(screen.value()).toBe("twoX🚀!");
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
});

it("lands motions on inline chips and edits them without hitting neighbors", async () => {
  await using screen = await mountVimComposer({ value: "see now" });
  await act(async () => {
    screen.editor.commands.insertContentAt(5, [
      { type: "composer-mention", attrs: { path: "src/app.ts", source: "[app.ts](src/app.ts)" } },
      { type: "text", text: " " },
    ]);
  });
  expect(screen.chips()).toEqual(["src/app.ts"]);
  await userEvent.keyboard("{Escape}0wx");
  expect(screen.chips()).toEqual([]);
  expect(screen.value()).toBe("see  now");
});

it("undoes a bulk substitution as one edit", async () => {
  const many = `${"a".repeat(20_000)}\n${Array.from({ length: 130 }, (_, index) => `a${index}`).join("\n")}`;
  await using bulkScreen = await mountVimComposer({ value: many });
  await userEvent.keyboard("{Escape}:%s/a/bb/g{Enter}");
  expect(bulkScreen.value()).toBe(many.replaceAll("a", "bb"));
  await userEvent.keyboard("u");
  expect(bulkScreen.value()).toBe(many);
  await userEvent.keyboard(":%d{Enter}");
  expect(bulkScreen.value()).toBe("");
  expect(bulkScreen.mode()).toBe("normal");
});

it("substitutes whole code points across rich text boundaries", async () => {
  await using screen = await mountVimComposer({ value: "**a**b🚀" });
  await userEvent.keyboard("{Escape}:%s/./&/g{Enter}");
  expect(screen.value()).toBe("**a**b🚀");
  await userEvent.keyboard(":");
  await userEvent.fill(
    screen.container.querySelector<HTMLInputElement>(".composer-vim-panel input")!,
    "s/ab/🚀/",
  );
  await userEvent.keyboard("{Enter}");
  expect(screen.editor.state.doc.textContent).toBe("🚀🚀");

  // The identity escape forces legacy regex matching, which can capture half an emoji.
  await using legacy = await mountVimComposer({ value: "a#🚀b#🚀c#z", vimrc: "set pcre" });
  await userEvent.keyboard("{Escape}:%s/\\#(.)/$1/g{Enter}");
  expect(legacy.value()).toBe("a🚀b🚀cz");
});

it("protects built-ins from unmap, canonicalizes vimrc keys, and cancels jk on caret move", async () => {
  const vimrc = "nunmap i\nset tw=80\ninoremap jk <esc>";
  await using screen = await mountVimComposer({ value: "abc", vimrc });
  // A stray unmap must not remove the built-in command.
  await userEvent.keyboard("{Escape}0xA");
  expect(screen.value()).toBe("bc");
  // Moving the caret between `j` and `k` cancels the pending prefix instead of deleting `c`.
  await userEvent.keyboard("j{ArrowLeft}k");
  expect(screen.mode()).toBe("insert");
  expect(screen.value()).toBe("bckj");
  // Lowercase `<esc>` still exits insert mode when typed contiguously.
  await userEvent.keyboard("jk");
  expect(screen.mode()).toBe("normal");
  expect(screen.value()).toBe("bckj");
});

it("falls back to insert commands without dropping the first typed character", async () => {
  await using screen = await mountVimComposer({
    value: "abc",
    vimrc: "nnoremap AA dd\nnnoremap ii dd",
  });
  await userEvent.keyboard("{Escape}Ahello{Escape}0iword{Escape}");
  expect(screen.value()).toBe("wordabchello");
  await userEvent.keyboard("ii");
  expect(screen.value()).toBe("");
});

it("restores Vim command boundaries with the draft", async () => {
  await using screen = await mountVimComposer({ value: "one two", draftKey: "vim-original" });
  await userEvent.keyboard("{Escape}0cwthree{Escape}");
  expect(screen.value()).toBe("three two");
  await screen.rerender(<Composer value="three two" draftKey="vim-other" />);
  await screen.rerender(<Composer value="three two" draftKey="vim-original" />);
  await userEvent.keyboard("{Escape}u");
  expect(screen.value()).toBe("one two");
});

it("does not put a pending clipboard read into a replacement prompt", async () => {
  await using screen = await mountVimComposer({ value: "" });
  const { VimHost } = await import("./vim/vimEngine");
  const read = Promise.withResolvers<string>();
  using clipboard = vi.spyOn(VimHost, "readClipboard").mockReturnValue(read.promise);
  await userEvent.keyboard('{Escape}"+p');
  expect(clipboard).toHaveBeenCalledOnce();
  await act(async () => {
    screen.editor.commands.setContent("recalled", { emitUpdate: false });
    read.resolve("clipboard");
    await read.promise;
  });
  expect(screen.value()).toBe("recalled");
  const moved = Promise.withResolvers<string>();
  clipboard.mockReturnValue(moved.promise);
  await userEvent.keyboard('0"+pl');
  expect(clipboard).toHaveBeenCalledTimes(2);
  await act(async () => {
    moved.resolve("clipboard");
    await moved.promise;
  });
  expect(screen.value()).toBe("recalled");
  const switched = Promise.withResolvers<string>();
  clipboard.mockReturnValue(switched.promise);
  await userEvent.keyboard('"+pi');
  await act(async () => {
    switched.resolve("clipboard");
    await switched.promise;
  });
  expect(screen.value()).toBe("recalled");
  await userEvent.keyboard("{Escape}");
  const blurred = Promise.withResolvers<string>();
  clipboard.mockReturnValue(blurred.promise);
  await userEvent.keyboard('"+p');
  await act(async () => {
    screen.editor.view.dom.blur();
    blurred.resolve("clipboard");
    await blurred.promise;
    screen.editor.view.focus();
  });
  expect(screen.value()).toBe("recalled");
  const disabled = Promise.withResolvers<string>();
  clipboard.mockReturnValue(disabled.promise);
  await userEvent.keyboard('{Escape}"+p');
  expect(clipboard).toHaveBeenCalledTimes(5);
  await screen.rerender(<Composer value="recalled" disabled />);
  await act(async () => {
    disabled.resolve("clipboard");
    await disabled.promise;
  });
  expect(screen.value()).toBe("recalled");
});

it("only restores a clipboard register's formatting while its text matches", async () => {
  await using screen = await mountVimComposer({
    value: "# Title\nbody",
    onVimClipboardPaste: (text) => detectPastedSecrets(text) !== null,
  });
  const { VimHost } = await import("./vim/vimEngine");
  using write = vi.spyOn(VimHost, "writeClipboard").mockImplementation(() => {});
  using read = vi
    .spyOn(VimHost, "readClipboard")
    .mockResolvedValueOnce("Title\n")
    .mockResolvedValueOnce("!");
  await userEvent.keyboard('{Escape}gg"+yyG"+p');
  expect(write).toHaveBeenCalledWith("Title\n");
  expect(screen.value()).toBe("# Title\nbody\n# Title");
  await userEvent.keyboard('gg$"+p');
  expect(read).toHaveBeenCalledTimes(2);
  expect(screen.value()).toBe("# Title!\nbody\n# Title");
  read.mockResolvedValueOnce(`ghp_${"aB3dEF5gH7jK9mN1pQ".repeat(2)}`);
  await userEvent.keyboard('"+p');
  expect(screen.value()).toBe("# Title!\nbody\n# Title");
});

it("resets replace mode, marks, and macro recording on blur and draft swap", async () => {
  await using screen = await mountVimComposer({ value: "hello" });
  await userEvent.keyboard("{Escape}0R");
  expect(screen.mode()).toBe("replace");
  await act(async () => {
    screen.editor.view.dom.blur();
  });
  expect(screen.mode()).toBe("insert");
  await act(async () => {
    screen.editor.view.focus();
  });
  await userEvent.keyboard("{Escape}0maqa");
  const { Vim } = await import("./vim/vimEngine");
  expect(Vim.getVimGlobalState_().macroModeState.isRecording).toBe(true);
  await screen.rerender(<Composer value="hello" draftKey="next" />);
  expect(screen.mode()).toBe("insert");
  expect(Vim.getVimGlobalState_().macroModeState.isRecording).toBe(false);
  await userEvent.keyboard("{Escape}qaA!");
  await using other = await mountVimComposer({ value: "second" });
  expect(Vim.getVimGlobalState_().macroModeState.isRecording).toBe(false);
  await userEvent.keyboard("other{Escape}");
  expect(other.value()).toBe("secondother");
  await act(async () => screen.editor.view.focus());
  await userEvent.keyboard("{Escape}@a");
  expect(screen.value()).toBe("hello!!");
});

it("does not submit on unfinished commands or visual Enter and keeps emoji intact on put", async () => {
  const onCommandKeyDown = vi.fn<NonNullable<ComposerPromptEditorProps["onCommandKeyDown"]>>(
    (key) => key === "Enter",
  );
  await using screen = await mountVimComposer({
    value: "a🚀z",
    onCommandKeyDown,
    vimrc: "nnoremap dx yy",
  });
  await userEvent.keyboard("{Escape}");
  {
    using _timers = fakeTimers();
    await userEvent.keyboard("d");
    await act(() => vi.advanceTimersByTime(1000));
    await userEvent.keyboard("{Enter}");
  }
  await userEvent.keyboard("v{Enter}{Escape}");
  expect(onCommandKeyDown).not.toHaveBeenCalledWith("Enter", expect.anything(), expect.anything());
  await userEvent.keyboard("0yllp");
  expect(screen.value()).toBe("a🚀az");
});

it("claims mapped shortcuts only in their mode and prefix, and replays macros", async () => {
  const vimrc = [
    "nnoremap x l",
    "nnoremap x h",
    "nunmap x",
    "nnoremap <C-r> dd",
    "nnoremap g<C-s> x",
    "nnoremap dx yy",
    "inoremap jk <Esc>",
  ].join("\n");
  await using screen = await mountVimComposer({ value: "one two three", vimrc });
  // Normal-only Ctrl mapping is not claimed while in insert mode.
  const claims = (key: string, code: string) =>
    composerVimController(screen.editor.view)?.claimsMapping(
      new KeyboardEvent("keydown", { key, code, ctrlKey: true }),
    );
  expect(claims("r", "KeyR")).toBe(false);
  // Non-Latin letters on physical J/K do not trigger `inoremap jk <Esc>`.
  await act(async () => {
    for (const [key, code] of [
      ["о", "KeyJ"],
      ["л", "KeyK"],
    ] as const) {
      screen.editor.view.dom.dispatchEvent(
        new KeyboardEvent("keydown", { key, code, bubbles: true, cancelable: true }),
      );
    }
  });
  expect(screen.mode()).toBe("insert");
  await userEvent.keyboard("{Escape}");
  expect(claims("r", "KeyR")).toBe(true);
  expect(claims("s", "KeyS")).toBe(false);
  await userEvent.keyboard("g");
  expect(claims("ы", "KeyS")).toBe(true);
  await userEvent.keyboard("{Escape}");
  // Redefined and unmapped `x` falls back to deleting, not moving right.
  await userEvent.keyboard("0x");
  expect(screen.value()).toBe("ne two three");
  // Macro recording does not double-log keys replayed from a user-mapping prefix.
  await userEvent.keyboard("0qadwq");
  expect(screen.value()).toBe("two three");
  await userEvent.keyboard("@a");
  expect(screen.value()).toBe("three");
});

it("cancels a held delete on caret movement and replays a held insert synchronously", async () => {
  await using screen = await mountVimComposer({
    value: "abc",
    vimrc: "nnoremap xq yy\nnnoremap ii dd",
  });
  await userEvent.keyboard("{Escape}0");
  using _timers = fakeTimers();
  await userEvent.keyboard("x");
  await act(() => {
    screen.editor.commands.setTextSelection(3);
    vi.advanceTimersByTime(1000);
  });
  expect(screen.value()).toBe("abc");
  await userEvent.keyboard("x");
  await act(() => vi.advanceTimersByTime(1000));
  expect(screen.value()).toBe("ab");
  await userEvent.keyboard("0qai");
  await act(() => vi.advanceTimersByTime(1000));
  await userEvent.keyboard("Z{Escape}q@a");
  expect(screen.value()).toBe("ZZab");
  expect(screen.mode()).toBe("normal");
});
