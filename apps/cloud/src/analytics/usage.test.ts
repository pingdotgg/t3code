import type { CabriCodeAnalyticsSummary } from "@t3tools/contracts/cabricodeAdmin";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { analyticsCsv } from "../admin/analyticsExport.ts";
import { user } from "../persistence/auth-schema.ts";
import { rateLimits, usageRollups } from "../persistence/schema.ts";
import {
  type Cloud,
  type CloudUser,
  epochSeconds,
  isoTime,
  makeMachine,
  startCloud,
} from "../testkit/cloudServer.ts";

let cloud: Cloud;
let root: CloudUser;
let owner: CloudUser;
let member: CloudUser;
let quiet: CloudUser;
let banned: CloudUser;
/** The owner's machine, with its own credential. */
let machine: { readonly environmentId: string; readonly api: CloudUser["api"] };

const day = (offset = 0) => isoTime(epochSeconds() + offset * 86_400).slice(0, 10);
const bucket = (overrides: object = {}) => ({
  bucketDate: day(),
  provider: "claude",
  model: "claude-opus-5-6",
  turnCount: 2,
  inputTokens: 100,
  outputTokens: 50,
  cacheReadTokens: 30,
  cacheWriteTokens: 20,
  estimatedCostUsdMicros: 1_500_000,
  ...overrides,
});
const report = (...buckets: ReadonlyArray<object>) =>
  machine.api("POST", "/v1/usage/report", { buckets });
const optIn = async (usageReportingEnabled: boolean) => {
  const path = `/v1/admin/orgs/${owner.orgId}/settings`;
  expect((await owner.api("PATCH", path, { usageReportingEnabled })).status).toBe(200);
};
const stored = () => cloud.db.select().from(usageRollups);
const summary = async (by: CloudUser, query: string): Promise<CabriCodeAnalyticsSummary> => {
  const reply = await by.api("GET", `/v1/admin/analytics/summary?${query}`);
  expect(reply.status, reply.text).toBe(200);
  return reply.json;
};

beforeAll(async () => {
  cloud = await startCloud({ allowPublicSignup: true });
  [root, owner, member, quiet, banned] = (await Promise.all(
    ["Root", "Olive", "Mia", "Quin", "Ben"].map((name) => cloud.signUp(name)),
  )) as [CloudUser, CloudUser, CloudUser, CloudUser, CloudUser];
  await cloud.db.update(user).set({ role: "superadmin" }).where(eq(user.id, root.id));
  for (const who of [member, quiet, banned]) await cloud.join(owner, who, "member");
  await cloud.db.update(user).set({ banned: true }).where(eq(user.id, banned.id));
  const linked = makeMachine();
  const { environmentCredential } = await cloud.link(owner, linked);
  machine = {
    environmentId: linked.environmentId,
    api: cloud.client({ authorization: `Bearer ${environmentCredential}` }),
  };
});
beforeEach(async () => {
  await cloud.db.delete(usageRollups);
  await cloud.db.delete(rateLimits);
  await optIn(true);
});
afterAll(() => cloud.stop());

