import "../../index.css";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import type { UsageSummaryInput } from "@t3tools/contracts";
import { usagePresetWindow, type UsagePeriodSelection } from "@t3tools/shared/usagePayments";
import { render } from "../../../test/render";
import { UsagePeriodControls } from "./UsagePeriodControls";
import { UsagePaymentControls } from "./UsageSubscription";

const saved = vi.hoisted(() => vi.fn(async () => true));
vi.mock(import("../../state/UsageArchiveCoordinator"), async () => {
  const { Atom } = await import("effect/reactivity");
  const { EnvironmentId } = await import("@t3tools/contracts");
  return {
    usagePayments: {
      state: Atom.make({
        book: {},
        id: EnvironmentId.make("machine"),
        label: "Machine",
        targets: [{ id: EnvironmentId.make("machine"), label: "Machine" }],
        writers: [EnvironmentId.make("machine")],
      }),
      select: () => {},
      save: saved,
    },
    UsageArchiveCoordinator: () => null,
  };
});
function Fixture() {
  const [range, setRange] = useState<{ period: UsagePeriodSelection; window: UsageSummaryInput }>(
    () => ({
      period: "year",
      window: usagePresetWindow("year"),
    }),
  );
  const { window } = range;
  return (
    <>
      <UsagePeriodControls
        period={range.period}
        window={window}
        windowLabel={window.sinceDay + " – " + window.untilDay}
        firstDay="2000-01-01"
        shortcutTitle={() => ""}
        selectPreset={(period) => setRange({ period, window: usagePresetWindow(period) })}
        selectRange={(window) => setRange({ period: "custom", window })}
      />
      <UsagePaymentControls month={window.untilDay.slice(0, 7)} />
    </>
  );
}
describe("Usage subscription", () => {
  it("shows custom dates only on demand and edits the monthly payment", async () => {
    await using _screen = await render(<Fixture />);
    const today = usagePresetWindow(7).untilDay;
    const select = page.getByRole("button", { name: "Custom", exact: true });
    const dialog = page.getByRole("dialog", { name: "Select a date range" });
    await expect.element(dialog).not.toBeInTheDocument();
    await select.click();
    await expect.element(dialog).toBeVisible();
    const todayCell = () =>
      page.elementLocator(document.querySelector(`[data-day="${today}"] button`)!);
    await todayCell().click();
    await expect.element(dialog.getByRole("button", { name: "Apply", exact: true })).toBeDisabled();
    await todayCell().click();
    await dialog.getByRole("button", { name: "Apply", exact: true }).click();
    await expect.element(page.getByText(today + " – " + today)).toBeVisible();
    await select.click();
    await todayCell().click();
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect.element(page.getByText(today + " – " + today)).toBeVisible();
    await expect.element(page.getByLabelText("Payment environment")).toHaveValue("machine");
    await page.getByRole("button", { name: "Monthly payments" }).click();
    await page.getByLabelText("Payment month").fill("2026-11");
    await page.getByLabelText("Codex", { exact: true }).fill("30.50");
    await page.getByRole("button", { name: "Save payments" }).click();
    expect(saved).toHaveBeenCalledWith("machine", { "2026-11/codex": 3050 });
  });
});
