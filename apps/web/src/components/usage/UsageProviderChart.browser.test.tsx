import "~/index.css";

import { formatDayShort } from "@t3tools/shared/usageFormat";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { UsageProviderChart } from "./UsageProviderChart";

const daily = Array.from({ length: 90 }, (_, index) => ({
  day: new Date(Date.UTC(2026, 7, index + 1)).toISOString().slice(0, 10),
  costUsd: index + 1,
  totalTokens: 0,
  byProvider: new Map([["codex" as const, { costUsd: index + 1, totalTokens: 0 }]]),
}));

function chart(length: number) {
  const visible = daily.slice(-length);
  return (
    <div style={{ width: 960 }}>
      <UsageProviderChart
        providers={["codex"]}
        days={visible.map(({ day }) => day)}
        daily={visible}
        hours={[]}
        hourly={[]}
        metric="cost"
        referenceTime={undefined}
        resolution="day"
        timeZone="UTC"
        hour12={false}
      />
    </div>
  );
}

it.each([
  { from: 90, to: 7, before: 67, after: 5 },
  { from: 7, to: 90, before: 5, after: 67 },
])(
  "keeps a stationary hover on the bucket under the pointer from $from to $to days",
  async ({ from, to, before, after }) => {
    await using screen = await render(chart(from));
    const svg = screen.container.querySelector('svg[viewBox="0 0 960 260"]')!;
    const plot = svg.parentElement!;
    const tooltipLabel = () => plot.querySelector(":scope > div > div")?.textContent;
    const labelAt = (length: number, index: number) =>
      formatDayShort(daily.slice(-length)[index]!.day);

    await page.elementLocator(svg).hover({
      position: { x: Math.ceil(plot.getBoundingClientRect().width * 0.75), y: 100 },
    });
    expect(tooltipLabel()).toBe(labelAt(from, before));

    await screen.rerender(chart(to));

    expect(tooltipLabel()).toBe(labelAt(to, after));
  },
);
