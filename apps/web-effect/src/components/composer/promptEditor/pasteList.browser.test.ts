import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { Editor } from "@tiptap/core";
import { Slice } from "@tiptap/pm/model";
import { assert, it } from "@effect/vitest";
import { cdp, userEvent } from "vite-plus/test/browser";

import * as Redacted from "effect/Redacted";
import {
  buildDocJson,
  serializeEditorDoc,
} from "@t3tools/client-runtime/composer-editor/rich-text-doc";

import { createPromptEditor, type PromptEditorEvent, type PromptEditorState } from "./core.ts";

const stateFor = (value: string): PromptEditorState => ({
  draftKey: "paste-list",
  value,
  cursor: value.length,
  editSeq: 0,
  disabled: false,
  richText: true,
  skills: [],
  models: [],
  records: [],
  openCitationStart: null,
  locale: undefined,
  attributes: { "aria-label": "Message" },
  pasteAttachLimit: null,
  copyContext: { environmentId: EnvironmentId.make("env"), threadId: null, records: [] },
  appFormattingChords: [],
  secretPaste: { store: false, requestScope: null },
  codeLanguage: null,
});

const pasteAt = (value: string, cursor: number, pasted: string) =>
  pasteWithCaret(value, cursor, pasted).value;

const pasteWithCaret = (value: string, cursor: number, pasted: string) => {
  const host = document.createElement("div");
  document.body.append(host);
  const controller = createPromptEditor(host, stateFor(value), () => undefined);
  try {
    controller.focusAt(cursor);
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", pasted);
    host
      .querySelector("[contenteditable]")
      ?.dispatchEvent(new ClipboardEvent("paste", { clipboardData, cancelable: true }));
    return controller.current();
  } finally {
    controller.destroy();
    host.remove();
  }
};

// Pasting lines into an empty item used to keep only the first pasted line in the list.

it.each([
  ["1. a\n2. b\n   - c", "8. x\n9. a\n10. b\n    - c\n11. y\n    - z"],
  ["1. a\n2. b\n   - c\n3. d", "8. x\n9. a\n10. b\n    - c\n11. d\n12. y\n    - z"],
])(
  "pastes %j into item 9 with nested items kept under item 10, as apps/web (#56057)",
  (pasted, expected) => {
    const value = "8. x\n9. \n10. y\n    - z";
    assert.strictEqual(pasteAt(value, "8. x\n9. ".length, pasted), expected);
  },
);

// `|` marks the caret. The pasted list must also rebuild from its own Markdown unchanged.
it.each([
  [
    "- test\n- test\n- |\n- test",
    "  + a\n    * nested\n  * b\n",
    "- test\n- test\n- a\n  * nested\n- b\n- \n- test",
  ],
  ["- test\n- |\n- test", "* a\n* [x] b", "- test\n- a\n* [x] b\n- test"],
  ["- test\n- |] b\n- test", "* a\n  - [x", "- test\n- a\n  * [x] b\n- test"],
  ["9. x\n10. |\n11. y", "  1. parent\n     - child", "9. x\n10. parent\n    - child\n11. y"],
  [
    "- parent\n  - |\n  - after",
    "    * a\n      + a1\n  + b",
    "- parent\n  - a\n    + a1\n  - b\n  - after",
  ],
])(
  "pastes into %j the indented or mixed-marker list %j keeping its structure, as apps/web (#66491)",
  (marked, pasted, expected) => {
    const host = document.createElement("div");
    document.body.append(host);
    const value = marked.replace("|", "");
    const controller = createPromptEditor(host, stateFor(value), () => undefined);
    try {
      controller.focusAt(marked.indexOf("|"));
      const dom = host.querySelector<HTMLElement & { editor?: Editor }>("[contenteditable]");
      const editor = dom?.editor;
      if (!dom || !editor) throw new Error("prompt editor without its Tiptap editor");
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", pasted);
      dom.dispatchEvent(new ClipboardEvent("paste", { clipboardData, cancelable: true }));
      const serialized = serializeEditorDoc(editor.state.doc).value;
      assert.strictEqual(serialized, expected);
      const rebuilt = editor.schema.nodeFromJSON(buildDocJson(serialized, () => null));
      assert.strictEqual(editor.state.doc.toString(), rebuilt.toString());
    } finally {
      controller.destroy();
      host.remove();
    }
  },
);

