import type { ComposerFileAttachment } from "../composerDraftStore";
import { formatInlineContextReference } from "../lib/composerContextReferences";
import { fileContextReference } from "../lib/composerContextRecords";
import { type NoteChipRef, noteContextId, noteContextReference } from "../lib/noteContext";
import {
  reconcileAttachmentContextReferences,
  type RetainedContextPayloads,
  useRetainedContextPayloads,
} from "./chat/composerContextUndo";

<<<<<<< HEAD
import {
  ComposerContextId,
  type ComposerContextRecord,
  EnvironmentId,
  ProjectId,
  type ServerProviderSkill,
} from "@t3tools/contracts";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  encodeComposerContextFragment,
} from "@t3tools/shared/composerContextClipboard";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
||||||| 163c174803
import {
  ComposerContextId,
  type ComposerContextRecord,
  EnvironmentId,
  type ServerProviderSkill,
} from "@t3tools/contracts";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  encodeComposerContextFragment,
} from "@t3tools/shared/composerContextClipboard";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
=======
import { type ServerProviderSkill } from "@t3tools/contracts";
>>>>>>> 48308f146c
import type { Editor } from "@tiptap/core";
import { createElement, createRef, useEffect, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
<<<<<<< HEAD
import { cdp, page, userEvent } from "vite-plus/test/browser";
||||||| 163c174803
import { cdp, userEvent } from "vite-plus/test/browser";
=======
import { userEvent } from "vite-plus/test/browser";
>>>>>>> 48308f146c

import "~/index.css";
import { act, fakeTimers, render } from "../../test/render";

import { serializeEditorDoc } from "~/composer-rich-text-doc";
import { isMacPlatform } from "~/lib/utils";
import { registerCommands } from "~/shortcuts/dispatcher";
import {
  ComposerPromptEditorTiptap as ComposerPromptEditor,
  type ComposerPromptEditorHandle,
  type ComposerPromptEditorProps,
} from "./ComposerPromptEditorTiptap";

vi.mock(import("../state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig, DEFAULT_KEYBINDINGS } =
    await import("@t3tools/shared/keybindings");
  return {
    ...(await original()),
    primaryServerKeybindingsAtom: Atom.make(
      compileResolvedKeybindingsConfig([
        ...DEFAULT_KEYBINDINGS,
        { key: "mod+arrowup", command: "thread.previous" },
        { key: "mod+arrowdown", command: "thread.next" },
      ]),
    ),
  };
});

const babysit: ServerProviderSkill = {
  name: "babysit",
  path: "/skills/babysit/SKILL.md",
  enabled: true,
};

function Composer({
  value,
  richTextEnabled,
  skills,
  onChange,
  onCommandKeyDown = () => false,
  importContextFragment,
  literalText = false,
  disabled = false,
  editorRef = createRef<ComposerPromptEditorHandle>(),
  placeholder = "",
  placeholderSuffix,
  noteContexts,
}: {
  value: string;
  richTextEnabled: boolean;
  skills: ReadonlyArray<ServerProviderSkill>;
  noteContexts?: ComposerPromptEditorProps["noteContexts"];
  onChange?: ComposerPromptEditorProps["onChange"] | undefined;
  onCommandKeyDown?: ComposerPromptEditorProps["onCommandKeyDown"] | undefined;
  importContextFragment?: ComposerPromptEditorProps["importContextFragment"];
  literalText?: boolean;
  disabled?: boolean;
  editorRef?: ComposerPromptEditorProps["editorRef"];
  placeholder?: string;
  placeholderSuffix?: ComposerPromptEditorProps["placeholderSuffix"];
}) {
  const [prompt, setPrompt] = useState({ value, cursor: value.length });
  return (
    <ComposerPromptEditor
      editorRef={editorRef}
      value={prompt.value}
      cursor={prompt.cursor}
      richTextEnabled={richTextEnabled}
      contextRecords={new Map()}
      {...(noteContexts ? { noteContexts } : {})}
      skills={skills}
      disabled={disabled}
      placeholder={placeholder}
      placeholderSuffix={placeholderSuffix}
      onChange={(...args) => {
        setPrompt({ value: args[0], cursor: args[1] });
        onChange?.(...args);
      }}
      onPaste={() => {}}
      onCommandKeyDown={onCommandKeyDown}
      importContextFragment={importContextFragment}
      literalText={literalText}
    />
  );
}

function composer(
  value: string,
  richTextEnabled = true,
  skills: ReadonlyArray<ServerProviderSkill> = [],
  onChange?: ComposerPromptEditorProps["onChange"],
  onCommandKeyDown?: ComposerPromptEditorProps["onCommandKeyDown"],
) {
  return (
    <Composer
      value={value}
      richTextEnabled={richTextEnabled}
      skills={skills}
      onChange={onChange}
      onCommandKeyDown={onCommandKeyDown}
    />
  );
}

function editorIn(container: HTMLElement) {
  const element = container.querySelector<HTMLElement & { editor: Editor }>(".tiptap");
  if (!element) throw new Error("Composer did not mount");
  return element.editor;
}

async function mountEditor(...props: Parameters<typeof composer>) {
  await using stack = new AsyncDisposableStack();
  const screen = stack.use(await render(composer(...props)));
  const editor = editorIn(screen.container);
  const environment = stack.move();
  return Object.assign(screen, {
    [Symbol.asyncDispose]: () => environment.disposeAsync(),
    editor,
    /** Rerenders the same composer with new props, as a parent would. */
    update: async (...next: Parameters<typeof composer>) => {
      await screen.rerender(composer(...next));
      return editorIn(screen.container);
    },
  });
}

async function replaceDomText(editor: Editor, text: string, isComposing = false) {
  await act(async () => {
    const node = editor.view.dom.querySelector("p")?.firstChild;
    if (!(node instanceof Text)) throw new Error("Composition text is missing");
    node.data = text;
    window.getSelection()?.collapse(node, text.length);
    if (isComposing) {
      editor.view.dom.dispatchEvent(new CompositionEvent("compositionupdate", { data: text }));
    }
    editor.view.dom.dispatchEvent(
      new InputEvent("input", {
        inputType: isComposing ? "insertCompositionText" : "insertText",
        data: text,
        isComposing,
      }),
    );
  });
}

function typeText(editor: Editor, from: number, to: number, text: string) {
  const insert = () => editor.state.tr.insertText(text, from, to);
  if (
    !editor.view.someProp("handleTextInput", (handler) =>
      handler(editor.view, from, to, text, insert),
    )
  ) {
    editor.view.dispatch(insert());
  }
}

function textWithMark(editor: Editor, name: string) {
  const text: string[] = [];
  editor.state.doc.descendants((node) => {
    if (node.isText && node.marks.some((mark) => mark.type.name === name)) {
      text.push(node.textContent);
    }
  });
  return text;
}

it.each([{ value: "clean _build and node", code: [] }])(
  "keeps a typed underscore literal after $value",
  async ({ value, code }) => {
    await using screen = await mountEditor(value);
    const { editor } = screen;
    await act(async () => {
      editor.commands.focus("end");
      const { from, to } = editor.state.selection;
      typeText(editor, from, to, "_");
    });
    expect(serializeEditorDoc(editor.state.doc).value).toBe(`${value}_`);
    expect(textWithMark(editor, "italic")).toEqual([]);
    expect(textWithMark(editor, "code")).toEqual(code);
  },
);

it.each([{ mark: "italic", key: "i", marker: "*" }])(
  "toggles $mark with Mod+$key at a collapsed cursor",
  async ({ mark, key, marker }) => {
    await using screen = await mountEditor("ship it");
    const { editor } = screen;
    const mod = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    const chord = `{${mod}>}${key}{/${mod}}`;
    await act(async () => {
      editor.commands.focus("end");
    });
    await vi.waitFor(() => expect(document.activeElement).toBe(editor.view.dom));
    await userEvent.keyboard(" ");
    await userEvent.keyboard(chord);
    await userEvent.keyboard("now");
    await userEvent.keyboard(chord);
    await userEvent.keyboard(" done");
    await vi.waitFor(() =>
      expect(serializeEditorDoc(editor.state.doc).value).toBe(`ship it ${marker}now${marker} done`),
    );
    expect(textWithMark(editor, mark)).toEqual(["now"]);
  },
);

it.each([
  ["a software keyboard", "Unidentified", ""],
  ["a hardware keyboard", "Enter", "Enter"],
])("gives ProseMirror's replayed Enter the key code of %s's real keydown", async (_, key, code) => {
  const seen: string[] = [];
  await using screen = await mountEditor("first", true, [], undefined, (commandKey, event) => {
    if (commandKey === "Enter") seen.push(event.code);
    return true;
  });
  const { view } = screen.editor;
  // Chrome on Android: ProseMirror ignores the real keydown and replays Enter from the DOM change.
  const replayed = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), {
    key: "Enter",
    code: "Enter",
    keyCode: 13,
  });

  await act(async () => {
    view.dom.dispatchEvent(new KeyboardEvent("keydown", { key, code, bubbles: true }));
    view.someProp("handleKeyDown", (handler) => handler(view, replayed as KeyboardEvent));
  });

  expect(seen.at(-1)).toBe(code);
});

