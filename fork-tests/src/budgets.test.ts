/**
 * Who may set and see an org's budgets, that members learn of nobody else's spending, and that
 * each alert goes out once a month. The last part needs a PostgreSQL of its own, as TRD.md says
 * under "Lock order", and is skipped without.
 */
import {
  type CloudUser,
  epochSeconds,
  isoTime,
  makeMachine,
} from "@cabricode/cloud/testkit/cloudServer";
import { isSignedWith, startWebhookReceiver } from "@cabricode/cloud/testkit/webhookReceiver";
import * as Effect from "effect/Effect";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { BudgetService, utilization } from "../../apps/cloud/src/analytics/BudgetService.ts";
import { createDatabase } from "../../apps/cloud/src/testkit/realPostgres.ts";
import { done, type Instance, startInstance } from "./instance.ts";

const SERVER = process.env.CABRICODE_TEST_POSTGRES_URL ?? "";
const BUDGET_MIGRATION = "20261229202550";
const REPORT = "/v1/usage/report";
const PUBLIC_ORIGIN = "http://127.0.0.1:8080";
const WARNING = "analytics.budget_warning";
const EXCEEDED = "analytics.budget_exceeded";

const today = () => isoTime(epochSeconds()).slice(0, 10);
const month = () => today().slice(0, 7);
const bucket = (tokens: number, usdMicros = 0, overrides: object = {}) => ({
  bucketDate: today(),
  provider: "claude",
  model: "claude-opus-5-6",
  turnCount: 1,
  inputTokens: tokens,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  estimatedCostUsdMicros: usdMicros,
  ...overrides,
});
const budgetsPath = (orgId: string) => `/v1/admin/orgs/${orgId}/budgets`;
const statusPath = (orgId: string) => `/v1/orgs/${orgId}/budget-status`;
const optIn = (owner: CloudUser) =>
  done(
    owner.api("PATCH", `/v1/admin/orgs/${owner.orgId}/settings`, { usageReportingEnabled: true }),
  );
/** Someone's own usage, from a machine that is linked nowhere. */
const spend = (who: CloudUser, orgId: string, ...buckets: ReadonlyArray<object>) =>
  done(who.api("POST", REPORT, { orgId, environmentId: "laptop", buckets }));

it("rounds down, and takes the limit that is closer", () => {
  const at = (used: number, limit: number, warnAtPercent = 80) =>
    utilization(
      { monthlyUsdLimitMicros: null, monthlyTokenLimit: limit, warnAtPercent },
      { currentUsdMicros: 5, currentTokens: used },
    );
  expect(at(79, 100)).toEqual({ percentUsed: 79, status: "ok" });
  expect(at(80, 100)).toEqual({ percentUsed: 80, status: "warning" });
  expect(at(29, 100, 29)).toEqual({ percentUsed: 29, status: "warning" });
  expect(at(9_999, 10_000)).toEqual({ percentUsed: 99, status: "warning" });
  expect(at(100, 100)).toEqual({ percentUsed: 100, status: "exceeded" });
  expect(at(Number.MAX_SAFE_INTEGER, 1).percentUsed).toBe(Number.MAX_SAFE_INTEGER);
  expect(
    utilization(
      { monthlyUsdLimitMicros: 10, monthlyTokenLimit: 100, warnAtPercent: 80 },
      { currentUsdMicros: 9, currentTokens: 20 },
    ),
  ).toEqual({ percentUsed: 90, status: "warning" });
});

