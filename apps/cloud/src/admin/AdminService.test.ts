import { and, eq, sql } from "drizzle-orm";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import type { CabriCodeOrgId } from "@t3tools/contracts/cabricodeCloud";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import * as CloudDb from "../db.ts";
import * as Server from "../server.ts";
import { layerConfig } from "../testkit/cloudDb.ts";
import { loadAdminPrincipal } from "./AdminAuth.ts";
import * as AdminService from "./AdminService.ts";

import { invitationRef } from "../auth/audit.ts";
import { invitation, member, organization, session, user } from "../persistence/auth-schema.ts";
import { auditLogs, environmentGrants, issueScopes } from "../persistence/schema.ts";
import { type Cloud, type CloudUser, makeMachine, startCloud } from "../testkit/cloudServer.ts";

let cloud: Cloud;
/** The instance's superadmin, who is in no org but their own. */
let root: CloudUser;
/** Owner, admin, member and viewer of one org, `orgId`. */
let owner: CloudUser;
let admin: CloudUser;
let plain: CloudUser;
let viewer: CloudUser;
/** Owns another org. */
let outsider: CloudUser;
let orgId: string;

/** Everyone owns the org they signed up with, which already lets them in for that org. */
const ownNothing = (who: CloudUser) =>
  cloud.db
    .update(member)
    .set({ role: "member" })
    .where(and(eq(member.userId, who.id), eq(member.organizationId, who.orgId)));
const makeSuperadmin = (who: CloudUser) =>
  cloud.db.update(user).set({ role: "superadmin" }).where(eq(user.id, who.id));

beforeAll(async () => {
  cloud = await startCloud({ allowPublicSignup: true });
  [root, owner, admin, plain, viewer, outsider] = (await Promise.all(
    ["Root", "Olive", "Adam", "Mia", "Vic", "Oscar"].map((name) => cloud.signUp(name)),
  )) as [CloudUser, CloudUser, CloudUser, CloudUser, CloudUser, CloudUser];
  orgId = owner.orgId;
  await makeSuperadmin(root);
  await cloud.join(owner, admin, "admin");
  await cloud.join(owner, plain, "member");
  await cloud.join(owner, viewer, "viewer");
  await Promise.all([admin, plain, viewer].map(ownNothing));
});
afterAll(() => cloud.stop());

const status = async (...input: Parameters<CloudUser["api"]>) => (await root.api(...input)).status;
const statusOf = async (who: CloudUser, ...input: Parameters<CloudUser["api"]>) =>
  (await who.api(...input)).status;
const memberOf = async (org: string, who: CloudUser) => {
  const [row] = await cloud.db
    .select()
    .from(member)
    .where(and(eq(member.organizationId, org), eq(member.userId, who.id)));
  return row;
};
const auditOf = (targetId: string) =>
  cloud.db.select().from(auditLogs).where(eq(auditLogs.targetId, targetId));
const AUDITED = { ipAddress: expect.any(String) };

/** A new org of `root` with `people` in it, for tests that change who is in it. */
const newOrg = async (people: ReadonlyArray<readonly [CloudUser, string]> = []) => {
  const created = await root.api("POST", "/v1/admin/orgs", { name: "Scratch" });
  expect(created.status, created.text).toBe(200);
  for (const [who, role] of people) {
    await cloud.join({ ...root, orgId: created.json.id }, who, role);
    // Joining makes the org their active one, where new machines would go.
    await who.auth("POST", "/api/auth/organization/set-active", { organizationId: who.orgId });
  }
  return created.json.id as string;
};

