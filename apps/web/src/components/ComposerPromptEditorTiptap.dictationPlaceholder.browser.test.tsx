import type { Editor } from "@tiptap/core";
import { useRef, useState } from "react";
import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { act, render } from "../../test/render";
import {
  ComposerPromptEditorTiptap as ComposerPromptEditor,
  type ComposerPromptEditorHandle,
} from "./ComposerPromptEditorTiptap";

function Composer({
  initialPrompt = "",
  replacement,
}: {
  initialPrompt?: string;
  replacement?: string;
}) {
  const [prompt, setPrompt] = useState({ value: initialPrompt, cursor: initialPrompt.length });
  const editorRef = useRef<ComposerPromptEditorHandle>(null);
  return (
    <>
      {replacement === undefined ? null : (
        <button
          type="button"
          onClick={() => setPrompt({ value: replacement, cursor: replacement.length })}
        >
          Replace
        </button>
      )}
      <output data-prompt={prompt.value} data-cursor={prompt.cursor} />
      <ComposerPromptEditor
        editorRef={editorRef}
        disabled={false}
        value={prompt.value}
        cursor={prompt.cursor}
        richTextEnabled
        contextRecords={new Map()}
        skills={[]}
        placeholder=""
        onChange={(next, nextCursor) => setPrompt({ value: next, cursor: nextCursor })}
        onPaste={() => {}}
      />
    </>
  );
}

function editorIn(container: HTMLElement) {
  const element = container.querySelector<HTMLElement & { editor: Editor }>(".tiptap");
  if (!element) throw new Error("Composer did not mount");
  return element.editor;
}

it("renders waiting and live dictation placeholders as cards while keeping exact source text", async () => {
  const liveText = "Hello world, this is a long live transcription";
  const liveSource = `<🔴=B>${liveText}</🔴>`;
  await using screen = await render(<Composer initialPrompt={`before <🔴=A/> after`} />);

  const waitingCard = screen.container.querySelector(".composer-dictation-placeholder");
  expect(waitingCard?.textContent).toBe("<🔴=A/>");
  expect(waitingCard?.getAttribute("data-dictation-placeholder")).toBe("waiting");
  expect(waitingCard?.getAttribute("data-dictation-placeholder-preview")).toBe("🔴 …");
  expect(getComputedStyle(waitingCard!).fontSize).toBe("0px");
  expect(editorIn(screen.container).view.dom.textContent).toBe("before <🔴=A/> after");
  await expect
    .element(screen.getByRole("status"))
    .toHaveAttribute("data-prompt", "before <🔴=A/> after");

  await screen.rerender(<Composer initialPrompt="before <🔴=A/> after" replacement={liveSource} />);
  await userEvent.click(screen.getByRole("button", { name: "Replace" }));
  const liveCard = screen.container.querySelector(".composer-dictation-placeholder");
  expect(liveCard?.textContent).toBe(liveSource);
  expect(liveCard?.getAttribute("data-dictation-placeholder")).toBe("live");
  expect(liveCard?.getAttribute("data-dictation-placeholder-preview")).toBe(
    "🔴 Hello world, this is…",
  );
  await expect.element(screen.getByRole("status")).toHaveAttribute("data-prompt", liveSource);
});

it("keeps a pasted waiting placeholder deletable by the dictation tool's backspaces", async () => {
  await using screen = await render(<Composer initialPrompt="hello " />);
  const editor = editorIn(screen.container);
  await act(async () => {
    editor.commands.focus("end");
  });

  const paste = async (text: string) => {
    await act(async () => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", text);
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
    });
  };

  await paste("<🔴=A/>");
  await expect.element(screen.getByRole("status")).toHaveAttribute("data-prompt", "hello <🔴=A/>");
  expect(screen.container.querySelector(".composer-dictation-placeholder")?.textContent).toBe(
    "<🔴=A/>",
  );

  const waiting = "<🔴=A/>";
  await userEvent.keyboard("{Backspace}".repeat(Array.from(waiting).length));
  await expect.element(screen.getByRole("status")).toHaveAttribute("data-prompt", "hello ");
  expect(screen.container.querySelector(".composer-dictation-placeholder")).toBeNull();

  await paste("world");
  await expect.element(screen.getByRole("status")).toHaveAttribute("data-prompt", "hello world");
});

it("skips a dictation placeholder with one arrow key press", async () => {
  const source = "<🔴=A>Hello</🔴>";
  const prompt = `before ${source} after`;
  await using screen = await render(<Composer initialPrompt={prompt} />);
  const editor = editorIn(screen.container);
  const startPos = 1 + "before ".length;
  const endPos = startPos + source.length;
  const afterCardCursor = "before ".length + 1;

  await act(async () => {
    editor.commands.focus();
    editor.commands.setTextSelection(endPos);
  });
  await expect
    .element(screen.getByRole("status"))
    .toHaveAttribute("data-cursor", String(afterCardCursor));
  expect(editor.state.selection.from).toBe(endPos);

  await userEvent.keyboard("{ArrowLeft}");
  expect(editor.state.selection.from).toBe(startPos);
  await expect
    .element(screen.getByRole("status"))
    .toHaveAttribute("data-cursor", String("before ".length));

  await userEvent.keyboard("{ArrowRight}");
  expect(editor.state.selection.from).toBe(endPos);
  await expect
    .element(screen.getByRole("status"))
    .toHaveAttribute("data-cursor", String(afterCardCursor));
});
