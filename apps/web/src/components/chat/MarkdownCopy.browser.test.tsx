import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent, page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { MarkdownCodeBlock } from "./MarkdownCodeBlock";
import { MarkdownTable } from "./MarkdownTable";

// Insecure origins (a LAN or tailnet address over plain http) have no async clipboard.
function withoutAsyncClipboard() {
  const original = Object.getOwnPropertyDescriptor(Navigator.prototype, "clipboard");
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
  const execCommand = vi.spyOn(document, "execCommand").mockReturnValue(true);
  return {
    execCommand,
    [Symbol.dispose]() {
      execCommand.mockRestore();
      Reflect.deleteProperty(navigator, "clipboard");
      if (original) Object.defineProperty(Navigator.prototype, "clipboard", original);
    },
  };
}

describe("markdown copy without the async clipboard", () => {
  it("copies a code block through the execCommand fallback", async () => {
    await using screen = await render(
      <MarkdownCodeBlock
        code="echo hi"
        language="sh"
        fenceTitle={null}
        theme="light"
        isStreaming={false}
      >
        <pre>
          <code>echo hi</code>
        </pre>
      </MarkdownCodeBlock>,
      // The block renders no links and reads no route.
      { router: false },
    );
    using clipboard = withoutAsyncClipboard();

    await userEvent.click(screen.getByRole("button", { name: "Copy code" }));
    await expect.element(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();
    expect(clipboard.execCommand).toHaveBeenCalledWith("copy");
  });
});

describe("opening a table's copy menu from a fresh table", () => {
  it.each([
    { open: "a click", key: null, focus: "popup" },
    { open: "Enter", key: "{Enter}", focus: "first" },
    { open: "Space", key: "[Space]", focus: "first" },
    { open: "ArrowDown", key: "{ArrowDown}", focus: "first" },
    { open: "ArrowUp", key: "{ArrowUp}", focus: "last" },
  ])("$open focuses the $focus item, Escape returns to the button", async ({ key, focus }) => {
    await using screen = await render(
      <MarkdownTable>
        <tbody>
          <tr>
            <td>Ada</td>
          </tr>
        </tbody>
      </MarkdownTable>,
      // The table renders no links and reads no route.
      { router: false },
    );
    const copyButton = screen.getByRole("button", { name: "Copy table" });
    if (key === null) {
      await userEvent.click(copyButton);
    } else {
      copyButton.element().focus();
      await userEvent.keyboard(key);
    }
    const menu = page.getByRole("menu");
    await expect.element(menu.getByRole("menuitem", { name: "Copy as Markdown" })).toBeVisible();
    const items = menu.getByRole("menuitem").elements();
    const expected =
      focus === "popup" ? menu.element() : focus === "first" ? items[0] : items.at(-1);
    await expect.poll(() => document.activeElement).toBe(expected);

    await userEvent.keyboard("{Escape}");
    await expect.element(menu).not.toBeInTheDocument();
    await expect.poll(() => document.activeElement).toBe(copyButton.element());
  });
});
