import { RunId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { ComposerBanner } from "./ComposerBanner";
import { ComposerBannerStack } from "./ComposerBannerStack";
import { ComposerStashBadge } from "./ComposerStashBadge";
import { useUsageLimitRecoveryBannerItem } from "./UsageLimitRecoveryBanner";

function UsageLimitBannerFixture() {
  const stoppedAt = new Date(2026, 9, 20, 12, 0);
  const resetAt = new Date(2026, 9, 21, 17, 30).toISOString();
  const runId = RunId.make("run-1");
  const item = useUsageLimitRecoveryBannerItem({
    runId,
    errorCode: null,
    resetAt,
    stoppedAt: stoppedAt.toISOString(),
    settled: false,
    requestPending: false,
    snoozedUntil: null,
    recovery: { runId, resetAt, autoResume: true },
    timestampFormat: "24-hour",
    onChange: async () => {},
  });
  return <ComposerBannerStack items={item ? [item] : []} />;
}

it("keeps usage-limit actions inside a narrow banner beside the stash tab, with one details button", async () => {
  const stoppedAt = new Date(2026, 9, 20, 12, 0);
  using _now = vi.spyOn(Date, "now").mockReturnValue(stoppedAt.getTime());
  await using screen = await render(
    <div className="[--chat-composer-drawer-inset:1.375rem]" style={{ width: 200 }}>
      <ComposerBanner.Dock>
        <ComposerBanner.Column>
          <UsageLimitBannerFixture />
        </ComposerBanner.Column>
        <ComposerStashBadge count={1} menuOpen={false} pulseKey={0} onToggleMenu={() => {}} />
      </ComposerBanner.Dock>
    </div>,
  );

  await expect.element(screen.getByText("Cancel auto-resume")).toBeVisible();
  await vi.waitFor(() => {
    const banner = screen.getByRole("alert").element().getBoundingClientRect();
    for (const label of ["Cancel auto-resume", "Snooze until reset"]) {
      const action = screen.getByRole("button", { name: label }).element().getBoundingClientRect();
      expect(action.left).toBeGreaterThanOrEqual(banner.left - 0.5);
      expect(action.right).toBeLessThanOrEqual(banner.right + 0.5);
    }
    expect(screen.getByRole("button", { name: /^Show (full title|details)/ }).all()).toHaveLength(
      1,
    );
  });
});
