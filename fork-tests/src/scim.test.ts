/**
 * What a company's directory may do with its SCIM token, in the forms Okta and Entra ID send: whom
 * it lets in, whom it shuts out at once, and what stays out of its reach.
 */
import type { CloudUser } from "@cabricode/cloud/testkit/cloudServer";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { done, type Instance, PASSWORD, startInstance } from "./instance.ts";

const BASE = "/v1/scim/v2";
const TOKENS = "/v1/admin/scim-tokens";
const USER = "urn:ietf:params:scim:schemas:core:2.0:User";
const GROUP = "urn:ietf:params:scim:schemas:core:2.0:Group";
const GROUP_ROLE = "urn:cabricode:params:scim:schemas:extension:role:1.0:Group";

type Reply = Awaited<ReturnType<CloudUser["api"]>>;
type Scim = (method: string, path: string, body?: object | string) => Promise<Reply>;

let instance: Instance;
let root: CloudUser;
let owner: CloudUser;
let outsider: CloudUser;
/** The directories of the whole instance, of the owner's org, and of the outsider's. */
let everywhere: Scim;
let ours: Scim;
let theirs: Scim;

const directory = (secret: string): Scim => {
  const send = instance.cloud.client({
    authorization: `Bearer ${secret}`,
    "content-type": "application/scim+json",
  });
  return (method, path, body) =>
    send(method, `${BASE}${path}`, typeof body === "object" ? JSON.stringify(body) : body);
};
/** What a superadmin's sign-in provider for the domain leaves in the database. */
const claimDomain = async (
  domain: string,
  orgId: string,
  { mapped = false, enabled = true } = {},
) => {
  await instance.cloud.db.execute(`
    insert into cabricode_sso_providers (provider_id, display_name, issuer, client_id,
        client_secret_encrypted, scopes, domains, auto_provision_org_id, enabled)
      values ('${domain}', '${domain}', 'https://idp.invalid', 'id', 'secret', '["openid"]',
        '["${domain}"]', ${mapped ? "null" : `'${orgId}'`}, ${enabled})`);
  if (mapped) {
    await instance.cloud.db.execute(`
      insert into cabricode_sso_group_mappings (provider_id, group_name, org_id, role)
        values ('${domain}', 'Staff', '${orgId}', 'member')`);
  }
};
const newToken = async (by: CloudUser, orgId: string | null) =>
  (await done(by.api("POST", TOKENS, { orgId, name: "Okta" }))).json;

beforeAll(async () => {
  instance = await startInstance();
  root = instance.root;
  owner = await instance.cloud.signUp("Olive");
  outsider = await instance.cloud.signUp("Oscar");
  everywhere = directory((await newToken(root, null)).secret);
  ours = directory((await newToken(owner, owner.orgId)).secret);
  theirs = directory((await newToken(outsider, outsider.orgId)).secret);
  await claimDomain("acme.test", owner.orgId);
});
afterAll(() => instance.cloud.stop());

const patch = (...Operations: ReadonlyArray<object>) => ({
  schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
  Operations,
});
const OFF = patch({ op: "replace", value: { active: false } });
const ON = patch({ op: "replace", value: { active: true } });
const newUser = async (scim: Scim, name: string, more: object = {}): Promise<string> => {
  const input = { schemas: [USER], userName: `${name}@corp.test`, displayName: name, ...more };
  return (await done(scim("POST", "/Users", input))).json.id;
};
const expectRefusal = (reply: Reply, status: number, scimType?: string) => {
  expect(reply.status, reply.text).toBe(status);
  expect(reply.headers["content-type"]).toContain("application/scim+json");
  expect(reply.json).toEqual({
    schemas: ["urn:ietf:params:scim:api:messages:2.0:Error"],
    status: String(status),
    detail: expect.any(String),
    ...(scimType && { scimType }),
  });
};
const roleIn = async (orgId: string, userId: string) =>
  (
    await instance.rows(
      `select role from member where organization_id = '${orgId}' and user_id = '${userId}'`,
    )
  )[0]?.role;
const accountOf = async (userId: string) =>
  (
    await instance.rows(
      `select email, name, email_verified, banned, ban_reason from "user" where id = '${userId}'`,
    )
  )[0];
const audited = async (action: string, targetId: string) =>
  (await instance.audit(action)).filter((entry) => entry.targetId === targetId);
/** Someone with an org of their own who joined the owner's. */
const newColleague = async (name: string, role = "member") => {
  const who = await instance.cloud.signUp(name);
  await instance.cloud.join(owner, who, role);
  return who;
};
const newOwner = async (name: string) => {
  const boss = await instance.cloud.signUp(name);
  return { boss, scim: directory((await newToken(boss, boss.orgId)).secret) };
};

