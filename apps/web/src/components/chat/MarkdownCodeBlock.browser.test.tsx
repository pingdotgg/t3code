import { Suspense } from "react";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import "../../index.css";

import { ensureClientSettingsHydrated } from "../../hooks/useSettings";
import { DIFF_THEME_NAMES } from "../../lib/diffRendering";
import { getSyntaxHighlighterPromise } from "../../lib/syntaxHighlighting";
import { MarkdownCodeBlock, SuspenseShikiCodeBlock } from "./MarkdownCodeBlock";

it("highlights a new language without mounting a fallback once the engine is ready", async () => {
  await getSyntaxHighlighterPromise("typescript");
  const fallback = vi.fn();
  const language = "python";
  await using screen = await render(
    <Suspense fallback={<pre ref={fallback} />}>
      <SuspenseShikiCodeBlock
        className={`language-${language}`}
        code="print(42)"
        themeName={DIFF_THEME_NAMES.light}
        isStreaming={false}
      />
    </Suspense>,
    { router: false },
  );

  expect(fallback).not.toHaveBeenCalled();
  expect(screen.container.querySelector(".chat-markdown-shiki code")?.textContent).toBe(
    "print(42)",
  );
});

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

it("keeps line breaks and completed lines' DOM while streaming", async () => {
  const block = (code: string) => (
    <Suspense>
      <SuspenseShikiCodeBlock
        // oxlint-disable-next-line shadcn/no-unknown-classes -- the Markdown fence class that names the language
        className="language-ts"
        code={code}
        themeName="pierre-light"
        isStreaming
      />
    </Suspense>
  );
  await using screen = await render(block("const a = 1;\nconst b = 2;"), { router: false });
  const code = () => screen.container.querySelector(".chat-markdown-shiki code");
  await vi.waitFor(() => expect(code()?.textContent).toBe("const a = 1;\nconst b = 2;"));
  const firstLine = code()?.querySelector(".line");

  await screen.rerender(block("const a = 1;\nconst b = 2;\nconst c = 3;"));
  expect(code()?.textContent).toBe("const a = 1;\nconst b = 2;\nconst c = 3;");
  expect(code()?.querySelector(".line")).toBe(firstLine);
});
