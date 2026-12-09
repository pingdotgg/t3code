import { describe, expect, it } from "vite-plus/test";

import {
  dailyPageSearchFromUrl,
  dailyUpdated,
  itemSegments,
  parseDailySummary,
  plainLine,
  standupText,
  type DailySummary,
} from "./dailySummary.logic";

// The shape the daily-update skill saves (`latest.md` and `latest.json`), with made-up content.
const MARKDOWN = `# Daily update, Tue 17 Nov 2026

**Sprint 8 update (Fri 13 Nov)**
- Search (#906): merged and in develop.
- Chat evidence (#1154): review fixes are local, not pushed.

---

## Details

### Window and sources
- Window: Fri 13 Nov to Tue 17 Nov.
`;

const RECORD = JSON.stringify({
  date: "2026-11-17",
  generated_at: "2026-11-17T11:00:00+05:30",
  stories: [
    {
      id: 906,
      title: "Search",
      done: [{ text: "Merged and in develop.", pushed: true }],
      in_progress: [],
      blocked: [],
      next: [],
    },
    {
      id: 1154,
      title: "Chat evidence",
      done: [],
      in_progress: [{ text: "Review fixes are local, not pushed." }],
      blocked: [{ text: "Waiting on QA for the Dev check.", waiting_on: "QA" }],
      next: [],
    },
  ],
  local_work: ["Wrote the release notes draft."],
  new_items: [{ id: 1229, type: "Task", title: "Smoke test on Dev", needs_clarification: true }],
});

describe("parseDailySummary", () => {
  it("takes the 30-second part above the rule and buckets from the JSON record", () => {
    const summary = parseDailySummary(MARKDOWN, RECORD);
    expect(summary.title).toBe("Daily update, Tue 17 Nov 2026");
    expect(summary.lines).toEqual([
      "**Sprint 8 update (Fri 13 Nov)**",
      "- Search (#906): merged and in develop.",
      "- Chat evidence (#1154): review fixes are local, not pushed.",
    ]);
    expect(summary.groups).toEqual({
      done: ["Search (#906): Merged and in develop."],
      inProgress: [
        "Chat evidence (#1154): Review fixes are local, not pushed.",
        "Wrote the release notes draft.",
      ],
      new: ["#1229 Smoke test on Dev (needs clarification)"],
      blocked: ["Chat evidence (#1154): Waiting on QA for the Dev check."],
    });
    expect(summary.generatedAt).toBe("2026-11-17T11:00:00+05:30");
    expect(summary.date).toBe("2026-11-17");
  });

  it("falls back to the update's own bucket bullets without a readable record", () => {
    const summary = parseDailySummary(
      "**Update**\n- Done: login fix (#12)\n- In progress: search\n- Blocked / needs a decision: API keys\n- Next: tests",
      "{not json",
    );
    expect(summary.groups).toEqual({
      done: ["login fix (#12)"],
      inProgress: ["search"],
      new: [],
      blocked: ["API keys"],
    });
    expect(summary.generatedAt).toBeNull();
  });
});

describe("itemSegments", () => {
  it("splits out each #id and leaves entities and words alone", () => {
    expect(itemSegments("Search (#906) and it&#39;s C#9, then #1154")).toEqual([
      { kind: "text", text: "Search (" },
      { kind: "item", text: "#906", id: "906" },
      { kind: "text", text: ") and it&#39;s C#9, then " },
      { kind: "item", text: "#1154", id: "1154" },
    ]);
  });
});

describe("plainLine", () => {
  it("drops bullets and emphasis", () => {
    expect(plainLine("- **Bold** and `code`")).toBe("Bold and code");
  });
});

describe("standupText", () => {
  it("writes each non-empty group under its heading", () => {
    const summary = parseDailySummary(MARKDOWN, RECORD);
    const text = standupText(summary, {
      done: "Done",
      inProgress: "In progress",
      new: "New",
      blocked: "Blocked",
    });
    expect(text.startsWith("Daily update, Tue 17 Nov 2026\n\nDone\n- Search (#906)")).toBe(true);
    expect(text).toContain("Blocked\n- Chat evidence (#1154): Waiting on QA");
  });
});

describe("dailyUpdated", () => {
  const summary = (generatedAt: string | null, date: string | null): DailySummary => ({
    title: null,
    lines: [],
    groups: { done: [], inProgress: [], new: [], blocked: [] },
    generatedAt,
    date,
  });
  const now = new Date(2026, 11, 4, 15, 0);

  it("gives a time for an update written today, and the day for an earlier one", () => {
    const morning = new Date(2026, 11, 4, 9, 5);
    expect(dailyUpdated(summary(morning.toISOString(), null), now)).toEqual({
      kind: "today",
      at: morning,
    });
    const before = new Date(2026, 11, 3, 9, 5);
    expect(dailyUpdated(summary(before.toISOString(), null), now)).toEqual({
      kind: "earlier",
      at: before,
    });
  });

  it("falls back to the day saved for, then to nothing", () => {
    expect(dailyUpdated(summary("not a time", "2026-12-03"), now)).toEqual({
      kind: "day",
      day: "2026-12-03",
    });
    expect(dailyUpdated(summary(null, null), now)).toEqual({ kind: "none" });
    expect(dailyUpdated(null, now)).toEqual({ kind: "none" });
  });
});

describe("dailyPageSearchFromUrl", () => {
  it("keeps the project, a well-formed day and standup mode", () => {
    expect(
      dailyPageSearchFromUrl({
        environmentId: "env-1",
        projectId: "web",
        date: "2026-12-03",
        standup: "true",
      }),
    ).toEqual({ environmentId: "env-1", projectId: "web", date: "2026-12-03", standup: true });
  });

  it("drops a malformed day and any other standup value", () => {
    expect(dailyPageSearchFromUrl({ date: "../etc", standup: "yes" })).toEqual({});
    expect(dailyPageSearchFromUrl({ standup: true })).toEqual({ standup: true });
  });
});