describe("a SCIM token", () => {
  it("is shown once, stored as a hash, and stops working when it is revoked", async () => {
    const { token, secret, scimBaseUrl } = await newToken(owner, owner.orgId);
    expect(secret).toMatch(/^cabri_scim_[0-9a-f]{64}$/u);
    expect(scimBaseUrl).toBe("http://cloud.test/v1/scim/v2");
    const listed = await done(owner.api("GET", TOKENS));
    expect(listed.json.tokens).toContainEqual(token);
    expect(secret.startsWith(token.tokenPrefix)).toBe(true);
    const seen = [
      listed.text,
      JSON.stringify(await instance.rows("select * from cabricode_scim_tokens")),
      JSON.stringify(await instance.rows("select * from cabricode_audit_logs")),
    ].join("\n");
    expect(seen).not.toContain(secret);

    const scim = directory(secret);
    await done(scim("GET", "/Users"));
    await expect
      .poll(async () => {
        const { tokens } = (await owner.api("GET", TOKENS)).json;
        return tokens.find(({ id }: { id: string }) => id === token.id).lastUsedAt;
      })
      .not.toBeNull();

    expect(
      (await done(owner.api("DELETE", `${TOKENS}/${token.id}`))).json.revokedAt,
    ).not.toBeNull();
    const refused = await scim("GET", "/Users");
    expectRefusal(refused, 401);
    expect(refused.headers["www-authenticate"]).toBe("Bearer");
    expect((await owner.api("DELETE", `${TOKENS}/${token.id}`)).status).toBe(409);
    for (const action of ["created", "revoked"]) {
      expect(await audited(`scim_token.${action}`, token.id)).toMatchObject([
        { orgId: owner.orgId, actorUserId: owner.id, metadata: { name: "Okta" } },
      ]);
    }
  });

  it("covers the instance only when a superadmin makes it", async () => {
    for (const input of [{ name: "Mine" }, { name: "Mine", orgId: null }]) {
      expect((await owner.api("POST", TOKENS, input)).status).toBe(403);
    }
    const names = async (by: CloudUser) =>
      (await done(by.api("GET", TOKENS))).json.tokens.map(({ orgId }: { orgId: string }) => orgId);
    expect(new Set(await names(owner))).toEqual(new Set([owner.orgId]));
    expect(await names(root)).toContain(null);
  });

  it("is the only credential that SCIM takes, and opens nothing else", async () => {
    const { secret } = await newToken(root, null);
    for (const credential of ["", root.jwt, root.sessionToken, `${secret}0`]) {
      for (const path of ["/Users", "/ServiceProviderConfig", "/nothing"]) {
        expectRefusal(await directory(credential)("GET", path), 401);
      }
    }
    const client = instance.cloud.client({ authorization: `Bearer ${secret}` });
    for (const path of ["/v1/admin/users", "/v1/admin/audit-logs", TOKENS, "/v1/orgs"]) {
      expect((await client("GET", path)).status, path).toBe(401);
    }
  });

  it("is refused while its org is suspended", async () => {
    const { boss, scim } = await newOwner("Sue");
    await done(root.api("POST", `/v1/admin/orgs/${boss.orgId}/suspend`, {}));
    expectRefusal(await scim("GET", "/Users"), 403);
    await done(root.api("POST", `/v1/admin/orgs/${boss.orgId}/unsuspend`));
    await done(scim("GET", "/Users"));
  });
});

describe("discovery", () => {
  it("says what the server supports", async () => {
    const config = await done(ours("GET", "/ServiceProviderConfig"));
    expect(config.headers["content-type"]).toContain("application/scim+json");
    expect(config.json).toMatchObject({
      patch: { supported: true },
      bulk: { supported: false },
      filter: { supported: true, maxResults: 200 },
      authenticationSchemes: [{ type: "oauthbearertoken" }],
    });
    const { Resources: types } = (await done(ours("GET", "/ResourceTypes"))).json;
    expect(types).toMatchObject([
      { id: "User", endpoint: "/Users", schema: USER },
      { id: "Group", endpoint: "/Groups", schema: GROUP },
    ]);
    const { Resources: schemas, totalResults } = (await done(ours("GET", "/Schemas"))).json;
    expect(schemas.map(({ id }: { id: string }) => id)).toEqual([USER, GROUP, GROUP_ROLE]);
    expect(totalResults).toBe(3);
    expect((await done(ours("GET", `/Schemas/${USER}`))).json).toEqual(schemas[0]);
    for (const path of ["/Schemas/nothing", "/Me", "/Bulk"]) {
      expectRefusal(await ours("GET", path), 404);
    }
  });
});

describe("provisioning a user", () => {
  it("makes a verified account without a password, in the token's org alone", async () => {
    const reply = await ours("POST", "/Users", {
      schemas: [USER],
      userName: "Ada@Acme.test",
      externalId: "00u1",
      name: { givenName: "Ada", familyName: "King Lovelace" },
      emails: [{ primary: true, value: "ada@acme.test", type: "work" }],
      title: "Countess",
      active: true,
    });
    expect(reply.status).toBe(201);
    const { id } = reply.json;
    const location = `http://cloud.test${BASE}/Users/${id}`;
    expect(reply.headers.location).toBe(location);
    expect(reply.json).toEqual({
      schemas: [USER],
      id,
      externalId: "00u1",
      userName: "ada@acme.test",
      displayName: "Ada King Lovelace",
      name: { formatted: "Ada King Lovelace", givenName: "Ada", familyName: "King Lovelace" },
      emails: [{ value: "ada@acme.test", type: "work", primary: true }],
      active: true,
      meta: {
        resourceType: "User",
        created: expect.any(String),
        lastModified: expect.any(String),
        location,
      },
    });
    expect((await done(ours("GET", `/Users/${id}`))).json).toEqual(reply.json);
    expect(await accountOf(id)).toMatchObject({ email_verified: true, banned: false });
    expect(await instance.rows(`select id from account where user_id = '${id}'`)).toEqual([]);
    expect(
      await instance.rows(`select organization_id, role from member where user_id = '${id}'`),
    ).toEqual([{ organization_id: owner.orgId, role: "member" }]);
    expect(await audited("scim.user_provisioned", id)).toMatchObject([
      {
        orgId: owner.orgId,
        actorUserId: null,
        metadata: { email: "ada@acme.test", scimTokenId: expect.any(String) },
      },
    ]);
    expectRefusal(await ours("POST", "/Users", { userName: "ADA@acme.test" }), 409, "uniqueness");
  });

  it("through an instance-wide token puts them in no org, and makes none", async () => {
    const before = await instance.rows("select id from organization");
    const id = await newUser(everywhere, "ines");
    expect(await instance.rows(`select role from member where user_id = '${id}'`)).toEqual([]);
    expect(await instance.rows("select id from organization")).toHaveLength(before.length);
  });

  it("can leave them switched off", async () => {
    const id = await newUser(ours, "later", { active: false });
    expect((await done(ours("GET", `/Users/${id}`))).json.active).toBe(false);
    expect(await accountOf(id)).toMatchObject({ banned: true });
    expect((await done(ours("PATCH", `/Users/${id}`, ON))).json.active).toBe(true);
    expect(await roleIn(owner.orgId, id)).toBe("member");
  });

  it("refuses what it cannot store or read", async () => {
    for (const [body, scimType] of [
      [{ displayName: "Nobody" }, "invalidValue"],
      [{ userName: "nobody" }, "invalidValue"],
      [{ userName: "a\u0000b@corp.test" }, "invalidValue"],
      [{ userName: "no@corp.test", displayName: "a\u0000b" }, "invalidValue"],
      [{ userName: "no@corp.test", active: "maybe" }, "invalidValue"],
      ["{", "invalidSyntax"],
      ["[]", "invalidSyntax"],
    ] as const) {
      expectRefusal(await ours("POST", "/Users", body), 400, scimType);
    }
    expectRefusal(await ours("POST", "/Users", `"${"a".repeat(1024 * 1024)}"`), 413);
    for (const id of ["nobody", "a%00b", "%E0%A4%A"]) {
      expect((await ours("GET", `/Users/${id}`)).status, id).toBeGreaterThanOrEqual(400);
      expect((await ours("GET", `/Users/${id}`)).status, id).toBeLessThan(500);
    }
    expect(await instance.rows(`select id from "user" where email like 'no%@corp.test'`)).toEqual(
      [],
    );
  });
});

