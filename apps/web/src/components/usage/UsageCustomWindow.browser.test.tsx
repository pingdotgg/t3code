import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { render } from "../../../test/render";
import { UsageCustomWindow } from "./UsageCustomWindow";

function Example() {
  const [bounds, setBounds] = useState<{ sinceTime: string; untilTime: string }>();
  return (
    <>
      <UsageCustomWindow bounds={bounds} onSave={setBounds} />
      <output>{bounds ? `${bounds.sinceTime} to ${bounds.untilTime}` : "No custom window"}</output>
    </>
  );
}

it("saves a same-day range from the real calendar and discards edits on cancel", async () => {
  vi.setSystemTime(new Date(2026, 10, 15, 12));
  try {
    await using screen = await render(<Example />);
    const trigger = screen.getByRole("button", { name: "Custom" });
    await trigger.click();
    const save = screen.getByRole("button", { name: "Save", exact: true });
    await expect.element(save).toBeDisabled();

    const day = screen.getByRole("button", { name: /November 14, 2026/ });
    await day.click();
    await screen.getByRole("button", { name: /November 14, 2026/ }).click();
    const start = screen.getByLabelText("Start time");
    const end = screen.getByLabelText("End time");
    await expect.element(start).toHaveValue("12:00 AM");
    await expect.element(end).toHaveValue("12:00 AM");
    await expect.element(end).toHaveFocus();
    await expect.element(save).toBeDisabled();

    await end.fill("08:45");
    // The click that leaves the field also saves the time typed in it.
    await save.click({ force: true });
    await expect.element(trigger).toHaveAttribute("aria-pressed", "true");
    const saved = `${new Date(2026, 10, 14).toISOString()} to ${new Date(
      2026,
      10,
      14,
      8,
      45,
    ).toISOString()}`;
    await expect.element(screen.getByRole("status").filter({ hasText: saved })).toBeVisible();

    await trigger.click();
    await expect.element(end).toHaveValue("08:45 AM");
    await screen.getByRole("button", { name: "Choose time" }).last().click();
    await screen.getByRole("slider", { name: "Hour" }).click();
    await userEvent.keyboard("{Escape}");
    await expect.element(screen.getByRole("slider")).not.toBeInTheDocument();
    await end.fill("09:15");
    await screen.getByRole("button", { name: "Cancel" }).click();
    await expect.element(screen.getByRole("status").filter({ hasText: saved })).toBeVisible();
  } finally {
    vi.useRealTimers();
  }
});

it("drops unreadable text with the end it belonged to, and saves a corrected time on one click", async () => {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, timestampFormat: "24-hour" });
  vi.setSystemTime(new Date(2026, 10, 15, 12));
  const { innerWidth, innerHeight } = window;
  try {
    await using screen = await render(<Example />);
    const trigger = screen.getByRole("button", { name: "Custom" });
    const day = (date: number) =>
      screen.getByRole("button", { name: new RegExp(`November ${date}, 2026`) });
    const end = screen.getByLabelText("End time");
    await trigger.click();
    await day(10).click();
    await day(11).click();
    await end.fill("unreadable");
    await screen.getByRole("button", { name: /^Start date/ }).click();
    await expect.element(end).toHaveValue("unreadable");
    await day(14).click();
    await day(15).click();
    await expect.element(end).toHaveValue("00:00");
    await expect.element(end).not.toHaveAttribute("aria-invalid", "true");

    const save = screen.getByRole("button", { name: "Save", exact: true });
    // Narrow enough that the error takes more lines than the hint, which moves the footer.
    await page.viewport(280, 900);
    await end.fill("18:00");
    await save.click({ force: true });
    await expect
      .element(screen.getByRole("status").filter({ hasText: "Dates and times must be" }))
      .toBeVisible();
    await end.fill("08:00");
    await save.click({ force: true });
    await expect.element(trigger).toHaveAttribute("aria-pressed", "true");
  } finally {
    await page.viewport(innerWidth, innerHeight);
    vi.useRealTimers();
  }
});
