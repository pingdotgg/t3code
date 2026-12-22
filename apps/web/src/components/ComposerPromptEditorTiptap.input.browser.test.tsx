import {
  type ComposerFileAttachment,
  DraftId,
  useComposerDraftStore,
  useComposerThreadDraft,
} from "../composerDraftStore";
import { formatInlineContextReference } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { fileContextReference, imageContextReference } from "../lib/composerContextRecords";
import {
  reconcileAttachmentContextReferences,
  recordDraftImageChange,
  type RetainedContextPayloads,
  useRetainedContextPayloads,
} from "./chat/composerContextUndo";
import { pendingDraftWork } from "./chat/pendingDraftWork";
import { useComposerContextImport } from "./chat/useComposerContextImport";
import {
  clearAllComposerDraftHistory,
  forgetComposerDraftEditorState,
  getOrCreateComposerDraftPayloads,
} from "@t3tools/client-runtime/composer-editor/draft-history-cache";

import {
  type ComposerContextClipboardFragment,
  ComposerContextId,
  EnvironmentId,
  MessageId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  RuntimeRequestId,
  type ServerProviderSkill,
  ThreadId,
} from "@t3tools/contracts";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  encodeComposerContextFragment,
} from "@t3tools/shared/composerContextClipboard";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import type { Editor } from "@tiptap/core";
import { closeHistory } from "@tiptap/pm/history";
import { AllSelection, TextSelection } from "@tiptap/pm/state";
import { createElement, createRef, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { create } from "zustand";

import "~/index.css";
import { OwnerWindowContext } from "~/lib/ownerWindow";
import { act, fakeTimers, render } from "../../test/render";

import { serializeEditorDoc } from "@t3tools/client-runtime/composer-editor/rich-text-doc";
import { rememberCopiedComposerAttachments } from "~/lib/copiedComposerAttachments";
import { isMacPlatform } from "~/lib/utils";
import { moveDraftAttachments, questionAttachmentDraftId } from "~/questionAttachments";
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

vi.mock(import("@t3tools/shared/composerContextReferences"), async (original) => {
  const module = await original();
  return {
    ...module,
    collectComposerContextReferences: vi.fn(module.collectComposerContextReferences),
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
}: {
  value: string;
  richTextEnabled: boolean;
  skills: ReadonlyArray<ServerProviderSkill>;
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

it("leaves an Escape the composer does not handle unclaimed for app commands", async () => {
  const reached: boolean[] = [];
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") reached.push(event.defaultPrevented);
  };
  window.addEventListener("keydown", onKeyDown);
  using _listener = { [Symbol.dispose]: () => window.removeEventListener("keydown", onKeyDown) };
  let composerClaims = false;
  await using screen = await mountEditor("", true, [], undefined, () => composerClaims);
  const { editor } = screen;
  await act(async () => {
    editor.commands.focus();
  });
  await vi.waitFor(() => expect(document.activeElement).toBe(editor.view.dom));
  await userEvent.keyboard("{Escape}");
  expect(reached).toEqual([false]);
  composerClaims = true;
  await userEvent.keyboard("{Escape}");
  expect(reached).toEqual([false]);
});

it("leaves an Escape to the input method while the editor is composing", async () => {
  const reached: boolean[] = [];
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") reached.push(event.defaultPrevented);
  };
  window.addEventListener("keydown", onKeyDown);
  using _listener = { [Symbol.dispose]: () => window.removeEventListener("keydown", onKeyDown) };
  let composerCalls = 0;
  await using screen = await mountEditor("", true, [], undefined, () => {
    composerCalls += 1;
    return false;
  });
  const { editor } = screen;
  await act(async () => {
    editor.view.focus();
    editor.view.dom.dispatchEvent(new CompositionEvent("compositionstart"));
  });
  expect(editor.view.composing).toBe(true);
  // Some browsers report isComposing false on an Escape the input method still owns.
  await act(async () => {
    editor.view.dom.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        code: "Escape",
        keyCode: 27,
        isComposing: false,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  expect(composerCalls).toBe(0);
  expect(reached.every((claimed) => claimed)).toBe(true);
});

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

it.each([
  { richText: false, prefix: "", key: "a" },
  { richText: true, prefix: "---\n**bold** ", key: "Process" },
])(
  "selects the whole draft on the first composing Cmd+A (rich text: $richText)",
  async ({ richText, prefix, key: selectKey }) => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    await using screen = await mountEditor(prefix, richText);
    const { editor } = screen;
    const { dom } = editor.view;
    using _timers = fakeTimers();
    const chord = { code: "KeyA", metaKey: true, keyCode: 229, isComposing: true };
    const compose = async (data: string, key: string, release = false) => {
      await act(async () => {
        editor.view.focus();
        dom.dispatchEvent(new CompositionEvent("compositionstart"));
        const text = document.createTextNode(data);
        dom.querySelector("p")!.append(text);
        window.getSelection()?.collapse(text, 1);
      });
      await act(async () => {
        const press = new KeyboardEvent("keydown", { ...chord, key, cancelable: true });
        expect(dom.dispatchEvent(press)).toBe(true);
        if (release) dom.dispatchEvent(new KeyboardEvent("keyup", { key }));
        // Blink CommitText dispatches compositionupdate before compositionend.
        dom.dispatchEvent(new CompositionEvent("compositionupdate", { data }));
        dom.dispatchEvent(new CompositionEvent("compositionend", { data }));
      });
    };
    await compose("가", "q"); // Cmd+Q on AZERTY
    expect(editor.state.selection.empty).toBe(true);
    await compose("나", selectKey, true);
    expect(editor.state.selection.empty).toBe(true);
    await compose("다", selectKey);
    expect(serializeEditorDoc(editor.state.doc).value).toBe(`${prefix}가나다`);
    expect(editor.state.selection).toBeInstanceOf(AllSelection);
    await act(async () => {
      vi.runOnlyPendingTimers();
    });
    expect(editor.state.selection).toBeInstanceOf(AllSelection);
    await userEvent.keyboard("{Backspace}");
    expect(serializeEditorDoc(editor.state.doc).value).toBe("");
  },
);

it.each([{ richText: true, composing: false, text: "*", expected: "*word*" }])(
  "replaces or surrounds selected text: %j",
  async ({ richText, composing, text, expected }) => {
    await using screen = await mountEditor("word", richText);
    const { editor } = screen;
    await act(async () => {
      editor.commands.setTextSelection({ from: 1, to: 5 });
      if (composing) editor.view.dom.dispatchEvent(new CompositionEvent("compositionstart"));
      typeText(editor, 1, 5, text);
    });
    await vi.waitFor(() => expect(serializeEditorDoc(editor.state.doc).value).toBe(expected));
  },
);

it("collects a typed draft's context references once per keystroke", async () => {
  const chip = (id: string) => `[${id}](t3-context://v1/thread/${id})`;
  const value = [
    "```ts",
    "const a = 1;",
    "```",
    `Compare ${chip("a")} with @src/a.ts and ${chip("b")}`,
    "~~~",
    "still code",
    "~~~",
    `Then ${chip("c")}`,
  ].join("\n");
  await using screen = await mountEditor(value);
  const { editor } = screen;
  await act(async () => {
    editor.commands.focus("end");
  });
  const collect = vi.mocked(collectComposerContextReferences);
  collect.mockClear();
  await act(async () => {
    const { from, to } = editor.state.selection;
    typeText(editor, from, to, "!");
  });
  const next = `${value}!`;
  expect(serializeEditorDoc(editor.state.doc).value).toBe(next);
  expect(collect.mock.calls.filter(([text]) => text === next)).toHaveLength(1);
});

it.each(["Check why __init__ is called twice"])(
  "restores the typed underscores of the draft %j",
  async (value) => {
    await using screen = await mountEditor(value);
    expect(screen.editor.state.doc.textContent).toBe(value);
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
  async function mountComposer(destinationValue = "", disabled = false, richTextEnabled = false) {
    const initialValue = `Draft A ${formatInlineContextReference(fileContextReference(file))}`;
    const editorRef = createRef<ComposerPromptEditorHandle>();
    let current: { value: string; files: ComposerFileAttachment[] };
    let retained: RetainedContextPayloads;
    let setExternalDraft:
      | ((key: string, next: { value: string; files: ComposerFileAttachment[] }) => void)
      | null = null;

    function Composer({
      targetKey,
      mountKey,
    }: {
      targetKey: string;
      mountKey?: string | undefined;
    }) {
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
        setExternalDraft = (key, next) =>
          setDrafts((previous) => ({
            ...previous,
            [key]: next,
          }));
      });
      const editorProps = {
        draftKey: targetKey,
        editorRef,
        richTextEnabled,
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
          setDrafts((previous) => ({
            ...previous,
            [targetKey]: {
              value,
              files: [
                ...draft.files.filter((entry) => !changes.filesToRemove.includes(entry.id)),
                ...changes.filesToRestore,
              ],
            },
          }));
        },
        onPaste: () => {},
      } satisfies ComposerPromptEditorProps;
      // A new key remounts the composer, as moving between a new-thread draft and a thread does.
      return createElement(ComposerPromptEditor, { ...editorProps, key: mountKey });
    }

    await using stack = new AsyncDisposableStack();
    stack.defer(() => clearAllComposerDraftHistory());
    const screen = stack.use(await render(createElement(Composer, { targetKey: "a" })));
    const editor = () => editorIn(screen.container);
    const environment = stack.move();
    return Object.assign(screen, {
      [Symbol.asyncDispose]: () => environment.disposeAsync(),
      initialValue,
      show: (targetKey: string, mountKey?: string) =>
        screen.rerender(createElement(Composer, { targetKey, mountKey })),
      setExternalDraft: async (
        key: string,
        next: { value: string; files: ComposerFileAttachment[] },
      ) => {
        await act(async () => {
          setExternalDraft?.(key, next);
        });
      },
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
      insertText: async (text: string) => {
        await act(async () => {
          const currentEditor = editor();
          const end = currentEditor.state.doc.content.size - 1;
          currentEditor.view.dispatch(currentEditor.state.tr.insertText(text, end));
        });
      },
      undo: async () => {
        await act(async () => {
          editor().commands.undo();
        });
      },
      redo: async () => {
        await act(async () => {
          editor().commands.redo();
        });
      },
    });
  }

  it("restores a deleted chip and its file bytes on same-draft undo, including after the store clears the draft and other drafts fill the cache", async () => {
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

    // Sending clears the draft in the store while this editor keeps its undo history.
    await composer.deleteDraft();
    forgetComposerDraftEditorState("a");
    // Drafts edited in other windows fill the shared cache past its limit meanwhile.
    for (let index = 0; index < 21; index += 1) {
      getOrCreateComposerDraftPayloads(
        `other-${index}`,
        () => new Set(),
        () => {},
      );
    }
    await composer.undo();
    expect(composer.draft()).toEqual({ value: composer.initialValue, files: [file] });
    expect(composer.draft().files[0]?.file).toBe(file.file);
  });

  it("isolates undo in another chat and restores the original chat's undo, redo, and deleted chip after returning", async () => {
    await using composer = await mountComposer("Draft B");
    await composer.deleteDraft();
    expect(composer.draft()).toEqual({ value: "", files: [] });
    const retainedA = composer.retained();
    expect(retainedA.files.get(fileContextReference(file).contextId)?.file).toBe(file.file);

    const editorBeforeSwitch = composer.editor();
    await composer.show("b");
    // Thread switches swap the draft into the same editor rather than rebuilding it.
    expect(composer.editor()).toBe(editorBeforeSwitch);
    await composer.undo();
    expect(serializeEditorDoc(composer.editor().state.doc).value).toBe("Draft B");
    expect(composer.draft()).toEqual({ value: "Draft B", files: [] });

    await composer.show("a");
    await composer.undo();
    expect(serializeEditorDoc(composer.editor().state.doc).value).toBe(composer.initialValue);
    expect(composer.draft()).toEqual({ value: composer.initialValue, files: [file] });
    expect(composer.draft().files[0]?.file).toBe(file.file);

    await composer.redo();
    expect(serializeEditorDoc(composer.editor().state.doc).value).toBe("");
    expect(composer.draft()).toEqual({ value: "", files: [] });
  });

  it("keeps redo after remounting with the caret inside styled text", async () => {
    await using composer = await mountComposer("**bold** x", false, true);
    const placeCaret = (position: (editor: Editor) => number) =>
      act(async () => {
        const editor = composer.editor();
        const selection = TextSelection.create(editor.state.doc, position(editor));
        editor.view.dispatch(editor.state.tr.setSelection(selection));
      });
    const caretInsideBold = () => placeCaret(() => 3);
    await composer.show("b");
    await placeCaret((editor) => editor.state.doc.content.size - 1);
    await composer.insertText(" y");
    await act(async () => {
      composer.editor().view.dispatch(closeHistory(composer.editor().state.tr));
    });
    await composer.insertText(" z");
    await composer.undo();
    await caretInsideBold();

    // The remounted editor has a new schema, so the history is rebuilt rather than reused.
    await composer.show("a", "draft-a");
    await composer.show("b", "draft-b");
    await caretInsideBold();
    await composer.redo();
    expect(composer.draft().value).toBe("**bold** x y z");
  });

  it("rebuilds an undone select-all delete after remounting", async () => {
    await using composer = await mountComposer("Draft B");
    await composer.show("b");
    const selectAll = () =>
      act(async () => {
        const editor = composer.editor();
        editor.commands.setTextSelection({ from: 1, to: editor.state.doc.content.size - 1 });
      });
    await selectAll();
    await act(async () => {
      composer.editor().commands.deleteSelection();
    });
    await composer.undo();
    await selectAll();

    // Redoing that delete wakes Tiptap's clearDocument plugin of the saved editor,
    // which the remount destroys.
    using _timers = fakeTimers();
    const savedEditor = composer.editor();
    await composer.show("a", "draft-a");
    // Only the remount's scheduled destruction: background work can keep rescheduling timers.
    vi.runOnlyPendingTimers();
    expect(savedEditor.isDestroyed).toBe(true);
    await composer.show("b", "draft-b");
    await composer.redo();
    expect(composer.draft().value).toBe("");
  });

  it("discards stale undo history and releases deleted payloads when the draft changes externally while away", async () => {
    await using composer = await mountComposer("Draft B");
    await composer.deleteDraft();
    const retainedA = composer.retained();
    expect(retainedA.files.size).toBe(1);

    await composer.show("b");
    await composer.setExternalDraft("a", { value: "Externally updated", files: [] });

    await composer.show("a");
    expect(retainedA.files.size).toBe(0);
    await composer.undo();
    expect(composer.draft()).toEqual({ value: "Externally updated", files: [] });
  });
});

