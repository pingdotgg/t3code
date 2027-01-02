import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../../test/render";
import { CustomSnoozeDialog } from "./CustomSnoozeDialog";

describe("CustomSnoozeDialog", () => {
  it.each([
    ["0930", "09:30"],
    ["۰۹۳۰", "09:30"],
    ["٠٨١٥", "08:15"],
  ] as const)("accepts localized time digits %s", async (typed, expected) => {
    await using _screen = await render(<CustomSnoozeDialog />);
    const time = page.getByLabelText("Time", { exact: true });
    const box = (time.element() as HTMLInputElement).getBoundingClientRect();
    // Click the hour segment. A center click can land on minutes or AM/PM.
    await userEvent.click(time, {
      position: { x: Math.min(12, box.width / 4), y: box.height / 2 },
    });
    await userEvent.keyboard(typed);
    await expect.element(time).toHaveValue(expected);
  });
});
