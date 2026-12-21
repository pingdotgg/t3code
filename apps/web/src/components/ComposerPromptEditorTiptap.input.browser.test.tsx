import type { ComposerFileAttachment } from "../composerDraftStore";
import { formatInlineContextReference } from "../lib/composerContextReferences";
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
} from "./chat/composerDraftHistoryCache";

import {
  ComposerContextId,
  type ComposerContextRecord,
  EnvironmentId,
  MessageId,
  type ServerProviderSkill,
  ThreadId,
} from "@t3tools/contracts";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  encodeComposerContextFragment,
} from "@t3tools/shared/composerContextClipboard";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import type { Editor } from "@tiptap/core";
import { closeHistory, redoDepth, undoDepth } from "@tiptap/pm/history";
import { AllSelection, NodeSelection, TextSelection } from "@tiptap/pm/state";
import { createElement, createRef, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp, commands, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { OwnerWindowContext } from "~/lib/ownerWindow";
import { act, fakeTimers, render } from "../../test/render";

import { flatToMarkdown, pmToFlat, serializeEditorDoc } from "~/composer-rich-text-doc";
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

it("accepts a prediction without submitting and protects in-progress input", async () => {
  const onAccept = vi.fn();
  const onSubmit = vi.fn((event: React.FormEvent) => event.preventDefault());
  await using screen = await render(
    <form onSubmit={onSubmit}>
      <ComposerPromptEditor
        editorRef={createRef<ComposerPromptEditorHandle>()}
        value=""
        cursor={0}
        contextRecords={new Map()}
        skills={[]}
        disabled={false}
        placeholder="Write a message"
        prediction={{
          text: "Review the changes\nand run the tests.",
          label: "Use prediction",
          collapsed: false,
          onAccept,
        }}
        onChange={() => {}}
        onPaste={() => {}}
      />
    </form>,
  );
  const editor = editorIn(screen.container);
  const suggestion = screen.getByRole("button", { name: /Use prediction/ });
  await expect.element(suggestion).toBeVisible();
  expect(serializeEditorDoc(editor.state.doc).value).toBe("");
  await act(async () => editor.view.focus());
  await suggestion.click();
  expect(onAccept).toHaveBeenCalledOnce();
  expect(onSubmit).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(editor.view.dom);

  await act(async () => {
    editor.view.dom.dispatchEvent(new CompositionEvent("compositionstart"));
  });
  await suggestion.click();
  expect(onAccept).toHaveBeenCalledOnce();
  await act(async () => {
    editor.view.dom.dispatchEvent(new CompositionEvent("compositionend"));
    editor.commands.insertContent("My own message");
  });
  await expect.element(suggestion).not.toBeInTheDocument();
  expect(serializeEditorDoc(editor.state.doc).value).toBe("My own message");
  expect(onSubmit).not.toHaveBeenCalled();
});

it.each(["{Enter}", " "])("accepts a prediction from the keyboard with %s", async (key) => {
  const onAccept = vi.fn();
  await using screen = await render(
    <ComposerPromptEditor
      editorRef={createRef<ComposerPromptEditorHandle>()}
      value=""
      cursor={0}
      contextRecords={new Map()}
      skills={[]}
      disabled={false}
      placeholder="Write a message"
      prediction={{
        text: "Review the changes",
        label: "Use prediction",
        collapsed: false,
        onAccept,
      }}
      onChange={() => {}}
      onPaste={() => {}}
    />,
  );
  const suggestion = screen.getByRole("button", { name: /Use prediction/ }).element();
  await expect.element(screen.getByRole("button", { name: /Use prediction/ })).toBeVisible();
  suggestion.focus();
  await vi.waitFor(() => expect(document.activeElement).toBe(suggestion));
  await userEvent.keyboard(key);
  expect(onAccept).toHaveBeenCalledOnce();
});

it("caps a long multiline prediction at the editor's max height", async () => {
  const onAccept = vi.fn();
  const text = Array.from({ length: 30 }, (_, index) => `Prediction line ${index + 1}`)
    .join("\n")
    .slice(0, 500);
  await using screen = await render(
    <ComposerPromptEditor
      editorRef={createRef<ComposerPromptEditorHandle>()}
      value=""
      cursor={0}
      contextRecords={new Map()}
      skills={[]}
      disabled={false}
      placeholder="Write a message"
      prediction={{
        text,
        label: "Use prediction",
        collapsed: false,
        onAccept,
      }}
      onChange={() => {}}
      onPaste={() => {}}
    />,
  );
  const locator = screen.getByRole("button", { name: /Use prediction/ });
  await expect.element(locator).toBeVisible();
  const overlay = locator.element().parentElement;
  if (!overlay) throw new Error("Prediction overlay is missing");
  // `max-h-52` is 13rem (208px) at the default root font size.
  expect(overlay.getBoundingClientRect().height).toBeLessThanOrEqual(208);
  expect(overlay.scrollHeight).toBeGreaterThan(overlay.clientHeight);
});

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

it.each([
  { value: "clean _build and node", code: [] },
  { value: "clean `_build` and `node", code: ["_build"] },
])("keeps a typed underscore literal after $value", async ({ value, code }) => {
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
});

it.each([
  { mark: "bold", key: "b", marker: "**" },
  { mark: "italic", key: "i", marker: "*" },
])("toggles $mark with Mod+$key at a collapsed cursor", async ({ mark, key, marker }) => {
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
});

it.each([
  { key: "i", caret: 10, expected: "ship it **n*X*ow** done" },
  { key: "i", caret: 9, expected: "ship it *X***now** done" },
  { key: "e", caret: "{ArrowLeft>5/}", expected: "ship it **now**`X` done" },
])(
  "Mod+$key at $caret in a bold word styles the next typed text",
  async ({ key, caret, expected }) => {
    await using screen = await mountEditor("ship it **now** done");
    const { editor } = screen;
    const mod = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    // ProseMirror rewrites the DOM caret 20ms after focus. Run that now, or it
    // can undo the first arrow key before ProseMirror reads the native move.
    {
      using _timers = fakeTimers();
      await act(async () => {
        if (typeof caret === "number") editor.commands.focus(caret);
        else editor.commands.focus("end");
      });
      await vi.waitFor(() => expect(document.activeElement).toBe(editor.view.dom));
      vi.runOnlyPendingTimers();
    }
    if (typeof caret === "string") await userEvent.keyboard(caret);
    await userEvent.keyboard(`{${mod}>}${key}{/${mod}}`);
    await userEvent.keyboard("X");
    await vi.waitFor(() => expect(serializeEditorDoc(editor.state.doc).value).toBe(expected));
  },
);

it.each([
  { word: "ship", prefix: "", source: ["**ship**"] },
  { word: "path\\", prefix: "", source: [] },
  { word: "2*3", prefix: "", source: [] },
  { word: "b", prefix: "*", source: [] },
  { word: "word", prefix: "\\\\*", source: [] },
  { word: "word", prefix: "\\\\**", source: [] },
  { word: "word", prefix: "\\", source: [] },
  { word: "word", prefix: "\\\\", source: ["**word**"] },
  { word: "word", prefix: "\\\\\\", source: [] },
  {
    word: "word",
    prefix: "`path\\`",
    prefixText: "path\\",
    source: ["**word**"],
    code: ["path\\"],
  },
])(
  "bolds $word after '$prefix' with Mod+B over a selection",
  async ({ word, prefix, prefixText = prefix, source, code = [] }) => {
    const value = `${prefix}${word} it`;
    await using screen = await mountEditor(value);
    const { editor } = screen;
    const modB = isMacPlatform(navigator.platform) ? "{Meta>}b{/Meta}" : "{Control>}b{/Control}";
    await act(async () => {
      editor.commands.focus("end");
    });
    await vi.waitFor(() => expect(document.activeElement).toBe(editor.view.dom));
    await act(async () => {
      editor.commands.setTextSelection({
        from: prefixText.length + 1,
        to: prefixText.length + word.length + 1,
      });
    });
    await userEvent.keyboard(modB);
    await vi.waitFor(() =>
      expect(serializeEditorDoc(editor.state.doc).value).toBe(`${prefix}**${word}** it`),
    );
    expect(textWithMark(editor, "markdownSource")).toEqual(source);
    const depth = undoDepth(editor.state);
    await userEvent.keyboard("{End}");
    expect(serializeEditorDoc(editor.state.doc).value).toBe(`${prefix}**${word}** it`);
    expect(textWithMark(editor, "bold")).toEqual([word]);
    expect(textWithMark(editor, "code")).toEqual(code);
    expect(undoDepth(editor.state)).toBe(depth);
    await act(async () => {
      editor.commands.setTextSelection({
        from: prefixText.length + 1,
        to: prefixText.length + word.length + 1,
      });
    });

    // Whether the selection spans shown markers or not, Mod+B removes the bold.
    await userEvent.keyboard(modB);
    await vi.waitFor(() => expect(serializeEditorDoc(editor.state.doc).value).toBe(value));
  },
);

it("distinguishes text edits from caret moves in change notifications", async () => {
  const onChange = vi.fn<ComposerPromptEditorProps["onChange"]>();
  await using screen = await mountEditor("", true, [], onChange);
  await act(async () => {
    screen.editor.commands.focus("end");
  });
  await vi.waitFor(() => expect(document.activeElement).toBe(screen.editor.view.dom));
  await userEvent.keyboard("/mod ab");
  expect(onChange.mock.lastCall?.[0]).toBe("/mod ab");
  expect(onChange.mock.lastCall?.[5]).toBe(true);

  await userEvent.keyboard("{ArrowLeft}");
  expect(onChange.mock.lastCall?.[0]).toBe("/mod ab");
  expect(onChange.mock.lastCall?.[5]).toBe(false);
});

it.each([
  { value: "`see #4 more`", suppressed: true },
  { value: "see #4 more", suppressed: false },
  { value: "`see` #4 more", suppressed: false },
])("suppresses triggers typed inside inline code in $value", async ({ value, suppressed }) => {
  const onChange = vi.fn<ComposerPromptEditorProps["onChange"]>();
  await using screen = await mountEditor(value, true, [], onChange);
  const { editor } = screen;
  await act(async () => {
    let caret = -1;
    editor.state.doc.descendants((node, pos) => {
      const index = node.isText ? (node.text ?? "").indexOf("#4") : -1;
      if (index >= 0) caret = pos + index + 2;
    });
    editor.commands.setTextSelection(caret);
    typeText(editor, caret, caret, "2");
  });
  expect(onChange.mock.lastCall?.[0]).toBe(value.replace("#4", "#42"));
  expect(onChange.mock.lastCall?.[3]).toBe(suppressed);
});

// The mocked server keybindings bind Command-Up and Command-Down to thread navigation.
it("leaves Command-arrow thread navigation bindings to the app on macOS", async () => {
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  await using screen = await mountEditor("first\nsecond");
  const { editor } = screen;
  await act(async () => {
    editor.commands.focus("end");
  });
  await vi.waitFor(() => expect(document.activeElement).toBe(editor.view.dom));
  const reachedApp: string[] = [];
  const onWindowKeyDown = (event: KeyboardEvent) => {
    if (!event.defaultPrevented && event.key.startsWith("Arrow")) reachedApp.push(event.key);
  };
  window.addEventListener("keydown", onWindowKeyDown);
  using _listener = {
    [Symbol.dispose]: () => window.removeEventListener("keydown", onWindowKeyDown),
  };

  await userEvent.keyboard("{Meta>}{ArrowUp}{ArrowDown}{/Meta}");

  expect(reachedApp).toEqual(["ArrowUp", "ArrowDown"]);
});

it.each([
  ["e", false, false],
  ["i", false, false],
  ["e", true, false],
  ["e", false, true],
])(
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

it.each([false, true])(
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
  { code: "echo @prod next", from: 11, to: 16, expected: "echo @prod( next)" },
  { code: "echo next @prod", from: 1, to: 11, expected: "(echo next )@prod" },
])(
  "wraps selected code next to a literal mention in $code",
  async ({ code, from, to, expected }) => {
    await using screen = await mountEditor(`\`\`\`\n${code}\n\`\`\``);

    const { editor } = screen;
    await act(async () => {
      editor.commands.setTextSelection({ from, to });
      typeText(editor, from, to, "(");
    });
    expect(serializeEditorDoc(editor.state.doc).value).toBe(`\`\`\`\n${expected}\n\`\`\``);
  },
);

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
  },
  { at: "after the closing markers", selection: 9, composed: "**bold**漢 after", bold: ["bold"] },
])("undoes composition $at in revealed Markdown through the earlier paste", async (row) => {
  await using screen = await mountEditor("");
  const { editor } = screen;
  const value = () => serializeEditorDoc(editor.state.doc).value;
  await act(async () => {
    editor.view.focus();
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", "**bold** after");
    editor.view.dom.dispatchEvent(new ClipboardEvent("paste", { clipboardData, cancelable: true }));
    editor.commands.insertContent("!");
    editor.commands.undo();
    editor.commands.setTextSelection(3);
  });
  expect(value()).toBe("**bold** after");
  expect(textWithMark(editor, "markdownSource")).toEqual(["**bold**"]);
  await act(async () => {
    editor.commands.setTextSelection(row.selection);
    // A composition canceled before it edits anything keeps the redo and adds no undo.
    editor.view.dom.dispatchEvent(new CompositionEvent("compositionstart"));
    editor.view.dom.dispatchEvent(new CompositionEvent("compositionend", { data: "" }));
  });
  expect([undoDepth(editor.state), redoDepth(editor.state)]).toEqual([1, 1]);
  await act(async () => {
    editor.view.dom.dispatchEvent(new CompositionEvent("compositionstart"));
    // ProseMirror numbers each composition; the canceled one was 1.
    editor.view.dispatch(editor.state.tr.insertText("漢").setMeta("composition", 2));
    editor.view.dom.dispatchEvent(new CompositionEvent("compositionend", { data: "漢" }));
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
  });
  expect(value()).toBe(row.composed);
  await act(async () => {
    editor.commands.undo();
  });
  expect(value()).toBe("**bold** after");
  await act(async () => {
    editor.commands.undo();
  });
  expect(value()).toBe("");
  await act(async () => {
    editor.commands.redo();
    editor.commands.redo();
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
  });
  expect(value()).toBe(row.composed);
  expect(textWithMark(editor, "bold")).toEqual(row.bold);
});

