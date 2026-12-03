import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import "~/index.css";

import { render } from "../../../test/render";
import DocumentPages from "./DocumentPages";

describe("document reading size", () => {
  it.each([
    { setup: ["Increase"], press: "Reset", size: "100%", focused: "Increase" },
    {
      setup: ["Increase", "Increase", "Increase", "Increase"],
      press: "Reset",
      size: "100%",
      focused: "Decrease",
    },
    { setup: ["Decrease"], press: "Decrease", size: "50%", focused: "Increase" },
    {
      setup: ["Increase", "Increase", "Increase"],
      press: "Increase",
      size: "200%",
      focused: "Decrease",
    },
    { setup: ["Increase", "Increase"], press: "Decrease", size: "125%", focused: "Decrease" },
  ])("$press at $size leaves keyboard focus on $focused", async (row) => {
    await using screen = await render(<DocumentPages html="<p>Notes</p>" name="notes.rtf" />);
    const button = (action: string) =>
      screen.getByRole("button", { name: `${action} reading size`, exact: true });
    for (const action of row.setup) await button(action).click();

    (button(row.press).element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");

    await expect.element(screen.getByText(row.size, { exact: true })).toBeVisible();
    await expect.element(button(row.focused)).toHaveFocus();
  });
});