it("pastes a task above a checked item without moving its checkmark, as apps/web (#69001)", () => {
  const value = "- [x] built";
  assert.strictEqual(
    pasteAt(value, value.indexOf("built"), "- [ ] test\n"),
    "- [ ] test\n- [x] built",
  );
});

// `|` marks the caret before and after the paste.
it.each([
  ["1. a| b\n2. c", "```ts\nx\n```", "1. a\n```ts\nx\n```\n| b\n\n2. c"],
  ["1. a\n2. |b\n3. c", "```ts\nx\n```", "1. a\n```ts\nx\n```\n2. |b\n3. c"],
  ["1.|", "```ts\nx\n```", "1.\n```ts\nx\n```\n|"],
  ["> a|\n> b", "```ts\nx\n```", "> a\n```ts\nx\n```\n|\n> b"],
  ["- a\n- |b", "```ts\nx\n```\n```ts\ny", "- a\n- ```ts\n\nx\n```\n```ts\ny|b"],
])("pastes into %j the code %j whole, as apps/web (#66876)", (marked, pasted, expected) => {
  const { value, cursor } = pasteWithCaret(marked.replace("|", ""), marked.indexOf("|"), pasted);
  assert.strictEqual(`${value.slice(0, cursor)}|${value.slice(cursor)}`, expected);
});

it("leaves an unused Escape in the prompt to app commands such as stopping a turn, as apps/web (#56736)", () => {
  const host = document.createElement("div");
  document.body.append(host);
  const controller = createPromptEditor(host, stateFor(""), () => undefined);
  try {
    controller.focusAt(0);
    const escape = new KeyboardEvent("keydown", {
      key: "Escape",
      keyCode: 27,
      bubbles: true,
      cancelable: true,
    });
    host.querySelector("[contenteditable]")?.dispatchEvent(escape);
    assert.isFalse(escape.defaultPrevented);
  } finally {
    controller.destroy();
    host.remove();
  }
});

it("leaves an Escape to the input method while the editor is composing, as apps/web (#61046)", () => {
  const host = document.createElement("div");
  document.body.append(host);
  const reached: Array<boolean> = [];
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") reached.push(event.defaultPrevented);
  };
  window.addEventListener("keydown", onKeyDown);
  const controller = createPromptEditor(host, stateFor(""), () => undefined);
  try {
    controller.focusAt(0);
    const editable = host.querySelector("[contenteditable]");
    editable?.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    // Some browsers report isComposing false on an Escape the input method still owns.
    editable?.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        code: "Escape",
        keyCode: 27,
        isComposing: false,
        bubbles: true,
        cancelable: true,
      }),
    );
    assert.isTrue(reached.every((claimed) => claimed));
  } finally {
    window.removeEventListener("keydown", onKeyDown);
    controller.destroy();
    host.remove();
  }
});

const OPENROUTER_KEY = `sk-or-v1-${"0123456789abcdef".repeat(4)}`;

const pasteKeys = (pasted: string, secretPaste: PromptEditorState["secretPaste"]) => {
  const host = document.createElement("div");
  document.body.append(host);
  const events: Array<PromptEditorEvent> = [];
  const controller = createPromptEditor(
    host,
    { ...stateFor(""), secretPaste },
    (event) => void events.push(event),
  );
  try {
    controller.focusAt(0);
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", pasted);
    host
      .querySelector("[contenteditable]")
      ?.dispatchEvent(new ClipboardEvent("paste", { clipboardData, cancelable: true }));
    const keys = events.flatMap((event) => (event._tag === "PastedSecrets" ? event.keys : []));
    return { value: controller.current().value, keys };
  } finally {
    controller.destroy();
    host.remove();
  }
};

it("takes a pasted API key out of the text and keeps the other lines, as apps/web", () => {
  const { value, keys } = pasteKeys(`Use this key\n${OPENROUTER_KEY}`, {
    store: true,
    requestScope: null,
  });
  assert.strictEqual(value, "Use this key\n");
  assert.deepStrictEqual(
    keys.map((key) => [key.name, Redacted.value(key.value)]),
    [["OPENROUTER_API_KEY", OPENROUTER_KEY]],
  );
});