describe("looking users up", () => {
  it("filters and pages through the people of the token's org", async () => {
    const { scim } = await newOwner("Pia");
    const ids = [];
    for (const name of ["p1", "p2", "p3"]) {
      ids.push(await newUser(scim, name, { externalId: `ext-${name}` }));
    }
    const list = async (query: string) => (await done(scim("GET", `/Users${query}`))).json;
    const found = async (filter: string) =>
      (await list(`?filter=${encodeURIComponent(filter)}`)).Resources.map(
        ({ id }: { id: string }) => id,
      );
    for (const filter of [
      'userName eq "P2@corp.test"',
      'USERNAME EQ "p2@corp.test"',
      'externalId eq "ext-p2"',
      'emails.value eq "p2@corp.test"',
      'emails[type eq "work"].value eq "p2@corp.test"',
      `id eq "${ids[1]}"`,
    ]) {
      expect(await found(filter), filter).toEqual([ids[1]]);
    }
    // Entra ID tests a connection by asking for someone who does not exist.
    expect(await list(`?filter=${encodeURIComponent('userName eq "nobody"')}`)).toEqual({
      schemas: ["urn:ietf:params:scim:api:messages:2.0:ListResponse"],
      totalResults: 0,
      startIndex: 1,
      itemsPerPage: 0,
      Resources: [],
    });
    for (const filter of ['title eq "x"', 'userName sw "p"', 'userName eq "a" or id eq "b"', ""]) {
      const reply = await scim("GET", `/Users?filter=${encodeURIComponent(filter)}`);
      expectRefusal(reply, 400, "invalidFilter");
    }

    expect(await list("?startIndex=2&count=2")).toMatchObject({
      totalResults: 4,
      startIndex: 2,
      itemsPerPage: 2,
      Resources: [{ id: ids[0] }, { id: ids[1] }],
    });
    expect(await list("?count=0")).toMatchObject({ totalResults: 4, Resources: [] });
    expect(await list("?startIndex=0")).toMatchObject({ startIndex: 1, itemsPerPage: 4 });
    expectRefusal(await scim("GET", "/Users?count=many"), 400, "invalidValue");
  });
});

