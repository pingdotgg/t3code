import { EnvironmentId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";

import { createPromptEditor, type PromptEditorState } from "./core.ts";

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
  ["- a\n- b\n- c", "- a\n- b\n- c"],
  // A final newline is one more line, as after plain lines.
  ["- a\n- b\n", "- a\n- b\n- "],
  ["- a\n- b\n\n", "- a\n- b\n- \n- "],
  ["First line.\nSecond line.\nThird line.", "- First line.\n- Second line.\n- Third line."],
])("pastes %j into an empty list item as separate items", (pasted, items) => {
  const value = "- test\n- test\n- \n- test";
  assert.strictEqual(
    pasteAt(value, "- test\n- test\n- ".length, pasted),
    `- test\n- test\n${items}\n- test`,
  );
});

it("pastes one line at the start of a list item as text", () => {
  assert.strictEqual(
    pasteAt("1. Intro\n2. May", "1. Intro\n2. ".length, "2026. "),
    "1. Intro\n2. 2026. May",
  );
});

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