describe("composer image undo", () => {
  const png = (name: string) => new File([name], `${name}.png`, { type: "image/png" });
  const attachment = (id: string, bytes = png(id)) => ({
    type: "image" as const,
    id,
    name: bytes.name,
    mimeType: bytes.type,
    sizeBytes: bytes.size,
    previewUrl: URL.createObjectURL(bytes),
    file: bytes,
  });

  const environmentId = EnvironmentId.make("image-undo");
  const threadId = ThreadId.make("image-undo");
  const requestId = RuntimeRequestId.make("image-undo");
  const answerDraft = (questionId: string) =>
    questionAttachmentDraftId(environmentId, threadId, requestId, questionId);

  async function mountDraft(id: string, target: DraftId = DraftId.make(id)) {
    const isQuestion = target === answerDraft(id);
    // The app keeps answers in the pending request, not in the attachment draft.
    const useAnswers = create<Record<string, string>>(() => ({}));
    const store = useComposerDraftStore.getState();
    const editorRef = createRef<ComposerPromptEditorHandle>();
    const pendingThreadImports = new Map<string, number>();
    function Draft({ target: shown }: { target: DraftId }) {
      const threadDraft = isQuestion ? DraftId.make(`${id}-thread`) : shown;
      const retained = useRetainedContextPayloads(threadDraft);
      const prompt = useComposerThreadDraft(shown).prompt;
      const answer = useAnswers((answers) => answers[shown] ?? "");
      const { countReservedAttachments, importContextFragment } = useComposerContextImport({
        environmentId,
        linkedEnvironments: new Map(),
        activeThread: undefined,
        activeThreadId: threadId,
        composerDraftTarget: threadDraft,
        attachmentDraftTarget: shown,
        attachmentTargetKey: shown,
        questionAttachmentTarget: isQuestion ? shown : null,
        pendingUserInputs: isQuestion
          ? [
              {
                requestId,
                createdAt: "2026-01-01T00:00:00.000Z",
                questions: [id, "other"].map((questionId) => ({
                  id: questionId,
                  header: "",
                  question: "",
                  options: [],
                  multiSelect: false,
                })),
                responseCapability: "live",
                dismissible: false,
              },
            ]
          : [],
        composerContextRecords: new Map(),
        composerImages: [],
        composerEditorRef: editorRef,
        pendingThreadImportsRef: { current: pendingThreadImports },
        addComposerFilesToDraft: (files) => store.addFiles(shown, files),
      });
      return (
        <ComposerPromptEditor
          draftKey={shown}
          answeringQuestion={isQuestion}
          editorRef={editorRef}
          value={isQuestion ? answer : prompt}
          cursor={0}
          contextRecords={new Map()}
          importContextFragment={importContextFragment}
          countReservedAttachments={countReservedAttachments}
          retainedAttachments={retained}
          skills={[]}
          disabled={false}
          placeholder=""
          onChange={(value, _cursor, _expandedCursor, _adjacent, contextIds) => {
            if (isQuestion) return useAnswers.setState({ [shown]: value });
            store.setPrompt(shown, value);
            const { filesToRemove, filesToRestore } = reconcileAttachmentContextReferences({
              referencedContextIds: new Set(contextIds),
              files: store.getComposerDraft(shown)?.files ?? [],
              images: [],
              previewAnnotations: [],
              retained,
            });
            for (const fileId of filesToRemove) store.removeFile(shown, fileId);
            store.addFiles(shown, filesToRestore);
          }}
          onPaste={() => {}}
        />
      );
    }
    await using stack = new AsyncDisposableStack();
    stack.defer(() => {
      store.clearComposerContent(target);
      clearAllComposerDraftHistory();
    });
    const screen = stack.use(await render(<Draft target={target} />));
    const editor = () => editorIn(screen.container);
    const images = () => store.getComposerDraft(target)?.images ?? [];
    const environment = stack.move();
    return Object.assign(screen, {
      [Symbol.asyncDispose]: () => environment.disposeAsync(),
      store,
      target,
      images,
      pendingThreadImports,
      paste: (image: ReturnType<typeof attachment>) => {
        const contextId = ComposerContextId.make(`image_copied-${image.id}`);
        const fragment = {
          version: 1,
          source: { environmentId },
          records: [
            {
              version: 1,
              kind: "image",
              contextId,
              label: image.name,
              attachmentId: image.id,
              name: image.name,
              mimeType: image.mimeType,
              sizeBytes: image.sizeBytes,
            },
          ],
        } satisfies ComposerContextClipboardFragment;
        const encoded = encodeComposerContextFragment(fragment);
        if (encoded === null) throw new Error("The copied image did not encode");
        const clipboardData = new DataTransfer();
        clipboardData.setData(
          "text/plain",
          formatInlineContextReference({ kind: "image", contextId, label: image.name }),
        );
        clipboardData.setData(COMPOSER_CONTEXT_CLIPBOARD_MIME, encoded);
        editor().view.dom.dispatchEvent(
          new ClipboardEvent("paste", { clipboardData, cancelable: true }),
        );
      },
      settle: () => act(() => vi.waitFor(() => expect(pendingDraftWork.has(target)).toBe(false))),
      state: () => ({
        text: serializeEditorDoc(editor().state.doc).value,
        prompt:
          (isQuestion ? useAnswers.getState()[target] : store.getComposerDraft(target)?.prompt) ??
          "",
        files: [...images(), ...(store.getComposerDraft(target)?.files ?? [])].map(
          ({ name }) => name,
        ),
      }),
      chips: () =>
        collectComposerContextReferences(serializeEditorDoc(editor().state.doc).value).map(
          ({ contextId }) => contextId,
        ),
      change: (mutate: () => void) =>
        act(async () => {
          const before = store.getComposerDraft(target);
          mutate();
          recordDraftImageChange(editorRef, target, before);
        }),
      insertChip: (image: ReturnType<typeof attachment>, ...files: ComposerFileAttachment[]) =>
        editorRef.current
          ?.captureAttachmentInsertion()
          ?.insert([imageContextReference(image), ...files.map(fileContextReference)]),
      type: (text: string) =>
        act(async () => {
          editor().commands.insertContentAt(editor().state.doc.content.size - 1, text);
        }),
      undo: () => act(async () => void editor().commands.undo()),
      redo: () => act(async () => void editor().commands.redo()),
      // A new key remounts the composer, so its history is rebuilt for a new schema.
      visitOtherDraft: async () => {
        const other = isQuestion ? answerDraft("other") : DraftId.make(`${id}-other`);
        await screen.rerender(<Draft key="other" target={other} />);
        // Undo here must not reach the first draft's images.
        await act(async () => void editor().commands.undo());
        await screen.rerender(<Draft key="back" target={target} />);
      },
    });
  }

  it("steps through attaching, drawing on and removing images in order with the text, including after remounting", async () => {
    await using draft = await mountDraft("image-undo-order");
    const { store, target } = draft;
    const chipped = attachment("a");
    const states = [draft.state()];
    const step = async (change: Promise<unknown>) => {
      await change;
      states.push(draft.state());
    };
    await step(draft.type("one"));
    await step(
      draft.change(() => {
        store.addImages(target, [chipped]);
        draft.insertChip(chipped);
      }),
    );
    await step(draft.type("two"));
    await step(draft.change(() => store.addImages(target, [attachment("shelf")])));
    await step(draft.change(() => store.replaceImageFile(target, "a", png("a-drawn"))));
    await step(draft.change(() => store.replaceImageFile(target, "a", png("a-redrawn"))));
    await step(draft.change(() => store.removeImage(target, "a")));

    const chip = formatInlineContextReference(imageContextReference(chipped));
    expect(states.map(({ text, files }) => [text.includes(chip), files])).toEqual([
      [false, []],
      [false, []],
      [true, ["a.png"]],
      [true, ["a.png"]],
      [true, ["a.png", "shelf.png"]],
      [true, ["a-drawn.png", "shelf.png"]],
      [true, ["a-redrawn.png", "shelf.png"]],
      [false, ["shelf.png"]],
    ]);

    const last = states.length - 1;
    for (let index = last - 1; index >= 0; index -= 1) {
      await draft.undo();
      expect(draft.state()).toEqual(states[index]);
      if (index === 5) {
        const bytes = draft.images().map(async (image) => (await fetch(image.previewUrl)).text());
        expect(await Promise.all(bytes)).toEqual(["a-drawn", "shelf"]);
      }
      // Leaves steps on both sides, so undo and redo each survive the rebuild.
      if (index === 4) await draft.visitOtherDraft();
    }
    for (let index = 1; index <= last; index += 1) {
      await draft.redo();
      expect(draft.state()).toEqual(states[index]);
    }
  });

  it.each(["message", "question answer"] as const)(
    "undoes and redoes an image pasted into a %s with its chip, whenever its bytes arrive",
    async (kind) => {
      const id = `image-undo-paste-${kind}`;
      const isAnswer = kind === "question answer";
      await using draft = await mountDraft(id, isAnswer ? answerDraft(id) : undefined);
      const [first, second] = [attachment("first"), attachment("second")];
      const repeat = attachment("repeat", first.file);
      rememberCopiedComposerAttachments(
        environmentId,
        new Map([first, second, repeat].map((image) => [image.id, image.file])),
      );
      using _copy = {
        [Symbol.dispose]: () => rememberCopiedComposerAttachments(environmentId, new Map()),
      };
      const chips = () => draft.images().map((image) => imageContextReference(image).contextId);
      const empty = draft.state();
      await act(async () => draft.paste(first));
      // Typed before the bytes arrive, so the image cannot join the latest step.
      expect(draft.images()).toEqual([]);
      await draft.type("typed");
      await draft.settle();
      expect(draft.state().files).toEqual(["first.png"]);
      expect(draft.chips()).toEqual(chips());
      await draft.undo();
      const pasted = draft.state();
      expect(pasted.files).toEqual(["first.png"]);
      await draft.undo();
      expect(draft.state()).toEqual(empty);
      if (!isAnswer) await draft.visitOtherDraft();
      await draft.redo();
      expect(draft.state()).toEqual(pasted);

      // Undone before the bytes arrive.
      await act(async () => draft.paste(second));
      await draft.undo();
      await draft.settle();
      expect(draft.state()).toEqual(pasted);
      await draft.redo();
      expect(draft.state().files).toEqual(["first.png", "second.png"]);
      expect(draft.chips()).toEqual(chips());
      await draft.undo();
      expect(draft.state()).toEqual(pasted);

      // The same for a repeat, whose chip points at the held image.
      const [held] = chips();
      await act(async () => draft.paste(repeat));
      await draft.undo();
      await draft.settle();
      expect(draft.state()).toEqual(pasted);
      for (let round = 0; round < 2; round += 1) {
        await draft.redo();
        expect(draft.state().files).toEqual(["first.png"]);
        expect(draft.chips()).toEqual([held, held]);
        await draft.undo();
        expect(draft.state()).toEqual(pasted);
      }

      if (isAnswer) {
        // Leaving a question keeps its answer and image, but ends its undo history.
        await draft.visitOtherDraft();
        expect(draft.state()).toEqual(pasted);
        await draft.undo();
        expect(draft.state()).toEqual(pasted);
        // An answer reports a repeat that arrives in time instead of pointing its chip elsewhere.
        return;
      }
      await act(async () => draft.paste(repeat));
      await draft.settle();
      const repeated = draft.state();
      expect(repeated.files).toEqual(["first.png"]);
      expect(draft.chips()).toEqual([held, held]);
      // Pointing the chip at the held image is its own step, which must not bring the old id back.
      await draft.undo();
      expect(draft.state()).toEqual(repeated);
      await draft.undo();
      expect(draft.state()).toEqual(pasted);

      // A missing source brings no image.
      await act(async () => draft.paste(attachment("missing")));
      await draft.settle();
      expect(draft.state().files).toEqual(["first.png"]);
      await draft.undo();
      expect(draft.state()).toEqual(pasted);
      await draft.undo();
      expect(draft.state()).toEqual(empty);
    },
  );

  it("keeps undo for the images left behind by a move, and never for the moved one", async () => {
    await using draft = await mountDraft("image-undo-moved");
    const { store, target } = draft;
    const destination = DraftId.make("image-undo-moved-to");
    using _destination = { [Symbol.dispose]: () => store.clearComposerContent(destination) };
    store.setPrompt(destination, "occupied");
    await draft.change(() => store.addImages(target, [attachment("a")]));
    await draft.change(() => store.addImages(target, [attachment("b")]));
    await draft.change(() => store.replaceImageFile(target, "a", png("a-drawn")));
    await draft.change(() => store.removeImage(target, "b"));

    store.moveComposerContent(target, destination);
    await draft.undo();
    expect(draft.state().files).toEqual(["a-drawn.png", "b.png"]);
    await draft.redo();

    moveDraftAttachments(target, destination, new Set(["a"]));
    await draft.undo();
    expect(draft.state().files).toEqual(["b.png"]);
    await draft.undo();
    await draft.undo();
    await draft.undo();
    expect(draft.state().files).toEqual([]);
    await draft.redo();
    await draft.redo();
    await draft.redo();
    expect(draft.state().files).toEqual(["b.png"]);
    expect(store.getComposerDraft(destination)?.images.map(({ file }) => file.name)).toEqual([
      "a-drawn.png",
    ]);
  });

  it.each([
    "full",
    "duplicate",
    "importing threads",
    "sharing slots with an answer",
    "one slot short of an image and a file",
  ] as const)(
    "refuses to bring attachments back while the draft is %s, then allows it",
    async (blocker) => {
      const id = `image-undo-${blocker}`;
      const other = answerDraft("other");
      const sharing = blocker === "sharing slots with an answer";
      await using draft = await mountDraft(id, sharing ? answerDraft(id) : undefined);
      const { store, target } = draft;
      const mixed = blocker === "one slot short of an image and a file";
      const image = attachment("a");
      const files = mixed ? [file] : [];
      await draft.change(() => {
        store.addImages(target, [image]);
        store.addFiles(target, files);
        // Images attached to an answer get no chip.
        if (!sharing) draft.insertChip(image, ...files);
      });
      const attached = draft.state();
      expect(attached.files).toEqual(["a.png", ...files.map(({ name }) => name)]);
      if (mixed) await draft.undo();
      else await draft.change(() => store.removeImage(target, "a"));
      const bringBack = mixed ? draft.redo : draft.undo;
      const blockers =
        blocker === "duplicate"
          ? [attachment("copy", image.file)]
          : Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }, (_, index) =>
              attachment(`other-${index}`),
            );
      const blockedDraft = sharing ? other : target;
      if (blocker === "importing threads" || mixed) {
        draft.pendingThreadImports.set(
          target,
          PROVIDER_SEND_TURN_MAX_ATTACHMENTS - (mixed ? 1 : 0),
        );
      } else {
        store.addImages(blockedDraft, blockers);
      }
      const blocked = draft.state();

      await bringBack();
      expect(draft.state()).toEqual(blocked);

      if (mixed) draft.pendingThreadImports.set(target, PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 2);
      else draft.pendingThreadImports.clear();
      for (const blocking of blockers) store.removeImage(blockedDraft, blocking.id);
      await bringBack();
      expect(draft.state()).toEqual(attached);
    },
  );

  it.each(["clearComposerContent", "clearComposerPromptAndImages"] as const)(
    "does not bring images or their chips back after %s, but does bring the text back",
    async (clear) => {
      await using draft = await mountDraft(`image-undo-${clear}`);
      const { store, target } = draft;
      const [removed, kept, restored] = [attachment("a"), attachment("b"), attachment("c")];
      // Not recorded, like an image a reload restored.
      await act(async () => {
        store.addImages(target, [restored]);
        draft.insertChip(restored);
      });
      await draft.type("text");
      for (const image of [removed, kept]) {
        await draft.change(() => {
          store.addImages(target, [image]);
          draft.insertChip(image);
        });
      }
      await draft.change(() => store.removeImage(target, "a"));
      await act(async () => store[clear](target));

      const step = async (move: () => Promise<unknown>, text: string) => {
        await move();
        const { prompt, files, ...editor } = draft.state();
        expect([prompt.trim(), editor.text.trim(), files]).toEqual([text, text, []]);
      };
      const walk = async () => {
        for (let index = 0; index < 4; index += 1) await step(draft.undo, "text");
        await step(draft.undo, "");
        for (let index = 0; index < 4; index += 1) await step(draft.redo, "text");
        await step(draft.redo, "");
      };
      await walk();
      await draft.visitOtherDraft();
      await walk();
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

it("syncs the code block language picker with the composer editable state", async () => {
  const ui = (disabled: boolean) => (
    <Composer value={"```ts\nconst x = 1\n```"} richTextEnabled skills={[]} disabled={disabled} />
  );
  await using screen = await render(ui(true));
  const editor = editorIn(screen.container);
  const picker = screen.getByRole("combobox", { name: /Code language:/ });
  await expect.element(picker).toBeDisabled();
  await screen.rerender(ui(false));
  await expect.element(picker).toBeEnabled();
  await screen.rerender(ui(true));
  await expect.element(picker).toBeDisabled();
  await screen.rerender(ui(false));
  await picker.click();
  const python = page.getByRole("option", { name: "Python" });
  await expect.element(python).toBeVisible();
  await screen.rerender(ui(true));
  await python.click();
  expect(editor.state.doc.firstChild?.attrs.language).toBe("ts");
});

// regression: #55105 pasting lines into an empty item kept only the first pasted line in the list
it.each([
  ["- a\n- b\n- c", "- a\n- b\n- c"],
  ["- a\n- b\n", "- a\n- b\n- "],
  ["- a\n- b\n\n", "- a\n- b\n- \n- "],
  [
    "First example line.\nSecond example line.\nThird example line.\nFourth example line.",
    "- First example line.\n- Second example line.\n- Third example line.\n- Fourth example line.",
  ],
])("pastes %j into an empty list item as separate items", async (pasted, items) => {
  await using screen = await mountEditor("- test\n- test\n- \n- test");
  const { editor } = screen;
  let emptyItemAt = -1;
  editor.state.doc.descendants((node, pos) => {
    if (emptyItemAt === -1 && node.type.name === "paragraph" && node.content.size === 0) {
      emptyItemAt = pos + 1;
    }
  });
  expect(emptyItemAt).toBeGreaterThan(0);
  await act(async () => {
    editor.commands.setTextSelection(emptyItemAt);
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", pasted);
    editor.view.dom.dispatchEvent(new ClipboardEvent("paste", { clipboardData, cancelable: true }));
  });
  expect(serializeEditorDoc(editor.state.doc).value).toBe(`- test\n- test\n${items}\n- test`);
});

it.each([
  ["1. a\n2. b\n   - c", "8. x\n9. a\n10. b\n    - c\n11. y\n    - z"],
  ["1. a\n2. b\n   - c\n3. d", "8. x\n9. a\n10. b\n    - c\n11. d\n12. y\n    - z"],
])("pastes %j into item 9 with nested items kept under item 10", async (pasted, expected) => {
  await using screen = await mountEditor("8. x\n9. \n10. y\n    - z");
  const { editor } = screen;
  let emptyItemAt = -1;
  editor.state.doc.descendants((node, pos) => {
    if (emptyItemAt === -1 && node.type.name === "paragraph" && node.content.size === 0) {
      emptyItemAt = pos + 1;
    }
  });
  await act(async () => {
    editor.commands.setTextSelection(emptyItemAt);
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", pasted);
    editor.view.dom.dispatchEvent(new ClipboardEvent("paste", { clipboardData, cancelable: true }));
  });
  expect(serializeEditorDoc(editor.state.doc).value).toBe(expected);
});

it.each([
  ["- verbose\n- -help\n- version", "-help", "-", "- verbose\n- --help\n- version"],
  ["1. Intro\n2. May", "May", "2026. ", "1. Intro\n2. 2026. May"],
])(
  "pastes one line at the start of a list item as text",
  async (initial, target, pasted, result) => {
    await using screen = await mountEditor(initial);
    const { editor } = screen;
    let at = -1;
    editor.state.doc.descendants((node, pos) => {
      if (at === -1 && node.type.name === "paragraph" && node.textContent === target) at = pos + 1;
    });
    expect(at).toBeGreaterThan(0);
    await act(async () => {
      editor.commands.setTextSelection(at);
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", pasted);
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, cancelable: true }),
      );
    });
    expect(serializeEditorDoc(editor.state.doc).value).toBe(result);
  },
);