it.each(["Check why __init__ is called twice", "a _note_ here"])(
  "restores the typed underscores of the draft %j",
  async (value) => {
    await using screen = await mountEditor(value);
    expect(screen.editor.state.doc.textContent).toBe(value);
  },
);

it("italicizes a selection beside a restored double-underscore identifier", async () => {
  await using screen = await mountEditor("why __init__");
  const { editor } = screen;
  await act(async () => {
    editor.commands.setTextSelection({ from: 1, to: 4 });
    typeText(editor, 1, 4, "*");
  });
  await act(async () => {
    editor.commands.focus("end");
  });
  expect(serializeEditorDoc(editor.state.doc).value).toBe("*why* __init__");
  expect(textWithMark(editor, "italic")).toEqual(["why"]);
});

it("shows and parses back the markers of a restored styled identifier", async () => {
  const value = "*__init__* after";
  await using screen = await mountEditor(value);
  const { editor } = screen;
  await act(async () => {
    editor.commands.focus(3);
  });
  expect(textWithMark(editor, "markdownSource")).toEqual([value.slice(0, 10)]);
  await act(async () => {
    editor.commands.focus("end");
  });
  expect(serializeEditorDoc(editor.state.doc).value).toBe(value);
  expect(textWithMark(editor, "italic")).toEqual(["__init__"]);
});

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