describe("who gets in", () => {
  const id = "00000000-0000-4000-8000-000000000000";
  const inOrg = (org: string): ReadonlyArray<readonly [string, string, object?]> => [
    ["GET", `/v1/admin/overview?orgId=${org}`],
    ["GET", `/v1/admin/orgs/${org}/members`],
    ["PATCH", `/v1/admin/orgs/${org}/members/${id}/role`, { role: "member" }],
    ["DELETE", `/v1/admin/orgs/${org}/members/${id}`],
    ["GET", `/v1/admin/orgs/${org}/invitations`],
    ["POST", `/v1/admin/orgs/${org}/invitations`, { email: "x@example.com", role: "member" }],
    ["DELETE", `/v1/admin/orgs/${org}/invitations/${id}`],
    ["GET", `/v1/admin/environments?orgId=${org}`],
    ["GET", `/v1/admin/orgs/${org}/environments/${id}/grants`],
    [
      "POST",
      `/v1/admin/orgs/${org}/environments/${id}/grants`,
      { subjectType: "role", subjectId: "member", accessLevel: "connect" },
    ],
    ["DELETE", `/v1/admin/orgs/${org}/environments/${id}/grants/${id}`],
    ["GET", `/v1/admin/audit-logs?orgId=${org}`],
    ["GET", `/v1/admin/shared-threads?orgId=${org}`],
  ];
  const superadminOnly: ReadonlyArray<readonly [string, string, object?]> = [
    ["POST", "/v1/admin/orgs", { name: "Mine" }],
    ["GET", "/v1/admin/users"],
    ["PATCH", `/v1/admin/users/${id}/role`, { role: "superadmin" }],
    ["POST", `/v1/admin/users/${id}/ban`, {}],
    ["POST", `/v1/admin/users/${id}/unban`],
    ["POST", `/v1/admin/users/${id}/revoke-sessions`],
  ];
  const everyRoute = () => [
    ...inOrg(orgId),
    ...superadminOnly,
    ["GET", "/v1/admin/overview"] as const,
    ["GET", "/v1/admin/orgs"] as const,
    ["GET", "/v1/admin/environments"] as const,
    ["DELETE", `/v1/admin/environments/${id}`] as const,
    ["GET", "/v1/admin/audit-logs"] as const,
    ["GET", "/v1/admin/shared-threads"] as const,
    ["DELETE", `/v1/admin/shared-threads/${id}`] as const,
  ];

  it("is nobody without a live session JWT", async () => {
    const { linked } = await cloud.onlineMachine(owner);
    const apiKey = (await root.auth("POST", "/api/auth/api-key/create", { name: "ci" })).json.key;
    expect(apiKey).toMatch(/^cabri_/);
    // The same key works where API keys are welcome.
    const withKey = cloud.client({ authorization: `Bearer ${apiKey}` });
    expect((await withKey("GET", "/v1/orgs")).status).toBe(200);

    const credentials = {
      none: undefined,
      apiKey,
      environment: linked.environmentCredential,
      sessionToken: root.sessionToken,
      forged: `${root.jwt.slice(0, -4)}AAAA`,
    };
    for (const [name, credential] of Object.entries(credentials)) {
      const client = cloud.client(credential ? { authorization: `Bearer ${credential}` } : {});
      for (const [method, path, body] of everyRoute()) {
        expect((await client(method, path, body)).status, `${name} ${method} ${path}`).toBe(401);
      }
    }
    // A cookie is not taken either, so other sites cannot act as the signed-in user.
    const cookie = cloud.client({ cookie: `cabricode.session_token=${root.sessionToken}` });
    expect((await cookie("GET", "/v1/admin/overview")).status).toBe(401);
  });

  it("is refused everywhere without an org to manage", async () => {
    for (const who of [plain, viewer]) {
      for (const [method, path, body] of everyRoute()) {
        expect(await statusOf(who, method, path, body), `${method} ${path}`).toBe(403);
      }
    }
  });

  it("keeps an org's owner and admin inside it, and out of the instance's own business", async () => {
    for (const who of [owner, admin]) {
      for (const [method, path, body] of superadminOnly) {
        expect(await statusOf(who, method, path, body), `${method} ${path}`).toBe(403);
      }
      for (const [method, path, body] of inOrg(outsider.orgId)) {
        expect(await statusOf(who, method, path, body), `${method} ${path}`).toBe(404);
      }
      const orgs = (await who.api("GET", "/v1/admin/orgs")).json.orgs as Array<{ id: string }>;
      expect(orgs.map((org) => org.id)).toEqual([orgId]);
      expect(await statusOf(who, "GET", `/v1/admin/orgs/${orgId}/members`)).toBe(200);
    }
    for (const [method, path, body] of inOrg(orgId)) {
      expect(await statusOf(outsider, method, path, body), `${method} ${path}`).toBe(404);
    }
    // Nothing tells a foreign org from one that does not exist, even for a superadmin.
    expect(await status("GET", "/v1/admin/orgs/nope/members")).toBe(404);
  });

  it("ignores a membership that only sees the org, and a suspended org", async () => {
    const guest = await cloud.signUp("Guest");
    await cloud.join(owner, guest, "viewer");
    // Manages their own org, so they get in, but not to this one.
    expect(await statusOf(guest, "GET", "/v1/admin/overview")).toBe(200);
    for (const [method, path, body] of inOrg(orgId)) {
      expect(await statusOf(guest, method, path, body), `${method} ${path}`).toBe(404);
    }
    await cloud.db
      .update(organization)
      .set({ suspendedAt: sql`now()` })
      .where(eq(organization.id, guest.orgId));
    expect(await statusOf(guest, "GET", "/v1/admin/overview")).toBe(403);
  });
});

