import { EnvironmentId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";

import type { RichTextFormattingChord } from "../../../lib/keybindings.ts";
import { createPromptEditor, type PromptEditorState } from "./core.ts";

const stateFor = (
  appFormattingChords: ReadonlyArray<RichTextFormattingChord>,
): PromptEditorState => ({
  draftKey: "formatting-chords",
  value: "word",
  cursor: null,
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
  appFormattingChords,
  secretPaste: { store: false, requestScope: null },
});

/** Selects the whole draft, presses the chord, and reports the draft and whether it was claimed. */
const pressOnSelection = (
  chord: { key: string; shift?: boolean },
  appFormattingChords: ReadonlyArray<RichTextFormattingChord>,
) => {
  const host = document.createElement("div");
  document.body.append(host);
  const controller = createPromptEditor(host, stateFor(appFormattingChords), () => undefined);
  try {
    controller.focusAt(0);
    const editable = host.querySelector<HTMLElement>("[contenteditable]")!;
    const range = document.createRange();
    range.selectNodeContents(editable);
    document.getSelection()?.removeAllRanges();
    document.getSelection()?.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
    const event = new KeyboardEvent("keydown", {
      key: chord.shift ? chord.key.toUpperCase() : chord.key,
      code: `Key${chord.key.toUpperCase()}`,
      ctrlKey: true,
      metaKey: false,
      shiftKey: chord.shift === true,
      bubbles: true,
      cancelable: true,
    });
    editable.dispatchEvent(event);
    return { value: controller.current().value, claimed: event.defaultPrevented };
  } finally {
    controller.destroy();
    host.remove();
  }
};

it.each([
  [{ key: "e" }, "e"],
  [{ key: "i" }, "i"],
  [{ key: "b" }, "b"],
  [{ key: "s", shift: true }, "shift+s"],
] as const)("leaves %j to an app command bound to it instead of formatting", (chord, name) => {
  assert.deepStrictEqual(pressOnSelection(chord, [name]), { value: "word", claimed: false });
});

it("still formats a mark chord no app command is bound to", () => {
  const result = pressOnSelection({ key: "e" }, ["b"]);
  assert.strictEqual(result.claimed, true);
  assert.strictEqual(result.value, "`word`");
});