describe("reporting usage", () => {
  it("keeps nothing until the org opts in, and nothing new once it opts out", async () => {
    await optIn(false);
    expect((await report(bucket())).json).toEqual({ accepted: 0, reportingEnabled: false });
    expect(await stored()).toEqual([]);

    await optIn(true);
    expect((await report(bucket())).json).toEqual({ accepted: 1, reportingEnabled: true });
    await optIn(false);
    await report(bucket({ turnCount: 9 }));
    expect(await stored()).toMatchObject([
      { orgId: owner.orgId, userId: owner.id, environmentId: machine.environmentId, turnCount: 2 },
    ]);
  });

  it("counts a repeated day once, and never lets a counter fall", async () => {
    await report(bucket());
    await report(bucket());
    // Another scan may see less of a day than the last, or more of one counter alone.
    await report(bucket({ turnCount: 1, outputTokens: 80, estimatedCostUsdMicros: 0 }));
    // The same bucket twice in a report, as from two folders of one provider.
    await report(bucket({ inputTokens: 90 }), bucket({ inputTokens: 120 }));
    expect(await stored()).toMatchObject([
      bucket({ turnCount: 2, inputTokens: 120, outputTokens: 80 }),
    ]);
  });

  it("does not keep a bucket that counts nothing", async () => {
    const empty = {
      turnCount: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      estimatedCostUsdMicros: 0,
    };
    expect((await report(bucket(empty))).json).toEqual({ accepted: 0, reportingEnabled: true });
    expect(await stored()).toEqual([]);
  });

  it("takes real days of the last 90, and tomorrow for a clock ahead of ours", async () => {
    for (const offset of [-90, 0, 1]) {
      const reply = await report(bucket({ bucketDate: day(offset) }));
      expect(reply.status, String(offset)).toBe(200);
    }
    const refused: Record<string, object> = {
      "too old": { bucketDate: day(-91) },
      "too far ahead": { bucketDate: day(2) },
      "February 30": { bucketDate: `${day().slice(0, 4)}-02-30` },
      "month 13": { bucketDate: `${day().slice(0, 4)}-13-01` },
      "a time": { bucketDate: `${day()}T00:00:00Z` },
      "a negative count": { turnCount: -1 },
      "negative tokens": { inputTokens: -1 },
      "a negative cost": { estimatedCostUsdMicros: -1 },
      "a fraction": { outputTokens: 1.5 },
      "more than a safe integer": { cacheReadTokens: 2 ** 53 },
      "more than the column holds": { turnCount: 2 ** 31 },
      "no model": { model: "" },
      "a model that is too long": { model: "m".repeat(129) },
      "a control character": { provider: "cla\u0000ude" },
    };
    for (const [what, overrides] of Object.entries(refused)) {
      // The good one beside it is not kept either.
      const reply = await report(bucket({ model: "other" }), bucket(overrides));
      expect(reply.status, what).toBe(400);
    }
    expect((await report()).status).toBe(400);
    expect((await report(...Array.from({ length: 101 }, () => bucket()))).status).toBe(400);
    expect(await stored()).toHaveLength(3);
  });

  it("has a limit, which other machines do not share", async () => {
    const replies = [];
    for (let sent = 0; sent < 61; sent += 1) replies.push(await report(bucket()));
    expect(replies.slice(0, 60).every(({ status }) => status === 200)).toBe(true);
    expect(replies[60]!.status).toBe(429);
    expect(Number(replies[60]!.headers["retry-after"])).toBeGreaterThan(0);
    const { environmentCredential } = await cloud.link(member, makeMachine());
    const other = cloud.client({ authorization: `Bearer ${environmentCredential}` });
    expect((await other("POST", "/v1/usage/report", { buckets: [bucket()] })).status).toBe(200);
  });
});