describe("the overview", () => {
  it("counts the instance for a superadmin and the managed orgs for others", async () => {
    const { machine, host } = await cloud.onlineMachine(outsider);
    const all = (await root.api("GET", "/v1/admin/overview")).json;
    const theirs = (await outsider.api("GET", "/v1/admin/overview")).json;
    const picked = (await root.api("GET", `/v1/admin/overview?orgId=${outsider.orgId}`)).json;
    expect(theirs).toMatchObject({
      scope: "org",
      counts: { orgs: 1, users: 1, environments: 1, onlineTunnels: 1, activeGrants: 0 },
    });
    expect(picked.counts).toEqual(theirs.counts);
    expect(all.scope).toBe("instance");
    expect(all.counts.users).toBeGreaterThanOrEqual(6);
    expect(all.counts.orgs).toBeGreaterThan(theirs.counts.orgs);
    expect(theirs.recentAuditLogs.length).toBeGreaterThan(0);
    for (const entry of theirs.recentAuditLogs) expect(entry.orgId).toBe(outsider.orgId);
    host.disconnect();
    await outsider.api("DELETE", `/v1/admin/environments/${machine.environmentId}`);
  });
});

describe("organizations", () => {
  it("are created with an owner and an issue scope", async () => {
    const created = await root.api("POST", "/v1/admin/orgs", { name: "Rocket" });
    expect(created.json).toMatchObject({ name: "Rocket", memberCount: 1, environmentCount: 0 });
    const { id } = created.json;
    expect(await memberOf(id, root)).toMatchObject({ role: "owner" });
    expect(await cloud.db.select().from(issueScopes).where(eq(issueScopes.orgId, id))).toHaveLength(
      1,
    );
    expect(await auditOf(id)).toMatchObject([
      { action: "organization.created", orgId: id, actorUserId: root.id, ...AUDITED },
    ]);
    expect(await status("POST", "/v1/admin/orgs", { name: " " })).toBe(400);
  });

  it("let an admin manage members but not owners", async () => {
    const org = await newOrg([
      [owner, "owner"],
      [admin, "admin"],
      [plain, "member"],
    ]);
    const path = async (who: CloudUser) =>
      `/v1/admin/orgs/${org}/members/${(await memberOf(org, who))!.id}`;
    const setRole = async (by: CloudUser, who: CloudUser, role: string) =>
      statusOf(by, "PATCH", `${await path(who)}/role`, { role });

    const listed = (await admin.api("GET", `/v1/admin/orgs/${org}/members`)).json.members;
    expect(listed).toHaveLength(4);
    expect(listed).toContainEqual({
      id: (await memberOf(org, plain))!.id,
      userId: plain.id,
      email: plain.email,
      name: "Mia",
      banned: false,
      role: "member",
      joinedAt: expect.any(String),
    });

    expect(await setRole(admin, plain, "owner")).toBe(403);
    expect(await setRole(admin, admin, "owner")).toBe(403);
    expect(await setRole(admin, owner, "member")).toBe(403);
    expect(await statusOf(admin, "DELETE", await path(owner))).toBe(403);
    expect(await setRole(admin, plain, "viewer")).toBe(204);
    expect(await memberOf(org, plain)).toMatchObject({ role: "viewer" });
    // Ownership hidden among several roles is still ownership.
    await cloud.db
      .update(member)
      .set({ role: "member,owner" })
      .where(eq(member.id, (await memberOf(org, plain))!.id));
    expect(await setRole(admin, plain, "viewer")).toBe(403);
    expect(await setRole(owner, plain, "member")).toBe(204);

    expect(await statusOf(admin, "DELETE", await path(plain))).toBe(204);
    expect(await memberOf(org, plain)).toBeUndefined();
    const entries = (await auditOf(plain.id)).filter((entry) => entry.orgId === org);
    expect(entries).toContainEqual(
      expect.objectContaining({
        action: "member.role_changed",
        actorUserId: admin.id,
        metadata: { from: "member", to: "viewer" },
        ...AUDITED,
      }),
    );
    expect(entries).toContainEqual(
      expect.objectContaining({ action: "member.removed", actorUserId: admin.id, ...AUDITED }),
    );
    // A member of one org is not reached through another.
    const foreign = (await memberOf(orgId, viewer))!.id;
    expect(await status("DELETE", `/v1/admin/orgs/${org}/members/${foreign}`)).toBe(404);
  });

  it("always keep an owner", async () => {
    const org = await newOrg([[owner, "owner"]]);
    const memberPath = async (who: CloudUser) =>
      `/v1/admin/orgs/${org}/members/${(await memberOf(org, who))!.id}`;
    const [ownerPath, rootPath] = await Promise.all([memberPath(owner), memberPath(root)]);
    // Two owners stepping each other down at once: one of them stays.
    const demoted = await Promise.all([
      statusOf(owner, "PATCH", `${rootPath}/role`, { role: "member" }),
      statusOf(root, "PATCH", `${ownerPath}/role`, { role: "member" }),
    ]);
    // The second would leave no owner (409), or is no owner anymore (403).
    expect(demoted.filter((outcome) => outcome === 204)).toHaveLength(1);
    expect([403, 409]).toContain(demoted.find((outcome) => outcome !== 204));
    const last = demoted[0] === 204 ? ownerPath : rootPath;
    expect(await status("PATCH", `${last}/role`, { role: "admin" })).toBe(409);
    expect(await status("DELETE", last)).toBe(409);
    expect(await status("PATCH", `${last}/role`, { role: "owner" })).toBe(204);
  });

  it("invite people, once per address", async () => {
    const path = `/v1/admin/orgs/${orgId}/invitations`;
    const invite = (by: CloudUser, email: string, role = "member") =>
      by.api("POST", path, { email, role });
    const pending = async () =>
      ((await owner.api("GET", path)).json.invitations as Array<{ id: string }>).map(
        ({ id }) => id,
      );

    expect((await invite(admin, "new@example.com", "owner")).status).toBe(403);
    expect((await invite(admin, plain.email.toUpperCase())).status).toBe(409);
    expect((await invite(admin, "not an address")).status).toBe(400);
    const first = await invite(admin, "New@Example.com");
    expect(first.json).toMatchObject({
      invitation: { email: "new@example.com", role: "member", inviterEmail: admin.email },
      invitePath: `/accept-invitation?id=${first.json.invitation.id}`,
    });
    const second = await invite(owner, "new@example.com", "viewer");
    expect(await pending()).toEqual([second.json.invitation.id]);

    const { id } = second.json.invitation;
    expect(await statusOf(outsider, "DELETE", `${path}/${id}`)).toBe(404);
    expect(
      await statusOf(outsider, "DELETE", `/v1/admin/orgs/${outsider.orgId}/invitations/${id}`),
    ).toBe(404);
    expect(await statusOf(admin, "DELETE", `${path}/${id}`)).toBe(204);
    expect(await statusOf(admin, "DELETE", `${path}/${id}`)).toBe(404);
    expect(await pending()).toEqual([]);
    expect(await auditOf(id)).toEqual([]);
    expect((await auditOf(invitationRef(id))).map(({ action }) => action).toSorted()).toEqual([
      "invitation.canceled",
      "invitation.created",
    ]);
  });

  it("are joined with the invitation they send", async () => {
    const joiner = await cloud.signUp("Joiner");
    const invited = await admin.api("POST", `/v1/admin/orgs/${orgId}/invitations`, {
      email: joiner.email,
      role: "viewer",
    });
    const accepted = await joiner.auth("POST", "/api/auth/organization/accept-invitation", {
      invitationId: invited.json.invitation.id,
    });
    expect(accepted.status, accepted.text).toBe(200);
    expect(await memberOf(orgId, joiner)).toMatchObject({ role: "viewer" });
    const [row] = await cloud.db
      .select()
      .from(invitation)
      .where(eq(invitation.id, invited.json.invitation.id));
    expect(row!.expiresAt.getTime() - row!.createdAt.getTime()).toBe(7 * 24 * 60 * 60 * 1_000);
  });
});

