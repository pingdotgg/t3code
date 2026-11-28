import { describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { CustomSnoozeDialogHost, requestCustomSnooze } from "./CustomSnoozeDialog";

import "~/index.css";

describe("CustomSnoozeDialog", () => {
  it("loads the date picker on demand and resolves with the chosen time", async () => {
    await using _screen = await render(<CustomSnoozeDialogHost />);
    let choice!: ReturnType<typeof requestCustomSnooze>;
    await act(() => {
      choice = requestCustomSnooze();
    });

    await page.getByRole("button", { name: "Date", exact: true }).click();
    await expect.element(page.getByRole("grid")).toBeVisible();

    await page.getByRole("gridcell", { selected: true }).getByRole("button").click();
    await expect.element(page.getByRole("grid")).not.toBeInTheDocument();
    await page.getByRole("button", { name: "Snooze", exact: true }).click();
    const resolved = await choice;
    expect(resolved).not.toBeNull();
    expect(Number.isFinite(Date.parse(resolved?.snoozedUntil ?? ""))).toBe(true);
  });
});