describe("changing a user", () => {
  it("takes the forms of Okta and Entra ID", async () => {
    const id = await newUser(ours, "form");
    const change = async (...operations: ReadonlyArray<object>) =>
      (await done(ours("PATCH", `/Users/${id}`, patch(...operations)))).json;
    expect(
      await change({ op: "Replace", path: "displayName", value: "Grace Hopper" }),
    ).toMatchObject({
      displayName: "Grace Hopper",
      name: { givenName: "Grace", familyName: "Hopper" },
    });
    expect(await change({ op: "add", path: "name.familyName", value: "Murray" })).toMatchObject({
      displayName: "Grace Murray",
    });
    expect(
      await change({ op: "replace", value: { "name.givenName": "Rear", externalId: "ent-1" } }),
    ).toMatchObject({ displayName: "Rear Murray", externalId: "ent-1" });
    expect(
      await change({ op: "replace", path: "name.formatted", value: "Admiral Hopper" }),
    ).toMatchObject({ displayName: "Admiral Hopper" });
    expect(
      await change(
        { op: "Replace", path: `${USER}:userName`, value: "Hopper@acme.test" },
        { op: "Add", path: "title", value: "Admiral" },
        { op: "remove", path: "externalId" },
      ),
    ).not.toHaveProperty("externalId");
    expect(await accountOf(id)).toMatchObject({ email: "hopper@acme.test", email_verified: true });

    for (const [off, on] of [
      [
        { op: "Replace", path: "active", value: "False" },
        { op: "Add", path: "active", value: "True" },
      ],
      [
        { op: "replace", path: "active", value: false },
        { op: "replace", value: { active: true } },
      ],
      [
        { op: "replace", value: { active: false } },
        { op: "replace", path: "active", value: true },
      ],
    ] as const) {
      expect((await change(off)).active).toBe(false);
      expect((await change(on)).active).toBe(true);
    }

    const put = await done(
      ours("PUT", `/Users/${id}`, {
        schemas: [USER],
        id,
        userName: "hopper@acme.test",
        name: { givenName: "Grace", familyName: "Hopper" },
        active: true,
      }),
    );
    expect(put.json).toMatchObject({ displayName: "Grace Hopper", active: true });
    for (const body of [
      patch({ op: "move", path: "active" }),
      patch({ op: "remove" }),
      patch({ op: "replace", value: "x" }),
      patch(),
      {},
    ]) {
      expect((await ours("PATCH", `/Users/${id}`, body)).status).toBe(400);
    }
    expect(
      (await audited("scim.user_updated", id)).map(({ metadata }) => metadata.changed),
    ).toContainEqual(["email", "externalId"]);
  });

  it("gives nobody an address that someone else has", async () => {
    await instance.cloud.db.execute(
      `update cabricode_sso_providers set domains = '["acme.test", "example.com"]' where provider_id = 'acme.test'`,
    );
    const id = await newUser(ours, "copycat");
    const steal = patch({ op: "replace", path: "userName", value: outsider.email });
    expectRefusal(await ours("PATCH", `/Users/${id}`, steal), 409, "uniqueness");
    expect(await accountOf(id)).toMatchObject({ email: "copycat@corp.test" });
    await instance.cloud.db.execute(
      `update cabricode_sso_providers set domains = '["acme.test"]' where provider_id = 'acme.test'`,
    );
  });

  it("leaves the account of someone who is also elsewhere alone", async () => {
    const both = await newColleague("Beth");
    const reply = await done(
      ours(
        "PATCH",
        `/Users/${both.id}`,
        patch({ op: "replace", value: { userName: "taken@corp.test", displayName: "Taken" } }),
      ),
    );
    expect(reply.json).toMatchObject({ userName: both.email, displayName: "Beth" });
    expect(await accountOf(both.id)).toMatchObject({ email: both.email, name: "Beth" });
  });
});