describe("the usage summary", () => {
  it("adds up seats, days and models, and leaves no day out", async () => {
    const byMember = { actorUserId: member.id };
    await report(
      bucket(),
      bucket({ ...byMember, bucketDate: day(-2), estimatedCostUsdMicros: 250_000 }),
      bucket({ ...byMember, provider: "codex", model: "gpt-6", turnCount: 1 }),
      // The first day of the window, and the one before it.
      bucket({ bucketDate: day(-6), turnCount: 7 }),
      bucket({ bucketDate: day(-7), turnCount: 1_000 }),
    );
    const week = await summary(owner, "days=7");
    expect(week).toMatchObject({
      scope: "org",
      days: 7,
      reportingEnabledOrgs: 1,
      totalOrgs: 1,
      totals: {
        // The banned account holds no seat.
        activeUsers: 2,
        dormantUsers: 1,
        totalMembers: 3,
        totalTurns: 12,
        inputTokens: 400,
        outputTokens: 200,
        cacheReadTokens: 120,
        cacheWriteTokens: 80,
        totalTokens: 800,
        estimatedCostUsdMicros: 4_750_000,
      },
    });
    expect(week.daily.map(({ date }) => date)).toEqual(
      Array.from({ length: 7 }, (_, index) => day(index - 6)),
    );
    expect(week.daily.map(({ turnCount }) => turnCount)).toEqual([7, 0, 0, 0, 2, 0, 3]);
    expect(week.daily.map(({ activeUsers }) => activeUsers)).toEqual([1, 0, 0, 0, 1, 0, 2]);
    expect(week.daily[6]).toMatchObject({ totalTokens: 400, estimatedCostUsdMicros: 3_000_000 });
    expect(week.byProviderModel).toEqual([
      {
        provider: "claude",
        model: "claude-opus-5-6",
        activeUsers: 2,
        turnCount: 11,
        inputTokens: 300,
        outputTokens: 150,
        cacheReadTokens: 90,
        cacheWriteTokens: 60,
        estimatedCostUsdMicros: 3_250_000,
      },
      expect.objectContaining({ provider: "codex", model: "gpt-6", activeUsers: 1, turnCount: 1 }),
    ]);
    expect(week.members).toMatchObject([
      { userId: owner.id, active: true, turnCount: 9, totalTokens: 400, lastActiveDate: day() },
      { userId: member.id, active: true, turnCount: 3, lastActiveDate: day() },
      { userId: quiet.id, active: false, turnCount: 0, totalTokens: 0, lastActiveDate: null },
    ]);
    for (const [query, days] of [
      ["", 30],
      ["days=90", 90],
    ] as const) {
      const longer = await summary(owner, query);
      expect(longer.daily).toHaveLength(days);
      expect(longer.totals.totalTurns).toBe(1_012);
    }
  });

  it("says when a dormant member was last active, and keeps what people who left have spent", async () => {
    await report(bucket({ actorUserId: member.id, bucketDate: day(-40) }));
    const leaver = await cloud.signUp("Lee");
    await cloud.join(owner, leaver, "member");
    const kept = await report(bucket({ actorUserId: leaver.id }));
    expect(kept.status, kept.text).toBe(200);
    const [row] = (
      (await cloud.db.execute(
        sql`select id from member where user_id = ${leaver.id} and organization_id = ${owner.orgId}`,
      )) as unknown as { rows: ReadonlyArray<{ id: string }> }
    ).rows;
    const left = await owner.api("DELETE", `/v1/admin/orgs/${owner.orgId}/members/${row!.id}`);
    expect(left.status).toBe(204);
    const month = await summary(owner, "days=30");
    expect(month.totals).toMatchObject({ activeUsers: 0, totalMembers: 3, totalTurns: 2 });
    expect(month.members).toContainEqual(
      expect.objectContaining({ userId: member.id, active: false, lastActiveDate: day(-40) }),
    );
    expect(month.members.map(({ userId }) => userId)).not.toContain(leaver.id);
  });

  it("covers every org that is not suspended for a superadmin, and refuses a suspended one", async () => {
    await report(bucket());
    const before = await summary(root, "days=7");
    expect(before).toMatchObject({ scope: "instance", reportingEnabledOrgs: 1 });
    expect(before.totals.totalTurns).toBe(2);
    const path = `/v1/admin/orgs/${owner.orgId}`;
    expect((await root.api("POST", `${path}/suspend`, {})).status).toBeLessThan(300);
    const during = await summary(root, "days=7");
    expect(during).toMatchObject({ reportingEnabledOrgs: 0, totalOrgs: before.totalOrgs - 1 });
    expect(during.totals.totalTurns).toBe(0);
    const named = await root.api("GET", `/v1/admin/analytics/summary?orgId=${owner.orgId}`);
    expect(named.status).toBe(403);
    expect((await root.api("POST", `${path}/unsuspend`)).status).toBeLessThan(300);
  });

  it("stays readable whatever a machine claims", async () => {
    const most = { inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: Number.MAX_SAFE_INTEGER };
    await report(bucket(most), bucket({ ...most, model: "other" }));
    const { totals } = await summary(owner, "days=7");
    expect(totals.totalTokens).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("exports as CSV that no spreadsheet runs, and as the same JSON", async () => {
    await cloud.db
      .update(user)
      .set({ name: '=HYPERLINK("https://evil.test")' })
      .where(eq(user.id, member.id));
    await report(
      ...["=cmd()", "+1", "-1", "@sum(1)"].map((model) => bucket({ model })),
      bucket({ actorUserId: member.id, estimatedCostUsdMicros: 1_000_001 }),
    );
    const csv = await owner.api("GET", "/v1/admin/analytics/export?format=csv&days=7");
    expect(csv.status).toBe(200);
    expect(csv.headers["content-type"]).toBe("text/csv; charset=utf-8");
    expect(csv.headers["content-disposition"]).toContain("cabricode-usage-7d.csv");
    const [header, total, ...lines] = csv.text.trimEnd().split("\r\n");
    expect(header).toMatch(/^record,date,provider,model,/u);
    expect(total).toBe("total,,,,,,,,2,10,500,250,150,100,1000,7.000001,");
    expect(lines.filter((line) => line.startsWith("day,"))).toHaveLength(7);
    for (const model of ["'=cmd()", "'+1", "'-1", "'@sum(1)"]) {
      expect(csv.text).toContain(`\r\nmodel,,claude,${model},`);
    }
    expect(csv.text).toContain(`,"'=HYPERLINK(""https://evil.test"")",active,`);
    expect(csv.text).not.toMatch(/(^|,)"?[=+@-]/mu);

    const json = await owner.api("GET", "/v1/admin/analytics/export?format=json&days=7");
    expect(json.json).toEqual(await summary(owner, "days=7"));
    expect(analyticsCsv(json.json)).toBe(csv.text);
    expect((await owner.api("GET", "/v1/admin/analytics/export?days=7")).status).toBe(400);
    expect((await owner.api("GET", "/v1/admin/analytics/summary?days=8")).status).toBe(400);
  });
});
