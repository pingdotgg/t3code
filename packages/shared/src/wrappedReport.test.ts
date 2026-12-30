import type { WrappedHistory } from "@t3tools/contracts/wrapped";
import { describe, expect, it } from "vite-plus/test";

import { buildWrappedReport, wrappedProviderFamily } from "./wrappedReport.ts";

const AT = Date.parse("2026-10-05T12:00:00.000Z");

const history = (
  family: WrappedHistory["prompts"][number]["f"],
  flags: Pick<WrappedHistory, "familyByProvider">,
): WrappedHistory => ({
  threads: ["thread"],
  models: [{ name: "Opus 5.5", family: "claude" }],
  prompts: Array.from({ length: 200 }, (_, index) => ({
    t: 0,
    at: AT + index * 60_000,
    f: family,
    m: 0,
  })),
  settled: [],
  turns: [],
  tasks: [],
  spend: { since: AT, items: [{ t: 0, m: 0, d: "opencode", usd: 50 }], byDay: [[0, AT, 50]] },
  ...flags,
});

describe("buildWrappedReport", () => {
  it.each([
    ["a provider", history("opencode", { familyByProvider: 1 })],
    ["a model, from an older server", history("claude", {})],
  ])("does not set prompts against their own spend when sorted by %s", (_, year) => {
    const { spend } = buildWrappedReport([year], "UTC");
    expect(spend?.models[0]?.model.family).toBe("claude");
    expect(spend?.contrast).toBeUndefined();
  });
});

describe("wrappedProviderFamily", () => {
  it("leaves Antigravity to its model, because its family is shown as Gemini", () => {
    expect(wrappedProviderFamily("opencode")).toBe("opencode");
    expect(wrappedProviderFamily("antigravity")).toBeUndefined();
  });
});