describe("switching a user off", () => {
  it("through an instance-wide token ends everything they are signed in with, at once", async () => {
    const target = await newColleague("Dora");
    await done(
      target.auth("POST", "/api/auth/organization/set-active", {
        organizationId: owner.orgId,
      }),
    );
    const { key } = (await done(target.auth("POST", "/api/auth/api-key/create", { name: "ci" })))
      .json;
    const withKey = instance.cloud.client({ authorization: `Bearer ${key}` });
    const cli = instance.cloud.client({
      authorization: `Bearer ${await instance.cliTokenOf(target)}`,
    });
    const theirMachine = await instance.cloud.onlineMachine(target);
    await done(
      owner.auth("POST", "/api/auth/organization/set-active", {
        organizationId: owner.orgId,
      }),
    );
    const othersMachine = await instance.cloud.onlineMachine(owner);
    await done(
      target.auth("POST", "/api/auth/organization/invite-member", {
        email: "friend@corp.test",
        role: "member",
        organizationId: target.orgId,
      }),
    );
    // The CLI's tokens are good for the machines alone.
    const signedIn = async () => [
      (await target.api("GET", "/v1/orgs")).status,
      (await withKey("GET", "/v1/orgs")).status,
      (await cli("GET", "/v1/environments")).status,
    ];
    expect(await signedIn()).toEqual([200, 200, 200]);

    const reply = await done(everywhere("PATCH", `/Users/${target.id}`, OFF));
    expect(reply.json.active).toBe(false);
    expect(await signedIn()).toEqual([401, 401, 401]);
    expect((await instance.trySignIn(target.email)).status).toBe(403);
    // Their own machine is cut off, and others' end their sessions, before the answer.
    await expect.poll(() => othersMachine.host.revocations.at(-1)?.actorUserId).toBe(target.id);
    await expect(theirMachine.host.closed, "closed").resolves.toBeGreaterThan(0);
    expect(await accountOf(target.id)).toMatchObject({
      banned: true,
      ban_reason: "Deprovisioned via SCIM",
    });
    expect(
      await instance.rows(`select status from invitation where inviter_id = '${target.id}'`),
    ).toEqual([{ status: "canceled" }]);
    expect(await audited("scim.user_deprovisioned", target.id)).toMatchObject([
      {
        orgId: null,
        actorUserId: null,
        metadata: { banned: true, revokedApiKeys: 1, canceledInvitations: 1 },
      },
    ]);

    // An org's own directory cannot undo what the instance's decided.
    expectRefusal(await ours("PATCH", `/Users/${target.id}`, ON), 403);
    // Asking again changes nothing.
    await done(everywhere("PATCH", `/Users/${target.id}`, OFF));
    expect(await audited("scim.user_deprovisioned", target.id)).toHaveLength(1);

    expect((await done(everywhere("PATCH", `/Users/${target.id}`, ON))).json.active).toBe(true);
    expect(await accountOf(target.id)).toMatchObject({ banned: false, ban_reason: null });
    await done(instance.trySignIn(target.email));
    expect((await withKey("GET", "/v1/orgs")).status).toBe(401);
    expect(await roleIn(owner.orgId, target.id)).toBe("member");
  });

  it("through an org's token takes them out of that org, and bans them only without another", async () => {
    const both = await newColleague("Bo");
    const { machine, host } = await instance.cloud.onlineMachine(owner);
    await done(
      owner.api(
        "POST",
        `/v1/admin/orgs/${owner.orgId}/environments/${machine.environmentId}/grants`,
        {
          subjectType: "user",
          subjectId: both.id,
          accessLevel: "operate",
        },
      ),
    );
    expect((await done(ours("PATCH", `/Users/${both.id}`, OFF))).json.active).toBe(false);
    expect(await roleIn(owner.orgId, both.id)).toBeUndefined();
    await done(both.api("GET", "/v1/orgs"));
    await expect.poll(() => host.revocations.at(-1)?.actorUserId).toBe(both.id);
    expect(
      await instance.rows(
        `select revoked_at is null as live from cabricode_environment_grants where subject_id = '${both.id}'`,
      ),
    ).toEqual([{ live: false }]);
    expect(await audited("member.removed", both.id)).toMatchObject([
      { orgId: owner.orgId, actorUserId: null, metadata: { source: "scim" } },
    ]);
    // The directory still finds them, and can bring them back.
    expect((await done(ours("GET", `/Users/${both.id}`))).json.active).toBe(false);
    await done(ours("PATCH", `/Users/${both.id}`, ON));
    expect(await roleIn(owner.orgId, both.id)).toBe("member");

    const only = await newUser(ours, "only");
    await done(ours("PATCH", `/Users/${only}`, OFF));
    expect(await accountOf(only)).toMatchObject({ banned: true });
    await done(ours("PUT", `/Users/${only}`, { userName: "only@corp.test", active: true }));
    expect(await accountOf(only)).toMatchObject({ banned: false });
    expect(await roleIn(owner.orgId, only)).toBe("member");
    expect(await audited("scim.user_reactivated", only)).toHaveLength(1);
  });

  it("by deleting them hides them from the org's directory for good", async () => {
    const id = await newUser(ours, "gone");
    const deleted = await ours("DELETE", `/Users/${id}`);
    expect([deleted.status, deleted.text]).toEqual([204, ""]);
    expect(await accountOf(id)).toMatchObject({ banned: true });
    expect(await roleIn(owner.orgId, id)).toBeUndefined();
    for (const [method, body] of [["GET"], ["PATCH", ON], ["DELETE"]] as const) {
      expectRefusal(await ours(method, `/Users/${id}`, body), 404);
    }
    // The instance's directory keeps every account in sight.
    const other = await newUser(everywhere, "shelved");
    expect((await everywhere("DELETE", `/Users/${other}`)).status).toBe(204);
    expect((await everywhere("DELETE", `/Users/${other}`)).status).toBe(204);
    expect((await done(everywhere("GET", `/Users/${other}`))).json.active).toBe(false);
    expect((await done(everywhere("PATCH", `/Users/${other}`, ON))).json.active).toBe(true);
  });

  it("does not lift a ban that an administrator decided on", async () => {
    const id = await newUser(ours, "barred");
    await done(root.api("POST", `/v1/admin/users/${id}/ban`, { reason: "Fraud" }));
    for (const scim of [ours, everywhere]) {
      expect((await done(scim("GET", `/Users/${id}`))).json.active).toBe(false);
      expectRefusal(await scim("PATCH", `/Users/${id}`, ON), 403);
    }
    expect(await accountOf(id)).toMatchObject({ banned: true, ban_reason: "Fraud" });
  });

  it("spares the last superadmin, and any superadmin from an org's token", async () => {
    await instance.cloud.join(owner, root, "member");
    for (const request of [["PATCH", OFF], ["PUT", { active: false }], ["DELETE"]] as const) {
      const [method, body] = request;
      expectRefusal(await ours(method, `/Users/${root.id}`, body), 403);
      expectRefusal(await everywhere(method, `/Users/${root.id}`, body), 409);
    }
    await done(root.api("GET", "/v1/admin/users"));

    const second = await instance.cloud.signUp("Second");
    await done(root.api("PATCH", `/v1/admin/users/${second.id}/role`, { role: "superadmin" }));
    expect((await done(everywhere("PATCH", `/Users/${second.id}`, OFF))).json.active).toBe(false);
    expectRefusal(await everywhere("PATCH", `/Users/${root.id}`, OFF), 409);
  });

  it("spares the last owner of an org", async () => {
    const { boss, scim } = await newOwner("Lone");
    const id = await newUser(scim, "staff");
    expectRefusal(await everywhere("PATCH", `/Users/${boss.id}`, OFF), 409);
    expectRefusal(await everywhere("DELETE", `/Users/${boss.id}`), 409);
    expect(await roleIn(boss.orgId, boss.id)).toBe("owner");
    await instance.cloud.db.execute(`update member set role = 'owner' where user_id = '${id}'`);
    await done(everywhere("PATCH", `/Users/${boss.id}`, OFF));
    expectRefusal(await everywhere("PATCH", `/Users/${id}`, OFF), 409);
  });
});

describe("an org's token", () => {
  it("neither sees nor changes anyone or anything of another org", async () => {
    const id = await newUser(ours, "hidden", { externalId: "hidden-1" });
    const group = (await done(ours("POST", "/Groups", { displayName: "Hidden" }))).json.id;
    const before = await accountOf(id);
    for (const path of [`/Users/${id}`, `/Users/${outsider.id}x`, `/Groups/${group}`]) {
      for (const [method, body] of [["GET"], ["PUT", {}], ["PATCH", OFF], ["DELETE"]] as const) {
        expectRefusal(await theirs(method, path, body), 404);
      }
    }
    for (const query of [
      'Users?filter=userName eq "hidden@corp.test"',
      'Users?filter=externalId eq "hidden-1"',
      `Users?filter=id eq "${id}"`,
      'Groups?filter=displayName eq "Hidden"',
    ]) {
      const [path, filter] = query.split("?filter=") as [string, string];
      const reply = await done(theirs("GET", `/${path}?filter=${encodeURIComponent(filter)}`));
      expect(reply.json.totalResults, query).toBe(0);
    }
    const members = [{ value: id }];
    expectRefusal(
      await theirs("POST", "/Groups", { displayName: "Poached", members }),
      400,
      "invalidValue",
    );
    expect((await done(theirs("GET", "/Groups"))).json.totalResults).toBe(0);
    expect(await accountOf(id)).toEqual(before);
    expect((await done(everywhere("GET", `/Users/${id}`))).json.externalId).toBe("hidden-1");
  });
});

