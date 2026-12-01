import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ANCHORED_COPY_TOAST_TIMEOUT_MS } from "../ui/anchoredCopyToast";
import { AnchoredToastProvider } from "../ui/toast";
import { MessageCopyButton } from "./MessageCopyButton";

it("explains a denied clipboard write and keeps focus when copied again", async () => {
  await using screen = await render(
    <AnchoredToastProvider timeout={0}>
      <MessageCopyButton text="A message to copy" />
    </AnchoredToastProvider>,
  );
  using _write = vi
    .spyOn(navigator.clipboard, "writeText")
    .mockRejectedValueOnce(new DOMException("Clipboard access denied", "NotAllowedError"))
    .mockResolvedValue(undefined);
  using _console = vi.spyOn(console, "error").mockImplementation(() => undefined);

  const copy = screen.getByRole("button", { name: "Copy message" });
  await copy.click();

  await expect.element(page.getByText("Failed to copy text to the clipboard.")).toBeVisible();
  await expect.element(copy).not.toHaveAttribute("aria-disabled");
  await page.getByRole("button", { name: "Dismiss notification" }).click();
  await expect
    .element(page.getByRole("button", { name: "Dismiss notification" }))
    .not.toBeInTheDocument();
  await userEvent.tab();
  await expect.element(copy).toHaveFocus();
  await userEvent.keyboard("{Enter}");

  await expect.element(page.getByText("Copied!", { exact: true })).not.toBeInTheDocument();
  await expect.element(copy).toHaveAttribute("aria-disabled", "true");
  await userEvent.keyboard("{Enter}");
  await expect
    .element(copy, { timeout: ANCHORED_COPY_TOAST_TIMEOUT_MS * 3 })
    .not.toHaveAttribute("aria-disabled");
  await expect.element(copy).toHaveFocus();
  expect(_write).toHaveBeenCalledTimes(2);
});
