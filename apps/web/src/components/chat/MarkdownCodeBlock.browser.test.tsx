import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import "../../index.css";

import { ensureClientSettingsHydrated, persistClientSettingsPatch } from "../../hooks/useSettings";
import { ComposerCodeBlockLanguagePicker } from "./ComposerCodeBlockLanguagePicker";
import { MarkdownCodeBlock } from "./MarkdownCodeBlock";

const setWordWrap = (wordWrap: boolean) =>
  act(() => persistClientSettingsPatch({ wordWrap }, async () => {}));

it("follows a changed word wrap default while mounted", async () => {
  await ensureClientSettingsHydrated();
  await setWordWrap(false);
  await using screen = await render(
    <MarkdownCodeBlock
      code="a long line"
      language="text"
      fenceTitle={null}
      theme="light"
      isStreaming={false}
    >
      <pre>
        <code>a long line</code>
      </pre>
    </MarkdownCodeBlock>,
    { router: false }, // The code block reads no route state.
  );
  const block = () => screen.container.querySelector(".chat-markdown-codeblock");
  expect(block()?.getAttribute("data-wrap")).toBe("false");

  await setWordWrap(true);
  await expect.element(screen.getByRole("button", { name: "Disable line wrap" })).toBeVisible();
  expect(block()?.getAttribute("data-wrap")).toBe("true");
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

describe("ComposerCodeBlockLanguagePicker", () => {
  it.each([
    { query: "ts", label: "TypeScript", expectedId: "typescript" },
    { query: "yml", label: "YAML", expectedId: "yaml" },
    { query: "TXT", label: "Plain text", expectedId: "" },
  ])(
    "ranks $label first and selects '$expectedId' for alias '$query'",
    async ({ query, label, expectedId }) => {
      const onChange = vi.fn();
      await using screen = await render(
        <ComposerCodeBlockLanguagePicker
          language="python"
          theme="dark"
          disabled={false}
          onChange={onChange}
        />,
        { router: false }, // The language picker reads no route state.
      );

      await userEvent.click(screen.getByLabelText("Code language: Python"));
      const search = page.getByLabelText("Search languages");
      await expect.element(search).toBeVisible();

      await userEvent.type(search, query);
      await expect.element(page.getByRole("option").first()).toHaveTextContent(label);

      await userEvent.keyboard("{Enter}");
      expect(onChange).toHaveBeenCalledWith(expectedId);
    },
  );

  it("ignores Object.prototype keys in search queries without crashing", async () => {
    await using screen = await render(
      <ComposerCodeBlockLanguagePicker
        language="python"
        theme="dark"
        disabled={false}
        onChange={() => {}}
      />,
      { router: false }, // The language picker reads no route state.
    );

    await userEvent.click(screen.getByLabelText("Code language: Python"));
    const search = page.getByLabelText("Search languages");
    await expect.element(search).toBeVisible();

    await userEvent.type(search, "constructor");
    await expect.element(page.getByText("No matching languages.")).toBeVisible();
  });
});