describe("an org's token and the org's owners", () => {
  it("renames, switches off and deletes none of them, however many there are", async () => {
    const { boss, scim } = await newOwner("Ruth");
    await claimDomain("ruth.test", boss.orgId);
    // One who belongs to no other org, and would otherwise be the directory's to change.
    const second = await newUser(scim, "second");
    await instance.cloud.db.execute(`update member set role = 'owner' where user_id = '${second}'`);
    const third = await newUser(scim, "third");
    await instance.cloud.db.execute(`update member set role = 'owner' where user_id = '${third}'`);
    for (const id of [boss.id, second]) {
      const before = await accountOf(id);
      for (const [method, body] of [
        ["PATCH", OFF],
        ["PUT", { active: false }],
        ["PATCH", patch({ op: "replace", path: "userName", value: "mine@ruth.test" })],
        ["PATCH", patch({ op: "replace", path: "displayName", value: "Mine" })],
        ["PATCH", patch({ op: "replace", path: "externalId", value: "mine" })],
        ["DELETE"],
      ] as const) {
        expectRefusal(await scim(method, `/Users/${id}`, body), 403);
      }
      expect(await accountOf(id)).toEqual(before);
      expect(await roleIn(boss.orgId, id)).toBe("owner");
      // A directory repeats what it knows, which changes nothing.
      await done(scim("PUT", `/Users/${id}`, { userName: before!.email, active: true }));
    }
    await done(boss.api("GET", "/v1/orgs"));
    expect((await done(everywhere("PATCH", `/Users/${second}`, OFF))).json.active).toBe(false);
  });
});

describe("an address", () => {
  const rename = (scim: Scim, id: string, userName: string) =>
    scim("PATCH", `/Users/${id}`, patch({ op: "replace", path: "userName", value: userName }));

  it("is an org's token to give only in a domain its own sign-in provider serves", async () => {
    const { boss, scim } = await newOwner("Dom");
    await claimDomain("dom.test", boss.orgId);
    await claimDomain("mapped.test", boss.orgId, { mapped: true });
    await claimDomain("paused.test", boss.orgId, { enabled: false });
    const id = await newUser(scim, "mover");
    for (const address of [
      "ceo@victim.test",
      "ceo@acme.test",
      "ceo@paused.test",
      "ceo@sub.dom.test",
      "ceo@dom.test.evil.test",
    ]) {
      expectRefusal(await rename(scim, id, address), 403);
    }
    expect(await accountOf(id)).toMatchObject({ email: "mover@corp.test", email_verified: false });
    for (const address of ["mover@dom.test", "mover@mapped.test"]) {
      expect((await done(rename(scim, id, address))).json.userName).toBe(address);
      expect(await accountOf(id)).toMatchObject({ email: address, email_verified: true });
    }
  });

  it("in another org's domain makes no account, and in nobody's an unverified one", async () => {
    const { boss, scim } = await newOwner("Nia");
    await claimDomain("nia.test", boss.orgId, { mapped: true });
    expectRefusal(await scim("POST", "/Users", { userName: "ceo@acme.test" }), 403);
    expectRefusal(await ours("POST", "/Users", { userName: "ceo@nia.test" }), 403);
    expect(
      await instance.rows(`select id from "user" where email in ('ceo@acme.test', 'ceo@nia.test')`),
    ).toEqual([]);
    const verified = async (by: Scim, userName: string) =>
      (await accountOf((await done(by("POST", "/Users", { userName }))).json.id))!.email_verified;
    expect(await verified(scim, "own@nia.test")).toBe(true);
    expect(await verified(scim, "squat@nobody.test")).toBe(false);
    expect(await verified(everywhere, "any@nia.test")).toBe(true);
  });

  it("that changes ends all that the old one was signed in with", async () => {
    for (const [name, scim] of [
      ["Rena", ours],
      ["Remy", everywhere],
    ] as const) {
      const target = await newColleague(name);
      // Theirs alone, as if the directory had made the account.
      await instance.cloud.db.execute(
        `delete from member where user_id = '${target.id}' and organization_id = '${target.orgId}'`,
      );
      const { key } = (await done(target.auth("POST", "/api/auth/api-key/create", { name: "ci" })))
        .json;
      const withKey = instance.cloud.client({ authorization: `Bearer ${key}` });
      const cli = instance.cloud.client({
        authorization: `Bearer ${await instance.cliTokenOf(target)}`,
      });
      const { host } = await instance.cloud.onlineMachine(owner);
      const signedIn = async () => [
        (await target.api("GET", "/v1/orgs")).status,
        (await withKey("GET", "/v1/orgs")).status,
        (await cli("GET", "/v1/environments")).status,
      ];
      expect(await signedIn()).toEqual([200, 200, 200]);
      await done(
        scim("PATCH", `/Users/${target.id}`, patch({ op: "replace", value: { displayName: "R" } })),
      );
      expect(await signedIn()).toEqual([200, 200, 200]);

      await done(rename(scim, target.id, `${name}@acme.test`));
      expect(await signedIn()).toEqual([401, 401, 401]);
      expect(await instance.rows(`select id from session where user_id = '${target.id}'`)).toEqual(
        [],
      );
      await expect.poll(() => host.revocations.at(-1)?.actorUserId).toBe(target.id);
      expect((await audited("scim.user_updated", target.id))[0]).toMatchObject({
        metadata: { changed: ["email"], from: target.email, revokedApiKeys: 1 },
      });
      host.disconnect();
    }
  });
});

