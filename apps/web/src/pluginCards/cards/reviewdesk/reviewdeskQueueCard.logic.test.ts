import type { ReviewdeskQueueCardData, ReviewdeskQueueRow } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  hiddenRowCount,
  queueTitle,
  readAgeLabel,
  rowAgeIso,
  rowMeta,
  rowTurn,
} from "./reviewdeskQueueCard.logic";

const replied = {
  ref: "group/app!51",
  title: "Retry card auth on timeout",
  url: "https://gitlab.example.com/group/app/-/merge_requests/51",
  role: "author",
  turn: { who: "you", name: "Biruk" },
  why: { text: "Tove replied on your thread", at: "2026-12-03T12:03:00Z" },
  ballSince: "2026-12-03T12:00:00Z",
} as const satisfies ReviewdeskQueueRow;

const waiting = {
  ...replied,
  role: "reviewer",
  turn: { who: "them", name: "Tove" },
  why: { text: "Requested a re-review", at: null },
} as const satisfies ReviewdeskQueueRow;

const withoutReason = { ...replied, why: null, turn: null };
const readAt = "2026-12-03T12:04:00Z";
const now = Date.parse("2026-12-03T12:05:00Z");
const empty = {
  status: "ok",
  rows: [],
  total: 0,
  readAt,
} as const satisfies ReviewdeskQueueCardData;
const capped = { ...empty, rows: Array.from({ length: 50 }, () => replied), total: 60 };

describe("rowAgeIso", () => {
  it("uses the reason timestamp even when the turn began at a different time", () => {
    expect(rowAgeIso(replied)).toBe("2026-12-03T12:03:00Z");
  });

  it("falls back to the turn timestamp when the reason has no timestamp", () => {
    expect(rowAgeIso(waiting)).toBe("2026-12-03T12:00:00Z");
  });

  it("falls back to the turn timestamp when there is no reason", () => {
    expect(rowAgeIso(withoutReason)).toBe("2026-12-03T12:00:00Z");
  });
});

describe("rowTurn", () => {
  it("returns you instead of the signed-in person's name", () => {
    expect(rowTurn(replied)).toBe("you");
  });

  it("returns the other person's name as the waiting target", () => {
    expect(rowTurn(waiting)).toEqual({ waitingOn: "Tove" });
  });

  it("returns null for an unassigned turn", () => {
    expect(rowTurn(withoutReason)).toBeNull();
  });
});

describe("rowMeta", () => {
  it("keeps the ref and reason in order and appends only the formatted reason age on your turn", () => {
    expect(rowMeta(replied, now)).toBe("group/app!51 · Tove replied on your thread · 2m ago");
  });

  it("preserves punctuation and casing in a reason and puts the waiting name before the age", () => {
    expect(
      rowMeta(
        { ...waiting, why: { ...waiting.why, text: "Requested a re-review · CI is GREEN" } },
        now,
      ),
    ).toBe("group/app!51 · Requested a re-review · CI is GREEN · waiting on Tove · 5m ago");
  });

  it("omits both the reason and waiting name when absent, without an extra separator", () => {
    expect(rowMeta(withoutReason, now)).toBe("group/app!51 · 5m ago");
  });
});

describe("hiddenRowCount", () => {
  it("reports the 10 rows hidden by the 50-row cap when the total is 60", () => {
    expect(hiddenRowCount(capped)).toBe(10);
  });

  it("reports one more for the first total above the cap", () => {
    expect(hiddenRowCount({ ...capped, total: 51 })).toBe(1);
  });

  it("reports zero when all 50 rows are visible", () => {
    expect(hiddenRowCount({ ...capped, total: 50 })).toBe(0);
  });

  it("reports zero for an empty queue", () => {
    expect(hiddenRowCount(empty)).toBe(0);
  });

  it("clamps the remainder to zero if the total trails the visible count", () => {
    expect(hiddenRowCount({ ...empty, rows: [replied] })).toBe(0);
  });
});

describe("queueTitle", () => {
  it("shows Your turn and the count even for just one row", () => {
    expect(queueTitle({ ...empty, rows: [replied], total: 1 })).toBe("Your turn · 1");
  });

  it("shows the full total even when some rows are hidden", () => {
    expect(queueTitle(capped)).toBe("Your turn · 60");
  });

  it("shows the empty heading for an ok queue with no rows", () => {
    expect(queueTitle(empty)).toBe("Nothing waiting on you");
  });

  it("shows the failure heading for a failed read with no rows", () => {
    expect(queueTitle({ ...empty, status: "failed" })).toBe("Could not read reviewdesk");
  });
});

describe("readAgeLabel", () => {
  it("shows a settled read's age with one 'ago'", () => {
    expect(readAgeLabel(readAt, now)).toBe("read 1m ago");
  });

  it("says read just now when the read has just settled", () => {
    expect(readAgeLabel("2026-12-03T12:05:00Z", now)).toBe("read just now");
  });

  it("omits the read label if its timestamp cannot be parsed", () => {
    expect(readAgeLabel("invalid", now)).toBe("");
  });
});
