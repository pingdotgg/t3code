import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import "~/index.css";

import { render } from "../../../test/render";
import DocumentPages from "./DocumentPages";

describe("document reading size", () => {
  it.each([
    {
      label: "Reset reading size",
      presses: ["Increase reading size"],
      size: "100%",
      focused: "Increase reading size",
    },
    {
      label: "Decrease reading size",
      presses: ["Decrease reading size"],
      size: "50%",
      focused: "Increase reading size",
    },
    {
      label: "Increase reading size",
      presses: ["Increase reading size", "Increase reading size", "Increase reading size"],
      size: "200%",
      focused: "Decrease reading size",
    },
  ])("moves keyboard focus to $focused when $label reaches $size", async (row) => {
    await using screen = await render(<DocumentPages html="<p>Notes</p>" name="notes.rtf" />);
    for (const press of row.presses) {
      await screen.getByRole("button", { name: press, exact: true }).click();
    }
    const action = screen.getByRole("button", { name: row.label, exact: true });
    (action.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByText(row.size, { exact: true })).toBeVisible();

    await expect.element(action).toBeDisabled();
    // Names the preview that holds focus, so a failure reads as focus leaving the document.
    await vi.waitFor(() =>
      expect(
        screen.container.contains(document.activeElement) ? "notes.rtf" : "Focus left the document",
      ).toBe("notes.rtf"),
    );
    expect(document.activeElement?.getAttribute("aria-label")).toBe(row.focused);
  });

  it("keeps keyboard focus on a reading size action that stays enabled", async () => {
    await using screen = await render(<DocumentPages html="<p>Notes</p>" name="notes.rtf" />);
    await screen.getByRole("button", { name: "Increase reading size", exact: true }).click();
    await screen.getByRole("button", { name: "Increase reading size", exact: true }).click();
    const decrease = screen.getByRole("button", { name: "Decrease reading size", exact: true });
    (decrease.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByText("125%", { exact: true })).toBeVisible();

    await expect.element(decrease).toHaveFocus();
  });
});