it("pastes a key as text where the server keeps no pasted keys, as apps/web", () => {
  const { value, keys } = pasteKeys(OPENROUTER_KEY, { store: false, requestScope: null });
  assert.strictEqual(value, OPENROUTER_KEY);
  assert.deepStrictEqual(keys, []);
});

it("folds a large log that links a thread into an attachment, as apps/web (#37889)", () => {
  const host = document.createElement("div");
  document.body.append(host);
  const events: Array<PromptEditorEvent> = [];
  const controller = createPromptEditor(
    host,
    { ...stateFor(""), pasteAttachLimit: 10_000_000 },
    (event) => events.push(event),
  );
  try {
    controller.focusAt(0);
    const clipboardData = new DataTransfer();
    clipboardData.setData(
      "text/plain",
      `see https://app.t3.codes/threads/env/thread-1\n${"retrying build job\n".repeat(2_000)}`,
    );
    host
      .querySelector("[contenteditable]")
      ?.dispatchEvent(new ClipboardEvent("paste", { clipboardData, cancelable: true }));
    assert.deepStrictEqual(
      events.map((event) => event._tag),
      ["PastedLongText"],
    );
  } finally {
    controller.destroy();
    host.remove();
  }
});

// A drag leaves the code styled; a caret in it shows its backticks, one position each.
it.each([
  { place: "at the caret", from: 9, to: 9, expected: "run `fooone $babysit bar` out" },
  { place: "over a keyboard selection", from: 6, to: 9, expected: "run `one $babysit bar` out" },
  { place: "over a mouse selection", from: 5, to: 8, expected: "run `one $babysit bar` out" },
])("keeps a paste $place in inline code, as apps/web (#66120)", ({ place, from, to, expected }) => {
  const value = "run `foo bar` out";
  const host = document.createElement("div");
  document.body.append(host);
  const controller = createPromptEditor(
    host,
    {
      ...stateFor(value),
      draftKey: `inline-code-${place}`,
      skills: [{ name: "babysit", label: "Babysit", description: null }],
    },
    () => undefined,
  );
  try {
    const dom = host.querySelector<HTMLElement & { editor?: Editor }>("[contenteditable]");
    const editor = dom?.editor;
    if (!dom || !editor) throw new Error("prompt editor without its Tiptap editor");
    // A caret that moved outside the code leaves it styled.
    editor.commands.setTextSelection(2);
    if (place.includes("mouse")) dom.dispatchEvent(new MouseEvent("mousedown"));
    else editor.commands.setTextSelection(7);
    editor.commands.setTextSelection({ from, to });
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", "one\n$babysit");
    clipboardData.setData("text/html", 'one<br><a href="https://example.com/">$babysit</a>');
    dom.dispatchEvent(new ClipboardEvent("paste", { clipboardData, cancelable: true }));
    window.dispatchEvent(new MouseEvent("mouseup"));
    assert.strictEqual(controller.current().value, expected);
    editor.commands.undo();
    assert.strictEqual(controller.current().value, value);
  } finally {
    controller.destroy();
    host.remove();
  }
});

it("Select All and an opening bracket wraps the message instead of replacing it, as apps/web (#65328)", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const controller = createPromptEditor(
    host,
    { ...stateFor("word"), draftKey: "select-all-wrap" },
    () => undefined,
  );
  try {
    controller.focusAt(null);
    const selectAll = navigator.platform.includes("Mac")
      ? "{Meta>}a{/Meta}"
      : "{Control>}a{/Control}";
    await userEvent.keyboard(`${selectAll}(`);
    assert.strictEqual(controller.current().value, "(word)");
  } finally {
    controller.destroy();
    host.remove();
  }
});

