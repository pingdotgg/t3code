import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { Popover, PopoverPopup, PopoverTrigger } from "./popover";

it("hides an open popover while its trigger is scrolled out of its container, keeping its focus", async () => {
  await using screen = await render(
    <div data-testid="pane" className="mt-40 h-32 overflow-y-auto">
      <Popover>
        <PopoverTrigger>Update available</PopoverTrigger>
        <PopoverPopup>
          Update details
          <input aria-label="Search" />
        </PopoverPopup>
      </Popover>
      <div className="h-96" />
    </div>,
  );
  await userEvent.click(screen.getByRole("button", { name: "Update available" }));
  const popup = page.getByText("Update details");
  await expect.element(popup).toBeVisible();
  const search = page.getByRole("textbox", { name: "Search" });
  await userEvent.click(search);

  const positioner = popup.element().closest('[data-slot="popover-positioner"]')!;
  const opacity = () => getComputedStyle(positioner).opacity;

  const pane = screen.getByTestId("pane").element();
  pane.scrollTop = pane.scrollHeight;
  await vi.waitFor(() => expect(opacity()).toBe("0"));

  pane.scrollTop = 0;
  await vi.waitFor(() => expect(opacity()).toBe("1"));
  await expect.element(search).toHaveFocus();
});