it("chips a leading /skill when restoring or pasting at prompt start, and keeps slash commands plain", async () => {
  await using screen = await mountEditor("/babysit check PR", true, [babysit]);
  const { editor } = screen;
  expect(editor.state.doc.nodeAt(1)?.type.name).toBe("composer-skill");
  expect(serializeEditorDoc(editor.state.doc).value).toBe("/babysit check PR");
  expect(
    editor.view.dom.querySelector('button[aria-label="Skill babysit. Show details"]'),
  ).not.toBeNull();

  await using emptyScreen = await mountEditor("", true, [babysit]);
  await act(async () => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", "/babysit");
    emptyScreen.editor.view.dom.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData, cancelable: true }),
    );
  });
  expect(emptyScreen.editor.state.doc.nodeAt(1)?.type.name).toBe("composer-skill");
  expect(serializeEditorDoc(emptyScreen.editor.state.doc).value).toBe("/babysit ");

  await using midScreen = await mountEditor("hello ", true, [babysit]);
  await focusAt(midScreen.editor, "end");
  await act(async () => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", "/babysit");
    midScreen.editor.view.dom.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData, cancelable: true }),
    );
  });
  expect(serializeEditorDoc(midScreen.editor.state.doc).value).toBe("hello /babysit");
  expect(
    midScreen.editor.view.dom.querySelector('button[aria-label="Skill babysit. Show details"]'),
  ).toBeNull();

  await using commandScreen = await mountEditor("/compact now", true, [babysit]);
  expect(commandScreen.editor.state.doc.nodeAt(1)?.type.name).not.toBe("composer-skill");
  expect(serializeEditorDoc(commandScreen.editor.state.doc).value).toBe("/compact now");
});

