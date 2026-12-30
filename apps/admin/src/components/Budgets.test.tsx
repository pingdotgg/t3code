import { asOrgAdmin, AT, buttonTag, fakeCloud, formOf, openPage, refusal } from "../testkit/admin";

import { CabriCodeOrgId } from "@t3tools/contracts/cabricodeCloud";
import { describe, expect, it } from "vite-plus/test";

import { Budgets, createBudget, deleteBudget, updateBudget } from "./Budgets";

const orgId = CabriCodeOrgId.make("org_acme");
const BUDGETS = `/v1/admin/orgs/${orgId}/budgets`;
const org = {
  id: orgId,
  name: "Acme",
  slug: "acme",
  createdAt: AT,
  suspendedAt: null,
  suspendedReason: null,
  memberCount: 2,
  environmentCount: 0,
};
const budget = {
  id: "b_1",
  orgId,
  scopeType: "org",
  scopeId: null,
  scopeLabel: "Acme",
  name: "Everyone",
  monthlyUsdLimitMicros: 100_000_000,
  monthlyTokenLimit: null,
  currentUsdMicros: 42_000_000,
  currentTokens: 900_000,
  percentUsed: 42,
  warnAtPercent: 80,
  softWallEnabled: false,
  enabled: true,
  status: "ok",
  lastWarnMonth: null,
  lastExceededMonth: null,
  createdByUserId: "user_ada",
  createdAt: AT,
  updatedAt: AT,
};
const open = async (budgets: ReadonlyArray<object>, orgs: ReadonlyArray<object> = [org]) => {
  fakeCloud({
    ...asOrgAdmin,
    "GET /v1/admin/orgs": () => Response.json({ orgs }),
    [`GET ${BUDGETS}`]: () => Response.json({ budgets }),
  });
  const html = await (await openPage("/analytics", Budgets)).html();
  return { html, text: html.replaceAll(/<[^>]+>/gu, " ").replaceAll(/\s+/gu, " ") };
};

describe("the budgets of an org", () => {
  it("show how far each limit is, whom it covers and when it last alerted", async () => {
    const { html, text } = await open([
      budget,
      {
        ...budget,
        id: "b_2",
        scopeType: "team",
        scopeId: "t_1",
        scopeLabel: "Platform",
        name: "Platform team",
        monthlyTokenLimit: 1_000_000,
        softWallEnabled: true,
        percentUsed: 90,
        status: "warning",
        lastExceededMonth: "2026-11",
        lastWarnMonth: "2026-12",
      },
      {
        ...budget,
        id: "b_3",
        scopeType: "user",
        scopeId: "user_ada",
        scopeLabel: "ada@example.test",
        name: "Ada",
        monthlyUsdLimitMicros: 20_000_000,
        percentUsed: 210,
        status: "exceeded",
        lastWarnMonth: "2026-12",
        lastExceededMonth: "2026-12",
      },
      { ...budget, id: "b_4", name: "Paused", enabled: false },
    ]);
    for (const shown of [
      "Everyone Org On track $42.00 of $100.00 42% Warns at 80% · No alert yet",
      "Platform team Team: Platform Soft wall Nearly used up",
      "900K tokens of 1M tokens 90% Warns at 80% · Last alert: nearly used up, 2026-12",
      "Ada User: ada@example.test Used up $42.00 of $20.00 210%",
      "Last alert: used up, 2026-12",
      "Paused Org Off",
    ]) {
      expect(text).toContain(shown);
    }
    const bars = html.match(/<div role="progressbar".*?<\/div>/gu) ?? [];
    // Most used up first.
    const [red, , amber, neutral] = bars;
    expect(neutral).toMatch(/bg-muted-foreground.*width:42%/u);
    expect(amber).toMatch(/bg-warning.*width:90%/u);
    expect(red).toMatch(/aria-valuenow="100".*bg-destructive.*width:100%/u);
    expect(html).toMatch(/<a[^>]*href="\/integrations"[^>]*>Integrations → Webhooks/u);
  });

  it("wait for an org to be chosen, and cannot change while it is suspended", async () => {
    const two = await open([], [org, { ...org, id: "org_b", name: "B" }]);
    expect(two.text).toContain("A budget belongs to one organization.");
    const suspended = await open([budget], [{ ...org, suspendedAt: AT }]);
    for (const name of ["Edit Everyone", "Delete Everyone"]) {
      expect(buttonTag(suspended.html, name)).toContain("disabled");
    }
  });

  it("are saved with dollars as whole micro-dollars and an empty limit as none", async () => {
    const at = `${BUDGETS}/b_1`;
    const cloud = fakeCloud({
      [`POST ${BUDGETS}`]: () => Response.json(budget),
      [`PATCH ${at}`]: () => refusal("CabriCodeValidationError", 400, "Set at least one limit."),
      [`DELETE ${at}`]: () => new Response(null, { status: 204 }),
    });
    const typed = { name: " Everyone ", usd: "1234.56", tokens: "", warnAtPercent: "80" };
    const sent = {
      name: "Everyone",
      monthlyUsdLimitMicros: 1_234_560_000,
      monthlyTokenLimit: null,
      warnAtPercent: 80,
    };
    await createBudget(orgId, formOf({ ...typed, scopeType: "org", enabled: "on" }));
    await createBudget(
      orgId,
      formOf({ ...typed, scopeType: "team", scopeId: "t_1", softWallEnabled: "on" }),
    );
    expect(cloud.to(`POST ${BUDGETS}`).map(({ body }) => body)).toEqual([
      { ...sent, scopeType: "org", scopeId: null, softWallEnabled: false, enabled: true },
      { ...sent, scopeType: "team", scopeId: "t_1", softWallEnabled: true, enabled: false },
    ]);
    const params = { orgId, budgetId: "b_1" };
    await expect(updateBudget(params, formOf({ ...typed, usd: "" }))).rejects.toThrow(
      "Set at least one limit.",
    );
    expect(cloud.to(`PATCH ${at}`)[0]?.body).toMatchObject({ monthlyUsdLimitMicros: null });
    await deleteBudget(params);
    expect(cloud.to(`DELETE ${at}`)).toHaveLength(1);
  });
});
