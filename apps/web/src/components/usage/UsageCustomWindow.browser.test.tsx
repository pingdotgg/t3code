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
    const save = page.getByRole("button", { name: "Save", exact: true });
    await expect.element(save).toBeDisabled();

    const day = page.getByRole("button", { name: /November 14, 2026/ });
    await day.click();
    await page.getByRole("button", { name: /November 14, 2026/ }).click();
    const start = page.getByLabelText("Start time");
    const end = page.getByLabelText("End time");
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
    await page.getByRole("button", { name: "Choose time" }).last().click();
    await page.getByRole("slider", { name: "Hour" }).click();
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByRole("slider")).not.toBeInTheDocument();
    await end.fill("09:15");
    await page.getByRole("button", { name: "Cancel" }).click();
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
      page.getByRole("button", { name: new RegExp(`November ${date}, 2026`) });
    const end = page.getByLabelText("End time");
    await trigger.click();
    await day(10).click();
    await day(11).click();
    await end.fill("unreadable");
    await page.getByRole("button", { name: /^Start date/ }).click();
    await expect.element(end).toHaveValue("unreadable");
    await day(14).click();
    await day(15).click();
    await expect.element(end).toHaveValue("00:00");
    await expect.element(end).not.toHaveAttribute("aria-invalid", "true");

    const save = page.getByRole("button", { name: "Save", exact: true });
    // Narrow enough that the error takes more lines than the hint, which moves the footer.
    await page.viewport(280, 900);
    await end.fill("18:00");
    await save.click({ force: true });
    await expect
      .element(page.getByRole("status").filter({ hasText: "Dates and times must be" }))
      .toBeVisible();
    await end.fill("08:00");
    await save.click({ force: true });
    await expect.element(trigger).toHaveAttribute("aria-pressed", "true");
  } finally {
    await page.viewport(innerWidth, innerHeight);
    vi.useRealTimers();
  }
});

it("opens on the last window and saves it unchanged, seconds included", async () => {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, timestampFormat: "24-hour" });
  const recent = {
    sinceTime: new Date(2026, 10, 10, 9, 0, 12).toISOString(),
    untilTime: new Date(2026, 10, 10, 9, 0, 47).toISOString(),
  };
  const save = vi.fn();
  await using _screen = await render(
    <UsageCustomWindow bounds={undefined} recent={[recent]} onSave={save} />,
  );
  await page.getByRole("button", { name: "Custom" }).click();
  await expect.element(page.getByLabelText("Start time")).toHaveValue("09:00");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  expect(save).toHaveBeenCalledWith(recent);
});

it("moves an earlier end to today with Now", async () => {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, timestampFormat: "24-hour" });
  vi.setSystemTime(new Date(2026, 10, 15, 12, 30));
  try {
    await using screen = await render(<Example />);
    await page.getByRole("button", { name: "Custom" }).click();
    await page.getByRole("button", { name: /November 13, 2026/ }).click();
    await page.getByRole("button", { name: /November 14, 2026/ }).click();
    await page.getByRole("button", { name: "Choose time" }).last().click();
    await page.getByRole("button", { name: "Now", exact: true }).click();
    await expect.element(page.getByLabelText("End time")).toHaveValue("12:30");
    await page.getByRole("button", { name: "Set", exact: true }).click();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    const saved = `to ${new Date(2026, 10, 15, 12, 30).toISOString()}`;
    await expect.element(screen.getByRole("status").filter({ hasText: saved })).toBeVisible();
  } finally {
    vi.useRealTimers();
  }
});

it("applies a recent window and closes", async () => {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, timestampFormat: "24-hour" });
  const window = (day: number) => ({
    sinceTime: new Date(2026, 10, day, 9, 15).toISOString(),
    untilTime: new Date(2026, 10, day, 10, 21).toISOString(),
  });
  const save = vi.fn();
  await using _screen = await render(
    <UsageCustomWindow bounds={window(10)} recent={[window(10), window(8)]} onSave={save} />,
  );
  await page.getByRole("button", { name: "Custom" }).click();
  await expect
    .element(page.getByRole("button", { name: /Nov 10.*09:15.*10:21/ }))
    .toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: /Nov 8.*09:15.*10:21/ }).click();
  expect(save).toHaveBeenCalledWith(window(8));
  await expect
    .element(page.getByRole("button", { name: "Save", exact: true }))
    .not.toBeInTheDocument();
});