it("the instance's directory has the last word on whom an org's switched off", async () => {
  const deactivations = (id: string) =>
    instance.rows(`select org_id from cabricode_scim_deactivations where user_id = '${id}'`);
  for (const request of [["PATCH", OFF], ["PUT", { active: false }], ["DELETE"]] as const) {
    const [method, body] = request;
    const id = await newUser(ours, `overruled-${method.toLowerCase()}`);
    await done(ours("PATCH", `/Users/${id}`, OFF));
    expect(await deactivations(id)).toHaveLength(1);
    await done(everywhere(method, `/Users/${id}`, body));
    expect(await deactivations(id)).toEqual([]);
    // They are in no org, so to its directory they are nobody.
    expectRefusal(await ours("PATCH", `/Users/${id}`, ON), 404);
    expect(await accountOf(id)).toMatchObject({ banned: true });
    expect(await roleIn(owner.orgId, id)).toBeUndefined();
    // Asking again changes nothing.
    await done(everywhere(method, `/Users/${id}`, body));
    expect(await audited("scim.user_deprovisioned", id)).toHaveLength(2);
    expect((await done(everywhere("PATCH", `/Users/${id}`, ON))).json.active).toBe(true);
  }

  // Someone the org took back is still its member, whom it sees and may not bring back.
  const back = await newUser(ours, "overruled-member");
  await done(ours("PATCH", `/Users/${back}`, OFF));
  await done(ours("PATCH", `/Users/${back}`, ON));
  await done(everywhere("PATCH", `/Users/${back}`, OFF));
  expectRefusal(await ours("PATCH", `/Users/${back}`, ON), 403);

  // A ban of an administrator's stays one that no directory lifts.
  const barred = await newUser(ours, "overruled-barred");
  await done(ours("PATCH", `/Users/${barred}`, OFF));
  await done(root.api("POST", `/v1/admin/users/${barred}/ban`, { reason: "Fraud" }));
  await done(everywhere("PATCH", `/Users/${barred}`, OFF));
  expect(await deactivations(barred)).toEqual([]);
  expectRefusal(await everywhere("PATCH", `/Users/${barred}`, ON), 403);
  expect(await accountOf(barred)).toMatchObject({ ban_reason: "Fraud" });
});

it("someone their directory added cannot join a second time by invitation", async () => {
  const invitee = await instance.cloud.signUp("Twice");
  const { id: invitationId } = (
    await done(
      owner.auth("POST", "/api/auth/organization/invite-member", {
        email: invitee.email,
        role: "admin",
        organizationId: owner.orgId,
      }),
    )
  ).json;
  const members = [{ value: invitee.id }];
  const group = (await done(ours("POST", "/Groups", { displayName: "Twice" }))).json.id;
  await done(
    everywhere("PATCH", `/Groups/${group}`, patch({ op: "add", path: "members", value: members })),
  );
  const accepted = await invitee.auth("POST", "/api/auth/organization/accept-invitation", {
    invitationId,
  });
  expect(accepted.status).toBe(400);
  expect(accepted.json.code).toBe("USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION");
  expect(
    await instance.rows(
      `select role from member where organization_id = '${owner.orgId}' and user_id = '${invitee.id}'`,
    ),
  ).toEqual([{ role: "member" }]);
});

