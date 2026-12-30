/**
 * What leaves the instance for an auditor or a SIEM: compliance tokens that only read, webhooks
 * signed for their receiver, and who may set up either.
 */
import { type CloudUser, makeMachine } from "@cabricode/cloud/testkit/cloudServer";
import {
  isSignedWith,
  startWebhookReceiver,
  type WebhookReceiver,
} from "@cabricode/cloud/testkit/webhookReceiver";
import {
  CabriCodeAdminApi,
  CabriCodeAdminTokenAccess,
  CabriCodeAdminTokenScope,
} from "@t3tools/contracts/cabricodeAdmin";
import * as Context from "effect/Context";
import * as HttpApi from "effect/http-api/HttpApi";
import * as Option from "effect/Option";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { deliverPendingWebhooks } from "../../apps/cloud/src/admin/WebhookService.ts";
import { done, type Instance, startInstance } from "./instance.ts";

let instance: Instance;
let root: CloudUser;
let owner: CloudUser;
let outsider: CloudUser;
let environmentId: string;
let teamId: string;
let siem: WebhookReceiver;
beforeAll(async () => {
  [instance, siem] = await Promise.all([
    startInstance({ publicOrigin: "http://127.0.0.1:8080" }),
    startWebhookReceiver(),
  ]);
  root = instance.root;
  owner = await instance.cloud.signUp("Olive");
  outsider = await instance.cloud.signUp("Oscar");
  const team = owner.api("POST", `/v1/admin/orgs/${owner.orgId}/teams`, { name: "Web" });
  teamId = (await done(team)).json.id;
  const machine = makeMachine(undefined, "http://127.0.0.1:8080");
  environmentId = machine.environmentId;
  await instance.cloud.link(owner, machine);
});
afterAll(() => Promise.all([instance.cloud.stop(), siem.stop()]));

type Scope = CabriCodeAdminTokenScope;
const EVERY_SCOPE = CabriCodeAdminTokenScope.literals;
const newToken = async (
  by: CloudUser,
  orgId: string | null,
  scopes: ReadonlyArray<Scope> = EVERY_SCOPE,
  expiresInDays?: number,
) => {
  const input = { orgId, name: "Auditor", scopes, expiresInDays };
  const { adminToken, token } = (await done(by.api("POST", "/v1/admin/tokens", input))).json;
  const read = instance.cloud.client({ authorization: `Bearer ${token}` });
  return {
    id: adminToken.id as string,
    adminToken,
    token: token as string,
    read,
    status: async (path: string) => (await read("GET", `/v1/admin/${path}`)).status,
  };
};

const endpoints: Array<{ method: string; path: string; scope: Scope | undefined }> = [];
HttpApi.reflect(CabriCodeAdminApi, {
  onGroup: () => undefined,
  onEndpoint: ({ endpoint }) => {
    const access = Context.getOption(
      endpoint.annotations as Context.Context<never>,
      CabriCodeAdminTokenAccess,
    );
    endpoints.push({
      method: endpoint.method,
      path: endpoint.path,
      scope: Option.getOrUndefined(access),
    });
  },
});
const pathFor = (path: string, orgId: string) =>
  `${path.replace(":orgId", orgId).replace(":teamId", teamId).replaceAll(/:\w+/gu, environmentId)}${path.endsWith("/export") ? "?format=csv" : ""}`;