it("detects visual start and end edges for prompt history in a thread pop-out", async () => {
  const popoutWindow = window.open("about:blank", "", "popup,width=480,height=320");
  if (popoutWindow === null) throw new Error("expected pop-out window to open");
  using _popout = { [Symbol.dispose]: () => popoutWindow.close() };
  const editorRef = createRef<ComposerPromptEditorHandle>();
  const wrapped = "alpha beta gamma delta epsilon zeta eta theta";
  await using _screen = await render(
    createPortal(
      <OwnerWindowContext value={popoutWindow}>
        <div style={{ width: "120px", font: "14px/20px sans-serif" }}>
          <Composer value={wrapped} richTextEnabled={false} skills={[]} editorRef={editorRef} />
        </div>
      </OwnerWindowContext>,
      popoutWindow.document.body,
    ),
  );
  const editorDom = popoutWindow.document.querySelector<HTMLElement>('[contenteditable="true"]');
  if (editorDom === null) throw new Error("expected pop-out composer editor");

  await act(async () => {
    editorRef.current!.focusAt(0);
  });
  await vi.waitFor(() =>
    expect(editorDom.contains(popoutWindow.document.getSelection()?.anchorNode ?? null)).toBe(true),
  );
  expect(editorRef.current!.isCaretOnVisualEdge("start")).toBe(true);
  expect(editorRef.current!.isCaretOnVisualEdge("end")).toBe(false);

  await act(async () => {
    editorRef.current!.focusAtEnd();
  });
  await vi.waitFor(() => {
    expect(editorDom.contains(popoutWindow.document.getSelection()?.anchorNode ?? null)).toBe(true);
    expect(editorRef.current!.isCaretOnVisualEdge("start")).toBe(false);
    expect(editorRef.current!.isCaretOnVisualEdge("end")).toBe(true);
  });
});

