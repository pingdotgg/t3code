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
