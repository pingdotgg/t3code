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

it("keeps completed lines through streaming and releases the tokenizer on completion", async () => {
  const highlighter = await getSyntaxHighlighterPromise("ts");
  using create = vi.spyOn(highlighter, "createStreamTokenizer");
  const block = (code: string, isStreaming = true) => (
    <Suspense>
      <SuspenseShikiCodeBlock
        // oxlint-disable-next-line shadcn/no-unknown-classes -- the Markdown fence class that names the language
        className="language-ts"
        code={code}
        themeName="pierre-light"
        isStreaming={isStreaming}
      />
    </Suspense>
  );
  await using screen = await render(block("const a = 1;\nconst b = 2;"), { router: false });
  const code = () => screen.container.querySelector(".chat-markdown-shiki code");
  await vi.waitFor(() => expect(code()?.textContent).toBe("const a = 1;\nconst b = 2;"));
  const firstLine = code()?.querySelector(".line");
  const tokenizer = create.mock.results[0];
  if (tokenizer?.type !== "return") throw new Error("Expected a stream tokenizer");
  using dispose = vi.spyOn(tokenizer.value, "dispose");

  await screen.rerender(block("const a = 1;\nconst b = 2;\nconst c = 3;"));
  expect(code()?.textContent).toBe("const a = 1;\nconst b = 2;\nconst c = 3;");
  expect(code()?.querySelector(".line")).toBe(firstLine);
  expect(dispose).not.toHaveBeenCalled();

  const selection = window.getSelection()!;
  selection.selectAllChildren(firstLine!);
  expect(selection.toString()).toBe("const a = 1;");
  await screen.rerender(block("const a = 1;\nconst b = 2;\nconst c = 3;\n", false));
  expect(code()?.querySelector(".line")).toBe(firstLine);
  expect(selection.toString()).toBe("const a = 1;");
  expect(dispose).toHaveBeenCalledOnce();
});
