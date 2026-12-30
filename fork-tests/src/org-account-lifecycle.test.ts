/**
 * How an org is suspended and left, and how an account changes hands or ends: what stops at once,
 * what stays, and who may not do it.
 */
import type { Cloud, CloudUser } from "@cabricode/cloud/testkit/cloudServer";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { done, type Instance, PASSWORD, startInstance } from "./instance.ts";

/** Tunnels are checked again every 15 seconds, which must not pass for closing them at once. */
const AT_ONCE = { timeout: 10_000 };

let instance: Instance;
let cloud: Cloud;
let root: CloudUser;
beforeAll(async () => {
  instance = await startInstance();
  ({ cloud, root } = instance);
});
afterAll(() => cloud.stop());

const rows = (query: string) => instance.rows(query);
const newMember = async (owner: CloudUser, name: string, role = "member") => {
  const who = await cloud.signUp(name);
  await cloud.join(owner, who, role);
  await activate(who, owner.orgId);
  return who;
};
const activate = (who: CloudUser, organizationId: string) =>
  done(who.api("PUT", "/v1/account/active-org", { organizationId }));
/** An online machine of `owner` that has answered the request every connection starts with. */
const onlineMachine = async (owner: CloudUser) => {
  const online = await cloud.onlineMachine(owner);
  await expect.poll(() => online.host.revocations.length).toBe(1);
  return online;
};
const grant = (owner: CloudUser, environmentId: string, who: CloudUser) =>
  done(
    owner.api("POST", `/v1/admin/orgs/${owner.orgId}/environments/${environmentId}/grants`, {
      subjectType: "user",
      subjectId: who.id,
      accessLevel: "connect",
    }),
  );
/** Resolves when the cloud ends an issue stream that is already open. */
const streamOf = async (who: CloudUser, orgId: string) => {
  const { request, response } = cloud.open("GET", `/v1/orgs/${orgId}/issues/stream`, {
    headers: { authorization: `Bearer ${who.jwt}` },
  });
  request.end();
  const stream = await response;
  expect(stream.statusCode).toBe(200);
  const state = { ended: false };
  stream.on("close", () => (state.ended = true));
  stream.on("error", () => {});
  stream.resume();
  return state;
};
const apiKeyOf = async (who: CloudUser) =>
  (await done(who.auth("POST", "/api/auth/api-key/create", { name: "ci" }))).json.key as string;
const statusWith = async (credential: string, method = "GET", path = "/v1/orgs") =>
  (await cloud.client({ authorization: `Bearer ${credential}` })(method, path)).status;

