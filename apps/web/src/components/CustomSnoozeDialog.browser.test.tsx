import { page, userEvent, type Locator } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../test/render";
import { CustomSnoozeDialog } from "./CustomSnoozeDialog";

async function clickHour(time: Locator) {
  const box = (time.element() as HTMLInputElement).getBoundingClientRect();
  // Click the hour segment. A center click can land on minutes or AM/PM.
  await userEvent.click(time, {
    position: { x: Math.min(12, box.width / 4), y: box.height / 2 },
  });
}

describe("CustomSnoozeDialog", () => {
  it.each([
    ["0930", "09:30"],
    ["۰۹۳۰", "09:30"],
    ["٠٨١٥", "08:15"],
  ] as const)("accepts localized time digits %s", async (typed, expected) => {
    await using _screen = await render(<CustomSnoozeDialog />);
    const time = page.getByLabelText("Time", { exact: true });
    await clickHour(time);
    await userEvent.keyboard(typed);
    await expect.element(time).toHaveValue(expected);
  });

  it("keeps minutes when ASCII digits follow a localized hour", async () => {
    await using _screen = await render(<CustomSnoozeDialog />);
    const time = page.getByLabelText("Time", { exact: true });
    await clickHour(time);
    await userEvent.keyboard("۰۹30");
    await expect.element(time).toHaveValue("09:30");
  });

  it("edits minutes after Tab with localized digits", async () => {
    await using _screen = await render(<CustomSnoozeDialog />);
    const time = page.getByLabelText("Time", { exact: true });
    const input = time.element() as HTMLInputElement;
    const hour = input.value.slice(0, 2);
    await clickHour(time);
    await userEvent.keyboard("{Tab}");
    await userEvent.keyboard("۳۰");
    await expect.element(time).toHaveValue(`${hour}:30`);
  });

  it("edits minutes after clicking the minute segment", async () => {
    await using _screen = await render(<CustomSnoozeDialog />);
    const time = page.getByLabelText("Time", { exact: true });
    const input = time.element() as HTMLInputElement;
    const hour = input.value.slice(0, 2);
    const box = input.getBoundingClientRect();
    await userEvent.click(time, { position: { x: 40, y: box.height / 2 } });
    await userEvent.keyboard("۳۰");
    await expect.element(time).toHaveValue(`${hour}:30`);
  });

  it("keeps PM when localized digits replace a 12-hour clock hour", async () => {
    vi.setSystemTime(new Date(2027, 0, 2, 13, 0, 0));
    await using _screen = await render(<CustomSnoozeDialog />);
    const time = page.getByLabelText("Time", { exact: true });
    await expect.element(time).toHaveValue("14:00");
    await clickHour(time);
    await userEvent.keyboard("۰۹");
    const hour12 = new Intl.DateTimeFormat(undefined, { hour: "numeric" }).resolvedOptions().hour12;
    await expect.element(time).toHaveValue(hour12 ? "21:00" : "09:00");
    vi.useRealTimers();
  });
});