it("an image pasted mid-composition waits for the input method to finish the word, as apps/web (#64909)", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const events: Array<PromptEditorEvent> = [];
  const controller = createPromptEditor(
    host,
    { ...stateFor("see "), draftKey: "ime-image-paste" },
    (event) => void events.push(event),
  );
  try {
    controller.focusAt(null);
    const dom = host.querySelector<HTMLElement & { editor?: Editor }>("[contenteditable]");
    const view = dom?.editor?.view;
    if (!dom || !view) throw new Error("prompt editor without its Tiptap editor");
    dom.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File(["png"], "shot.png", { type: "image/png" }));
    // Only on Android does ProseMirror hand a paste during a composition to the editor.
    const paste = new ClipboardEvent("paste", { clipboardData, cancelable: true });
    view.someProp("handlePaste", (handle) => handle(view, paste, Slice.empty));
    const pasted = () => events.filter((event) => event._tag === "PastedFiles").length;
    assert.strictEqual(pasted(), 0);
    dom.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    assert.strictEqual(pasted(), 1);
  } finally {
    controller.destroy();
    host.remove();
  }
});

it("extends a selection to the start of a checkbox on the first line, as apps/web (#68942)", () => {
  const host = document.createElement("div");
  document.body.append(host);
  const controller = createPromptEditor(
    host,
    { ...stateFor("- [ ] first task"), draftKey: "select-to-checkbox" },
    () => undefined,
  );
  try {
    controller.focusAt(null);
    window.getSelection()!.modify("extend", "backward", "documentboundary");
    assert.strictEqual(window.getSelection()?.toString(), "first task");
  } finally {
    controller.destroy();
    host.remove();
  }
});

it("leaves the list with Shift+Enter from an empty bullet under a checkbox, as apps/web (#68941)", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const controller = createPromptEditor(
    host,
    { ...stateFor("- [ ] task\n  - child\n  - "), draftKey: "shift-enter-empty-bullet" },
    () => undefined,
  );
  try {
    controller.focusAt(null);
    await userEvent.keyboard("{Shift>}{Enter}{/Shift}after");
    assert.strictEqual(controller.current().value, "- [ ] task\n  - child\n\nafter");
  } finally {
    controller.destroy();
    host.remove();
  }
});

it.each([
  ["", false, false, "First.\n\nSecond.X"],
  ["", false, true, "First.\n\nSecond.X"],
  // A selected draft that starts with a rule is replaced.
  ["---\n\nOld", true, true, "First.\n\nSecond.X"],
  // A blank line ends a list.
  ["- one", false, true, "- oneFirst.\n\nSecond.X"],
])(
  "keeps the caret after multiline text a dictation tool inserts into %j (select all: %s, rich text: %s), as apps/web (#69476)",
  async (value, selectAll, richText, expected) => {
    const host = document.createElement("div");
    document.body.append(host);
    const controller = createPromptEditor(
      host,
      { ...stateFor(value), richText, draftKey: "dictated-lines" },
      () => undefined,
    );
    try {
      controller.focusAt(null);
      if (selectAll) {
        await userEvent.keyboard(
          navigator.platform.includes("Mac") ? "{Meta>}a{/Meta}" : "{Control>}a{/Control}",
        );
      }
      await cdp().send("Input.insertText", { text: "First.\n\nSecond." });
      await userEvent.keyboard("X");
      assert.strictEqual(controller.current().value, expected);
    } finally {
      controller.destroy();
      host.remove();
    }
  },
);

it("a long paste mid-composition folds once the input method finishes the word, as apps/web (#69125)", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const events: Array<PromptEditorEvent> = [];
  const controller = createPromptEditor(
    host,
    { ...stateFor("see "), draftKey: "ime-long-paste", pasteAttachLimit: 10_000_000 },
    (event) => void events.push(event),
  );
  try {
    controller.focusAt(null);
    const dom = host.querySelector<HTMLElement & { editor?: Editor }>("[contenteditable]");
    const view = dom?.editor?.view;
    if (!dom || !view) throw new Error("prompt editor without its Tiptap editor");
    dom.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", "retrying build job\n".repeat(2_000));
    // Only on Android does ProseMirror hand a paste during a composition to the editor.
    const paste = new ClipboardEvent("paste", { clipboardData, cancelable: true });
    view.someProp("handlePaste", (handle) => handle(view, paste, Slice.empty));
    const folded = () => events.filter((event) => event._tag === "PastedLongText");
    assert.strictEqual(folded().length, 0);
    dom.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    assert.deepStrictEqual(
      folded().map((event) => event.selection),
      [{ start: 4, end: 4 }],
    );
  } finally {
    controller.destroy();
    host.remove();
  }
});