describe("users", () => {
  type Listed = { items: Array<{ id: string; email: string }>; nextCursor: string | null };
  const listUsers = async (query: string) =>
    (await root.api("GET", `/v1/admin/users?${query}`)).json as Listed;

  it("are searched literally and paged without gaps", async () => {
    expect((await listUsers("query=OLIVE%40example")).items).toMatchObject([
      {
        id: owner.id,
        email: owner.email,
        name: "Olive",
        instanceRole: "user",
        banned: false,
        banReason: null,
        activeSessionCount: 1,
      },
    ]);
    expect((await listUsers("query=%25")).items).toEqual([]);
    expect((await listUsers("query=_live")).items).toEqual([]);

    const all = (await listUsers("limit=200")).items.map(({ id }) => id);
    const paged: Array<string> = [];
    let cursor: string | null = null;
    do {
      const page: Listed = await listUsers(`limit=2${cursor ? `&cursor=${cursor}` : ""}`);
      expect(page.items.length).toBeLessThanOrEqual(2);
      paged.push(...page.items.map(({ id }) => id));
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(paged).toEqual(all);
    expect(await status("GET", "/v1/admin/users?cursor=nonsense")).toBe(400);
    expect(await status("GET", "/v1/admin/users?limit=0")).toBe(400);
  });

  it("are promoted and demoted, but never the caller or the last superadmin", async () => {
    const deputy = await cloud.signUp("Deputy");
    const setRole = (by: CloudUser, who: CloudUser, role: string) =>
      statusOf(by, "PATCH", `/v1/admin/users/${who.id}/role`, { role });
    expect(await setRole(root, root, "user")).toBe(409);
    expect(await setRole(root, deputy, "admin")).toBe(400);
    expect(await setRole(root, deputy, "superadmin")).toBe(204);
    // Holds at once, on the token they already have.
    expect(await statusOf(deputy, "GET", "/v1/admin/users")).toBe(200);
    const outcomes = await Promise.all([
      setRole(root, deputy, "user"),
      setRole(deputy, root, "user"),
    ]);
    // The second finds itself demoted already (403) or would remove the last one (409).
    expect(outcomes.filter((outcome) => outcome === 204)).toHaveLength(1);
    await makeSuperadmin(root);
    await cloud.db.update(user).set({ role: "user" }).where(eq(user.id, deputy.id));
    expect(await statusOf(deputy, "GET", "/v1/admin/users")).toBe(403);
    expect(await auditOf(deputy.id)).toContainEqual(
      expect.objectContaining({
        action: "user.role_changed",
        orgId: null,
        actorUserId: root.id,
        metadata: { from: "user", to: "superadmin" },
        ...AUDITED,
      }),
    );
    expect(await status("PATCH", "/v1/admin/users/nope/role", { role: "user" })).toBe(404);
  });

  it("lose their sessions, relay tokens and tunnels when banned", async () => {
    const target = await cloud.signUp("Target");
    const { machine, host } = await cloud.onlineMachine(target);
    const call = await cloud.dpopClient(target);
    const relayStatus = `/v1/environments/${machine.environmentId}/status`;
    const [before] = await Promise.all([call(relayStatus), host.answerCloud(machine)]);
    expect(before.json.status).toBe("online");
    expect(await statusOf(target, "GET", "/v1/admin/overview")).toBe(200);

    expect(await status("POST", `/v1/admin/users/${root.id}/ban`, {})).toBe(409);
    const ban = `/v1/admin/users/${target.id}/ban`;
    expect(await status("POST", ban, { reason: "Left the company" })).toBe(204);
    expect(await host.closed).toBe(4403);
    expect((await call(relayStatus)).status).toBe(401);
    expect(await statusOf(target, "GET", "/v1/admin/overview")).toBe(401);
    expect(await cloud.db.select().from(session).where(eq(session.userId, target.id))).toHaveLength(
      0,
    );
    const signIn = () =>
      cloud.client({ origin: "http://app.test" })("POST", "/api/auth/sign-in/email", {
        email: target.email,
        password: "correct horse battery",
      });
    expect((await signIn()).status).toBe(403);
    expect((await listUsers("query=target")).items).toMatchObject([
      { banned: true, banReason: "Left the company", activeSessionCount: 0 },
    ]);

    expect(await status("POST", `/v1/admin/users/${target.id}/unban`)).toBe(204);
    expect((await signIn()).status).toBe(200);
    expect(await auditOf(target.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: "user.banned",
          actorUserId: root.id,
          metadata: expect.objectContaining({ reason: "Left the company", revokedSessions: 1 }),
          ...AUDITED,
        }),
        expect.objectContaining({ action: "user.unbanned", actorUserId: root.id }),
      ]),
    );
    for (const action of ["ban", "unban", "revoke-sessions"]) {
      expect(await status("POST", `/v1/admin/users/nope/${action}`, {})).toBe(404);
    }
  });

  it("leave a superadmin when superadmins ban each other", async () => {
    const rival = await cloud.signUp("Rival");
    await makeSuperadmin(rival);
    const outcomes = await Promise.all([
      status("POST", `/v1/admin/users/${rival.id}/ban`, {}),
      statusOf(rival, "POST", `/v1/admin/users/${root.id}/ban`, {}),
    ]);
    expect(outcomes.filter((outcome) => outcome === 204)).toHaveLength(1);
    if (outcomes[1] === 204) root = await recover(root);
    await cloud.db.update(user).set({ role: "user" }).where(eq(user.id, rival.id));
  });

  /** Signs a banned superadmin back in for the tests that follow. */
  const recover = async (who: CloudUser) => {
    await cloud.db.update(user).set({ banned: false }).where(eq(user.id, who.id));
    const reply = await cloud.client({ origin: "http://app.test" })(
      "POST",
      "/api/auth/sign-in/email",
      { email: who.email, password: "correct horse battery" },
    );
    return cloud.signedIn(reply.headers["set-auth-token"] as string, who.id, who.email);
  };

  it("are signed out everywhere", async () => {
    const target = await cloud.signUp("Signedout");
    const call = await cloud.dpopClient(target);
    const relayStatus = `/v1/environments/${makeMachine().environmentId}/status`;
    expect((await call(relayStatus)).status).toBe(403);
    expect(await status("POST", `/v1/admin/users/${target.id}/revoke-sessions`)).toBe(204);
    expect((await call(relayStatus)).status).toBe(401);
    expect(await statusOf(target, "GET", "/v1/orgs")).toBe(401);
    expect(await auditOf(target.id)).toContainEqual(
      expect.objectContaining({
        action: "user.sessions_revoked",
        metadata: { revokedSessions: 1, revokedCliTokens: 0, revokedApiKeys: 0 },
      }),
    );
  });
});

