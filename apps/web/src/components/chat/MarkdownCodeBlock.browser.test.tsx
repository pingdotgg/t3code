import { Suspense } from "react";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import "../../index.css";

import { ensureClientSettingsHydrated } from "../../hooks/useSettings";
import { DIFF_THEME_NAMES } from "../../lib/diffRendering";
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

it("frees the stream tokenizer once a streamed block finishes", async () => {
  const highlighter = await getSyntaxHighlighterPromise("text");
  const createStreamTokenizer = highlighter.createStreamTokenizer.bind(highlighter);
  const dispose = vi.fn();
  using _create = vi.spyOn(highlighter, "createStreamTokenizer").mockImplementation((options) => {
    const tokenizer = createStreamTokenizer(options);
    const disposeTokenizer = tokenizer.dispose.bind(tokenizer);
    tokenizer.dispose = () => {
      dispose();
      disposeTokenizer();
    };
    return tokenizer;
  });
  const block = (code: string, isStreaming: boolean) => (
    <Suspense>
      <SuspenseShikiCodeBlock
        className={undefined}
        code={code}
        themeName={DIFF_THEME_NAMES.light}
        isStreaming={isStreaming}
      />
    </Suspense>
  );
  await using screen = await render(block("const a = 1;\n", true), { router: false });
  await vi.waitFor(() => expect(screen.container.textContent).toContain("const a = 1;"));
  await screen.rerender(block("const a = 1;\nconst b = 2;\n", false));

  expect(screen.container.textContent).toContain("const b = 2;");
  expect(dispose).toHaveBeenCalledOnce();
});
