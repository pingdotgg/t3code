import type { ForkBotQueueEntry } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  forkBotQueueDueState,
  formatForkBotQueueDue,
  sortForkBotQueue,
} from "./ForkBotQueue.logic";

const entry = (id: string, kind: "decide" | "do", due?: string): ForkBotQueueEntry => ({
  threadId: `thread:${id}`,
  botId: "cfo",
  item: { id, kind, summary: id, ...(due === undefined ? {} : { due }) },
});

describe("sortForkBotQueue", () => {
  it("puts every decision before any act, each by due date with undated last", () => {
    const sorted = sortForkBotQueue([
      entry("do-undated", "do"),
      entry("do-late", "do", "2026-12-20"),
      entry("decide-undated", "decide"),
      entry("do-soon", "do", "2026-12-04"),
      entry("decide-late", "decide", "2026-12-10"),
      entry("decide-soon", "decide", "2026-12-04T15:00:00Z"),
    ]);
    expect(sorted.map((queued) => queued.item.id)).toEqual([
      "decide-soon",
      "decide-late",
      "decide-undated",
      "do-soon",
      "do-late",
      "do-undated",
    ]);
  });
});

describe("due dates", () => {
  const now = Date.parse("2026-12-03T12:00:00Z");

  it("reads overdue, within 48 hours, or later", () => {
    expect(forkBotQueueDueState("2026-12-02", now)).toBe("overdue");
    // A bare date runs to the end of its day, so today is not overdue yet.
    expect(forkBotQueueDueState("2026-12-03", now)).toBe("soon");
    expect(forkBotQueueDueState("2026-12-05T11:00:00Z", now)).toBe("soon");
    expect(forkBotQueueDueState("2026-12-09", now)).toBe("later");
  });

  it("shows a bare date as the day the bot named", () => {
    expect(formatForkBotQueueDue("2026-12-05", "en-US")).toBe("Dec 5");
  });
});
