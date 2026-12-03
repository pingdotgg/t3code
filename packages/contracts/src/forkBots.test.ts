import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { type ForkBotItem, forkBotReport, forkBotShellReport } from "./forkBots.ts";

const NOW = DateTime.makeUnsafe("2026-12-03T12:00:00.000Z");
const item = (id: string, kind: ForkBotItem["kind"], due?: string): ForkBotItem => ({
  id,
  kind,
  summary: id,
  ...(due === undefined ? {} : { due }),
});

describe("forkBotReport", () => {
  it("reads asks, owed and due from the items when it has them", () => {
    const report = forkBotReport(
      {
        asks: 9,
        owed: 9,
        due: false,
        status: "Three for you",
        items: [item("A", "decide"), item("B", "do", "2026-12-05T10:00:00Z"), item("C", "do")],
      },
      NOW,
    );
    expect(report).toMatchObject({ asks: 1, owed: 2, due: true });
    expect(forkBotShellReport(report)).not.toHaveProperty("items");
  });

  it("keeps a count-only report as sent, and calls a later date not due", () => {
    expect(forkBotReport({ asks: 2, owed: 1, due: true, status: "" }, NOW)).toMatchObject({
      asks: 2,
      owed: 1,
      due: true,
    });
    expect(
      forkBotReport(
        { asks: 0, due: false, status: "", items: [item("A", "do", "2026-12-09")] },
        NOW,
      ).due,
    ).toBe(false);
    // Due at the end of Dec 4: 36 hours out, so within 48.
    expect(
      forkBotReport(
        { asks: 0, due: false, status: "", items: [item("A", "do", "2026-12-04")] },
        NOW,
      ).due,
    ).toBe(true);
  });
});