describe("a suspended org", () => {
  const suspendedAt = async (orgId: string) =>
    (await rows(`select suspended_at from organization where id = '${orgId}'`))[0]!.suspended_at;

  it("is cut off at once and run by superadmins alone until it is let back", AT_ONCE, async () => {
    const owner = await cloud.signUp("Olive");
    const admin = await newMember(owner, "Adam", "admin");
    const { machine, linked, host, hostname } = await onlineMachine(owner);
    const stream = await streamOf(admin, owner.orgId);
    const org = `/v1/admin/orgs/${owner.orgId}`;
    const [membership] = await rows(
      `select id from member where organization_id = '${owner.orgId}' and user_id = '${admin.id}'`,
    );

    // None of its own can do it, or undo it.
    for (const who of [owner, admin]) {
      expect((await who.api("POST", `${org}/suspend`, {})).status).toBe(403);
    }
    await done(root.api("POST", `${org}/suspend`, { reason: "Unpaid" }));
    // Grantees are out before the tunnel goes, with a code that lets the machine try again.
    expect(await host.closed).toBe(4423);
    expect(host.revocations).toHaveLength(2);
    expect(host.revocations[1]).not.toHaveProperty("actorUserId");
    await expect.poll(() => stream.ended).toBe(true);
    expect((await cloud.send("GET", "/", { host: hostname })).status).toBe(530);
    const attach = () =>
      cloud.connectHost(machine, linked.environmentCredential, linked.endpointRuntime!);
    expect(await attach().closed).toBe(503);

    const at = await suspendedAt(owner.orgId);
    expect(at).not.toBeNull();
    for (const who of [owner, admin]) {
      for (const [method, path, body] of [
        ["GET", `${org}/members`],
        ["GET", `${org}/issue-scopes`],
        ["PATCH", `${org}/members/${membership!.id}/role`, { role: "viewer" }],
        ["POST", `${org}/unsuspend`],
      ] as const) {
        const { status } = await who.api(method, path, body);
        expect([403, 404], `${method} ${path}`).toContain(status);
      }
      for (const data of [{ suspendedAt: null }, { name: "Back", suspendedAt: null }]) {
        const raw = await who.auth("POST", "/api/auth/organization/update", {
          organizationId: owner.orgId,
          data,
        });
        expect(raw.status, raw.text).toBeGreaterThanOrEqual(400);
      }
      const active = await who.api("PUT", "/v1/account/active-org", {
        organizationId: owner.orgId,
      });
      expect(active.status).toBe(403);
    }
    expect(await suspendedAt(owner.orgId)).toEqual(at);
    expect((await done(root.api("GET", `${org}/members`))).json.members).toHaveLength(2);
    await done(root.api("PATCH", `${org}/members/${membership!.id}/role`, { role: "member" }));

    await done(root.api("POST", `${org}/unsuspend`));
    const back = attach();
    await back.next("welcome");
    // It hears again that every grantee is out, and then who lost their role meanwhile.
    await expect.poll(() => back.revocations.length).toBe(2);
    expect(back.revocations.map(({ actorUserId }) => actorUserId)).toEqual([undefined, admin.id]);
    back.disconnect();
    await done(owner.api("GET", `${org}/members`));
    const log = [
      ...(await instance.audit("organization.suspended")),
      ...(await instance.audit("organization.unsuspended")),
    ];
    expect(log).toMatchObject([
      { orgId: owner.orgId, actorUserId: root.id, metadata: { reason: "Unpaid" } },
      { orgId: owner.orgId, actorUserId: root.id },
    ]);
  });

  it("cannot be made from Better Auth's own endpoints either", async () => {
    const owner = await cloud.signUp("Sly");
    await owner.auth("POST", "/api/auth/organization/update", {
      organizationId: owner.orgId,
      data: { name: "Sly's", suspendedAt: "2026-01-01T00:00:00.000Z" },
    });
    expect(await suspendedAt(owner.orgId)).toBeNull();
  });
});

it("an org's slug is a name that can stand in an address", async () => {
  const owner = await cloud.signUp("Sluggo");
  const update = (slug: string) =>
    owner.auth("POST", "/api/auth/organization/update", {
      organizationId: owner.orgId,
      data: { slug },
    });
  const slugOf = async () =>
    (await instance.rows(`select slug from organization where id = '${owner.orgId}'`))[0]!.slug;
  const before = await slugOf();
  for (const slug of [
    ".",
    "..",
    "a/b",
    "a b",
    "a\n",
    "a\u0000",
    "Acme",
    "-a",
    "a-",
    "a.b",
    "%2e%2e",
    "a".repeat(101),
  ]) {
    const reply = await update(slug);
    expect(reply.status, JSON.stringify(slug)).toBe(400);
    expect(reply.json.message).toBe("Invalid organization slug.");
  }
  expect(await slugOf()).toBe(before);
  await done(update("s"));
  await done(update("a".repeat(100)));
  await done(update("sluggo-2"));
  expect(await slugOf()).toBe("sluggo-2");
});