// regression: #25180 Tiptap's paste rules styled the pasted text a second time
it.each([
  "Read https://example.com/_handle_/status/1 and open src/__test__.tsx",
  "see `**x**` now",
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
it.each([
  {
    value: "Fix this error: ",
    caret: "Fix this error: ".length,
    expected: "Fix this error: foo\nbar",
  },
  { value: "before after", caret: "before ".length, expected: "before foo\nbarafter" },
])("pastes two lines into $value at $caret", async ({ value, caret, expected }) => {
  await using screen = await mountEditor(value);
  const { editor } = screen;
  await act(async () => {
    editor.commands.setTextSelection(caret + 1);
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", "foo\nbar");
    editor.view.dom.dispatchEvent(new ClipboardEvent("paste", { clipboardData, cancelable: true }));
  });
  expect(serializeEditorDoc(editor.state.doc).value).toBe(expected);
  await act(async () => {
    const { from, to } = editor.state.selection;
    typeText(editor, from, to, "!");
  });
  expect(serializeEditorDoc(editor.state.doc).value).toBe(expected.replace("bar", "bar!"));
});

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

it("does not paste at the end of a disabled code block", async () => {
  const editorRef = createRef<ComposerPromptEditorHandle>();
  const value = "```text\nExisting answer\n```";
  await using screen = await render(
    <Composer value={value} richTextEnabled skills={[]} disabled editorRef={editorRef} />,
  );
  const editor = editorIn(screen.container);
  const clipboard = new DataTransfer();
  clipboard.setData("text/plain", " should not appear");
  await act(async () => {
    expect(editorRef.current?.pasteAtCodeBlockEnd(clipboard)).toBe(false);
  });
  expect(serializeEditorDoc(editor.state.doc).value).toBe(value);
});

it("keeps the destination of a link dropped from a web page", async () => {
  await using screen = await mountEditor("");
  const { editor } = screen;
  await act(async () => {
    const dataTransfer = new DataTransfer();
    dataTransfer.setData("text/plain", "Setup guide");
    dataTransfer.setData("text/html", '<a href="https://example.com/setup">Setup guide</a>');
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
  expect(serializeEditorDoc(editor.state.doc).value).toBe(
    "[Setup guide](https://example.com/setup)",
  );
});

it.each([
  {
    label: "inside inline code as plain text",
    value: "`sumBy` after",
    caret: "su".length,
    pasted: "`suGuidemBy` after",
  },
  {
    label: "as a link in italic text that also holds inline code",
    value: "*`a` bold* after",
    caret: "a bo".length,
    pasted: "*`a` bo[Guide](https://example.com/guide)ld* after",
  },
])("pastes a linked word $label", async ({ value, caret, pasted }) => {
  await using screen = await mountEditor(value);
  const { editor } = screen;
  await act(async () => {
    editor.commands.setTextSelection(caret + 1);
  });
  await act(async () => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", "Guide");
    clipboardData.setData("text/html", '<a href="https://example.com/guide">Guide</a>');
    editor.view.dom.dispatchEvent(new ClipboardEvent("paste", { clipboardData, cancelable: true }));
  });
  await act(async () => {
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
  });
  expect(serializeEditorDoc(editor.state.doc).value).toBe(pasted);
});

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

it("parses markdown dropped below the first line of an empty composer", async () => {
  await using screen = await mountEditor("");
  const { editor } = screen;
  const box = editor.view.dom.getBoundingClientRect();
  await act(async () => {
    const dataTransfer = new DataTransfer();
    dataTransfer.setData("text/plain", "a **bold** word");
    editor.view.dom.dispatchEvent(
      new DragEvent("drop", {
        dataTransfer,
        clientX: box.left + 4,
        clientY: box.bottom - 1,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  expect(serializeEditorDoc(editor.state.doc).value).toBe("a **bold** word");
  expect(editor.state.doc.textContent).toBe("a bold word");
});

it("drops plain text on a new line below the last line", async () => {
  await using screen = await mountEditor("before");
  const { editor } = screen;
  const box = editor.view.dom.getBoundingClientRect();
  await act(async () => {
    const dataTransfer = new DataTransfer();
    dataTransfer.setData("text/plain", "Docs https://example.com/document\n\nsecond");
    dataTransfer.setData("text/html", '<a href="https://example.com/document">Docs</a>');
    editor.view.dom.dispatchEvent(
      new DragEvent("drop", {
        dataTransfer,
        clientX: box.left + 4,
        clientY: box.bottom - 1,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  expect(serializeEditorDoc(editor.state.doc).value).toBe(
    "before\nDocs https://example.com/document\n\nsecond",
  );
  await act(async () => {
    editor.commands.undo();
  });
  expect(serializeEditorDoc(editor.state.doc).value).toBe("before");
});

it("drops text on a list marker inside the list", async () => {
  await using screen = await mountEditor("- one\n- two");
  const { editor } = screen;
  const item = editor.view.dom.querySelectorAll("li")[1]!.getBoundingClientRect();
  await act(async () => {
    const dataTransfer = new DataTransfer();
    dataTransfer.setData("text/plain", "added");
    editor.view.dom.dispatchEvent(
      new DragEvent("drop", {
        dataTransfer,
        clientX: item.left - 8,
        clientY: item.top + item.height / 2,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  expect(serializeEditorDoc(editor.state.doc).value).toMatch(/^- one\n.*added[\s\S]*- two$/);
});

it("drops text on a rule's edge without replacing the rule", async () => {
  await using screen = await mountEditor("before\n\n---\n\nafter");
  const { editor } = screen;
  let rulePos = -1;
  editor.state.doc.forEach((node, offset) => {
    if (node.type.name === "horizontalRule") rulePos = offset;
  });
  const rule = (editor.view.nodeDOM(rulePos) as HTMLElement).getBoundingClientRect();
  await act(async () => {
    const dataTransfer = new DataTransfer();
    dataTransfer.setData("text/plain", "dropped");
    editor.view.dom.dispatchEvent(
      new DragEvent("drop", {
        dataTransfer,
        clientX: rule.left + rule.width / 2,
        clientY: rule.top,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  const value = serializeEditorDoc(editor.state.doc).value;
  expect(value).toContain("---");
  expect(value).toContain("dropped");
});

it.each([
  ["**DEV**", "**DEV**!"],
  ["*DEV*", "*DEV*!"],
  ["~~DEV~~", "~~DEV~~!"],
  ["`DEV`", "`DEV`!"],
  ["***DEV***", "***DEV***!"],
])("types after the closing markers of pasted %s", async (pasted, typed) => {
  await using screen = await mountEditor("");
  const { editor } = screen;
  await act(async () => {
    editor.view.focus();
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", pasted);
    editor.view.dom.dispatchEvent(new ClipboardEvent("paste", { clipboardData, cancelable: true }));
  });
  await userEvent.keyboard("!");
  expect(serializeEditorDoc(editor.state.doc).value).toBe(typed);
});

it.each([
  { literalText: false, imports: 1 },
  { literalText: true, imports: 0 },
])(
  "imports a copied snapshot's context over its image file: %o",
  async ({ literalText, imports }) => {
    const record = {
      version: 1,
      kind: "image",
      contextId: ComposerContextId.make("image_snapshot"),
      label: "shot.png",
      attachmentId: "snapshot",
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 3,
    } satisfies ComposerContextRecord;
    const importContextFragment = vi.fn(() => new Map([[record.contextId, record.contextId]]));
    await using screen = await render(
      <Composer
        value=""
        richTextEnabled
        skills={[]}
        literalText={literalText}
        importContextFragment={importContextFragment}
      />,
    );
    const editor = editorIn(screen.container);
    await act(async () => {
      const clipboardData = new DataTransfer();
      clipboardData.items.add(
        new File([new Uint8Array([1, 2, 3])], "shot.png", { type: "image/png" }),
      );
      clipboardData.setData("text/plain", formatComposerContextReference(record));
      clipboardData.setData(
        COMPOSER_CONTEXT_CLIPBOARD_MIME,
        encodeComposerContextFragment({
          version: 1,
          source: { environmentId: EnvironmentId.make("snapshot-source") },
          records: [record],
        })!,
      );
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, cancelable: true }),
      );
    });
    expect(importContextFragment).toHaveBeenCalledTimes(imports);
  },
);

it.each(["x\r\n\r\ny", "x\r\ry"])(
  "pastes %j with the same blank line as x\\n\\ny",
  async (text) => {
    await using screen = await mountEditor("");
    const { editor } = screen;
    await act(async () => {
      editor.commands.focus("end");
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", text);
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, cancelable: true }),
      );
    });
    const paragraphs: string[] = [];
    editor.state.doc.forEach((node) => paragraphs.push(node.textContent));
    expect(paragraphs).toEqual(["x", "", "y"]);
    expect(serializeEditorDoc(editor.state.doc).value).toBe("x\n\ny");
  },
);

it("keeps the caret inside unknown dollar text across rich and plain remounts", async () => {
  const value = "echo $HOME now";
  await using screen = await mountEditor(value);
  let { editor } = screen;
  await act(async () => {
    editor.commands.setTextSelection("echo $HO".length + 1);
  });
  editor = await screen.update(value, false);
  await act(async () => {
    editor.commands.insertContent("X");
  });
  expect(serializeEditorDoc(editor.state.doc).value).toBe("echo $HOXME now");
  editor = await screen.update(value, true);
  await act(async () => {
    editor.commands.insertContent("Y");
  });
  expect(serializeEditorDoc(editor.state.doc).value).toBe("echo $HOXYME now");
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

it("reopens a long draft scrolled to its caret without taking focus", async () => {
  // App CSS is not loaded here; give the editor its own scroll box.
  const style = document.head.appendChild(document.createElement("style"));
  // The bottom padding stands in for space reserved under overlaid controls.
  style.textContent =
    ".composer-tiptap { max-height: 120px; overflow-y: auto; padding-bottom: 48px; }";
  using _style = { [Symbol.dispose]: () => style.remove() };
  const value = Array.from({ length: 40 }, (_, line) => `line ${line + 1}`).join("\n");
  await using screen = await mountEditor(value);
  const { editor } = screen;
  const scroller = editor.view.dom;
  await vi.waitFor(() => expect(scroller.scrollTop).toBeGreaterThan(0));
  expect(document.activeElement).not.toBe(scroller);
  const caret = editor.view.coordsAtPos(editor.state.selection.head);
  expect(caret.bottom).toBeLessThanOrEqual(scroller.getBoundingClientRect().bottom - 48 + 1);
});

it.each(["none", "caret", "selection"] as const)(
  "keeps the reading position when a draft rewraps (focus: %s)",
  async (focus) => {
    const focused = focus !== "none";
    const value = "A long wrapped paragraph should keep the sentence being read in view. ".repeat(
      100,
    );
    const style = document.head.appendChild(document.createElement("style"));
    style.textContent = ".composer-tiptap { width: 700px; max-height: 160px; overflow-y: auto; }";
    using _style = { [Symbol.dispose]: () => style.remove() };
    await using screen = await mountEditor(value);
    const { editor } = screen;
    const scroller = editor.view.dom;
    await vi.waitFor(() => expect(scroller.scrollTop).toBeGreaterThan(500));
    if (focused) await focusAt(editor, 2000);
    scroller.scrollTop = 300;
    scroller.dispatchEvent(new Event("scroll"));
    const box = scroller.getBoundingClientRect();
    const position = editor.view.posAtCoords({
      left: box.left + box.width / 2,
      top: box.top + 25,
    })!;
    const before = editor.view.coordsAtPos(position.pos).top - box.top;
    if (focused) await focusAt(editor, position.pos);
    if (focus === "selection") {
      editor.commands.setTextSelection({ from: position.pos, to: position.pos + 20 });
    }
    document.dispatchEvent(new Event("selectionchange"));
    const selection = editor.state.selection.toJSON();
    for (const width of [420, 700]) {
      // The panel toggle shortcut reaches the focused editor before the width changes.
      if (focused) {
        scroller.dispatchEvent(
          new KeyboardEvent("keydown", { key: "b", ctrlKey: true, altKey: true, bubbles: true }),
        );
      }
      scroller.style.width = `${width}px`;
      await vi.waitFor(() => {
        const after =
          editor.view.coordsAtPos(position.pos).top - scroller.getBoundingClientRect().top;
        expect(Math.abs(after - before)).toBeLessThan(25);
      });
      expect(editor.state.selection.toJSON()).toEqual(selection);
      expect(editor.view.hasFocus()).toBe(focused);
    }
  },
);

it("does not outline the line under a click made with the node-select modifier held", async () => {
  await using screen = await mountEditor("ship it");
  const { editor } = screen;
  const paragraph = editor.view.dom.querySelector("p")!;
  const mod = isMacPlatform(navigator.platform) ? "Meta" : "Control";
  await userEvent.keyboard(`{${mod}>}`);
  await userEvent.click(paragraph);
  await userEvent.keyboard(`{/${mod}}`);
  await vi.waitFor(() => expect(document.activeElement).toBe(editor.view.dom));
  expect(getComputedStyle(paragraph).outlineStyle).toBe("none");
});

describe("Markdown markers around styled text", () => {
  it.each([
    { keys: "{Backspace}", expected: "**** after" },
    { keys: "X", expected: "**X** after" },
  ])("keeps a styled chip selected for $keys when showing source", async ({ keys, expected }) => {
    await using screen = await mountEditor("$babysit after", true, [babysit]);
    const { editor } = screen;
    await focusAt(editor, "end");
    await act(async () => {
      editor.view.dispatch(editor.state.tr.addMark(1, 2, editor.schema.marks.bold!.create()));
    });
    expect(editor.state.doc.nodeAt(1)?.type.name).toBe("composer-skill");
    await act(async () => {
      editor.commands.setNodeSelection(1);
    });
    expect(editor.state.selection).toBeInstanceOf(NodeSelection);
    expect((editor.state.selection as NodeSelection).node.type.name).toBe("composer-skill");
    await userEvent.keyboard(keys);
    await userEvent.keyboard("{End}");
    await vi.waitFor(() => expect(serializeEditorDoc(editor.state.doc).value).toBe(expected));
  });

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

  it("undoes a marker edit in one step without an extra step for showing markers", async () => {
    await using screen = await mountEditor("**bold** after");
    const { editor } = screen;
    await focusAt(editor, "end");
    await userEvent.keyboard("!");
    await act(async () => {
      editor.commands.setTextSelection(1);
    });
    await userEvent.keyboard("{Delete}{Delete}{End}");
    const value = () => serializeEditorDoc(editor.state.doc).value;
    await vi.waitFor(() => expect(value()).toBe("bold** after!"));
    await act(async () => {
      editor.commands.undo();
    });
    expect(value()).toBe("**bold** after!");
    expect(textWithMark(editor, "markdownSource")).toEqual(["**bold**"]);
    const end = () => editor.state.doc.content.size - 1;
    // Undo restored the markers as text; leaving hides them without touching the text undo needs.
    await act(async () => {
      editor.commands.setTextSelection(end());
    });
    expect(value()).toBe("**bold** after!");
    const hidden = editor.view.dom.querySelectorAll(".composer-rich-marker-hidden");
    expect(Array.from(hidden, (marker) => marker.textContent)).toEqual(["**", "**"]);
    await act(async () => {
      editor.commands.undo();
    });
    expect(value()).toBe("**bold** after");
    // Moving the caret into styled text keeps redo, and adds no undo step after it.
    await act(async () => {
      editor.commands.setTextSelection(3);
    });
    expect(editor.state.doc.textContent).toBe("**bold** after");
    expect(textWithMark(editor, "markdownSource")).toEqual(["**bold**"]);
    await act(async () => {
      editor.commands.redo();
    });
    expect(value()).toBe("**bold** after!");
    await act(async () => {
      editor.commands.setTextSelection(1);
    });
    await act(async () => {
      editor.commands.redo();
    });
    expect(value()).toBe("bold** after!");
    expect(textWithMark(editor, "bold")).toEqual([]);
    await act(async () => {
      editor.commands.undo();
      editor.commands.undo();
    });
    await act(async () => {
      editor.commands.redo();
    });
    await act(async () => {
      editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    });
    await act(async () => {
      editor.commands.undo();
    });
    // Undo puts the caret back inside the styled text.
    expect(editor.state.doc.textContent).toBe("**bold** after");
    await act(async () => {
      editor.commands.setTextSelection(end());
    });
    expect(editor.state.doc.textContent).toBe("bold after");
    expect(textWithMark(editor, "bold")).toEqual(["bold"]);
    // After a completed redo, markers still follow the caret, and Delete edits the opening one.
    await userEvent.keyboard("?");
    await act(async () => {
      editor.commands.undo();
    });
    await act(async () => {
      editor.commands.redo();
    });
    expect(editor.state.doc.textContent).toBe("bold after?");
    await act(async () => {
      editor.commands.setTextSelection(1);
    });
    expect(editor.state.doc.textContent).toBe("**bold** after?");
    expect(textWithMark(editor, "markdownSource")).toEqual(["**bold**"]);
    await act(async () => {
      editor.commands.setTextSelection(end());
    });
    expect(editor.state.doc.textContent).toBe("bold after?");
    expect(textWithMark(editor, "bold")).toEqual(["bold"]);
    await act(async () => {
      editor.commands.setTextSelection(1);
    });
    await userEvent.keyboard("{Delete}");
    expect(value()).toBe("*bold** after?");
    await act(async () => {
      editor.commands.undo();
    });
    expect(value()).toBe("**bold** after?");
    expect(textWithMark(editor, "markdownSource")).toEqual(["**bold**"]);
    await act(async () => {
      editor.commands.setTextSelection(end());
    });
    expect(editor.state.doc.textContent).toBe("bold after?");
    expect(textWithMark(editor, "bold")).toEqual(["bold"]);
  });

  it("keeps text a mouse drag selects still, and shows markers for a click on release", async () => {
    await using screen = await mountEditor("start **bold words** end");
    const { editor } = screen;
    const moveTo = (pos: number) => {
      const bounds = editor.view.dom.getBoundingClientRect();
      const { left, top, bottom } = editor.view.coordsAtPos(pos);
      return userEvent.hover(editor.view.dom, {
        position: { x: left - bounds.left, y: (top + bottom) / 2 - bounds.top },
      });
    };
    const end = editor.state.doc.content.size - 1;
    const hidden = editor.state.doc.textContent;
    await focusAt(editor, "end");
    await moveTo(end);
    await commands.pointerDown();
    try {
      for (const pos of [end - 2, "start bold wo".length + 1, "start bo".length + 1]) {
        await moveTo(pos);
        await vi.waitFor(() => expect(editor.state.selection.head).toBe(pos));
        expect(editor.state.doc.textContent).toBe(hidden);
      }
    } finally {
      await commands.pointerUp();
    }
    await vi.waitFor(() => expect(editor.state.selection.head).toBe("start bo".length + 1));
    const { from, to } = editor.state.selection;
    expect(editor.state.doc.textBetween(from, to)).toBe("ld words end");
    expect(editor.state.doc.textContent).toBe(hidden);

    await commands.pointerDown();
    await commands.pointerUp();
    await vi.waitFor(() => expect(editor.state.doc.textContent).toBe("start **bold words** end"));
    expect(editor.state.selection.empty).toBe(true);
  });

  it("keeps bold around a skill pasted inside it", async () => {
    await using screen = await mountEditor("**helloworld** after", true, [babysit]);
    const { editor } = screen;
    await focusAt(editor, "hello".length + 1);
    await act(async () => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", "$babysit");
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, cancelable: true }),
      );
    });
    await userEvent.keyboard("{End}");
    await vi.waitFor(() =>
      expect(serializeEditorDoc(editor.state.doc).value).toBe("**hello** $babysit **world** after"),
    );
    expect(textWithMark(editor, "bold")).toEqual(["hello", "world"]);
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

  it.each(["Backspace", "Delete"])(
    "removes a focused chip with %s while dictation makes the composer read-only",
    async (key) => {
      await using composer = await mountComposer("", true);
      composer
        .getByRole("button", { name: /notes\.txt/ })
        .element()
        .focus();
      await userEvent.keyboard(`{${key}}`);
      expect(composer.draft()).toEqual({ value: "Draft A ", files: [] });
    },
  );

  function QuestionComposer({
    answering,
    skills = [],
    initialDraft = "",
  }: {
    answering: boolean;
    skills?: ReadonlyArray<ServerProviderSkill>;
    initialDraft?: string;
  }) {
    const [draft, setDraft] = useState(initialDraft);
    const [answer, setAnswer] = useState("");
    return createElement(ComposerPromptEditor, {
      draftKey: "a",
      answeringQuestion: answering,
      editorRef: createRef<ComposerPromptEditorHandle>(),
      richTextEnabled: true,
      value: answering ? answer : draft,
      cursor: answering ? answer.length : draft.length,
      contextRecords: new Map(),
      skills,
      disabled: false,
      placeholder: "",
      onChange: (value) => (answering ? setAnswer(value) : setDraft(value)),
      onPaste: () => {},
    });
  }

  it("keeps the draft's undo history while a question answer takes over the composer", async () => {
    const undo = isMacPlatform(navigator.platform) ? "{Meta>}z{/Meta}" : "{Control>}z{/Control}";
    await using screen = await render(createElement(QuestionComposer, { answering: false }));
    const editor = () => editorIn(screen.container);
    const value = () => serializeEditorDoc(editor().state.doc).value;
    const focusEnd = async () => {
      // ProseMirror rewrites the DOM caret 20ms after focus; run that before typing.
      using _timers = fakeTimers();
      await act(async () => {
        editor().commands.focus("end");
      });
      await vi.waitFor(() => expect(document.activeElement).toBe(editor().view.dom));
      vi.runOnlyPendingTimers();
    };
    await focusEnd();
    await userEvent.keyboard("Keep this");
    await act(async () => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", " draft");
      editor().view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, cancelable: true }),
      );
    });
    expect(value()).toBe("Keep this draft");

    await screen.rerender(createElement(QuestionComposer, { answering: true }));
    expect(value()).toBe("");
    // Undo in the answer does not reach back into the draft.
    await focusEnd();
    await userEvent.keyboard(undo);
    expect(value()).toBe("");
    await userEvent.keyboard("x{Backspace}");
    expect(value()).toBe("");

    await screen.rerender(createElement(QuestionComposer, { answering: false }));
    expect(value()).toBe("Keep this draft");
    await focusEnd();
    // The answer's last deletion does not join this one with the paste before it.
    await userEvent.keyboard("{Backspace}");
    await userEvent.keyboard(undo);
    expect(value()).toBe("Keep this draft");
    await userEvent.keyboard(undo);
    expect(value()).toBe("Keep this");
  });

  it("restores the draft with skill chips for the current skills", async () => {
    const draft = "$babysit go";
    await using screen = await render(
      createElement(QuestionComposer, { answering: false, skills: [babysit], initialDraft: draft }),
    );
    const editor = () => editorIn(screen.container);
    expect(editor().state.doc.textContent).toBe(" go");

    await screen.rerender(createElement(QuestionComposer, { answering: true, skills: [babysit] }));
    await screen.rerender(createElement(QuestionComposer, { answering: true }));
    await screen.rerender(createElement(QuestionComposer, { answering: false }));
    expect(editor().state.doc.textContent).toBe(draft);
    expect(serializeEditorDoc(editor().state.doc).value).toBe(draft);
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

  it("walks back through inline code and its backticks with ArrowRight", async () => {
    const value = "اكتب `sumBy` الان";
    await using screen = await mountEditor(value);
    const { editor } = screen;
    await focusEnd(editor);
    const offset = () => {
      const map = serializeEditorDoc(editor.state.doc);
      return flatToMarkdown(map, pmToFlat(map, editor.state.selection.head));
    };
    const visited = [offset()];
    let sawSource = false;
    while (visited.at(-1)! > "اكتب".length) {
      const before = visited.at(-1)!;
      await userEvent.keyboard("{ArrowRight}");
      await vi.waitFor(() => expect(offset()).toBe(before - 1));
      sawSource ||= editor.state.doc.textContent === value;
      visited.push(offset());
    }
    expect(sawSource).toBe(true);
    expect(textWithMark(editor, "code")).toEqual(["sumBy"]);
  });

  it("shows the backticks on either side of inline code it is editing", async () => {
    await using screen = await mountEditor("اكتب `sumBy` الان");
    const { editor } = screen;
    await act(async () => {
      editor.commands.setTextSelection("اكتب su".length + 1);
    });
    const code = editor.view.dom.querySelector("code")!;
    const text = [...code.childNodes].find((node) => node instanceof Text)!;
    expect(text.data).toBe("`sumBy`");
    const rect = (from: number, to: number) => {
      const range = document.createRange();
      range.setStart(text, from);
      range.setEnd(text, to);
      return range.getBoundingClientRect();
    };
    const [open, word, close] = [rect(0, 1), rect(1, 6), rect(6, 7)];
    expect(open.right).toBeLessThanOrEqual(word.left + 1);
    expect(close.left).toBeGreaterThanOrEqual(word.right - 1);
  });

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

it.each([true, false])(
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

it("places the Tab hint inline right after the end of a wrapped multiline prediction", async () => {
  const onAccept = vi.fn();
  const onTabClick = vi.fn();
  const text =
    "大方向认可，先做减法。第一步交付卡点接进 Bot Router 收件箱可以先排；导航入口那个取舍等 Phase 3 落地再定，先别动页面。";
  await using screen = await render(
    <div style={{ width: 520 }}>
      <ComposerPromptEditor
        editorRef={createRef<ComposerPromptEditorHandle>()}
        value=""
        cursor={0}
        contextRecords={new Map()}
        skills={[]}
        disabled={false}
        placeholder="Write a message"
        prediction={{
          text,
          label: "Use prediction",
          collapsed: false,
          onAccept,
        }}
        placeholderSuffix={
          <button
            type="button"
            tabIndex={-1}
            className="pointer-events-auto relative ms-2 inline-flex cursor-pointer rounded align-[1px]"
            onClick={onTabClick}
          >
            ⇥ Tab
          </button>
        }
        onChange={() => {}}
        onPaste={() => {}}
      />
    </div>,
  );
  const suggestion = screen.getByRole("button", { name: /Use prediction/ }).element();
  const tabButton = screen.getByRole("button", { name: "⇥ Tab" }).element();
  const lineRects = Array.from(suggestion.getClientRects()).filter((rect) => rect.width > 0);
  expect(lineRects.length).toBeGreaterThanOrEqual(2);

  const lastLineRect = lineRects.at(-1)!;
  const tabRect = tabButton.getBoundingClientRect();
  // The Tab pill sits inline on the same line right after the end of the last line of text,
  // not pinned to the far right edge or dropped onto a new line.
  expect(
    Math.abs(tabRect.top + tabRect.height / 2 - (lastLineRect.top + lastLineRect.height / 2)),
  ).toBeLessThan(6);
  expect(tabRect.left).toBeGreaterThanOrEqual(lastLineRect.right);
  expect(tabRect.left - lastLineRect.right).toBeLessThan(20);

  await userEvent.click(tabButton);
  expect(onTabClick).toHaveBeenCalledOnce();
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