describe("Backspace at the start of a nested item", () => {
  it.each([
    ["9. a\n   - y\n   - z", "9. a\n10. y\n    - z"],
    ["9. a\n   - x\n   - y\n   - z\n     - deep", "9. a\n   - x\n10. y\n    - z\n      - deep"],
  ])("keeps the items after it nested when it becomes item 10 in %j", async (value, expected) => {
    await using screen = await mountEditor(value);
    const { editor } = screen;
    let caret = -1;
    editor.state.doc.descendants((node, pos) => {
      if (caret < 0 && node.isText && node.text === "y") caret = pos;
    });
    await focusAt(editor, caret);
    await userEvent.keyboard("{Backspace}");
    await vi.waitFor(() => expect(serializeEditorDoc(editor.state.doc).value).toBe(expected));
  });
});

it("moves the caret to the line start and end with Home and End in a thread pop-out", async () => {
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  const popoutWindow = window.open("about:blank", "", "popup,width=480,height=320");
  if (popoutWindow === null) throw new Error("expected pop-out window to open");
  using _popout = { [Symbol.dispose]: () => popoutWindow.close() };
  const editorRef = createRef<ComposerPromptEditorHandle>();
  await using _screen = await render(
    createPortal(
      <OwnerWindowContext value={popoutWindow}>
        <Composer value="alpha beta" richTextEnabled={false} skills={[]} editorRef={editorRef} />
      </OwnerWindowContext>,
      popoutWindow.document.body,
    ),
  );
  await act(async () => {
    editorRef.current!.focusAt(5);
  });
  const press = (key: string) =>
    act(async () => {
      const PopoutKeyboardEvent = (popoutWindow as typeof window).KeyboardEvent;
      popoutWindow.document.activeElement?.dispatchEvent(
        new PopoutKeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
      );
    });

  await press("Home");
  expect(editorRef.current!.readSelectionRange()).toEqual({ start: 0, end: 0 });
  await press("End");
  expect(editorRef.current!.readSelectionRange()).toEqual({ start: 10, end: 10 });
});