describe("groups", () => {
  it("are created, found, changed and deleted, with their members", async () => {
    const { boss, scim } = await newOwner("Gil");
    const [a, b, c] = [
      await newUser(scim, "ga"),
      await newUser(scim, "gb"),
      await newUser(scim, "gc"),
    ];
    const reply = await scim("POST", "/Groups", {
      schemas: [GROUP],
      displayName: "Engineering",
      externalId: "g-1",
      members: [{ value: a, display: "ga" }],
    });
    expect(reply.status).toBe(201);
    const { id } = reply.json;
    expect(reply.headers.location).toBe(`http://cloud.test${BASE}/Groups/${id}`);
    expect(reply.json).toMatchObject({
      schemas: [GROUP, GROUP_ROLE],
      displayName: "Engineering",
      externalId: "g-1",
      members: [{ value: a, display: "ga" }],
      [GROUP_ROLE]: { mappedRole: "member" },
      meta: { resourceType: "Group" },
    });
    expectRefusal(await scim("POST", "/Groups", { displayName: "Engineering" }), 409, "uniqueness");
    expectRefusal(await scim("POST", "/Groups", {}), 400, "invalidValue");

    const change = async (...operations: ReadonlyArray<object>) =>
      (await done(scim("PATCH", `/Groups/${id}`, patch(...operations)))).json;
    const membersAfter = async (...operations: ReadonlyArray<object>) =>
      new Set((await change(...operations)).members.map(({ value }: { value: string }) => value));
    expect(await membersAfter({ op: "Add", path: "members", value: [{ value: b }] })).toEqual(
      new Set([a, b]),
    );
    expect(await membersAfter({ op: "remove", path: `members[value eq "${a}"]` })).toEqual(
      new Set([b]),
    );
    expect(
      await membersAfter({ op: "replace", value: { id, members: [{ value: a }, { value: c }] } }),
    ).toEqual(new Set([a, c]));
    expect(await membersAfter({ op: "Remove", path: "members", value: [{ value: a }] })).toEqual(
      new Set([c]),
    );
    expect(await change({ op: "replace", value: { id, displayName: "Platform" } })).toMatchObject({
      displayName: "Platform",
      members: [{ value: c }],
    });
    expect(await membersAfter({ op: "remove", path: "members" })).toEqual(new Set());
    for (const operation of [
      { op: "add", path: "members", value: [{ value: "nobody" }] },
      { op: "add", path: "members", value: [{ display: "x" }] },
      { op: "remove", path: 'members[display eq "ga"]' },
      { op: "replace", path: "displayName", value: "" },
    ]) {
      expect((await scim("PATCH", `/Groups/${id}`, patch(operation))).status).toBe(400);
    }
    // One bad operation undoes the good ones before it.
    const half = patch(
      { op: "add", path: "members", value: [{ value: a }] },
      { op: "add", path: "members", value: [{ value: "nobody" }] },
    );
    expectRefusal(await scim("PATCH", `/Groups/${id}`, half), 400, "invalidValue");

    const put = { displayName: "Platform", members: [{ value: b }] };
    expect((await done(scim("PUT", `/Groups/${id}`, put))).json.members).toMatchObject([
      { value: b },
    ]);
    const find = async (query: string) => (await done(scim("GET", `/Groups?${query}`))).json;
    const filter = `filter=${encodeURIComponent('displayName eq "platform"')}`;
    expect(await find(filter)).toMatchObject({ totalResults: 1, Resources: [{ id }] });
    expect((await find(`${filter}&excludedAttributes=members`)).Resources[0]).not.toHaveProperty(
      "members",
    );

    expect((await scim("DELETE", `/Groups/${id}`)).status).toBe(204);
    expectRefusal(await scim("GET", `/Groups/${id}`), 404);
    // Leaving a group is not leaving the org.
    expect(await roleIn(boss.orgId, b)).toBe("member");
    for (const action of ["created", "updated", "deleted"]) {
      expect((await audited(`scim.group_${action}`, id))[0]).toMatchObject({
        orgId: boss.orgId,
        actorUserId: null,
      });
    }
  });

  it("give their members a role, and take back only what they gave", async () => {
    const { boss, scim } = await newOwner("Rhea");
    const newGroup = async (displayName: string, mappedRole: string, members: string[] = []) =>
      (
        await done(
          scim("POST", "/Groups", {
            displayName,
            members: members.map((value) => ({ value })),
            [GROUP_ROLE]: { mappedRole },
          }),
        )
      ).json.id as string;
    const setMembers = (group: string, members: ReadonlyArray<string>) => {
      const value = members.map((id) => ({ value: id }));
      return done(
        scim("PATCH", `/Groups/${group}`, patch({ op: "replace", path: "members", value })),
      );
    };
    const [ann, bill, vera] = [
      await newUser(scim, "ann"),
      await newUser(scim, "bill"),
      await newUser(scim, "vera"),
    ];
    const role = (id: string) => roleIn(boss.orgId, id);
    const setRole = (id: string, to: string) =>
      instance.cloud.db.execute(
        `update member set role = '${to}' where user_id = '${id}' and organization_id = '${boss.orgId}'`,
      );
    await setRole(bill, "admin");
    await setRole(vera, "viewer");
    const admins = await newGroup("Admins", "admin", [ann, boss.id]);
    const staff = await newGroup("Staff", "member", [ann, bill]);
    expect([await role(ann), await role(bill), await role(boss.id)]).toEqual([
      "admin",
      "admin",
      "owner",
    ]);
    expect((await audited("member.role_changed", ann))[0]).toMatchObject({
      actorUserId: null,
      metadata: { from: "member", to: "admin", source: "scim" },
    });
    await setMembers(admins, [boss.id]);
    expect(await role(ann)).toBe("member");
    await setMembers(admins, []);
    // Bill was made an admin by hand, and the owner is not the directory's to change.
    await setMembers(staff, []);
    expect([await role(bill), await role(boss.id)]).toEqual(["admin", "owner"]);

    // Leaving a group makes nobody more than they were.
    const guests = await newGroup("Guests", "viewer", [vera]);
    await setMembers(guests, []);
    expect(await role(vera)).toBe("viewer");

    await setMembers(staff, [ann]);
    const mapped = patch({ op: "replace", path: `${GROUP_ROLE}:mappedRole`, value: "viewer" });
    await done(scim("PATCH", `/Groups/${staff}`, mapped));
    expect(await role(ann)).toBe("viewer");
    const owners = patch({ op: "replace", value: { [GROUP_ROLE]: { mappedRole: "owner" } } });
    expectRefusal(await scim("PATCH", `/Groups/${staff}`, owners), 400, "invalidValue");

    // Whoever leaves the org leaves its groups.
    await done(scim("PATCH", `/Users/${ann}`, OFF));
    expect((await done(scim("GET", `/Groups/${staff}`))).json.members).toEqual([]);
  });

  it("of every org are open to an instance-wide token, which also adds people to the org", async () => {
    const group = (await done(ours("POST", "/Groups", { displayName: "Shared" }))).json.id;
    expectRefusal(await everywhere("POST", "/Groups", { displayName: "Whose?" }), 403);
    const id = await newUser(everywhere, "joiner");
    const join = patch({ op: "add", path: "members", value: [{ value: id }] });
    await done(everywhere("PATCH", `/Groups/${group}`, join));
    expect(await roleIn(owner.orgId, id)).toBe("member");
    expect(await audited("member.added", id)).toMatchObject([
      { orgId: owner.orgId, metadata: { role: "member", source: "scim" } },
    ]);
  });
});

it("a person whom SCIM made has no password to sign in with", async () => {
  const id = await newUser(ours, "nopass");
  expect((await instance.trySignIn("nopass@corp.test", PASSWORD)).status).toBe(401);
  expect(await instance.rows(`select id from session where user_id = '${id}'`)).toEqual([]);
});