describe("a compliance token", () => {
  it("reads what its scopes say, and nothing else in the whole admin API", async () => {
    const scoped = await Promise.all(
      EVERY_SCOPE.map(async (scope) => ({
        scope,
        ...(await newToken(owner, owner.orgId, [scope])),
      })),
    );
    const instanceWide = await newToken(root, null);
    const before = await instance.rows(
      `select count(*) from cabricode_audit_logs where action not like 'session%'`,
    );
    let read = 0;
    for (const endpoint of endpoints) {
      const path = pathFor(endpoint.path, owner.orgId);
      const label = `${endpoint.method} ${endpoint.path}`;
      const all = (
        await instanceWide.read(
          endpoint.method,
          path,
          /^(GET|DELETE)$/u.test(endpoint.method) ? undefined : {},
        )
      ).status;
      if (endpoint.scope === undefined) {
        expect(all, label).toBe(401);
        continue;
      }
      read += 1;
      expect(endpoint.method, label).toBe("GET");
      expect(all, label).toBe(200);
      for (const token of scoped) {
        expect((await token.read("GET", path)).status, `${label} with ${token.scope}`).toBe(
          token.scope === endpoint.scope ? 200 : 403,
        );
      }
    }
    expect(read).toBe(19);
    expect(
      await instance.rows(
        `select count(*) from cabricode_audit_logs where action not like 'session%'`,
      ),
    ).toEqual(before);
    // Nor is it any good outside the admin API.
    for (const path of ["/v1/orgs", "/v1/account/sessions", "/v1/environments"]) {
      expect((await instanceWide.read("GET", path)).status, path).toBe(401);
    }
  });

  it("stays in its org", async () => {
    // So that there is something to see in the other one.
    await newToken(outsider, outsider.orgId);
    const mine = await newToken(owner, owner.orgId);
    for (const path of [
      `audit-logs?orgId=${outsider.orgId}`,
      `audit-logs/export?format=json&orgId=${outsider.orgId}`,
      `analytics/summary?orgId=${outsider.orgId}`,
      `analytics/seats?orgId=${outsider.orgId}`,
      `analytics/export?format=csv&orgId=${outsider.orgId}`,
      `environments?orgId=${outsider.orgId}`,
      `orgs/${outsider.orgId}/members`,
      `orgs/${outsider.orgId}/policy`,
      `orgs/${outsider.orgId}/budgets`,
      `orgs/${outsider.orgId}/sandbox-templates`,
      `orgs/${outsider.orgId}/teams`,
      `orgs/${outsider.orgId}/teams/${teamId}/members`,
    ]) {
      expect(await mine.status(path), path).toBe(404);
    }
    const get = async (path: string) => (await done(mine.read("GET", `/v1/admin/${path}`))).json;
    const orgsOf = (items: ReadonlyArray<{ orgId: string | null }>) =>
      new Set(items.map(({ orgId }) => orgId));
    expect((await get("orgs")).orgs).toMatchObject([{ id: owner.orgId }]);
    expect(orgsOf((await get("audit-logs?limit=200")).items)).toEqual(new Set([owner.orgId]));
    expect(orgsOf(await get("audit-logs/export?format=json"))).toEqual(new Set([owner.orgId]));
    expect((await get("environments")).environments).toMatchObject([{ environmentId }]);

    const all = await newToken(root, null);
    const everything = (await done(all.read("GET", "/v1/admin/audit-logs/export?format=json")))
      .json;
    for (const orgId of [null, owner.orgId, outsider.orgId]) {
      expect(orgsOf(everything)).toContain(orgId);
    }
  });

  it("is shown once, kept as a hash, and noted when it is used", async () => {
    const made = await newToken(owner, owner.orgId, ["audit:read"], 30);
    expect(made.token).toMatch(/^cabri_adm_[0-9a-f]{64}$/);
    expect(made.adminToken).toMatchObject({
      tokenPrefix: made.token.slice(0, "cabri_adm_".length + 8),
      scopes: ["audit:read"],
      lastUsedAt: null,
      revokedAt: null,
      createdByUserId: owner.id,
    });
    const days =
      (Date.parse(made.adminToken.expiresAt) - Date.parse(made.adminToken.createdAt)) / 86_400_000;
    expect(days).toBeCloseTo(30, 3);
    const visible = [
      await instance.rows("select * from cabricode_admin_tokens"),
      await instance.audit("admin_token.created"),
      (await done(owner.api("GET", "/v1/admin/tokens"))).json,
    ];
    expect(JSON.stringify(visible)).toContain(made.adminToken.tokenPrefix);
    expect(JSON.stringify(visible)).not.toContain(made.token);

    expect(await made.status("audit-logs")).toBe(200);
    await expect
      .poll(() =>
        instance.rows(
          `select last_used_at is not null as used from cabricode_admin_tokens where id = '${made.id}'`,
        ),
      )
      .toEqual([{ used: true }]);
  });

  it("ends when it is revoked or expires, and while its org is suspended", async () => {
    const [revoked, expired, kept] = await Promise.all([
      newToken(owner, owner.orgId),
      newToken(owner, owner.orgId, EVERY_SCOPE, 1),
      newToken(owner, owner.orgId),
    ]);
    const all = await newToken(root, null);
    for (const token of [revoked, expired, kept])
      expect(await token.status("audit-logs")).toBe(200);

    const revoke = (by: CloudUser, id: string) => by.api("DELETE", `/v1/admin/tokens/${id}`);
    expect((await revoke(outsider, revoked.id)).status).toBe(404);
    expect((await revoke(owner, all.id)).status).toBe(404);
    expect((await done(revoke(owner, revoked.id))).json.revokedAt).toEqual(expect.any(String));
    expect((await revoke(owner, revoked.id)).status).toBe(409);
    await instance.rows(
      `update cabricode_admin_tokens set expires_at = now() where id = '${expired.id}'`,
    );
    for (const token of [revoked, expired]) expect(await token.status("audit-logs")).toBe(401);
    const { read } = kept;
    const forged = instance.cloud.client({ authorization: `Bearer ${kept.token.slice(0, -1)}` });
    expect((await forged("GET", "/v1/admin/audit-logs")).status).toBe(401);
    expect(await instance.audit("admin_token.revoked")).toMatchObject([
      { targetId: revoked.id, actorUserId: owner.id, orgId: owner.orgId },
    ]);

    await done(root.api("POST", `/v1/admin/orgs/${owner.orgId}/suspend`, {}));
    for (const path of ["audit-logs", "analytics/summary", "analytics/export?format=csv"]) {
      expect((await read("GET", `/v1/admin/${path}`)).status, path).toBe(403);
    }
    // Unlike what happened in it, what a suspended org uses is nobody's to read.
    expect(await all.status(`analytics/summary?orgId=${owner.orgId}`)).toBe(403);
    expect(await all.status(`audit-logs?orgId=${owner.orgId}`)).toBe(200);
    // Nothing new for the org meanwhile, but what it has can still be taken away.
    const token = { orgId: owner.orgId, name: "Late", scopes: ["audit:read"] };
    expect((await root.api("POST", "/v1/admin/tokens", token)).status).toBe(409);
    await done(revoke(root, kept.id));
    await done(root.api("POST", `/v1/admin/orgs/${owner.orgId}/unsuspend`));
    expect((await read("GET", "/v1/admin/audit-logs")).status).toBe(401);
  });

  it("for the whole instance is a superadmin's to make", async () => {
    const token = { orgId: null, name: "All", scopes: ["audit:read"] };
    const webhook = { orgId: null, name: "All", url: siem.url, events: ["*"] };
    for (const [path, input] of [
      ["/v1/admin/tokens", token],
      ["/v1/admin/webhooks", webhook],
    ] as const) {
      expect((await owner.api("POST", path, input)).status).toBe(403);
      expect((await owner.api("POST", path, { ...input, orgId: outsider.orgId })).status).toBe(404);
      const { orgId: _, ...unsaid } = input;
      expect((await root.api("POST", path, unsaid)).status, "says neither").toBe(400);
    }
    for (const bad of [
      { scopes: [] },
      { scopes: ["audit:write"] },
      { expiresInDays: 0 },
      { expiresInDays: 4_000 },
      { name: " " },
    ]) {
      expect((await root.api("POST", "/v1/admin/tokens", { ...token, ...bad })).status).toBe(400);
    }
    expect((await done(owner.api("GET", "/v1/admin/tokens"))).json.tokens).not.toContainEqual(
      expect.objectContaining({ orgId: null }),
    );
  });
});