describe("a caller who lost their role while the request was under way", () => {
  it("changes nothing", async () => {
    const stale = await cloud.signUp("Stale");
    await makeSuperadmin(stale);
    const invited = await owner.api("POST", `/v1/admin/orgs/${orgId}/invitations`, {
      email: "waiting@example.com",
      role: "member",
    });
    const machine = makeMachine();
    await cloud.link(owner, machine);
    const membership = (await memberOf(orgId, viewer))!;
    // Read before the ban, as a request that waited for a lock did.
    const principal = (await loadAdminPrincipal(cloud.db, stale.id))!;
    expect(principal.instanceRole).toBe("superadmin");
    expect(await status("POST", `/v1/admin/users/${stale.id}/ban`, {})).toBe(204);

    const org = orgId as CabriCodeOrgId;
    const target = {
      orgId: org,
      environmentId: machine.environmentId as AdminService.GrantTarget["environmentId"],
    };
    const caller = { principal, headers: null };
    const grant = { subjectType: "role", subjectId: "viewer", accessLevel: "connect" } as const;
    const outcomes = await Effect.gen(function* () {
      const service = yield* AdminService.AdminService;
      return yield* Effect.forEach(
        [
          service.createOrg(caller, { name: "Late" }),
          service.setMemberRole(caller, { orgId: org, memberId: membership.id, role: "admin" }),
          service.removeMember(caller, { orgId: org, memberId: membership.id }),
          service.invite(caller, org, { email: "late@example.com", role: "owner" }),
          service.cancelInvitation(caller, {
            orgId: org,
            invitationId: invited.json.invitation.id,
          }),
          service.setUserRole(caller, plain.id, "superadmin"),
          service.banUser(caller, plain.id, {}),
          service.unbanUser(caller, stale.id),
          service.revokeSessions(caller, plain.id),
          service.createGrant(caller, target, grant),
          service.revokeGrant(caller, { ...target, grantId: "any" }),
          service.unlinkEnvironment(caller, machine.environmentId),
        ] as ReadonlyArray<Effect.Effect<unknown, { readonly _tag: string }>>,
        (change) => Effect.flip(Effect.asVoid(change)).pipe(Effect.map(({ _tag }) => _tag)),
      );
    }).pipe(
      Effect.provide(
        Server.layerServices.pipe(
          Layer.provide(Layer.sync(CloudDb.CloudDb, () => CloudDb.make(cloud.db))),
          Layer.provide(layerConfig),
          Layer.provide(NodeHttpServer.layerHttpServices),
        ),
      ),
      Effect.runPromise,
    );
    // An unlink finds no machine they manage; the rest say why.
    expect(outcomes).toEqual([
      ...Array.from({ length: 11 }, () => "CabriCodeForbiddenError"),
      "CabriCodeNotFoundError",
    ]);
    expect(await memberOf(orgId, viewer)).toEqual(membership);
    expect(await statusOf(plain, "GET", "/v1/orgs")).toBe(200);
  });
});

