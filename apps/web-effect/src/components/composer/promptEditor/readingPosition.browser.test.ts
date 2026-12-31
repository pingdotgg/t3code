import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";
import { expect as expectBrowser } from "vite-plus/test";

import { createPromptEditor, type PromptEditorState } from "./core.ts";

const stateFor = (value: string): PromptEditorState => ({
  draftKey: "reading-position",
  value,
  cursor: 0,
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

const caretTop = (scroller: HTMLElement) => {
  const range = document.getSelection()!.getRangeAt(0);
  return range.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
};

it("narrowing the composer keeps the caret's line where it was in a long draft, as apps/web", async () => {
  const host = document.createElement("div");
  host.style.cssText = "width: 600px; font: 16px/20px serif;";
  document.body.append(host);
  const paragraph = "Filler words that wrap across several lines. ".repeat(8).trim();
  const value = [...Array.from({ length: 12 }, () => paragraph), "Marker", paragraph].join("\n\n");
  const controller = createPromptEditor(host, stateFor(value), () => {});
  try {
    const scroller = host.querySelector<HTMLElement>("[contenteditable]")!;
    scroller.style.cssText = "max-height: 200px; overflow-y: auto;";
    controller.focusAt(value.indexOf("Marker") + 3);
    await expectBrowser.poll(() => scroller.scrollTop > 0).toBe(true);
    // The caret's line sits mid-view, away from where the browser would scroll it into view.
    scroller.scrollTop += caretTop(scroller) - 80;
    scroller.dispatchEvent(new Event("scroll"));
    const before = caretTop(scroller);
    assert.isTrue(Math.abs(before - 80) < 2);
    host.style.width = "300px";
    await expectBrowser
      .poll(() => Math.abs(caretTop(scroller) - before), { timeout: 2_000 })
      .toBeLessThan(2);
  } finally {
    controller.destroy();
    host.remove();
  }
});
