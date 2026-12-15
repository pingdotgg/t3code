import type { ServerProviderUsageLimits } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { providerUsageBars } from "./ProviderUsageBars.logic";

const checkedAt = "2026-10-30T11:59:00.000Z";

// Claude: account windows plus a model-scoped weekly window, in the order the server sends them
// when the scoped one comes first.
const claude: ServerProviderUsageLimits = {
  checkedAt,
  windows: [
    { id: "seven_day_opus", kind: "weekly", label: "Opus", usedPercent: 90 },
    { id: "five_hour", kind: "session", label: "Session", usedPercent: 5 },
    {
      id: "seven_day",
      kind: "weekly",
      label: "Weekly",
      usedPercent: 40,
      resetsAt: "2026-11-02T00:00:00.000Z",
    },
  ],
};

// Antigravity: every window belongs to one model family, none covers the whole account.
const antigravity: ServerProviderUsageLimits = {
  checkedAt,
  windows: [
    { id: "gemini-5h", kind: "session", label: "Session", usedPercent: 10 },
    { id: "gemini-weekly", kind: "weekly", label: "Weekly", usedPercent: 20 },
    { id: "3p-5h", kind: "session", label: "Claude and GPT session", usedPercent: 95 },
    { id: "3p-weekly", kind: "weekly", label: "Claude and GPT weekly", usedPercent: 50 },
  ],
};

// Codex: positional ids.
const codex: ServerProviderUsageLimits = {
  checkedAt,
  windows: [
    { id: "primary", kind: "session", label: "Session", usedPercent: 12 },
    { id: "secondary", kind: "weekly", label: "Weekly", usedPercent: 30 },
  ],
};

describe("providerUsageBars", () => {
  it("picks Claude's account windows over a model-scoped one", () => {
    const bars = providerUsageBars(claude, true);
    expect(bars?.session).toEqual({
      kind: "session",
      label: "Session",
      percent: 5,
      resetsAt: undefined,
    });
    expect(bars?.weekly).toEqual({
      kind: "weekly",
      label: "Weekly",
      percent: 40,
      resetsAt: "2026-11-02T00:00:00.000Z",
    });
  });

  it("reads Codex's positional windows", () => {
    const bars = providerUsageBars(codex, true);
    expect(bars?.session?.percent).toBe(12);
    expect(bars?.weekly?.percent).toBe(30);
  });

  it("shows nothing for Antigravity, whose buckets each cover one model family", () => {
    expect(providerUsageBars(antigravity, true)).toBeNull();
  });

  it("skips OpenCode's Go plan windows, which apply only to Go models", () => {
    const opencode: ServerProviderUsageLimits = {
      checkedAt,
      windows: [
        { id: "go_rolling", kind: "session", label: "Go session", usedPercent: 70 },
        { id: "go_weekly", kind: "weekly", label: "Go weekly", usedPercent: 20 },
      ],
    };
    expect(providerUsageBars(opencode, true)).toBeNull();
  });

  it("shows what is left when the setting displays remaining", () => {
    expect(providerUsageBars(claude, false)?.session?.percent).toBe(95);
  });

  it("returns null without a reading", () => {
    expect(providerUsageBars(undefined, true)).toBeNull();
    expect(providerUsageBars({ ...claude, windows: [] }, true)).toBeNull();
  });
});