it("applies a cursor-only update to a focused composer in a thread pop-out", async () => {
  const popoutWindow = window.open("about:blank", "", "popup,width=480,height=320");
  if (popoutWindow === null) throw new Error("expected pop-out window to open");
  using _popout = { [Symbol.dispose]: () => popoutWindow.close() };
  const editorRef = createRef<ComposerPromptEditorHandle>();
  const popoutComposer = (cursor: number) =>
    createPortal(
      <OwnerWindowContext value={popoutWindow}>
        <ComposerPromptEditor
          editorRef={editorRef}
          value="alpha beta"
          cursor={cursor}
          richTextEnabled={false}
          contextRecords={new Map()}
          skills={[]}
          disabled={false}
          placeholder=""
          onChange={() => {}}
          onPaste={() => {}}
          onCommandKeyDown={() => false}
        />
      </OwnerWindowContext>,
      popoutWindow.document.body,
    );
  await using screen = await render(popoutComposer(10));
  await act(async () => {
    editorRef.current!.focusAt(10);
  });
  await vi.waitFor(() =>
    expect(popoutWindow.document.activeElement?.getAttribute("contenteditable")).toBe("true"),
  );

  await screen.rerender(popoutComposer(3));

  expect(editorRef.current!.readSelectionRange()).toEqual({ start: 3, end: 3 });
});

it.each([
  ["", "{Meta>}{ArrowRight}{/Meta}", true],
  [" xyz", "{Meta>}{ArrowRight}{/Meta}", true],
  [" xyz", "{Shift>}{Meta>}{ArrowRight}{/Meta}{/Shift}", false],
])(
  "reaches the line end from before a leading citation chip (after: %j, keys: %s)",
  async (after, keys, collapsed) => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const citation = serializeAssistantCitation({
      version: 1,
      environmentId: EnvironmentId.make("environment"),
      threadId: ThreadId.make("thread"),
      messageId: MessageId.make("source"),
      text: "hello",
      start: 0,
      end: 5,
      prefix: "",
      suffix: "",
    });
    await using screen = await mountEditor(`${citation}${after}`);
    const { editor } = screen;
    await focusAt(editor, 1);
    await userEvent.keyboard(keys);
    const end = TextSelection.atEnd(editor.state.doc).to;
    expect(editor.state.selection.head).toBe(end);
    expect(editor.state.selection.anchor).toBe(collapsed ? end : 1);
  },
);