it("only a superadmin makes an org, and only through the admin API", async () => {
  const user = await cloud.signUp("Orla");
  const orgs = async () => (await rows("select id from organization")).length;
  const before = await orgs();
  for (const who of [user, root]) {
    for (const path of ["create", "create/"]) {
      const reply = await who.auth("POST", `/api/auth/organization/${path}`, {
        name: "Mine",
        slug: `mine-${who.id.toLowerCase()}`,
      });
      expect(reply.status, reply.text).toBe(404);
    }
  }
  expect((await user.api("POST", "/v1/admin/orgs", { name: "Mine" })).status).toBe(403);
  expect(await orgs()).toBe(before);
  await done(root.api("POST", "/v1/admin/orgs", { name: "Theirs" }));
  expect(await orgs()).toBe(before + 1);
});

describe("leaving an org", () => {
  const leave = (who: CloudUser, orgId: string) => who.api("POST", `/v1/orgs/${orgId}/leave`);

  it("ends everything the person had there, and nothing of anyone else", AT_ONCE, async () => {
    const owner = await cloud.signUp("Hanna");
    const leaver = await newMember(owner, "Lee");
    const stayer = await newMember(owner, "Stan");
    const shared = await onlineMachine(owner);
    await grant(owner, shared.machine.environmentId, leaver);
    await grant(owner, shared.machine.environmentId, stayer);
    // Linked while the org was active, so it is the org's.
    const own = await onlineMachine(leaver);
    const [theirStream, otherStream] = [
      await streamOf(leaver, owner.orgId),
      await streamOf(stayer, owner.orgId),
    ];
    const connect = `/v1/environments/${shared.machine.environmentId}/connect`;
    const call = await cloud.dpopClient(leaver);
    const [entered] = await Promise.all([call(connect), shared.host.answerCloud(shared.machine)]);
    expect(entered.status).toBe(200);

    // No agent can do it for them.
    const path = `/v1/orgs/${owner.orgId}/leave`;
    for (const credential of [await apiKeyOf(leaver), own.linked.environmentCredential]) {
      expect(await statusWith(credential)).toBe(200);
      expect(await statusWith(credential, "POST", path)).toBe(401);
    }
    const raw = { organizationId: owner.orgId };
    expect((await leaver.auth("POST", "/api/auth/organization/leave", raw)).status).toBe(404);

    expect((await done(leave(leaver, owner.orgId))).json).toEqual({
      leftOrganizationId: owner.orgId,
      activeOrganizationId: leaver.orgId,
    });
    expect(await own.host.closed).toBe(4403);
    expect(shared.host.revocations.at(-1)).toMatchObject({ actorUserId: leaver.id });
    await expect.poll(() => theirStream.ended).toBe(true);
    expect(otherStream.ended).toBe(false);
    expect((await call(connect)).status).toBe(403);
    const active = await rows(
      `select subject_id from cabricode_environment_grants
       where environment_id = '${shared.machine.environmentId}' and revoked_at is null`,
    );
    expect(active).toEqual([{ subject_id: stayer.id }]);
    expect(await instance.audit("member.left")).toMatchObject([
      { orgId: owner.orgId, actorUserId: leaver.id },
    ]);
    // Coming back does not bring the grant back.
    await cloud.join(owner, leaver, "member");
    await activate(leaver, owner.orgId);
    expect((await call(connect)).status).toBe(403);
    expect((await leave(leaver, root.orgId)).status).toBe(404);
    shared.host.disconnect();
  });

  it("is refused to the last owner who can act, also when two leave at once", async () => {
    const first = await cloud.signUp("First");
    expect((await leave(first, first.orgId)).status).toBe(409);
    const banned = await newMember(first, "Banned", "owner");
    await done(root.api("POST", `/v1/admin/users/${banned.id}/ban`, {}));
    expect((await leave(first, first.orgId)).status).toBe(409);
    const second = await newMember(first, "Second", "owner");
    const outcomes = await Promise.all([leave(first, first.orgId), leave(second, first.orgId)]);
    expect(outcomes.map(({ status }) => status).toSorted()).toEqual([200, 409]);
  });
});

