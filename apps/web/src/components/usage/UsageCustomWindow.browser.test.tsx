import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";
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
    await expect.element(start).toHaveValue("00:00");
    await expect.element(end).toHaveValue("00:00");
    await expect.element(save).toBeDisabled();

    await end.fill("08:45");
    await save.click();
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
    await expect.element(end).toHaveValue("08:45");
    await end.fill("09:15");
    await screen.getByRole("button", { name: "Cancel" }).click();
    await expect.element(screen.getByRole("status").filter({ hasText: saved })).toBeVisible();
  } finally {
    vi.useRealTimers();
  }
});
