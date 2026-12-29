import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";

import { createPromptEditor, type PromptEditorEvent, type PromptEditorState } from "./core.ts";

const stateFor = (value: string): PromptEditorState => ({
  draftKey: "code-language",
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

it("a code block's header names its language and the picked language rewrites only the fence's language", () => {
  const host = document.createElement("div");
  document.body.append(host);
  const events: Array<PromptEditorEvent> = [];
  const value = "```ts title=a.ts\nconst a = 1;\n```";
  const controller = createPromptEditor(host, stateFor(value), (event) => events.push(event));
  try {
    const button = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Code language: TypeScript"]',
    );
    assert.isNotNull(button);
    button.click();
    const pressed = events.find((event) => event._tag === "PressedCodeLanguage");
    assert.deepStrictEqual(pressed, {
      _tag: "PressedCodeLanguage",
      anchorId: button.id,
      language: "ts",
    });

    controller.update({
      ...stateFor(value),
      codeLanguage: { seq: 1, anchorId: button.id, language: "python" },
    });
    assert.strictEqual(controller.current().value, "```python title=a.ts\nconst a = 1;\n```");
    assert.strictEqual(button.getAttribute("aria-label"), "Code language: Python");

    // Plain text keeps a placeholder language, so the metadata is not read as one.
    controller.update({
      ...stateFor(controller.current().value),
      codeLanguage: { seq: 2, anchorId: button.id, language: "" },
    });
    assert.strictEqual(controller.current().value, "```text title=a.ts\nconst a = 1;\n```");
    assert.strictEqual(button.getAttribute("aria-label"), "Code language: Plain text");
  } finally {
    controller.destroy();
    host.remove();
  }
});