describe("someone's own account", () => {
  const change = (who: CloudUser, currentPassword: string, newPassword = "my next password") =>
    who.api("POST", "/v1/account/password", { currentPassword, newPassword });

  it("changes its password in one session, which ends all the others", AT_ONCE, async () => {
    const who = await cloud.signUp("Cara");
    const other = await instance.signIn(who.email);
    const key = await apiKeyOf(who);
    const { host } = await onlineMachine(who);

    expect((await change(who, "a wrong password")).status).toBe(403);
    expect(await instance.audit("account.password_rejected")).toMatchObject([
      { actorUserId: who.id, targetId: who.id },
    ]);
    for (const credential of [other.jwt, key]) expect(await statusWith(credential)).toBe(200);

    expect((await done(change(who, PASSWORD))).json).toEqual({
      ok: true,
      revokedSessions: 1,
      revokedApiKeys: 1,
    });
    expect((await who.api("GET", "/v1/orgs")).status).toBe(200);
    for (const credential of [other.jwt, key]) expect(await statusWith(credential)).toBe(401);
    expect(host.revocations.at(-1)).toMatchObject({ actorUserId: who.id });
    host.disconnect();
    expect((await instance.trySignIn(who.email)).status).toBe(401);
    expect((await instance.trySignIn(who.email, "my next password")).status).toBe(200);
    const log = JSON.stringify(await rows("select * from cabricode_audit_logs"));
    expect(log).not.toMatch(/a wrong password|my next password|correct horse battery/u);
  });

  it("stops guesses at its password, the right one included", async () => {
    const who = await cloud.signUp("Guessed");
    for (let guess = 0; guess < 5; guess++) {
      expect((await change(who, `guess number ${guess}`)).status).toBe(403);
    }
    const limited = await change(who, PASSWORD);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
    // Whoever guessed has not kept anyone else from theirs.
    expect((await change(await cloud.signUp("Bystander"), PASSWORD)).status).toBe(200);
  });

  it("lists its sessions without a token, and ends no one else's", async () => {
    const who = await cloud.signUp("Lister");
    const other = await instance.signIn(who.email);
    const stranger = await cloud.signUp("Stranger");
    const reply = await done(who.api("GET", "/v1/account/sessions"));
    const sessions = reply.json.sessions as Array<{ id: string; current: boolean }>;
    expect(sessions.map(({ current }) => current).toSorted()).toEqual([false, true]);
    const stored = await rows(`select id, token from session where user_id = '${who.id}'`);
    expect(stored).toHaveLength(2);
    for (const session of sessions) expect(session).not.toHaveProperty("token");
    for (const { token } of stored) expect(reply.text).not.toContain(token);

    const path = `/v1/account/sessions/${sessions.find(({ current }) => !current)!.id}`;
    // A superadmin has another endpoint for that, which is on record.
    for (const by of [stranger, root]) expect((await by.api("DELETE", path)).status).toBe(404);
    expect((await other.api("GET", "/v1/orgs")).status).toBe(200);
    await done(who.api("DELETE", path));
    expect((await other.api("GET", "/v1/orgs")).status).toBe(401);
    expect((await who.api("DELETE", path)).status).toBe(404);
  });
});