it.each([["e", false, false]])(
  "leaves Mod+%s to an app command bound to it instead of formatting (composer command: %s, declined capture command: %s)",
  async (key, composerClaimsKey, declinedCapture) => {
    const openUsage = vi.fn((event: KeyboardEvent) => {
      if (declinedCapture) return false;
      event.preventDefault();
    });
    using _commands = {
      [Symbol.dispose]: registerCommands(
        { "usage.open": openUsage },
        {
          keybindings: () => [
            {
              command: "usage.open",
              shortcut: {
                key,
                metaKey: false,
                ctrlKey: false,
                shiftKey: false,
                altKey: false,
                modKey: true,
              },
            },
          ],
          capture: declinedCapture,
        },
      ),
    };
    const composerCommand = vi.fn(() => composerClaimsKey);
    await using screen = await mountEditor("word", true, [], undefined, composerCommand);
    const { editor } = screen;
    await act(async () => {
      editor.commands.focus();
      editor.commands.setTextSelection({ from: 1, to: 5 });
    });
    await vi.waitFor(() => expect(document.activeElement).toBe(editor.view.dom));
    const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    await userEvent.keyboard(`{${modifier}>}${key}{/${modifier}}`);
    expect(composerCommand).toHaveBeenCalled();
    expect(openUsage).toHaveBeenCalledTimes(composerClaimsKey ? 0 : 1);
    expect(serializeEditorDoc(editor.state.doc).value).toBe(declinedCapture ? "`word`" : "word");
  },
);