describe("environments", () => {
  const list = async (who: CloudUser, query = "") =>
    (await who.api("GET", `/v1/admin/environments${query}`)).json.environments as Array<{
      environmentId: string;
      orgId: string;
    }>;

  it("are listed with their live state to those who manage their org", async () => {
    const { machine, host, hostname } = await cloud.onlineMachine(owner);
    await cloud.link(outsider, makeMachine());
    const find = async (who: CloudUser, query?: string) =>
      (await list(who, query)).find((row) => row.environmentId === machine.environmentId);
    const row = {
      environmentId: machine.environmentId,
      label: machine.descriptor.label,
      orgId,
      ownerUserId: owner.id,
      ownerEmail: owner.email,
      providerKind: "cabricode_tunnel",
      hostname,
      online: true,
      activeGrantCount: 0,
      revokedAt: null,
      lastConnectedAt: expect.any(String),
    };
    for (const who of [root, owner, admin]) expect(await find(who)).toMatchObject(row);
    expect(await find(outsider)).toBeUndefined();
    expect(new Set((await list(admin)).map((entry) => entry.orgId))).toEqual(new Set([orgId]));
    expect(await find(root, `?orgId=${outsider.orgId}`)).toBeUndefined();
    host.disconnect();
    await expect.poll(() => find(admin)).toMatchObject({ online: false });

    const path = `/v1/admin/environments/${machine.environmentId}`;
    expect(await statusOf(outsider, "DELETE", path)).toBe(404);
    expect(await statusOf(admin, "DELETE", path)).toBe(204);
    expect(await find(admin)).toBeUndefined();
    expect(await find(admin, "?includeRevoked=true")).toMatchObject({
      revokedAt: expect.any(String),
      online: false,
    });
  });

  it("lose their credential and live tunnel when an admin unlinks them", async () => {
    const { machine, linked, host } = await cloud.onlineMachine(owner);
    const path = `/v1/admin/environments/${machine.environmentId}`;
    // The same machine's id in another org is another link, which this admin does not manage.
    const impostor = makeMachine(machine.environmentId);
    await cloud.link(outsider, impostor);
    expect(await statusOf(admin, "DELETE", path)).toBe(204);
    expect(await host.closed).toBe(4403);
    const again = cloud.connectHost(machine, linked.environmentCredential, linked.endpointRuntime!);
    expect(await again.closed).toBe(401);
    expect(await list(outsider)).toContainEqual(
      expect.objectContaining({ environmentId: machine.environmentId }),
    );
    expect(await auditOf(machine.environmentId)).toContainEqual(
      expect.objectContaining({
        action: "environment.unlinked",
        orgId,
        actorUserId: admin.id,
        metadata: { ownerUserId: owner.id },
        ...AUDITED,
      }),
    );
    expect(await status("DELETE", path)).toBe(204);
    expect(await status("DELETE", path)).toBe(404);
  });
});

