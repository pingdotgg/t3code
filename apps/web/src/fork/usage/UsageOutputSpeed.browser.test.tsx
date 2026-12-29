import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { UsageOutputSpeed } from "@t3tools/contracts/usage";
import { useState } from "react";
import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { WorkspacePageContainer } from "~/components/WorkspacePageContainer";
import { UsageOutputSpeedCardView } from "./UsageOutputSpeedCard";

const NOW_MS = Date.parse("2026-12-29T00:45:00.000Z");
const SINCE_MS = NOW_MS - 86_400_000;

const SAMPLE_SPEED: UsageOutputSpeed = {
  engine: "blood",
  sinceMs: SINCE_MS,
  untilMs: NOW_MS,
  prevSinceMs: SINCE_MS - 86_400_000,
  bucketCount: 28,
  tokPerSec: 97.7,
  previousTokPerSec: 59.6,
  percentChange: 63.9,
  sampleCount: 48,
  previousSampleCount: 36,
  totalOutputTokens: 294_500,
  totalDurationMs: 3_014_330,
  points: [
    72.4, 54.1, 88.2, 41.0, 96.5, 112.8, 108.3, 118.4, 71.9, 98.0, 62.5, 115.2, 58.3, 44.8, 109.1,
    89.4, 46.2, 103.5, 65.8, 99.1, 111.7, 52.0, 39.8, 113.4, 68.2, 121.0, 49.5, 97.7,
  ].map((tokPerSec, bucketIndex) => ({
    bucketIndex,
    startMs: SINCE_MS + Math.trunc((bucketIndex * 86_400_000) / 28),
    endMs: SINCE_MS + Math.trunc(((bucketIndex + 1) * 86_400_000) / 28),
    tokPerSec,
    outputTokens: Math.round(tokPerSec * 120),
    durationMs: 120_000,
    samples: 2,
  })),
  byProvider: [
    {
      provider: "antigravity",
      tokPerSec: 104.2,
      previousTokPerSec: 70.0,
      percentChange: 48.9,
      sampleCount: 38,
      previousSampleCount: 30,
      totalOutputTokens: 240_000,
      totalDurationMs: 2_303_263,
      points: [
        {
          bucketIndex: 4,
          startMs: SINCE_MS + 10_000_000,
          endMs: SINCE_MS + 13_000_000,
          tokPerSec: 95.4,
          outputTokens: 95_400,
          durationMs: 1_000_000,
          samples: 18,
        },
        {
          bucketIndex: 20,
          startMs: SINCE_MS + 60_000_000,
          endMs: SINCE_MS + 63_000_000,
          tokPerSec: 111.0,
          outputTokens: 144_600,
          durationMs: 1_303_263,
          samples: 20,
        },
      ],
    },
  ],
};

function Harness({
  provider = null,
  merged = SAMPLE_SPEED,
  isPending = false,
}: {
  readonly provider?: ProviderDriverKind | null;
  readonly merged?: UsageOutputSpeed | null;
  readonly isPending?: boolean;
}) {
  const [windowId, setWindowId] = useState<"24h" | "7d" | "30d">("24h");
  return (
    <WorkspacePageContainer width="expanded" className="p-6">
      <UsageOutputSpeedCardView
        merged={merged}
        isPending={isPending}
        hasError={false}
        provider={provider}
        windowId={windowId}
        onWindowChange={setWindowId}
      />
    </WorkspacePageContainer>
  );
}

describe("UsageOutputSpeedCard", () => {
  it("renders Output speed headline, positive delta pill, violet sparkline, window toggle, and provider filter", async () => {
    await page.viewport(1280, 800);
    document.documentElement.classList.add("dark");
    await using screen = await render(<Harness />);

    await expect.element(screen.getByText("Output speed")).toBeVisible();
    await expect.element(screen.getByText("97.7")).toBeVisible();
    await expect.element(screen.getByText("tok/s")).toBeVisible();
    await expect.element(screen.getByText("64%")).toBeVisible();
    await expect.element(screen.getByText("vs previous")).toBeVisible();

    const spark = document.querySelector('[data-slot="output-speed-sparkline"]');
    expect(spark).not.toBeNull();
    expect(spark?.querySelectorAll("path").length).toBe(2);

    await userEvent.click(screen.getByRole("button", { name: "7d" }));
    await expect
      .element(screen.getByRole("button", { name: "7d" }))
      .toHaveAttribute("aria-pressed", "true");

    // Provider filtering narrows to Antigravity's series.
    await screen.rerender(<Harness provider={ProviderDriverKind.make("antigravity")} />);
    await expect.element(screen.getByText("104.2")).toBeVisible();
    await expect.element(screen.getByText("49%")).toBeVisible();

    // Empty state renders honestly without fabricated numbers.
    await screen.rerender(
      <Harness
        merged={{
          ...SAMPLE_SPEED,
          tokPerSec: null,
          percentChange: null,
          sampleCount: 0,
          points: [],
          byProvider: [],
        }}
      />,
    );
    await expect.element(screen.getByText("--")).toBeVisible();
    await expect.element(screen.getByText(/No timed turns recorded/)).toBeVisible();
  });
});
