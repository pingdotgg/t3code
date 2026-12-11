import { Suspense } from "react";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import "../../index.css";

import { ensureClientSettingsHydrated } from "../../hooks/useSettings";
import { getSyntaxHighlighterPromise } from "../../lib/syntaxHighlighting";
import { MarkdownCodeBlock, SuspenseShikiCodeBlock } from "./MarkdownCodeBlock";

it("copies a fenced command without the fence's closing newline", async () => {
  await ensureClientSettingsHydrated();
  await using screen = await render(
    <MarkdownCodeBlock
      code={"sudo pacman -S patchelf\n"}
      language="bash"
      fenceTitle={null}
      theme="light"
      isStreaming={false}
    >
      <pre>
        <code>sudo pacman -S patchelf</code>
      </pre>
    </MarkdownCodeBlock>,
    { router: false }, // The code block reads no route state.
  );
  using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  await screen.getByRole("button", { name: "Copy code" }).click();
  await vi.waitFor(() => expect(write).toHaveBeenCalledWith("sudo pacman -S patchelf"));
});

it("disposes the stream tokenizer when streaming finishes without clearing an active selection", async () => {
  await ensureClientSettingsHydrated();
  const highlighter = await getSyntaxHighlighterPromise("ts");
  const disposeSpies: Array<ReturnType<typeof vi.fn>> = [];
  const originalCreateStreamTokenizer = highlighter.createStreamTokenizer.bind(highlighter);
  using _tokenizerSpy = vi
    .spyOn(highlighter, "createStreamTokenizer")
    .mockImplementation((...args) => {
      const tokenizer = originalCreateStreamTokenizer(...args);
      disposeSpies.push(vi.spyOn(tokenizer, "dispose"));
      return tokenizer;
    });

  const fenceLanguage = "ts";
  const renderBlock = (code: string, isStreaming: boolean) => (
    <Suspense fallback={null}>
      <SuspenseShikiCodeBlock
        className={`language-${fenceLanguage}`}
        code={code}
        themeName="pierre-light"
        isStreaming={isStreaming}
      />
    </Suspense>
  );

  await using screen = await render(renderBlock("const x = foo\n", true), {
    router: false, // The code block reads no route state.
  });

  await vi.waitFor(() => {
    expect(document.querySelector(".chat-markdown-shiki")?.textContent).toContain("const x = foo");
  });
  expect(disposeSpies).toHaveLength(1);
  expect(disposeSpies[0]).not.toHaveBeenCalled();

  const selectedText = document
    .createTreeWalker(document.querySelector(".chat-markdown-shiki")!, NodeFilter.SHOW_TEXT)
    .nextNode()!;
  const range = document.createRange();
  range.selectNodeContents(selectedText);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  const selected = selection.toString();
  expect(selected).not.toBe("");

  await screen.rerender(renderBlock("const x = foo\n();\n", false));

  await vi.waitFor(() => {
    expect(document.querySelector(".chat-markdown-shiki")?.textContent).toContain("();");
    expect(disposeSpies[0]).toHaveBeenCalled();
  });
  expect(selectedText.isConnected).toBe(true);
  expect(window.getSelection()?.toString()).toBe(selected);
});
