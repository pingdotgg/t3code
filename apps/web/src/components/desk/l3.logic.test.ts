import { describe, expect, it } from "vite-plus/test";

import { amountUsd, l3Reason, type L3Issue } from "./l3.logic";

const issue = (patch: Partial<L3Issue>): L3Issue => ({
  id: "KERNEL-1",
  title: "Escalation",
  url: "https://linear.app/example",
  createdAt: "2026-12-17T10:00:00.000Z",
  amountUsd: null,
  ...patch,
});

describe("l3Reason", () => {
  const now = new Date("2026-12-17T12:00:00.000Z");
  const epoch = new Date("2026-12-01T00:00:00.000Z").getTime();

  it("shows an amount over $30,000", () => {
    expect(amountUsd("swap · $31,000.00 · tron")).toBe(31000);
    expect(l3Reason(issue({ title: "swap · $31,000 · tron", amountUsd: 31000 }), now, epoch)).toBe(
      "amount over 30k",
    );
  });

  it("hides an amount at or under $30,000", () => {
    expect(l3Reason(issue({ amountUsd: 30000 }), now, epoch)).toBeNull();
  });

  it("shows a 42-hour wait only for issues created after the desk epoch", () => {
    const old = issue({ createdAt: "2026-12-14T00:00:00.000Z" });
    expect(l3Reason(old, now, epoch)).toBe("pending over 42h");
    expect(l3Reason(old, now, now.getTime())).toBeNull();
  });
});
