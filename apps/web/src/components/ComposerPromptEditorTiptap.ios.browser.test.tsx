import type { Editor } from "@tiptap/core";
import { createRef } from "react";
import { expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../test/render";
import {
  ComposerPromptEditorTiptap as ComposerPromptEditor,
  type ComposerPromptEditorHandle,
} from "./ComposerPromptEditorTiptap";

// ProseMirror picks its iOS Enter path when its module is first evaluated, so this file reports
// iPadOS Safari's identity (Mac UA, MacIntel, touch points) before any import runs.
vi.hoisted(() => {
  Object.defineProperties(navigator, {
    platform: { configurable: true, value: "MacIntel" },
    vendor: { configurable: true, value: "Apple Computer, Inc." },
    maxTouchPoints: { configurable: true, value: 5 },
  });
});

it.each([false, true])(
  "hardware Shift+Enter on iPad reaches the composer with Shift held (rich text: %s)",
  async (richTextEnabled) => {
    const onCommandKeyDown = vi.fn((_key: string, _event: KeyboardEvent) => false);
    await using screen = await render(
      <ComposerPromptEditor
        editorRef={createRef<ComposerPromptEditorHandle>()}
        value="line one"
        cursor={8}
        richTextEnabled={richTextEnabled}
        contextRecords={new Map()}
        skills={[]}
        disabled={false}
        placeholder=""
        onChange={() => {}}
        onPaste={() => {}}
        onCommandKeyDown={onCommandKeyDown}
      />,
    );
    const element = screen.container.querySelector<HTMLElement & { editor: Editor }>(".tiptap");
    if (!element) throw new Error("Composer did not mount");
    await act(async () => element.editor.view.focus());
    using _timers = fakeTimers();
    await act(async () => {
      element.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          code: "Enter",
          keyCode: 13,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      await vi.advanceTimersByTimeAsync(200);
    });
    const enterCalls = onCommandKeyDown.mock.calls.filter(([key]) => key === "Enter");
    expect(enterCalls).toHaveLength(1);
    expect(enterCalls[0]?.[1].shiftKey).toBe(true);
  },
);