describe("budgets", () => {
  let instance: Instance;
  let owner: CloudUser;
  let admin: CloudUser;
  let mia: CloudUser;
  let max: CloudUser;
  let viewer: CloudUser;
  let outsider: CloudUser;
  let platform: string;
  let design: string;
  const newTeam = async (by: CloudUser, name: string, ...people: ReadonlyArray<CloudUser>) => {
    const path = `/v1/admin/orgs/${by.orgId}/teams`;
    const { id } = (await done(by.api("POST", path, { name }))).json;
    for (const { id: userId } of people) {
      await done(by.api("POST", `${path}/${id}/members`, { userId }));
    }
    return id as string;
  };
  const create = (by: CloudUser, input: object, orgId = owner.orgId) =>
    by.api("POST", budgetsPath(orgId), {
      name: "Budget",
      scopeType: "org",
      monthlyTokenLimit: 1_000,
      ...input,
    });
  const list = async (by: CloudUser = owner) =>
    (await done(by.api("GET", budgetsPath(owner.orgId)))).json.budgets as Array<
      Record<string, any>
    >;
  const noticesFor = async (who: CloudUser) =>
    (await done(who.api("GET", statusPath(owner.orgId)))).json.budgets as Array<
      Record<string, any>
    >;
  const alerts = async () =>
    (
      await instance.rows(
        "select action, target_id from cabricode_audit_logs where action like 'analytics.%'",
      )
    )
      .map(({ action, target_id }) => [action, target_id])
      .toSorted();

  beforeAll(async () => {
    instance = await startInstance({ publicOrigin: PUBLIC_ORIGIN });
    const { cloud } = instance;
    [owner, admin, mia, max, viewer, outsider] = (await Promise.all(
      ["Olive", "Adam", "Mia", "Max", "Vic", "Oscar"].map((name) => cloud.signUp(name)),
    )) as [CloudUser, CloudUser, CloudUser, CloudUser, CloudUser, CloudUser];
    await cloud.join(owner, admin, "admin");
    for (const who of [mia, max]) await cloud.join(owner, who, "member");
    await cloud.join(owner, viewer, "viewer");
    await optIn(owner);
    platform = await newTeam(owner, "Platform", mia);
    design = await newTeam(owner, "Design", max);
  });
  beforeEach(async () => {
    for (const table of ["org_budgets", "usage_rollups", "rate_limits", "webhooks"]) {
      await instance.rows(`delete from cabricode_${table}`);
    }
    await instance.rows(`delete from cabricode_audit_logs where action like 'analytics.%'`);
  });
  afterAll(() => instance.cloud.stop());

  it("are made, changed and deleted by whoever manages the org, and audited", async () => {
    for (const who of [owner, admin, instance.root]) {
      const made = (await done(create(who, { monthlyUsdLimitMicros: 5_000_000 }))).json;
      expect(made).toMatchObject({
        orgId: owner.orgId,
        scopeType: "org",
        scopeId: null,
        monthlyUsdLimitMicros: 5_000_000,
        monthlyTokenLimit: 1_000,
        warnAtPercent: 80,
        softWallEnabled: true,
        enabled: true,
        currentUsdMicros: 0,
        currentTokens: 0,
        percentUsed: 0,
        status: "ok",
        lastWarnMonth: null,
        lastExceededMonth: null,
        createdByUserId: who.id,
      });
      const path = `${budgetsPath(owner.orgId)}/${made.id}`;
      const change = { warnAtPercent: 50, monthlyUsdLimitMicros: null, softWallEnabled: false };
      const changed = (await done(who.api("PATCH", path, change))).json;
      expect(changed).toMatchObject({ ...change, monthlyTokenLimit: 1_000, name: "Budget" });
      expect(await list(who)).toEqual([changed]);
      await done(who.api("DELETE", path));
      expect(await list(who)).toEqual([]);
      const metadata = {
        created: { scopeType: "org", monthlyUsdLimitMicros: 5_000_000 },
        updated: { warnAtPercent: { from: 80, to: 50 } },
        deleted: { name: "Budget" },
      };
      for (const [action, logged] of Object.entries(metadata)) {
        expect((await instance.audit(`budget.${action}`))[0]).toMatchObject({
          orgId: owner.orgId,
          actorUserId: who.id,
          targetId: made.id,
          metadata: logged,
        });
      }
    }
  });

  it("cover a scope of the org once, and need a limit", async () => {
    const theirTeam = await newTeam(outsider, "Theirs");
    const scopes = [
      { scopeType: "org" },
      { scopeType: "team", scopeId: platform },
      { scopeType: "team", scopeId: design },
      { scopeType: "user", scopeId: mia.id },
    ];
    for (const scope of scopes) {
      expect((await create(owner, scope)).status, JSON.stringify(scope)).toBe(200);
      expect((await create(owner, scope)).status, JSON.stringify(scope)).toBe(409);
    }
    expect((await list()).map(({ scopeLabel }) => scopeLabel).toSorted()).toEqual(
      [
        "Design",
        "Platform",
        mia.email,
        (await list()).find((b) => b.scopeId === null)!.scopeLabel,
      ].toSorted(),
    );
    const wrong: ReadonlyArray<readonly [number, object]> = [
      [404, { scopeType: "team", scopeId: theirTeam }],
      [404, { scopeType: "team", scopeId: "not-an-id" }],
      [404, { scopeType: "user", scopeId: outsider.id }],
      [404, { scopeType: "user", scopeId: platform }],
      [400, { scopeType: "team" }],
      [400, { scopeType: "org", scopeId: mia.id }],
      [400, { scopeType: "user", scopeId: max.id, monthlyTokenLimit: null }],
      [400, { scopeType: "user", scopeId: max.id, monthlyTokenLimit: 0 }],
      [400, { scopeType: "user", scopeId: max.id, warnAtPercent: 100 }],
      [400, { scopeType: "user", scopeId: max.id, name: "x".repeat(121) }],
    ];
    for (const [status, input] of wrong) {
      expect((await create(owner, input)).status, JSON.stringify(input)).toBe(status);
    }
    const [budget] = await list();
    const path = `${budgetsPath(owner.orgId)}/${budget!.id}`;
    expect((await owner.api("PATCH", path, { monthlyTokenLimit: null })).status).toBe(400);
    expect(await list()).toHaveLength(4);
  });

  it("are closed to members, to other orgs, and to changes while the org is suspended", async () => {
    const { id } = (await done(create(owner, {}))).json;
    const path = `${budgetsPath(owner.orgId)}/${id}`;
    const statuses = async (by: CloudUser) => [
      (await by.api("GET", budgetsPath(owner.orgId))).status,
      (await create(by, { scopeType: "user", scopeId: mia.id })).status,
      (await by.api("PATCH", path, { name: "Theirs" })).status,
      (await by.api("DELETE", path)).status,
    ];
    // Everyone here owns the org they signed up with, so another org is merely not found.
    for (const who of [mia, viewer, outsider]) {
      expect(await statuses(who), who.email).toEqual([404, 404, 404, 404]);
    }
    const crossed = `${budgetsPath(outsider.orgId)}/${id}`;
    expect((await outsider.api("PATCH", crossed, { name: "Theirs" })).status).toBe(404);

    const { root } = instance;
    await done(root.api("POST", `/v1/admin/orgs/${owner.orgId}/suspend`, {}));
    expect(await statuses(root)).toEqual([200, 409, 409, 409]);
    expect((await mia.api("GET", statusPath(owner.orgId))).status).toBe(404);
    await done(root.api("POST", `/v1/admin/orgs/${owner.orgId}/unsuspend`));
    expect(await list()).toMatchObject([{ id, name: "Budget" }]);
  });

  it("count this month alone, and a team by who is in it", async () => {
    for (const scope of [
      { scopeType: "org" },
      { scopeType: "team", scopeId: platform },
      { scopeType: "user", scopeId: max.id },
    ]) {
      await done(create(owner, { ...scope, monthlyUsdLimitMicros: 1_000 }));
    }
    const [year, now] = month().split("-").map(Number) as [number, number];
    const lastMonth = isoTime(Date.UTC(year, now - 1, 0) / 1_000).slice(0, 10);
    await spend(
      mia,
      owner.orgId,
      bucket(0, 100, { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 }),
      bucket(900, 900, { bucketDate: lastMonth }),
    );
    await spend(max, owner.orgId, bucket(500, 250));
    await instance.rows(
      `insert into cabricode_usage_rollups (org_id, user_id, environment_id, bucket_date, provider, model, input_tokens)
       values ('${outsider.orgId}', '${mia.id}', 'laptop', '${today()}', 'claude', 'opus', 900)`,
    );
    const used = Object.fromEntries(
      (await list()).map((b) => [
        b.scopeType,
        [b.currentTokens, b.currentUsdMicros, b.percentUsed, b.status],
      ]),
    );
    expect(used).toEqual({
      org: [510, 350, 51, "ok"],
      team: [10, 100, 10, "ok"],
      user: [500, 250, 50, "ok"],
    });
    const members = `/v1/admin/orgs/${owner.orgId}/teams/${platform}/members`;
    await done(owner.api("POST", members, { userId: max.id }));
    expect((await list()).find((b) => b.scopeType === "team")).toMatchObject({
      currentTokens: 510,
    });
    await done(owner.api("DELETE", `${members}/${max.id}`));
  });

  it("tell each member of their own org, team and self, and never of anyone else", async () => {
    const ids: Record<string, string> = {};
    for (const [key, scope] of Object.entries({
      platform: { scopeType: "team", scopeId: platform },
      design: { scopeType: "team", scopeId: design },
      mia: { scopeType: "user", scopeId: mia.id },
      max: { scopeType: "user", scopeId: max.id },
    })) {
      ids[key] = (await done(create(owner, { ...scope, name: `Secret ${key}` }))).json.id;
    }
    await spend(mia, owner.orgId, bucket(850));
    await spend(max, owner.orgId, bucket(1_777));

    const forMia = await noticesFor(mia);
    expect(forMia.map(({ budgetId }) => budgetId).toSorted()).toEqual(
      [ids.platform!, ids.mia!].toSorted(),
    );
    expect(forMia.find(({ budgetId }) => budgetId === ids.platform)).toEqual({
      budgetId: ids.platform,
      scopeType: "team",
      scopeLabel: "Platform",
      status: "warning",
      month: month(),
      monthlyUsdLimitMicros: null,
      monthlyTokenLimit: 1_000,
      currentUsdMicros: 0,
      currentTokens: 850,
      percentUsed: 85,
    });
    // Without the ids checked above, any of which may hold "177" by chance.
    const seen = JSON.stringify(forMia.map(({ budgetId: _, ...notice }) => notice));
    for (const theirs of ["Design", "Max", "Secret", "177", max.id, design])
      expect(seen, theirs).not.toContain(theirs);
    expect((await noticesFor(max)).map(({ status }) => status)).toEqual(["exceeded", "exceeded"]);
    // Not even for managing the org: the dashboard is for that.
    for (const who of [owner, admin, viewer]) expect(await noticesFor(who)).toEqual([]);
    for (const who of [outsider, instance.root]) {
      expect((await who.api("GET", statusPath(owner.orgId))).status).toBe(404);
    }

    const all = (await done(create(owner, {}))).json;
    expect(await noticesFor(viewer)).toMatchObject([{ budgetId: all.id, currentTokens: 2_627 }]);
    // Without a soft wall, or switched off, a budget is the administrators' business.
    for (const quiet of [
      { softWallEnabled: false, enabled: true },
      { softWallEnabled: true, enabled: false },
    ]) {
      await done(owner.api("PATCH", `${budgetsPath(owner.orgId)}/${all.id}`, quiet));
      expect(await noticesFor(viewer)).toEqual([]);
    }
  });

  it("take a person's session for their status, and a usage token for the list alone", async () => {
    const { cloud } = instance;
    await done(create(owner, {}));
    const { key } = (await done(mia.auth("POST", "/api/auth/api-key/create", { name: "ci" }))).json;
    const machine = makeMachine(undefined, PUBLIC_ORIGIN);
    const { environmentCredential } = await cloud.link(owner, machine);
    const tokenFor = async (...scopes: ReadonlyArray<string>) =>
      (
        await done(
          owner.api("POST", "/v1/admin/tokens", { orgId: owner.orgId, name: "BI", scopes }),
        )
      ).json.token;
    const usage = await tokenFor("usage:read");
    const as = (credential: string) => cloud.client({ authorization: `Bearer ${credential}` });
    for (const credential of [key, environmentCredential, usage, "nothing"]) {
      expect((await as(credential)("GET", statusPath(owner.orgId))).status).toBe(401);
    }
    const reader = as(usage);
    expect((await done(reader("GET", budgetsPath(owner.orgId)))).json.budgets).toHaveLength(1);
    expect((await reader("GET", budgetsPath(outsider.orgId))).status).toBe(404);
    expect((await reader("POST", budgetsPath(owner.orgId), {})).status).toBe(401);
    const other = as(await tokenFor("audit:read", "members:read", "policies:read"));
    expect((await other("GET", budgetsPath(owner.orgId))).status).toBe(403);
  });

  it("alert once a month when usage crosses each threshold, through signed webhooks", async () => {
    const siem = await startWebhookReceiver();
    const { secret } = (
      await done(
        owner.api("POST", "/v1/admin/webhooks", {
          orgId: owner.orgId,
          name: "PagerDuty",
          url: siem.url,
          events: [WARNING, EXCEEDED],
        }),
      )
    ).json;
    const org = (await done(create(owner, { monthlyUsdLimitMicros: 1_000 }))).json;
    const team = (await done(create(owner, { scopeType: "team", scopeId: platform }))).json;
    const off = (await done(create(owner, { scopeType: "user", scopeId: mia.id, enabled: false })))
      .json;
    await done(create(owner, { scopeType: "user", scopeId: max.id, monthlyTokenLimit: 1 }));

    await spend(mia, owner.orgId, bucket(500));
    expect(await alerts()).toEqual([]);
    await spend(mia, owner.orgId, bucket(500, 800));
    await spend(mia, owner.orgId, bucket(500, 900));
    expect(await alerts()).toEqual([[WARNING, org.id]]);
    // Straight past both, which is two events of the team and one more of the org.
    await spend(mia, owner.orgId, bucket(1_200, 900));
    await spend(mia, owner.orgId, bucket(5_000, 5_000));
    const expected = [
      [EXCEEDED, org.id],
      [EXCEEDED, team.id],
      [WARNING, org.id],
      [WARNING, team.id],
    ].toSorted();
    expect(await alerts()).toEqual(expected);
    expect(await list()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: org.id,
          lastWarnMonth: month(),
          lastExceededMonth: month(),
          status: "exceeded",
        }),
        expect.objectContaining({ id: off.id, lastWarnMonth: null, status: "exceeded" }),
      ]),
    );

    const received = await siem.next(
      ({ json }) => json.action === EXCEEDED && json.targetId === team.id,
    );
    expect(isSignedWith(secret, received)).toBe(true);
    expect(received.json).toMatchObject({
      orgId: owner.orgId,
      actorUserId: null,
      targetType: "budget",
      metadata: {
        scopeType: "team",
        scopeLabel: "Platform",
        month: month(),
        percentUsed: 120,
        currentTokens: 1_200,
        monthlyTokenLimit: 1_000,
      },
    });
    const queued = await instance.rows(
      "select event_action, payload_json->>'targetId' as id from cabricode_webhook_deliveries",
    );
    expect(queued.map((row) => [row.event_action, row.id]).toSorted()).toEqual(expected);
    await siem.stop();

    // A new month starts over.
    await instance.rows(
      "update cabricode_org_budgets set last_warn_month = '2020-01', last_exceeded_month = '2020-01'",
    );
    await spend(mia, owner.orgId, bucket(5_000, 5_000));
    expect(await alerts()).toHaveLength(8);
  });

  it("go with the team or the account they are about, and no other", async () => {
    const { cloud, root } = instance;
    const leaver = await cloud.signUp("Lou");
    await cloud.join(owner, leaver, "member");
    const doomed = await newTeam(owner, "Doomed");
    for (const scope of [
      { scopeType: "team", scopeId: doomed },
      { scopeType: "team", scopeId: platform },
      { scopeType: "user", scopeId: leaver.id },
      { scopeType: "user", scopeId: mia.id },
    ]) {
      await done(create(owner, scope));
    }
    await done(owner.api("DELETE", `/v1/admin/orgs/${owner.orgId}/teams/${doomed}`));
    expect((await instance.audit("team.deleted"))[0]).toMatchObject({
      targetId: doomed,
      metadata: { removedBudgets: 1 },
    });
    await done(root.api("DELETE", `/v1/admin/users/${leaver.id}`));
    expect((await list()).map(({ scopeId }) => scopeId).toSorted()).toEqual(
      [platform, mia.id].toSorted(),
    );
  });
});

