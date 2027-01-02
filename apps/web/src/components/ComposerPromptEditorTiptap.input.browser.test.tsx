import type { ComposerFileAttachment } from "../composerDraftStore";
import { formatInlineContextReference } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { fileContextReference } from "../lib/composerContextRecords";
import {
  reconcileAttachmentContextReferences,
  type RetainedContextPayloads,
  useRetainedContextPayloads,
} from "./chat/composerContextUndo";
import {
  clearAllComposerDraftHistory,
  forgetComposerDraftEditorState,
  getOrCreateComposerDraftPayloads,
} from "@t3tools/client-runtime/composer-editor/draft-history-cache";

import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ServerProviderSkill } from "@t3tools/contracts/server";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import type { Editor } from "@tiptap/core";
import { closeHistory } from "@tiptap/pm/history";
import { AllSelection, TextSelection } from "@tiptap/pm/state";
import { createElement, createRef, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { OwnerWindowContext } from "~/lib/ownerWindow";
import { act, fakeTimers, render } from "../../test/render";

import {
  buildDocJson,
  flatToMarkdown,
  flatToPm,
  markdownToFlat,
  pmToFlat,
  serializeEditorDoc,
} from "@t3tools/client-runtime/composer-editor/rich-text-doc";
import { isMacPlatform } from "~/lib/utils";
import { registerCommands } from "~/shortcuts/dispatcher";
import { useDictationShortcut } from "~/speech/useDictationShortcut";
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

function RecordingComposer({ cancel }: { cancel: () => void }) {
  useDictationShortcut({
    keybindings: [],
    speech: {
      available: true,
      state: { phase: "recording", error: null, errorAction: null },
      start: async () => {},
      stop: async () => {},
      bindRecording: () => ({ stop: async () => {}, cancel: () => {} }),
      cancel,
    },
    disabled: false,
    terminalOpen: false,
  });
  return composer("");
}

it("keeps dictation recording on an Escape the composing editor holds", async () => {
  const cancel = vi.fn();
  await using screen = await render(<RecordingComposer cancel={cancel} />);
  const editor = editorIn(screen.container);
  const pressEscape = () =>
    act(async () => {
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
  await act(async () => {
    editor.view.focus();
    editor.view.dom.dispatchEvent(new CompositionEvent("compositionstart"));
  });
  expect(editor.view.composing).toBe(true);
  await pressEscape();
  expect(cancel).not.toHaveBeenCalled();
  await act(async () => {
    editor.view.dom.dispatchEvent(new CompositionEvent("compositionend"));
  });
  await pressEscape();
  expect(cancel).toHaveBeenCalledOnce();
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

it.each([
  { richText: true, composing: false, selectAll: false, text: "*", expected: "*word*" },
  { richText: true, composing: false, selectAll: true, text: "(", expected: "(word)" },
])(
  "replaces or surrounds selected text: %j",
  async ({ richText, composing, selectAll, text, expected }) => {
    await using screen = await mountEditor("word", richText);
    const { editor } = screen;
    await act(async () => {
      if (selectAll) editor.commands.selectAll();
      else editor.commands.setTextSelection({ from: 1, to: 5 });
      if (composing) editor.view.dom.dispatchEvent(new CompositionEvent("compositionstart"));
      const { from, to } = editor.state.selection;
      typeText(editor, from, to, text);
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

// A drag leaves the code styled; a caret in it shows its backticks, one position each.
it.each([
  { place: "at the caret", from: 9, to: 9, expected: "run `fooone $babysit bar` out" },
  { place: "over a keyboard selection", from: 6, to: 9, expected: "run `one $babysit bar` out" },
  { place: "over a mouse selection", from: 5, to: 8, expected: "run `one $babysit bar` out" },
])("keeps a paste $place in inline code", async ({ place, from, to, expected }) => {
  const value = "run `foo bar` out";
  await using screen = await mountEditor(value, true, [babysit]);
  const { editor } = screen;
  await act(async () => {
    if (place.includes("mouse")) editor.view.dom.dispatchEvent(new MouseEvent("mousedown"));
    else editor.commands.setTextSelection(7);
    editor.commands.setTextSelection({ from, to });
  });
  await act(async () => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", "one\n$babysit");
    clipboardData.setData("text/html", 'one<br><a href="https://example.com/">$babysit</a>');
    editor.view.dom.dispatchEvent(new ClipboardEvent("paste", { clipboardData, cancelable: true }));
  });
  window.dispatchEvent(new MouseEvent("mouseup"));
  expect(serializeEditorDoc(editor.state.doc).value).toBe(expected);
  await act(async () => {
    editor.commands.undo();
  });
  expect(serializeEditorDoc(editor.state.doc).value).toBe(value);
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
  ["  + a\n    * nested\n  * b\n", "- a\n  * nested\n- b\n- "],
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
  const serialized = serializeEditorDoc(editor.state.doc).value;
  expect(serialized).toBe(`- test\n- test\n${items}\n- test`);
  const rebuilt = editor.schema.nodeFromJSON(buildDocJson(serialized, () => null));
  expect(editor.state.doc.toString()).toBe(rebuilt.toString());
});

it.each([
  ["* a\n* [x] b", "- a\n* [x] b", ""],
  ["* a\n  - [x", "- a\n  * [x] b", "] b"],
])(
  "keeps pasted marker when normalizing %j would change item type",
  async (pasted, items, target) => {
    await using screen = await mountEditor(`- test\n- ${target}\n- test`);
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
    const serialized = serializeEditorDoc(editor.state.doc).value;
    expect(serialized).toBe(`- test\n${items}\n- test`);
    const rebuilt = editor.schema.nodeFromJSON(buildDocJson(serialized, () => null));
    expect(editor.state.doc.toString()).toBe(rebuilt.toString());
  },
);

it.each([
  ["1. a\n2. b\n   - c", "8. x\n9. \n10. y\n    - z", "8. x\n9. a\n10. b\n    - c\n11. y\n    - z"],
  [
    "1. a\n2. b\n   - c\n3. d",
    "8. x\n9. \n10. y\n    - z",
    "8. x\n9. a\n10. b\n    - c\n11. d\n12. y\n    - z",
  ],
  ["  1. parent\n     - child", "9. x\n10. \n11. y", "9. x\n10. parent\n    - child\n11. y"],
  [
    "    * a\n      + a1\n  + b",
    "- parent\n  - \n  - after",
    "- parent\n  - a\n    + a1\n  - b\n  - after",
  ],
])("pastes %j into %j keeping nested items aligned", async (pasted, initial, expected) => {
  await using screen = await mountEditor(initial);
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
  const serialized = serializeEditorDoc(editor.state.doc).value;
  expect(serialized).toBe(expected);
  const rebuilt = editor.schema.nodeFromJSON(buildDocJson(serialized, () => null));
  expect(editor.state.doc.toString()).toBe(rebuilt.toString());
});

it.each([
  ["- [x] shipped", "shipped", "Ready\n", "- [ ] Ready\n- [x] shipped"],
  ["- [x] done", "done", "Ready\n", "- [x] Ready\n- [ ] ", "replace"],
  ["- [x] ", "", "Ready\n", "- [x] Ready\n- [ ] "],
  ["- [ ] later", "later", "- [x] done\n- [ ] do ", "- [x] done\n- [ ] do later"],
  ["- [x] built", "built", "- [ ] test\n", "- [ ] test\n- [x] built"],
  ["- [ ] next", "next", "- [x] built\n", "- [x] built\n- [ ] next"],
  ["- verbose\n- -help\n- version", "-help", "-", "- verbose\n- --help\n- version"],
  ["1. Intro\n2. May", "May", "2026. ", "1. Intro\n2. 2026. May"],
])(
  "keeps list markers when pasting at the start of an item in %j",
  async (initial, target, pasted, result, mode = "insert") => {
    await using screen = await mountEditor(initial);
    const { editor } = screen;
    let at = -1;
    editor.state.doc.descendants((node, pos) => {
      if (at === -1 && node.type.name === "paragraph" && node.textContent === target) at = pos + 1;
    });
    expect(at).toBeGreaterThan(0);
    await act(async () => {
      editor.commands.setTextSelection(
        mode === "replace" ? { from: at, to: at + target.length } : at,
      );
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", pasted);
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, cancelable: true }),
      );
    });
    expect(serializeEditorDoc(editor.state.doc).value).toBe(result);
  },
);

// `|` marks the caret before and after the paste.
it.each([
  ["1. a| b\n2. c", "```ts\nx\n```", "1. a\n```ts\nx\n```\n| b\n\n2. c"],
  ["1. a\n2. |b\n3. c", "```ts\nx\n```", "1. a\n```ts\nx\n```\n2. |b\n3. c"],
  ["1.|", "```ts\nx\n```", "1.\n```ts\nx\n```\n|"],
  ["> a|\n> b", "```ts\nx\n```", "> a\n```ts\nx\n```\n|\n> b"],
  ["- a\n- |b", "```ts\nx\n```\n```ts\ny", "- a\n- ```ts\n\nx\n```\n```ts\ny|b"],
])("pastes into %j the code %j", async (marked, pasted, expected) => {
  const initial = marked.replace("|", "");
  await using screen = await mountEditor(initial);
  const { editor } = screen;
  await act(async () => {
    const map = serializeEditorDoc(editor.state.doc);
    editor.commands.setTextSelection(flatToPm(map, markdownToFlat(map, marked.indexOf("|"))));
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", pasted);
    editor.view.dom.dispatchEvent(new ClipboardEvent("paste", { clipboardData, cancelable: true }));
  });
  const map = serializeEditorDoc(editor.state.doc);
  const caret = flatToMarkdown(map, pmToFlat(map, editor.state.selection.from));
  expect(`${map.value.slice(0, caret)}|${map.value.slice(caret)}`).toBe(expected);
  await act(async () => {
    editor.commands.undo();
  });
  expect(serializeEditorDoc(editor.state.doc).value).toBe(initial);
});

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

it("extends a selection to the start of a checkbox on the first line", async () => {
  await using screen = await mountEditor("- [ ] first task");
  const { editor } = screen;
  await focusAt(editor, "end");
  window.getSelection()!.modify("extend", "backward", "documentboundary");
  await vi.waitFor(() => expect(window.getSelection()!.toString()).toBe("first task"));
});

it("leaves the list with Shift+Enter from an empty bullet under a checkbox", async () => {
  await using screen = await mountEditor("- [ ] task\n  - child\n  - ");
  const { editor } = screen;
  await focusAt(editor, "end");
  await userEvent.keyboard("{Shift>}{Enter}{/Shift}after");
  expect(serializeEditorDoc(editor.state.doc).value).toBe("- [ ] task\n  - child\n\nafter");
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

it("focuses the composer while a voice typing edit is still unread", async () => {
  const editorRef = createRef<ComposerPromptEditorHandle>();
  await using screen = await render(
    <Composer value="hello send" richTextEnabled skills={[]} editorRef={editorRef} />,
  );
  const editor = editorIn(screen.container);
  await act(async () => editorRef.current!.focusAtEnd());
  const text = editor.view.dom.querySelector("p")!.firstChild!;

  await act(async () => {
    window.getSelection()!.setBaseAndExtent(text, 5, text, 10);
    // Voice typing takes a spoken command back out; ProseMirror reads the DOM only after this task.
    document.execCommand("delete");
    editorRef.current!.focusAtEnd();
  });

  await vi.waitFor(() => expect(editor.state.doc.textContent).toBe("hello"));
});

it.each([true, false])(
  "keeps the caret after multiline text a dictation tool inserts (rich text: %s)",
  async (richTextEnabled) => {
    await using screen = await mountEditor("", richTextEnabled);
    const { editor } = screen;
    await act(async () => editor.view.focus());
    await vi.waitFor(() => expect(editor.view.hasFocus()).toBe(true));

    await act(() => cdp().send("Input.insertText", { text: "First.\n\nSecond." }));
    await vi.waitFor(() => expect(serializeEditorDoc(editor.state.doc).value).toContain("Second."));
    await userEvent.keyboard("X");

    await vi.waitFor(() =>
      expect(serializeEditorDoc(editor.state.doc).value).toBe("First.\n\nSecond.X"),
    );
  },
);

it.each([
  ["replaces a selected draft that starts with a rule", "---\n\nOld", true, "First.\n\nSecond.X"],
  ["ends a list at a blank line", "- one", false, "- oneFirst.\n\nSecond.X"],
])("%s with multiline dictated text", async (_, value, selectAll, expected) => {
  await using screen = await mountEditor(value);
  const { editor } = screen;
  await act(async () => {
    editor.commands.focus("end");
    if (selectAll) editor.commands.selectAll();
  });
  await vi.waitFor(() => expect(editor.view.hasFocus()).toBe(true));

  await act(() => cdp().send("Input.insertText", { text: "First.\n\nSecond." }));
  await vi.waitFor(() => expect(serializeEditorDoc(editor.state.doc).value).toContain("Second."));
  await userEvent.keyboard("X");

  await vi.waitFor(() => expect(serializeEditorDoc(editor.state.doc).value).toBe(expected));
});

it.each([
  {
    richText: true,
    marked: "```|",
    pasted: "First paragraph with prose.\n\n12:53 PM\n### 1. Follow-up heading",
    expected: "```\nFirst paragraph with prose.\n\n12:53 PM\n### 1. Follow-up heading|\n```",
  },
  {
    richText: true,
    marked: "```ts|",
    pasted: "export function add(a: number, b: number) {\n  return a + b;\n}",
    expected: "```ts\nexport function add(a: number, b: number) {\n  return a + b;\n}|\n```",
  },
  {
    richText: true,
    marked: "```|```",
    pasted: "first line\nsecond line",
    expected: "```\nfirst line\nsecond line|\n```",
  },
  {
    richText: true,
    marked: "```|",
    pasted: "\nfirst line\nsecond line\n",
    expected: "```\nfirst line\nsecond line|\n```",
  },
  {
    richText: false,
    marked: "```|",
    pasted: "First paragraph with prose.\n\n12:53 PM\n### 1. Follow-up heading",
    expected: "```\nFirst paragraph with prose.\n\n12:53 PM\n### 1. Follow-up heading|",
  },
  {
    richText: false,
    marked: "```|```",
    pasted: "first line\nsecond line",
    expected: "```\nfirst line\nsecond line|\n```",
  },
  {
    richText: false,
    marked: "````\n```|\n````",
    pasted: "first line\nsecond line",
    expected: "````\n```first line\nsecond line|\n````",
  },
])(
  "keeps line 1 of a multiline paste inside $marked out of the fence info string (richText: $richText)",
  async ({ richText, marked, pasted, expected }) => {
    const initial = marked.replace("|", "");
    await using screen = await mountEditor("", richText);
    const { editor } = screen;
    await focusAt(editor, 1);
    await userEvent.keyboard(initial);
    await act(async () => {
      const map = serializeEditorDoc(editor.state.doc);
      editor.commands.setTextSelection(flatToPm(map, markdownToFlat(map, marked.indexOf("|"))));
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", pasted);
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, cancelable: true }),
      );
    });
    const map = serializeEditorDoc(editor.state.doc);
    const caret = flatToMarkdown(map, pmToFlat(map, editor.state.selection.from));
    expect(`${map.value.slice(0, caret)}|${map.value.slice(caret)}`).toBe(expected);
    if (richText) {
      const rebuilt = editor.schema.nodeFromJSON(buildDocJson(map.value, () => null));
      expect(editor.state.doc.toString()).toBe(rebuilt.toString());
    }
    await act(async () => {
      editor.commands.undo();
    });
    expect(serializeEditorDoc(editor.state.doc).value).toBe(initial);
  },
);