describe("a superadmin", () => {
  const users = "/v1/admin/users";
  const remove = (id: string) => root.api("DELETE", `${users}/${id}`);

  it("makes an account, once for each address", async () => {
    const input = { email: "Made@Example.com", name: "Made", password: PASSWORD };
    const { id } = (await done(root.api("POST", users, { ...input, orgId: root.orgId }))).json;
    expect((await root.api("POST", users, { ...input, email: "made@example.com" })).status).toBe(
      409,
    );
    const made = await instance.signIn("made@example.com");
    expect(made.id).toBe(id);
    const orgs = (await made.api("GET", "/v1/orgs")).json.orgs as Array<{ id: string }>;
    expect(orgs.map((org) => org.id)).toEqual([root.orgId]);
    expect((await made.api("GET", users)).status).toBe(403);
  });

  it("makes an account that is in no org until it is invited to one", async () => {
    const before = await rows("select id from organization");
    const input = { email: "loner@example.com", name: "Loner", password: PASSWORD };
    expect((await done(root.api("POST", users, { ...input, orgId: null }))).json.orgCount).toBe(0);
    expect(await rows("select id from organization")).toHaveLength(before.length);
    const loner = await instance.signIn(input.email);
    const read = async (path: string) => (await done(loner.api("GET", path))).json;
    expect(await read("/v1/orgs")).toEqual({ orgs: [] });
    expect(await read("/v1/issue-scopes")).toMatchObject({ scopes: [] });
    expect(await read("/v1/account/active-org")).toEqual({
      activeOrganizationId: null,
      organizations: [],
    });
    await cloud.join(root, loner, "member");
    expect(await read("/v1/account/active-org")).toMatchObject({
      activeOrganizationId: root.orgId,
      organizations: [{ id: root.orgId, role: "member" }],
    });
  });

  it("gives someone else a new password, which signs them out of everything", async () => {
    const target = await cloud.signUp("Forgetful");
    const { host } = await onlineMachine(target);
    const key = await apiKeyOf(target);
    const cliToken = await instance.cliTokenOf(target);
    // The CLI's tokens are good for the machines alone.
    const cliStatus = () => statusWith(cliToken, "GET", "/v1/environments");
    expect([await statusWith(key), await cliStatus()]).toEqual([200, 200]);
    const reset = (id: string) =>
      root.api("POST", `${users}/${id}/reset-password`, { password: "a new password" });
    expect((await reset(root.id)).status).toBe(409);
    await done(reset(target.id));
    for (const credential of [target.jwt, target.sessionToken, key]) {
      expect(await statusWith(credential)).toBe(401);
    }
    expect(await cliStatus()).toBe(401);
    expect(await rows(`select id from session where user_id = '${target.id}'`)).toEqual([]);
    expect(host.revocations.at(-1)).toMatchObject({ actorUserId: target.id });
    host.disconnect();
    expect((await instance.trySignIn(target.email)).status).toBe(401);
    expect((await instance.trySignIn(target.email, "a new password")).status).toBe(200);
  });

  it("deletes neither themselves nor an org's only owner", async () => {
    expect((await remove(root.id)).status).toBe(409);
    const owner = await cloud.signUp("Needed");
    const heir = await newMember(owner, "Heir");
    expect((await remove(owner.id)).status).toBe(409);
    expect((await owner.api("GET", "/v1/orgs")).status).toBe(200);
    // Once there is another owner, the org goes on without them.
    const [{ id }] = (await rows(
      `select id from member where organization_id = '${owner.orgId}' and user_id = '${heir.id}'`,
    )) as [{ id: string }];
    const role = `/v1/admin/orgs/${owner.orgId}/members/${id}/role`;
    await done(root.api("PATCH", role, { role: "owner" }));
    await done(remove(owner.id));
    expect(
      (await done(heir.api("GET", `/v1/admin/orgs/${owner.orgId}/members`))).json,
    ).toMatchObject({ members: [{ userId: heir.id }] });
  });

  it("cannot be deleted as the last one who can act", async () => {
    const deputy = await cloud.signUp("Deputy");
    const setRole = `${users}/${deputy.id}/role`;
    await done(root.api("PATCH", setRole, { role: "superadmin" }));
    const outcomes = await Promise.all([
      remove(deputy.id),
      deputy.api("DELETE", `${users}/${root.id}`),
    ]);
    // The other one was too late: refused, or gone.
    expect(outcomes.filter(({ status }) => status === 200)).toHaveLength(1);
    expect(await rows(`select id from "user" where role = 'superadmin'`)).toHaveLength(1);
  });
});