describe.skipIf(SERVER === "")("on a real PostgreSQL", () => {
  it("migrates a new database and one that is in use, and takes no invalid budget", async () => {
    const [fresh, used] = await Promise.all([
      createDatabase(SERVER),
      createDatabase(SERVER, BUDGET_MIGRATION),
    ]);
    const org = `
      insert into "user" (id, name, email) values ('u1', 'Olive', 'olive@example.com');
      insert into organization (id, name, slug, created_at) values ('o1', 'Acme', 'acme', now());
      insert into cabricode_usage_rollups (org_id, user_id, environment_id, bucket_date, provider, model, input_tokens)
        values ('o1', 'u1', 'gone', '2026-12-29', 'claude', 'opus', 5);
    `;
    await used.db.execute(org);
    await Promise.all([fresh.upgrade(), used.upgrade()]);
    await used.upgrade();
    await fresh.db.execute(org);
    const insert = (changes: Record<string, string> = {}) => {
      const row = {
        org_id: "'o1'",
        name: "'Budget'",
        scope_type: "'org'",
        scope_id: "null",
        monthly_token_limit: "9007199254740991",
        created_by_user_id: "'u1'",
        ...changes,
      };
      return `insert into cabricode_org_budgets (${Object.keys(row).join()}) values (${Object.values(row).join()})`;
    };
    for (const { db } of [fresh, used]) {
      const rows = async (query: string) =>
        ((await db.execute(query)) as unknown as { rows: Array<Record<string, any>> }).rows;
      expect(await rows("select input_tokens::int from cabricode_usage_rollups")).toEqual([
        { input_tokens: 5 },
      ]);
      await db.execute(insert());
      await db.execute(insert({ scope_type: "'user'", scope_id: "'u1'" }));
      const other = { scope_type: "'team'", scope_id: "'t1'" };
      for (const bad of [
        {},
        { scope_type: "'user'", scope_id: "'u1'" },
        { scope_id: "'u1'" },
        { scope_type: "'team'" },
        { scope_type: "'role'", scope_id: "'admin'" },
        { ...other, org_id: "'o2'" },
        { ...other, name: "''" },
        { ...other, name: `'${"x".repeat(121)}'` },
        { ...other, monthly_token_limit: "null" },
        { ...other, monthly_token_limit: "0" },
        { ...other, monthly_usd_limit_micros: "-1" },
        { ...other, warn_at_percent: "0" },
        { ...other, warn_at_percent: "100" },
      ]) {
        await expect(db.execute(insert(bad)), JSON.stringify(bad)).rejects.toThrow();
      }
      await db.execute(`delete from "user" where id = 'u1'`);
      expect(await rows("select created_by_user_id from cabricode_org_budgets")).toHaveLength(2);
      await db.execute("delete from organization where id = 'o1'");
      expect(await rows("select * from cabricode_org_budgets")).toEqual([]);
    }
    await Promise.all([fresh.drop(), used.drop()]);
  });

  it("alerts exactly once while 20 reports cross both thresholds at once", async () => {
    const database = await createDatabase(SERVER);
    await database.upgrade();
    const instance = await startInstance({ publicOrigin: PUBLIC_ORIGIN }, database.db);
    const { cloud, root, rows } = instance;
    const owner = await cloud.signUp("Olive");
    await optIn(owner);
    const people = await Promise.all(
      Array.from({ length: 20 }, async (_, index) => {
        const who = await cloud.signUp(`Dev${index}`);
        await cloud.join(owner, who, "member");
        return who;
      }),
    );
    const teamsPath = `/v1/admin/orgs/${owner.orgId}/teams`;
    const newTeam = async (name: string) =>
      (await done(owner.api("POST", teamsPath, { name }))).json.id as string;
    const [team, doomed] = [await newTeam("Platform"), await newTeam("Doomed")];
    for (const { id: userId } of people) {
      await done(owner.api("POST", `${teamsPath}/${team}/members`, { userId }));
    }
    const newBudget = async (input: object) =>
      (
        await done(
          owner.api("POST", budgetsPath(owner.orgId), {
            name: "Budget",
            monthlyTokenLimit: 2_000,
            ...input,
          }),
        )
      ).json.id as string;
    const budgets = [
      await newBudget({ scopeType: "org" }),
      await newBudget({ scopeType: "team", scopeId: team }),
    ];
    const extra = await newBudget({ scopeType: "user", scopeId: owner.id });
    await newBudget({ scopeType: "team", scopeId: doomed });
    await done(
      owner.api("POST", "/v1/admin/webhooks", {
        orgId: owner.orgId,
        name: "Slack",
        url: "http://127.0.0.1:9/hook",
        events: ["analytics.*"],
      }),
    );
    const rush = (tokens: number) =>
      people.map(async (who) => (await spend(who, owner.orgId, bucket(tokens))).status);
    const alerted = () =>
      rows(
        `select action, target_id, count(*)::int as times from cabricode_audit_logs
         where action like 'analytics.%' group by 1, 2 order by 1, 2`,
      );
    const once = (action: string) =>
      budgets.toSorted().map((target_id) => ({ action, target_id, times: 1 }));

    // 20 × 85 is 85% of the limit, so only all of them together cross the line.
    expect(new Set(await Promise.all(rush(85)))).toEqual(new Set([200]));
    expect(await alerted()).toEqual(once(WARNING));
    // Then past 100%, while administrators change what the reports lock.
    const statuses = await Promise.all([
      ...rush(100),
      owner
        .api("PATCH", `${budgetsPath(owner.orgId)}/${extra}`, { warnAtPercent: 50 })
        .then(({ status }) => status),
      owner.api("DELETE", `${teamsPath}/${doomed}`).then(({ status }) => status),
      root.api("GET", budgetsPath(owner.orgId)).then(({ status }) => status),
      optIn(owner).then(({ status }) => status),
    ]);
    expect(statuses.filter((status) => status >= 300)).toEqual([]);
    expect(await alerted()).toEqual([...once(EXCEEDED), ...once(WARNING)]);
    expect(
      await rows(
        "select event_action as action, count(*)::int as times from cabricode_webhook_deliveries group by 1 order by 1",
      ),
    ).toEqual([
      { action: EXCEEDED, times: 2 },
      { action: WARNING, times: 2 },
    ]);

    // From nothing to far over in one go, both kinds at once.
    await rows("delete from cabricode_audit_logs where action like 'analytics.%'");
    await rows("delete from cabricode_usage_rollups");
    await rows(
      "update cabricode_org_budgets set last_warn_month = null, last_exceeded_month = null",
    );
    expect(new Set(await Promise.all(rush(1_000)))).toEqual(new Set([200]));
    expect(await alerted()).toEqual([...once(EXCEEDED), ...once(WARNING)]);
    await cloud.stop();
    expect(await database.drop()).toBe(0);
  });

  it("deletes an account that its budgets name while they are judged, without a deadlock", async () => {
    const database = await createDatabase(SERVER);
    await database.upgrade();
    const { cloud, root, rows } = await startInstance({ publicOrigin: PUBLIC_ORIGIN }, database.db);
    const owner = await cloud.signUp("Olive");
    const people = Array.from({ length: 40 }, (_, index) => `p${index}`);
    const values = (row: (id: string) => string) => people.map(row).join();
    await rows(`insert into "user" (id, name, email)
      values ${values((id) => `('${id}', '${id}', '${id}@example.com')`)}`);
    await rows(`insert into member (id, organization_id, user_id, role, created_at)
      values ${values((id) => `('${id}', '${owner.orgId}', '${id}', 'member', now())`)}`);
    await rows(`insert into cabricode_org_budgets (org_id, name, scope_type, scope_id, monthly_token_limit)
      values ${values((id) => `('${owner.orgId}', '${id}', 'user', '${id}', 10)`)}`);
    await rows(`insert into cabricode_usage_rollups (org_id, user_id, environment_id, bucket_date, provider, model, input_tokens)
      values ${values((id) => `('${owner.orgId}', '${id}', 'laptop', '${today()}', 'claude', 'opus', 100)`)}`);
    const { webhook } = (
      await done(
        owner.api("POST", "/v1/admin/webhooks", {
          orgId: owner.orgId,
          name: "Slack",
          url: "http://127.0.0.1:9/hook",
          events: ["analytics.*"],
        }),
      )
    ).json;
    const evaluate = Effect.flatMap(BudgetService, (budgets) =>
      budgets.evaluate(owner.orgId, people),
    );
    for (let round = 0; round < 40; round++) {
      // Someone who left the org, so that nothing but the rows that name them is in the way.
      const gone = `gone${round}`;
      await rows(
        `insert into "user" (id, name, email) values ('${gone}', 'Gone', '${gone}@example.com')`,
      );
      await rows(
        `update cabricode_org_budgets set created_by_user_id = '${gone}',
         last_warn_month = null, last_exceeded_month = null`,
      );
      await rows(
        `update cabricode_webhooks set created_by_user_id = '${gone}' where id = '${webhook.id}'`,
      );
      await Promise.all([
        done(root.api("DELETE", `/v1/admin/users/${gone}`)),
        ...Array.from({ length: 4 }, () => cloud.run(evaluate)),
      ]);
    }
    expect(
      await rows(
        "select count(*)::int as named from cabricode_org_budgets where created_by_user_id is not null",
      ),
    ).toEqual([{ named: 0 }]);
    expect(
      await rows(
        "select count(*)::int as times from cabricode_audit_logs where action like 'analytics.%'",
      ),
    ).toEqual([{ times: 40 * 40 * 2 }]);
    await cloud.stop();
    expect(await database.drop()).toBe(0);
  });
});
