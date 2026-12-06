import "../../index.css";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import {
  EnvironmentId,
  USAGE_CONTRACT_VERSION,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts";
import { usagePresetWindow, type UsagePeriodSelection } from "@t3tools/shared/usagePayments";
import { mergeUsage } from "@t3tools/shared/usageMerge";
import { render } from "../../../test/render";
import { UsagePeriodControls } from "./UsagePeriodControls";
import { UsageReport } from "./UsageReport";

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
  const environmentId = EnvironmentId.make("machine");
  const summary: UsageSummary = {
    ...window,
    readAt: "2026-11-27T12:00:00Z",
    buckets: [],
    sources: [],
    contractVersion: USAGE_CONTRACT_VERSION,
    scanDurationMs: 0,
    pricing: { status: "unavailable", source: "fixture", fetchedAt: null, knownModels: 0 },
  };
  const env = {
    environmentId,
    label: "Machine",
    pinned: false,
    isConnected: true,
    isPending: false,
    canReadDiagnostics: true,
    accessRequests: [],
    error: null,
    summary,
  };
  return (
    <>
      <UsagePeriodControls
        period={range.period}
        window={window}
        windowLabel={window.sinceDay + " – " + window.untilDay}
        report
        firstDay="2000-01-01"
        shortcutTitle={() => ""}
        selectPreset={(period) => setRange({ period, window: usagePresetWindow(period) })}
        selectRange={(window) => setRange({ period: "custom", window })}
      />
      <UsageReport
        report
        window={window}
        environments={[env]}
        selection={null}
        hidden={new Set()}
        merged={mergeUsage([env], USAGE_CONTRACT_VERSION)}
        ready
        hour12={false}
      />
    </>
  );
}
describe("Usage report", () => {
  it("shows custom dates only on demand and edits the monthly payment through Subscription", async () => {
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
    await page.getByRole("button", { name: "Subscription", exact: true }).click();
    await expect.element(page.getByLabelText("Payment environment")).toHaveValue("machine");
    await page.getByRole("button", { name: "Monthly payments" }).click();
    await page.getByLabelText("Payment month").fill("2026-11");
    await page.getByLabelText("Codex", { exact: true }).fill("30.50");
    await page.getByRole("button", { name: "Save payments" }).click();
    expect(saved).toHaveBeenCalledWith("machine", { "2026-11/codex": 3050 });
  });
});