describe("a webhook", () => {
  const PATH = "/v1/admin/webhooks";
  const newWebhook = async (by: CloudUser, input: object = {}) => {
    const { webhook, secret } = (
      await done(
        by.api("POST", PATH, {
          orgId: by.orgId,
          name: "SIEM",
          url: siem.url,
          events: ["org.settings_updated"],
          ...input,
        }),
      )
    ).json;
    return { id: webhook.id as string, secret: secret as string };
  };
  /** Something an org's owner does that is audited, told apart by its number. */
  let hours = 0;
  const act = async (by: CloudUser) => {
    const defaultGrantMaxHours = ++hours;
    await done(by.api("PATCH", `/v1/admin/orgs/${by.orgId}/settings`, { defaultGrantMaxHours }));
    return ({ json }: { json: Record<string, any> }) =>
      json.metadata.defaultGrantMaxHours?.to === defaultGrantMaxHours;
  };

  it("gets what happens in its org, signed, from the server's own worker", async () => {
    const mine = await newWebhook(owner);
    const theirs = await newWebhook(outsider);
    const all = await newWebhook(root, { orgId: null });
    const isIt = await act(owner);
    const bySecret = (secret: string) =>
      siem.next((request) => isIt(request) && isSignedWith(secret, request));
    const [request] = await Promise.all([bySecret(mine.secret), bySecret(all.secret)]);
    expect(request.json).toMatchObject({
      action: "org.settings_updated",
      orgId: owner.orgId,
      actorEmail: owner.email,
    });
    expect(siem.received.some((received) => isSignedWith(theirs.secret, received))).toBe(false);

    const lists = [
      (await done(owner.api("GET", PATH))).json,
      (await done(owner.api("GET", `${PATH}/${mine.id}/deliveries`))).json,
      await instance.audit("webhook.created"),
      await instance.rows("select * from cabricode_webhooks"),
    ];
    expect(JSON.stringify(lists)).not.toContain(mine.secret);
    expect(lists[0].webhooks).toMatchObject([{ id: mine.id }]);
    for (const id of [theirs.id, all.id]) {
      expect((await owner.api("GET", `${PATH}/${id}/deliveries`)).status).toBe(404);
      expect((await owner.api("POST", `${PATH}/${id}/test`)).status).toBe(404);
      expect((await owner.api("PATCH", `${PATH}/${id}`, { enabled: false })).status).toBe(404);
      expect((await owner.api("DELETE", `${PATH}/${id}`)).status).toBe(404);
    }
    for (const [by, { id }] of [
      [owner, mine],
      [outsider, theirs],
      [root, all],
    ] as const) {
      expect((await done(by.api("DELETE", `${PATH}/${id}`))).json).toEqual({ deleted: true });
    }
    // The receiver's address may hold a token of its own.
    const audited = JSON.stringify(await instance.audit("webhook.deleted"));
    expect(audited).toContain(new URL(siem.url).host);
    expect(audited).not.toContain("/hook");
  });

  it("can be tested, and a delivery sent again, by whoever manages it", async () => {
    const { id, secret } = await newWebhook(owner);
    const { json: tested } = await done(owner.api("POST", `${PATH}/${id}/test`));
    expect(tested).toMatchObject({ ok: true, statusCode: 204, error: null });
    const sent = (deliveryId: string, after = 0) =>
      siem.next(
        (request) =>
          siem.received.indexOf(request) >= after &&
          request.headers["x-cabricode-delivery"] === deliveryId,
      );
    expect(isSignedWith(secret, await sent(tested.deliveryId))).toBe(true);

    const replay = `${PATH}/${id}/deliveries/${tested.deliveryId}/replay`;
    expect((await outsider.api("POST", replay)).status).toBe(404);
    const others = await newWebhook(outsider);
    const crossed = `${PATH}/${others.id}/deliveries/${tested.deliveryId}/replay`;
    expect((await outsider.api("POST", crossed)).status).toBe(404);
    const count = siem.received.length;
    expect((await done(owner.api("POST", replay))).json).toMatchObject({ status: "pending" });
    await instance.cloud.run(deliverPendingWebhooks);
    expect(isSignedWith(secret, await sent(tested.deliveryId, count))).toBe(true);

    await done(owner.api("PATCH", `${PATH}/${id}`, { enabled: false }));
    expect((await owner.api("POST", replay)).status).toBe(409);
    expect((await instance.audit("webhook.delivery_replayed"))[0]).toMatchObject({
      actorUserId: owner.id,
      targetId: id,
      metadata: { deliveryId: tested.deliveryId },
    });
    const page = (await done(owner.api("GET", `${PATH}/${id}/deliveries?limit=1`))).json;
    expect(page).toMatchObject({ items: [{ id: tested.deliveryId }], nextCursor: null });
    expect((await owner.api("GET", `${PATH}/${id}/deliveries?cursor=x`)).status).toBe(400);
  });

  it("takes no address inside the network, and no filter it does not know", async () => {
    const { id } = await newWebhook(owner);
    for (const bad of [
      { url: "https://169.254.169.254/latest/meta-data/" },
      { url: "https://10.1.2.3/" },
      { url: "https://[fd00:ec2::254]/" },
      { url: "http://siem.example.com/" },
      { url: "https://user:pass@siem.example.com/" },
      { events: [] },
      { events: ["member*"] },
      { events: ["*.removed"] },
    ]) {
      const create = { orgId: owner.orgId, name: "Bad", url: siem.url, events: ["*"], ...bad };
      expect((await owner.api("POST", PATH, create)).status, JSON.stringify(bad)).toBe(400);
      expect((await owner.api("PATCH", `${PATH}/${id}`, bad)).status, JSON.stringify(bad)).toBe(
        400,
      );
    }
    expect((await owner.api("PATCH", `${PATH}/${id}`, {})).status).toBe(400);
  });
});
