import { asOrgAdmin, asSuperadmin, fakeCloud, openPage, refusal } from "../testkit/admin";

import { CabriCodeOrgId } from "@t3tools/contracts/cabricodeCloud";
import { describe, expect, it } from "vite-plus/test";

import { axisTicks, formatUsd, METRICS } from "../lib/usageFormat";
import { AnalyticsPage, exportAnalytics } from "./Analytics";

const orgId = CabriCodeOrgId.make("org_acme");
const counts = { turnCount: 1_234, totalTokens: 12_400_000, estimatedCostUsdMicros: 142_800_000 };
const tokens = {
  inputTokens: 400_000,
  outputTokens: 1_000_000,
  cacheReadTokens: 9_000_000,
  cacheWriteTokens: 2_000_000,
};
const quiet = { activeUsers: 0, turnCount: 0, totalTokens: 0, estimatedCostUsdMicros: 0 };
const used = {
  scope: "org",
  days: 7,
  reportingEnabledOrgs: 1,
  totalOrgs: 1,
  totals: {
    activeUsers: 1,
    dormantUsers: 1,
    totalMembers: 2,
    totalTurns: counts.turnCount,
    ...tokens,
    totalTokens: counts.totalTokens,
    estimatedCostUsdMicros: counts.estimatedCostUsdMicros,
  },
  daily: Array.from({ length: 7 }, (_, index) => ({
    date: `2026-12-${23 + index}`,
    ...(index === 6 ? { activeUsers: 1, ...counts } : quiet),
  })),
  byProviderModel: [
    {
      provider: "claude",
      model: "claude-opus-5-6",
      activeUsers: 1,
      turnCount: counts.turnCount,
      ...tokens,
      estimatedCostUsdMicros: counts.estimatedCostUsdMicros,
    },
  ],
  members: [
    {
      userId: "user_grace",
      email: "grace@example.test",
      name: "Grace",
      active: true,
      ...counts,
      lastActiveDate: "2026-12-29",
    },
    {
      userId: "user_dora",
      email: "dora@example.test",
      name: "Dora",
      active: false,
      turnCount: 0,
      totalTokens: 0,
      estimatedCostUsdMicros: 0,
      lastActiveDate: null,
    },
  ],
};
const unused = {
  ...used,
  reportingEnabledOrgs: 0,
  totals: Object.fromEntries(Object.keys(used.totals).map((name) => [name, 0])),
  daily: used.daily.map(({ date }) => ({ date, ...quiet })),
  byProviderModel: [],
  members: [],
};
const open = async (summary: object, url: string, admin = asOrgAdmin) => {
  const cloud = fakeCloud({
    ...admin,
    "GET /v1/admin/analytics/summary": () => Response.json(summary),
  });
  const html = await (await openPage(url, AnalyticsPage)).html();
  const text = html.replaceAll(/<[^>]+>/gu, " ").replaceAll(/\s+/gu, " ");
  return { html, text, queries: cloud.to("GET /v1/admin/analytics/summary").map((c) => c.query) };
};

describe("the analytics page", () => {
  it("shows seats, tokens and cost of the period and org in the address", async () => {
    const { html, text, queries } = await open(used, `/analytics?org=${orgId}&days=7`);
    expect(queries).toEqual([{ orgId, days: "7" }]);
    for (const shown of [
      "Active seats 1 / 2",
      "Dormant seats 1",
      "Total turns 1,234",
      "Total tokens 12.4M",
      "Estimated cost $142.80",
      "claude claude-opus-5-6 1 1,234 400K 1M 9M 2M $142.80",
      "Grace grace@example.test Active 1,234 12.4M $142.80 2026-12-29",
      "Dora dora@example.test Dormant 0 0 $0.00 Never",
    ]) {
      expect(text).toContain(shown);
    }
    expect(html).toContain('aria-valuetext="Dec 29: 1,234"');
    expect(html.match(/fill-primary/gu)).toHaveLength(1);
    expect(html).not.toContain("Organizations → Settings");
  });

  it("says how to opt in, and what stays on the machine, while no org has", async () => {
    const { html, text, queries } = await open(unused, "/analytics", asSuperadmin);
    expect(queries).toEqual([{ days: "30" }]);
    expect(html).toMatch(/<a[^>]*href="\/organizations"[^>]*>Organizations → Settings/u);
    expect(text).toContain("The reports hold no prompts, source code, file paths or thread titles");
    expect(text).toContain("No usage was reported in these 7 days.");
    expect(html).not.toContain('type="range"');
  });

  it("exports what the server wrote, for the same period and org, with the session", async () => {
    const csv = 'record,date\r\ntotal,"a ""quoted"" one"\r\n';
    const cloud = fakeCloud({
      "GET /v1/admin/analytics/export": ({ query }) =>
        query.format === "csv"
          ? new Response(csv, { headers: { "content-type": "text/csv; charset=utf-8" } })
          : refusal("CabriCodeForbiddenError", 403, "The organization is suspended."),
    });
    expect(await exportAnalytics({ format: "csv", orgId, days: 90 })).toBe(csv);
    const [call] = cloud.to("GET /v1/admin/analytics/export");
    expect(call?.query).toEqual({ format: "csv", orgId, days: "90" });
    expect(call?.authorization).toBe("Bearer jwt");
    await expect(exportAnalytics({ format: "json", days: 30 })).rejects.toThrow("suspended");
  });
});

describe("the numbers", () => {
  it("rounds the axis up to steps that fit the largest day", () => {
    expect(axisTicks(0)).toEqual([0]);
    expect(axisTicks(1)).toEqual([0, 1]);
    expect(axisTicks(3)).toEqual([0, 1, 2, 3]);
    expect(axisTicks(1_234)).toEqual([0, 500, 1_000, 1_500]);
    for (const max of [7, 99, 100, 101, 4_321_000, Number.MAX_SAFE_INTEGER]) {
      const ticks = axisTicks(max);
      expect(ticks.at(-1)).toBeGreaterThanOrEqual(max);
      expect(ticks.length).toBeLessThanOrEqual(6);
    }
  });

  it("writes micro-dollars as dollars, and never calls a small cost free", () => {
    expect([0, 1, 5_000, 142_800_000, 1_234_567_890].map(formatUsd)).toEqual([
      "$0.00",
      "<$0.01",
      "$0.01",
      "$142.80",
      "$1,234.57",
    ]);
    const { tick } = METRICS[2];
    expect([0, 250_000, 5_000_000, 12_500_000_000].map(tick)).toEqual([
      "$0",
      "$0.25",
      "$5",
      "$12.5K",
    ]);
  });
});
