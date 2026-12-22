import type { NodeViewRendererProps } from "@tiptap/core";
import { assert, it } from "@effect/vitest";

import "./promptEditor.css";
import { chipView, type ChipContext, type ChipEvent, type PromptEditorRecord } from "./chips.ts";

const drawnFile = (
  file: Omit<PromptEditorRecord, "contextId" | "title" | "previewUrl">,
  kind = "file",
) => {
  const events: Array<ChipEvent> = [];
  const context: ChipContext = {
    state: () => ({
      skills: [],
      models: [],
      records: [{ contextId: "file-1", title: "logo.svg", previewUrl: null, ...file }],
      locale: undefined,
    }),
    emit: (event) => events.push(event),
    citationStart: () => null,
    removeChip: () => undefined,
    isEditable: () => true,
    views: new Set(),
  };
  const node = {
    type: { name: "composer-context-reference" },
    attrs: { kind, contextId: "file-1", label: "logo.svg" },
    nodeSize: 1,
  };
  const props = { node, getPos: () => 0 } as unknown as NodeViewRendererProps;
  const view = chipView(props, context);
  const dom = view.dom;
  const chip = dom instanceof HTMLElement ? dom.querySelector("button") : null;
  if (chip === null || !(dom instanceof HTMLElement)) throw new Error("file chip without a button");
  return { chip, events, dom, view };
};

it("a chip keeps the caret beside the text before it when it wraps, as apps/web (#56161)", () => {
  const { dom, view } = drawnFile({ size: "1 KB" });
  const editor = document.createElement("div");
  editor.className = "composer-tiptap";
  editor.append("Some words ", dom);
  document.body.append(editor);
  try {
    // An empty inline box ahead of the chip's own box holds the caret on the text's line.
    const spacer = () => getComputedStyle(dom, "::before");
    assert.strictEqual(getComputedStyle(dom).display, "inline");
    assert.strictEqual(spacer().display, "inline-block");
    assert.strictEqual(spacer().content, '""');
    // A selected chip keeps a single box for its highlight.
    view.selectNode?.();
    assert.strictEqual(spacer().content, "none");
  } finally {
    editor.remove();
  }
});

it("a failed image chip keeps its upload status in its accessible label, as apps/web (#53713)", () => {
  const { chip } = drawnFile({ size: "1 KB", upload: "failed" }, "image");
  assert.strictEqual(
    chip.getAttribute("aria-label"),
    "Image attachment, logo.svg, 1 KB, upload failed",
  );
});