it.each([true])(
  "composes an umlaut without wrapping the preedit text (rich text: %s)",
  async (richTextEnabled) => {
    // The middle dot stands in for the provisional text shown by the Compose key.
    await using screen = await mountEditor("·", richTextEnabled);
    const { editor } = screen;
    await act(async () => {
      editor.view.focus();
      editor.view.dom.dispatchEvent(new CompositionEvent("compositionstart"));
    });
    await replaceDomText(editor, '"', true);
    expect(serializeEditorDoc(editor.state.doc).value).toBe('"');
    await replaceDomText(editor, "ö", true);
    await act(async () => {
      editor.view.dom.dispatchEvent(new CompositionEvent("compositionend", { data: "ö" }));
    });
    expect(serializeEditorDoc(editor.state.doc).value).toBe("ö");
  },
);

<<<<<<< HEAD
it.each([
  { code: "echo @prod.ts next", from: 14, to: 19, expected: "echo @prod.ts( next)" },
  { code: "echo next @prod.ts", from: 1, to: 11, expected: "(echo next )@prod.ts" },
])(
  "wraps selected code next to a literal mention in $code",
  async ({ code, from, to, expected }) => {
    await using screen = await mountEditor(`\`\`\`\n${code}\n\`\`\``);
||||||| 163c174803
it.each([
  { code: "echo @prod next", from: 11, to: 16, expected: "echo @prod( next)" },
  { code: "echo next @prod", from: 1, to: 11, expected: "(echo next )@prod" },
])(
  "wraps selected code next to a literal mention in $code",
  async ({ code, from, to, expected }) => {
    await using screen = await mountEditor(`\`\`\`\n${code}\n\`\`\``);
=======
it.each([{ richText: true, composing: false, text: "*", expected: "*word*" }])(
  "replaces or surrounds selected text: %j",
  async ({ richText, composing, text, expected }) => {
    await using screen = await mountEditor("word", richText);
>>>>>>> 48308f146c
    const { editor } = screen;
    await act(async () => {
      editor.commands.setTextSelection({ from: 1, to: 5 });
      if (composing) editor.view.dom.dispatchEvent(new CompositionEvent("compositionstart"));
      typeText(editor, 1, 5, text);
    });
    await vi.waitFor(() => expect(serializeEditorDoc(editor.state.doc).value).toBe(expected));
  },
);

<<<<<<< HEAD
it.each([
  { richText: true, composing: true, text: '"', expected: '"' },
  { richText: true, composing: false, text: "*", expected: "*word*" },
  { richText: false, composing: false, text: "*", expected: "*" },
])("replaces or surrounds selected text: %j", async ({ richText, composing, text, expected }) => {
  await using screen = await mountEditor("word", richText);
  const { editor } = screen;
  await act(async () => {
    editor.commands.setTextSelection({ from: 1, to: 5 });
    if (composing) editor.view.dom.dispatchEvent(new CompositionEvent("compositionstart"));
    typeText(editor, 1, 5, text);
  });
  await vi.waitFor(() => expect(serializeEditorDoc(editor.state.doc).value).toBe(expected));
});

it("keeps replacement behavior at a prose mention boundary", async () => {
  await using screen = await mountEditor("echo @prod.ts next");
  const { editor } = screen;
  await act(async () => {
    editor.commands.setTextSelection({ from: 7, to: 12 });
    typeText(editor, 7, 12, "(");
  });
  expect(serializeEditorDoc(editor.state.doc).value).toBe("echo @prod.ts(");
});

it.each([
  { value: "Open @./src/app.ts now", chips: 1 },
  { value: "Open @prod now", chips: 0 },
])("renders $chips file chips for $value", async ({ value, chips }) => {
  await using screen = await mountEditor(value);
  await vi.waitFor(() =>
    expect(screen.container.querySelectorAll("[data-composer-mention-chip]")).toHaveLength(chips),
  );
  expect(serializeEditorDoc(screen.editor.state.doc).value).toBe(value);
});

// CDP drives Chrome's own IME path, which skips deleting a range bounded by an uneditable chip.
describe("an IME composition over a selection with a chip", () => {
  const chip = "[Seed · 2](t3-context://v1/thread/thread_seed)";
  it.each([
    { range: "text and the chip after it", anchor: 1, head: 6, composed: `あ ${chip} RIGHT` },
    { range: "a chip and the text after it", anchor: 5, head: 7, composed: `LEFTあ${chip} RIGHT` },
    {
      range: "a chip and the text after it, backward",
      anchor: 14,
      head: 7,
      composed: `LEFT${chip} あ`,
    },
  ])("replaces $range as typing would", async ({ anchor, head, composed }) => {
    const value = `LEFT${chip} ${chip} RIGHT`;
    await using screen = await mountEditor(`LEFT${chip} ${chip} `);
    const { editor } = screen;
    await act(async () => {
      editor.commands.focus("end");
    });
    await vi.waitFor(() => expect(document.activeElement).toBe(editor.view.dom));
    await userEvent.keyboard("RIGHT");
    expect(serializeEditorDoc(editor.state.doc).value).toBe(value);
    await act(async () => {
      editor.commands.setTextSelection({ from: anchor, to: head });
    });
    await vi.waitFor(() => expect(document.activeElement).toBe(editor.view.dom));
    const session = cdp();
    for (const text of ["u", "u3", "u30", "u304", "u3042"]) {
      await session.send("Input.imeSetComposition", {
        text,
        selectionStart: text.length,
        selectionEnd: text.length,
      });
    }
    await session.send("Input.insertText", { text: "あ" });
    await vi.waitFor(() => expect(serializeEditorDoc(editor.state.doc).value).toBe(composed));
    await act(async () => {
      editor.commands.undo();
    });
    expect(serializeEditorDoc(editor.state.doc).value).toBe(value);
    expect(editor.state.selection.toJSON()).toEqual({ type: "text", anchor, head });
  });
});

it.each([
  { at: "inside bold", selection: 5, composed: "**bo漢ld** after", bold: ["bo漢ld"] },
  {
    at: "over the opening markers",
    selection: { from: 1, to: 3 },
    composed: "漢bold** after",
    bold: [],
||||||| 163c174803
it.each([
  { richText: true, composing: true, text: '"', expected: '"' },
  { richText: true, composing: false, text: "*", expected: "*word*" },
  { richText: false, composing: false, text: "*", expected: "*" },
])("replaces or surrounds selected text: %j", async ({ richText, composing, text, expected }) => {
  await using screen = await mountEditor("word", richText);
  const { editor } = screen;
  await act(async () => {
    editor.commands.setTextSelection({ from: 1, to: 5 });
    if (composing) editor.view.dom.dispatchEvent(new CompositionEvent("compositionstart"));
    typeText(editor, 1, 5, text);
  });
  await vi.waitFor(() => expect(serializeEditorDoc(editor.state.doc).value).toBe(expected));
});

it("keeps replacement behavior at a prose mention boundary", async () => {
  await using screen = await mountEditor("echo @prod next");
  const { editor } = screen;
  await act(async () => {
    editor.commands.setTextSelection({ from: 7, to: 12 });
    typeText(editor, 7, 12, "(");
  });
  expect(serializeEditorDoc(editor.state.doc).value).toBe("echo @prod(");
});

// CDP drives Chrome's own IME path, which skips deleting a range bounded by an uneditable chip.
describe("an IME composition over a selection with a chip", () => {
  const chip = "[Seed · 2](t3-context://v1/thread/thread_seed)";
  it.each([
    { range: "text and the chip after it", anchor: 1, head: 6, composed: `あ ${chip} RIGHT` },
    { range: "a chip and the text after it", anchor: 5, head: 7, composed: `LEFTあ${chip} RIGHT` },
    {
      range: "a chip and the text after it, backward",
      anchor: 14,
      head: 7,
      composed: `LEFT${chip} あ`,
    },
  ])("replaces $range as typing would", async ({ anchor, head, composed }) => {
    const value = `LEFT${chip} ${chip} RIGHT`;
    await using screen = await mountEditor(`LEFT${chip} ${chip} `);
    const { editor } = screen;
    await act(async () => {
      editor.commands.focus("end");
    });
    await vi.waitFor(() => expect(document.activeElement).toBe(editor.view.dom));
    await userEvent.keyboard("RIGHT");
    expect(serializeEditorDoc(editor.state.doc).value).toBe(value);
    await act(async () => {
      editor.commands.setTextSelection({ from: anchor, to: head });
    });
    await vi.waitFor(() => expect(document.activeElement).toBe(editor.view.dom));
    const session = cdp();
    for (const text of ["u", "u3", "u30", "u304", "u3042"]) {
      await session.send("Input.imeSetComposition", {
        text,
        selectionStart: text.length,
        selectionEnd: text.length,
      });
    }
    await session.send("Input.insertText", { text: "あ" });
    await vi.waitFor(() => expect(serializeEditorDoc(editor.state.doc).value).toBe(composed));
    await act(async () => {
      editor.commands.undo();
    });
    expect(serializeEditorDoc(editor.state.doc).value).toBe(value);
    expect(editor.state.selection.toJSON()).toEqual({ type: "text", anchor, head });
  });
});

it.each([
  { at: "inside bold", selection: 5, composed: "**bo漢ld** after", bold: ["bo漢ld"] },
  {
    at: "over the opening markers",
    selection: { from: 1, to: 3 },
    composed: "漢bold** after",
    bold: [],
=======
it.each(["Check why __init__ is called twice"])(
  "restores the typed underscores of the draft %j",
  async (value) => {
    await using screen = await mountEditor(value);
    expect(screen.editor.state.doc.textContent).toBe(value);
>>>>>>> 48308f146c
  },
);

it("keeps unknown dollar names editable when restoring and pasting a draft", async () => {
  const value = "echo $HOME $PATH $anything $notaskill $20 $20k $babysit ";
  await using screen = await mountEditor(value, true, [babysit]);
  const { editor } = screen;
  expect(editor.state.doc.textContent).toBe(value.replace("$babysit", ""));
  expect(serializeEditorDoc(editor.state.doc).value).toBe(value);
  await act(async () => {
    editor.commands.setTextSelection("echo $HO".length + 1);
    editor.commands.insertContent("X");
  });
  expect(serializeEditorDoc(editor.state.doc).value).toBe(value.replace("$HOME", "$HOXME"));
  await act(async () => {
    editor.commands.selectAll();
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", value);
    editor.view.dom.dispatchEvent(new ClipboardEvent("paste", { clipboardData, cancelable: true }));
  });
  expect(editor.state.doc.textContent).toBe(value.replace("$babysit", ""));
  expect(serializeEditorDoc(editor.state.doc).value).toBe(value);
});

// regression: #25180 Tiptap's paste rules styled the pasted text a second time
it.each([
  "Read https://example.com/_handle_/status/1 and open src/__test__.tsx",
  "signal = (7 * 2**3 * 5)**4",
])("sends pasted %s as pasted", async (pasted) => {
  await using screen = await mountEditor("");
  const { editor } = screen;
  await act(async () => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", pasted);
    editor.view.dom.dispatchEvent(new ClipboardEvent("paste", { clipboardData, cancelable: true }));
  });
  expect(serializeEditorDoc(editor.state.doc).value).toBe(pasted);
});

// Pasted lines land as if typed: the first continues the caret's line, the last runs into the text after it.
it.each([{ value: "before after", caret: "before ".length, expected: "before foo\nbarafter" }])(
  "pastes two lines into $value at $caret",
  async ({ value, caret, expected }) => {
    await using screen = await mountEditor(value);
    const { editor } = screen;
    await act(async () => {
      editor.commands.setTextSelection(caret + 1);
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", "foo\nbar");
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, cancelable: true }),
      );
    });
    expect(serializeEditorDoc(editor.state.doc).value).toBe(expected);
    await act(async () => {
      const { from, to } = editor.state.selection;
      typeText(editor, from, to, "!");
    });
    expect(serializeEditorDoc(editor.state.doc).value).toBe(expected.replace("bar", "bar!"));
  },
);

// regression: #31079 paste rules restyled dropped text, and dropped Markdown skipped the composer's parser
it.each([["a **bold** and *soft* word", "a bold and soft word"]])(
  "drops %s like a paste",
  async (dropped, shown) => {
    await using screen = await mountEditor("");
    const { editor } = screen;
    await act(async () => {
      const dataTransfer = new DataTransfer();
      dataTransfer.setData("text/plain", dropped);
      const { left, top } = editor.view.coordsAtPos(1);
      editor.view.dom.dispatchEvent(
        new DragEvent("drop", {
          dataTransfer,
          clientX: left,
          clientY: top + 1,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(serializeEditorDoc(editor.state.doc).value).toBe(dropped);
    expect(editor.state.doc.textContent).toBe(shown);
    expect(editor.view.hasFocus()).toBe(true);
  },
);

it("keeps a pasted web link beside an imported thread chip", async () => {
  await using screen = await render(
    <Composer
      value=""
      richTextEnabled
      skills={[]}
      importContextFragment={(fragment) =>
        new Map(fragment.records.map((record) => [record.contextId, record.contextId]))
      }
    />,
  );
  const editor = editorIn(screen.container);
  await act(async () => {
    const clipboardData = new DataTransfer();
    const thread = "https://app.t3.codes/threads/env-1/thread-1";
    clipboardData.setData("text/plain", `${thread} and Setup guide`);
    clipboardData.setData(
      "text/html",
      `<p>${thread} and <a href="https://example.com/setup">Setup guide</a></p>`,
    );
    editor.view.dom.dispatchEvent(new ClipboardEvent("paste", { clipboardData, cancelable: true }));
  });
  expect(serializeEditorDoc(editor.state.doc).value).toMatch(
    /^\[Thread\]\(t3-context:\/\/v1\/thread\/[^)]+\) and \[Setup guide\]\(https:\/\/example\.com\/setup\)$/,
  );
});

async function focusAt(editor: Editor, position: number | "end") {
  // ProseMirror rewrites the DOM caret 20ms after focus. Run that now, or it
  // can undo the first key before ProseMirror reads the native move.
  using _timers = fakeTimers();
  await act(async () => {
    editor.commands.focus(position);
  });
  await vi.waitFor(() => expect(document.activeElement).toBe(editor.view.dom));
  vi.runOnlyPendingTimers();
}

describe("Markdown markers around styled text", () => {
  it.each([
    {
      name: "deleting the opening markers removes bold",
      value: "**bold** after",
      caret: 1,
      keys: "{Delete}{Delete}",
      expected: "bold** after",
      marks: {},
    },
    {
      name: "turning ** into * makes it italic",
      value: "**bold** after",
      caret: 1,
      keys: "{Delete}{ArrowRight}{ArrowRight}{ArrowRight}{ArrowRight}{ArrowRight}{Delete}",
      expected: "*bold* after",
      marks: { italic: ["bold"] },
    },
    {
      name: "backspacing from the closing edge keeps italic",
      value: "**bold** after",
      caret: 1,
      keys: async (editor: Editor) => {
        await userEvent.keyboard("{Delete}");
        await vi.waitFor(() => expect(editor.state.doc.textContent).toBe("*bold** after"));
        for (let position = 2; position <= 8; position += 1) {
          await userEvent.keyboard("{ArrowRight}");
          await vi.waitFor(() => expect(editor.state.selection.from).toBe(position));
        }
        await userEvent.keyboard("{Backspace}");
        await vi.waitFor(() =>
          expect(serializeEditorDoc(editor.state.doc).value).toBe("*bold* after"),
        );
      },
      expected: "*bold* after",
      marks: { italic: ["bold"] },
    },
    {
      name: "retyping deleted closing markers restores bold",
      value: "**bold** after",
      caret: 3,
      keys: "{ArrowRight}{ArrowRight}{Delete}{Delete}**",
      expected: "**bold** after",
      marks: { bold: ["bold"] },
    },
    {
      name: "deleting a backtick removes inline code",
      value: "`code` after",
      caret: 1,
      keys: "{Delete}",
      expected: "code` after",
      marks: {},
    },
    {
      name: "a line break inside bold keeps both halves bold",
      value: "**bold** after",
      caret: 3,
      keys: "{Shift>}{Enter}{/Shift}",
      expected: "**bo**\n**ld** after",
      marks: { bold: ["bo", "ld"] },
    },
    {
      name: "a line break after typed inline code leaves the next line plain",
      value: "",
      caret: 1,
      keys: "`Test`{Shift>}{Enter}{/Shift}f",
      expected: "`Test`\nf",
      marks: { code: ["Test"] },
    },
    {
      name: "a line break after typed bold leaves the next line plain",
      value: "",
      caret: 1,
      keys: "**Test**{Shift>}{Enter}{/Shift}f",
      expected: "**Test**\nf",
      marks: { bold: ["Test"] },
    },
    {
      name: "bold turned on after typed bold carries across a line break",
      value: "",
      caret: 1,
      keys: `**Test**${isMacPlatform(navigator.platform) ? "{Meta>}b{/Meta}" : "{Control>}b{/Control}"}{Shift>}{Enter}{/Shift}f`,
      expected: "**Test**\n**f**",
      // The caret beside f shows it as source.
      marks: { bold: ["Test"] },
    },
    {
      name: "splitting a list item inside bold keeps both halves bold",
      value: "- **bold** after",
      caret: 5,
      keys: "{Enter}",
      expected: "- **bo**\n- **ld** after",
      marks: { bold: ["bo", "ld"] },
    },
  ])("edits the markers as text: $name", async ({ value, caret, keys, expected, marks }) => {
    await using screen = await mountEditor(value);
    const { editor } = screen;
    // Position 1 is the start of the styled word; 3 is two characters into it (5 in a list item).
    await focusAt(editor, caret);
    if (typeof keys === "string") await userEvent.keyboard(keys);
    else await keys(editor);
    await userEvent.keyboard("{End}");
    await vi.waitFor(() => expect(serializeEditorDoc(editor.state.doc).value).toBe(expected));
    for (const name of ["bold", "italic", "code"] as const) {
      expect(textWithMark(editor, name)).toEqual(marks[name as keyof typeof marks] ?? []);
    }
  });

  it("shows nested formatting as Markdown and restores it when the caret leaves", async () => {
    const value = "**a *b* c** d";
    await using screen = await mountEditor(value);
    const { editor } = screen;
    await focusAt(editor, "a b".length + 1);
    expect(editor.state.doc.textContent).toBe(value);
    expect(textWithMark(editor, "bold")).toEqual([]);
    await userEvent.keyboard("{End}");
    await vi.waitFor(() => expect(editor.state.doc.textContent).toBe("a b c d"));
    expect(textWithMark(editor, "bold")).toEqual(["a ", "b", " c"]);
    expect(textWithMark(editor, "italic")).toEqual(["b"]);
    expect(serializeEditorDoc(editor.state.doc).value).toBe(value);
  });
});

const file = {
  type: "file",
  id: "file-1",
  name: "notes.txt",
  mimeType: "text/plain",
  sizeBytes: 5,
  file: new File(["notes"], "notes.txt", { type: "text/plain" }),
} satisfies ComposerFileAttachment;

describe("composer context undo lifetime", () => {
  async function mountComposer(destinationValue = "", disabled = false) {
    const initialValue = `Draft A ${formatInlineContextReference(fileContextReference(file))}`;
    const editorRef = createRef<ComposerPromptEditorHandle>();
    let current: { value: string; files: ComposerFileAttachment[] };
    let retained: RetainedContextPayloads;

    function Composer({ targetKey }: { targetKey: string }) {
      const [drafts, setDrafts] = useState<
        Record<string, { value: string; files: ComposerFileAttachment[] }>
      >({
        a: { value: initialValue, files: [file] },
        b: { value: destinationValue, files: [] },
      });
      const payloads = useRetainedContextPayloads(targetKey);
      const draft = drafts[targetKey]!;
      useEffect(() => {
        current = draft;
        retained = payloads;
      });
      const editorProps = {
        draftKey: targetKey,
        editorRef,
        value: draft.value,
        cursor: 0,
        contextRecords: new Map(
          draft.files.map((entry) => [
            fileContextReference(entry).contextId,
            { kind: "file" as const, record: entry },
          ]),
        ),
        skills: [],
        disabled,
        placeholder: "",
        onChange: (value, _cursor, _expandedCursor, _adjacent, contextIds) => {
          const changes = reconcileAttachmentContextReferences({
            referencedContextIds: new Set(contextIds),
            files: draft.files,
            images: [],
            previewAnnotations: [],
            retained: payloads,
          });
          setDrafts({
            ...drafts,
            [targetKey]: {
              value,
              files: [
                ...draft.files.filter((entry) => !changes.filesToRemove.includes(entry.id)),
                ...changes.filesToRestore,
              ],
            },
          });
        },
        onPaste: () => {},
      } satisfies ComposerPromptEditorProps;
      return createElement(ComposerPromptEditor, editorProps);
    }

    await using stack = new AsyncDisposableStack();
    const screen = stack.use(await render(createElement(Composer, { targetKey: "a" })));
    const editor = () => editorIn(screen.container);
    const environment = stack.move();
    return Object.assign(screen, {
      [Symbol.asyncDispose]: () => environment.disposeAsync(),
      initialValue,
      show: (targetKey: string) => screen.rerender(createElement(Composer, { targetKey })),
      editor,
      draft: () => current,
      retained: () => retained,
      deleteDraft: async () => {
        await act(async () => {
          const currentEditor = editor();
          currentEditor.view.dispatch(
            currentEditor.state.tr.delete(1, currentEditor.state.doc.content.size - 1),
          );
        });
      },
      undo: async () => {
        await act(async () => {
          editor().commands.undo();
        });
      },
    });
  }

  it("restores a deleted chip and its file bytes on same-draft undo, then releases them on unmount", async () => {
    await using composer = await mountComposer();
    await composer.deleteDraft();
    expect(composer.draft()).toEqual({ value: "", files: [] });
    const retained = composer.retained();
    expect(retained.files.get(fileContextReference(file).contextId)?.file).toBe(file.file);

    await composer.show("a");
    await composer.undo();
    expect(serializeEditorDoc(composer.editor().state.doc).value).toBe(composer.initialValue);
    expect(composer.draft()).toEqual({ value: composer.initialValue, files: [file] });
    expect(composer.draft().files[0]?.file).toBe(file.file);

    await composer.deleteDraft();
    await composer.unmount();
    expect(retained.files.size).toBe(0);
  });

  it.each(["Draft B"])(
    "releases deleted payloads and prevents undo into the previous draft when switching to %j",
    async (destinationValue) => {
      await using composer = await mountComposer(destinationValue);
      await composer.deleteDraft();
      expect(composer.draft()).toEqual({ value: "", files: [] });
      const retained = composer.retained();
      expect(retained.files.get(fileContextReference(file).contextId)?.file).toBe(file.file);

      const editorBeforeSwitch = composer.editor();
      await composer.show("b");
      // Thread switches swap the draft into the same editor rather than rebuilding it.
      expect(composer.editor()).toBe(editorBeforeSwitch);
      expect(retained.files.size).toBe(0);
      await composer.undo();
      expect(serializeEditorDoc(composer.editor().state.doc).value).toBe(destinationValue);
      expect(composer.draft()).toEqual({ value: destinationValue, files: [] });

      await composer.show("a");
      await composer.undo();
      expect(serializeEditorDoc(composer.editor().state.doc).value).toBe("");
      expect(composer.draft()).toEqual({ value: "", files: [] });
    },
  );
});

describe("an Arabic line", () => {
  async function focusEnd(editor: Editor) {
    // ProseMirror rewrites the DOM caret 20ms after focus. Run that now, or it
    // can undo the first arrow key before ProseMirror reads the native move.
    using _timers = fakeTimers();
    await act(async () => {
      editor.commands.focus("end");
    });
    await vi.waitFor(() => expect(document.activeElement).toBe(editor.view.dom));
    vi.runOnlyPendingTimers();
  }

  it("starts the next line on the right", async () => {
    await using screen = await mountEditor("اكتب الدالة");
    const { editor } = screen;
    await focusEnd(editor);
    await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
    await vi.waitFor(() => expect(editor.state.doc.childCount).toBe(2));
    const box = editor.view.dom.getBoundingClientRect();
    expect(editor.view.coordsAtPos(editor.state.selection.head).left).toBeGreaterThan(
      box.left + box.width / 2,
    );
  });
});

it.each([true])(
  "restores the caret after dictation unlocks the editor (rich text: %s)",
  async (richTextEnabled) => {
    const ui = (disabled: boolean) => (
      <Composer value="Draft" richTextEnabled={richTextEnabled} skills={[]} disabled={disabled} />
    );
    await using screen = await render(ui(false));
    const editor = editorIn(screen.container);
    await act(() => {
      editor.commands.setTextSelection(3);
      editor.view.focus();
    });
    await screen.rerender(ui(true));
    await screen.rerender(ui(false));
    await vi.waitFor(() => {
      expect(editor.view.hasFocus()).toBe(true);
      expect(editor.view.dom.contains(window.getSelection()?.anchorNode ?? null)).toBe(true);
    });
    await userEvent.keyboard("X");
    await vi.waitFor(() => expect(editor.getText()).toBe("DrXaft"));
  },
);
<<<<<<< HEAD

it.each(["other field", "document body"])(
  "does not reclaim focus when it moves away during dictation and ends on the %s",
  async (focusTarget) => {
    const ui = (disabled: boolean) => (
      <>
        <Composer value="Draft" richTextEnabled skills={[]} disabled={disabled} />
        <input aria-label="Other field" />
      </>
    );
    await using screen = await render(ui(false));
    const editor = editorIn(screen.container);
    await act(() => editor.view.focus());
    await screen.rerender(ui(true));
    const other = screen.container.querySelector("input")!;
    other.focus();
    await vi.waitFor(() => expect(document.activeElement).toBe(other));
    if (focusTarget === "document body") other.blur();
    await screen.rerender(ui(false));
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(focusTarget === "document body" ? document.body : other),
    );
  },
);

it("lets a one-line placeholder's button take clicks and passes the rest to the editor", async () => {
  const onClick = vi.fn();
  await using screen = await render(
    <Composer
      value=""
      richTextEnabled
      skills={[]}
      placeholder="Run the tests"
      placeholderSuffix={
        <button type="button" className="pointer-events-auto" onClick={onClick}>
          Tab
        </button>
      }
    />,
  );
  const editor = editorIn(screen.container);
  await userEvent.click(editor.view.dom, { position: { x: 12, y: 12 } });
  await vi.waitFor(() => expect(editor.view.hasFocus()).toBe(true));
  await userEvent.click(screen.getByRole("button", { name: "Tab" }));
  expect(onClick).toHaveBeenCalledOnce();
});

describe("a note chip in the editor", () => {
  const note: NoteChipRef = {
    environmentId: EnvironmentId.make("env-notes"),
    projectId: ProjectId.make("project-notes"),
    tracker: "notes",
    host: "local",
    scope: "notes",
    key: "release-plan",
    title: "Release plan",
  };
  const value = `Read ${formatInlineContextReference(noteContextReference(note))} first`;

  it("renders as a note chip when the draft holds the note", async () => {
    await using screen = await render(
      <Composer
        value={value}
        richTextEnabled
        skills={[]}
        noteContexts={new Map([[noteContextId(note), note]])}
      />,
    );
    const noteChip = screen.getByRole("group", { name: "Note, Release plan", exact: true });
    await expect.element(noteChip).toBeVisible();
    expect(noteChip.element().querySelector('[data-slot="tooltip-trigger"]')).toBeNull();
    expect(screen.container.querySelector('[aria-label^="Unavailable context"]')).toBeNull();
  });

  it("opens a title-only preview when keyboard focus reaches a chip without readable detail", async () => {
    await using screen = await render(
      <Composer
        value={value}
        richTextEnabled
        skills={[]}
        noteContexts={new Map([[noteContextId(note), note]])}
      />,
    );
    const editor = editorIn(screen.container);
    await focusAt(editor, "end");
    using _timers = fakeTimers();
    await userEvent.tab();
    expect(document.activeElement).toHaveAttribute("aria-label", "Note, Release plan");
    await act(() => vi.advanceTimersByTimeAsync(350));

    const popup = page.getByRole("link", { name: "Open note", exact: true });
    expect(popup.elements()).toHaveLength(1);
    const href = new URL((popup.element() as HTMLAnchorElement).href);
    expect(href.pathname).toBe("/notes");
    expect(href.searchParams.get("environmentId")).toBe("env-notes");
    expect(href.searchParams.get("projectId")).toBe("project-notes");
    expect(href.searchParams.get("key")).toBe("release-plan");
    expect(document.querySelector('[data-slot="preview-card-popup"]')?.textContent).toBe(
      "Release planOpen note",
    );
  });

  it("opens one preview on hover and leaves the editor selection and focus alone", async () => {
    await using screen = await render(
      <Composer
        value={value}
        richTextEnabled
        skills={[]}
        noteContexts={new Map([[noteContextId(note), note]])}
      />,
    );
    const editor = editorIn(screen.container);
    await focusAt(editor, 3);
    const selection = editor.state.selection.toJSON();
    using _timers = fakeTimers();
    await userEvent.hover(page.getByRole("group", { name: "Note, Release plan", exact: true }));
    await act(() => vi.advanceTimersByTimeAsync(350));

    await expect.element(page.getByRole("link", { name: "Open note", exact: true })).toBeVisible();
    expect(document.querySelectorAll('[data-slot="preview-card-popup"]')).toHaveLength(1);
    expect(document.querySelectorAll('[data-slot="tooltip-popup"]')).toHaveLength(0);
    expect(editor.view.hasFocus()).toBe(true);
    expect(editor.state.selection.toJSON()).toEqual(selection);
  });

  it("renders as an unavailable chip when the draft does not hold the note", async () => {
    await using screen = await render(<Composer value={value} richTextEnabled skills={[]} />);
    expect(
      screen.container.querySelector('[aria-label="Unavailable context, Release plan"]'),
    ).not.toBeNull();
    expect(screen.container.querySelector('[aria-label^="Note, "]')).toBeNull();
    expect(screen.container.querySelector('[data-slot="preview-card-trigger"]')).toBeNull();
  });
});
||||||| 163c174803

it.each(["other field", "document body"])(
  "does not reclaim focus when it moves away during dictation and ends on the %s",
  async (focusTarget) => {
    const ui = (disabled: boolean) => (
      <>
        <Composer value="Draft" richTextEnabled skills={[]} disabled={disabled} />
        <input aria-label="Other field" />
      </>
    );
    await using screen = await render(ui(false));
    const editor = editorIn(screen.container);
    await act(() => editor.view.focus());
    await screen.rerender(ui(true));
    const other = screen.container.querySelector("input")!;
    other.focus();
    await vi.waitFor(() => expect(document.activeElement).toBe(other));
    if (focusTarget === "document body") other.blur();
    await screen.rerender(ui(false));
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(focusTarget === "document body" ? document.body : other),
    );
  },
);

it("lets a one-line placeholder's button take clicks and passes the rest to the editor", async () => {
  const onClick = vi.fn();
  await using screen = await render(
    <Composer
      value=""
      richTextEnabled
      skills={[]}
      placeholder="Run the tests"
      placeholderSuffix={
        <button type="button" className="pointer-events-auto" onClick={onClick}>
          Tab
        </button>
      }
    />,
  );
  const editor = editorIn(screen.container);
  await userEvent.click(editor.view.dom, { position: { x: 12, y: 12 } });
  await vi.waitFor(() => expect(editor.view.hasFocus()).toBe(true));
  await userEvent.click(screen.getByRole("button", { name: "Tab" }));
  expect(onClick).toHaveBeenCalledOnce();
});
=======
>>>>>>> 48308f146c
