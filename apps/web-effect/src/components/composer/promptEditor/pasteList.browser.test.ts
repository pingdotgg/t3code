import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";

import * as Redacted from "effect/Redacted";

import { createPromptEditor, type PromptEditorEvent, type PromptEditorState } from "./core.ts";

const stateFor = (value: string): PromptEditorState => ({
  draftKey: "paste-list",
  value,
  cursor: value.length,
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

const pasteAt = (value: string, cursor: number, pasted: string) => {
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
    return controller.current().value;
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