describe("grants", () => {
  it("are created, replaced and revoked by those who manage the org", async () => {
    const machine = makeMachine();
    await plain.auth("POST", "/api/auth/organization/set-active", { organizationId: orgId });
    await cloud.link(plain, machine);
    const path = `/v1/admin/orgs/${orgId}/environments/${machine.environmentId}/grants`;
    const grant = (by: CloudUser, input: object) =>
      by.api("POST", path, { accessLevel: "connect", ...input });
    const toViewer = { subjectType: "user", subjectId: viewer.id };

    // Nobody outside the org gets in, and roles are the org's own.
    expect((await grant(admin, { subjectType: "user", subjectId: outsider.id })).status).toBe(404);
    expect((await grant(admin, { subjectType: "role", subjectId: "stranger" })).status).toBe(400);
    expect((await grant(admin, { ...toViewer, accessLevel: "root" })).status).toBe(400);
    expect((await grant(outsider, toViewer)).status).toBe(404);
    // An org's admin cannot grant a machine of another org by naming it under their own.
    const foreign = makeMachine();
    await cloud.link(outsider, foreign);
    const foreignPath = `/v1/admin/orgs/${orgId}/environments/${foreign.environmentId}/grants`;
    expect(await statusOf(admin, "POST", foreignPath, { ...toViewer, accessLevel: "admin" })).toBe(
      404,
    );
    expect(await statusOf(admin, "GET", foreignPath)).toBe(404);

    const first = await grant(admin, toViewer);
    expect(first.json).toEqual({
      id: expect.any(String),
      environmentId: machine.environmentId,
      ...toViewer,
      accessLevel: "connect",
      grantedByUserId: admin.id,
      createdAt: expect.any(String),
    });
    // Concurrent changes for one subject leave one grant.
    const changed = await Promise.all(
      ["operate", "admin", "operate"].map((accessLevel) =>
        grant(owner, { ...toViewer, accessLevel }),
      ),
    );
    expect(changed.map((reply) => reply.status)).toEqual([200, 200, 200]);
    expect((await grant(admin, { subjectType: "role", subjectId: "viewer" })).status).toBe(200);
    const grants = (await admin.api("GET", path)).json.grants as Array<{
      id: string;
      subjectType: string;
    }>;
    expect(grants.map(({ subjectType }) => subjectType).toSorted()).toEqual(["role", "user"]);
    const environments = (await admin.api("GET", "/v1/admin/environments")).json.environments;
    expect(environments).toContainEqual(
      expect.objectContaining({ environmentId: machine.environmentId, activeGrantCount: 2 }),
    );

    const { id } = grants.find(({ subjectType }) => subjectType === "user")!;
    expect(await statusOf(outsider, "DELETE", `${path}/${id}`)).toBe(404);
    expect(await statusOf(admin, "DELETE", `${foreignPath}/${id}`)).toBe(404);
    expect(await statusOf(admin, "DELETE", `${path}/not-a-uuid`)).toBe(404);
    expect(await statusOf(admin, "DELETE", `${path}/${id}`)).toBe(204);
    expect(await statusOf(admin, "DELETE", `${path}/${id}`)).toBe(404);
    expect((await admin.api("GET", path)).json.grants).toHaveLength(1);
    const rows = await cloud.db
      .select()
      .from(environmentGrants)
      .where(eq(environmentGrants.environmentId, machine.environmentId));
    expect(rows).toHaveLength(5);

    const entries = await auditOf(machine.environmentId);
    expect(entries.filter(({ action }) => action === "grant.created")).toHaveLength(5);
    expect(entries).toContainEqual(
      expect.objectContaining({
        action: "grant.revoked",
        orgId,
        actorUserId: admin.id,
        metadata: expect.objectContaining({ grantId: id, ...toViewer }),
        ...AUDITED,
      }),
    );
  });
});

