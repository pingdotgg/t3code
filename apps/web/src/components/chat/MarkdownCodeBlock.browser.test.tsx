import { Suspense } from "react";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import "../../index.css";

import { ensureClientSettingsHydrated } from "../../hooks/useSettings";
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

it.each(["ts", "text"])(
  "preserves completed lines and selection while streaming %s",
  async (language) => {
    const block = (code: string) => (
      <Suspense>
        <SuspenseShikiCodeBlock
          className={`language-${language}`}
          code={code}
          themeName="pierre-light"
          isStreaming
        />
      </Suspense>
    );
    await using screen = await render(block("const a = 1;\nconst b = 2;"), { router: false });
    const code = () => screen.container.querySelector(".chat-markdown-shiki code");
    await vi.waitFor(() => expect(code()?.textContent).toBe("const a = 1;\nconst b = 2;"));
    const firstLine = code()!.firstChild!;
    const range = document.createRange();
    range.selectNodeContents(firstLine);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    expect(selection.toString().trim()).toBe("const a = 1;");

    await screen.rerender(block("const a = 1;\nconst b = 2;\nconst c = 3;"));
    expect(code()?.textContent).toBe("const a = 1;\nconst b = 2;\nconst c = 3;");
    expect(code()?.firstChild).toBe(firstLine);
    expect(selection.toString().trim()).toBe("const a = 1;");
  },
);