describe("the audit log", () => {
  type Page = {
    items: Array<{ id: string; orgId: string | null; actorEmail: string | null }>;
    nextCursor: string | null;
  };
  const read = async (who: CloudUser, query = "") =>
    (await who.api("GET", `/v1/admin/audit-logs?${query}`)).json as Page;

  it("shows an org's managers that org alone, and a superadmin everything", async () => {
    const everything = (await read(root, "limit=200")).items;
    expect(everything.some((entry) => entry.orgId === null)).toBe(true);
    for (const who of [owner, admin]) {
      const { items } = await read(who, "limit=200");
      expect(items.length).toBeGreaterThan(0);
      const theirOrgs = new Set(items.map((entry) => entry.orgId));
      expect(theirOrgs.has(null)).toBe(false);
      expect(theirOrgs.has(outsider.orgId)).toBe(false);
    }
    const filtered = (
      await read(root, `orgId=${orgId}&action=grant.created&actorUserId=${admin.id}`)
    ).items;
    expect(filtered.length).toBeGreaterThan(0);
    for (const entry of filtered) {
      expect(entry).toMatchObject({
        orgId,
        action: "grant.created",
        actorEmail: admin.email,
        targetType: "environment",
      });
    }
    expect((await read(root, "targetType=nothing")).items).toEqual([]);
  });

  it("pages through entries of one instant, and refuses a cursor it did not make", async () => {
    const org = await newOrg();
    await cloud.db.insert(auditLogs).values(
      Array.from({ length: 7 }, () => ({
        orgId: org,
        action: "test.same_instant",
        metadata: {},
        createdAt: sql`timestamptz '2026-01-02T03:04:05.678Z'`,
      })),
    );
    const query = `orgId=${org}&action=test.same_instant&limit=3`;
    const seen: Array<string> = [];
    let cursor: string | null = null;
    const sizes: Array<number> = [];
    do {
      const page: Page = await read(root, `${query}${cursor ? `&cursor=${cursor}` : ""}`);
      sizes.push(page.items.length);
      seen.push(...page.items.map((entry) => entry.id));
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(sizes).toEqual([3, 3, 1]);
    expect(new Set(seen).size).toBe(7);

    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const at = "2026-01-02T03:04:05.678Z";
    const id = seen[0]!;
    expect(await status("GET", `/v1/admin/audit-logs?cursor=${encode({ v: 1, at, id })}`)).toBe(
      200,
    );
    for (const bad of [
      "nonsense",
      encode({}),
      encode({ v: 2, at, id }),
      encode({ v: 1, at: "2026-02-30T00:00:00.000Z", id }),
      encode({ v: 1, at: "yesterday", id }),
      encode({ v: 1, at, id: "' or true --" }),
    ]) {
      expect(await status("GET", `/v1/admin/audit-logs?cursor=${bad}`), bad).toBe(400);
    }
  });
});
