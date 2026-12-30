import * as NodeStreamConsumers from "node:stream/consumers";

import { and, eq, sql } from "drizzle-orm";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import type { CabriCodeOrgId } from "@t3tools/contracts/cabricodeCloud";
import { CABRICODE_TUNNEL_CLOSE } from "@t3tools/contracts/cabricodeTunnel";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";

import * as CloudDb from "../db.ts";
import * as Server from "../server.ts";
import { layerConfig } from "../testkit/cloudDb.ts";
import { loadAdminPrincipal } from "./AdminAuth.ts";
import * as AdminService from "./AdminService.ts";

import { invitationRef } from "../auth/audit.ts";
import { invitation, member, organization, session, user } from "../persistence/auth-schema.ts";
import {
  auditLogs,
  environmentGrants,
  environmentLinks,
  issueScopes,
  sharedThreadSnapshots,
} from "../persistence/schema.ts";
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

const PASSWORD = "correct horse battery";
const signInAs = (email: string, password = PASSWORD) =>
  cloud.client({ origin: "http://app.test" })("POST", "/api/auth/sign-in/email", {
    email,
    password,
  });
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
    ["GET", `/v1/admin/orgs/${org}/settings`],
    ["PATCH", `/v1/admin/orgs/${org}/settings`, { allowPublicShareLinks: false }],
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
    ["GET", `/v1/admin/orgs/${org}/issue-scopes`],
    ["POST", `/v1/admin/orgs/${org}/issue-scopes`, { key: "NEW", name: "New" }],
    ["GET", `/v1/admin/orgs/${org}/issue-scopes/NOPE`],
    ["PATCH", `/v1/admin/orgs/${org}/issue-scopes/NOPE`, { archived: true }],
    [
      "PUT",
      `/v1/admin/orgs/${org}/issue-scopes/NOPE/states`,
      {
        expected: [],
        states: [
          { name: "Open", kind: "unstarted" },
          { name: "Done", kind: "completed" },
        ],
      },
    ],
    ["POST", `/v1/admin/orgs/${org}/issue-scopes/NOPE/labels`, { name: "bug", color: null }],
    ["PATCH", `/v1/admin/orgs/${org}/issue-scopes/NOPE/labels/${id}`, { name: "bug" }],
    ["DELETE", `/v1/admin/orgs/${org}/issue-scopes/NOPE/labels/${id}`],
    ["POST", `/v1/admin/orgs/${org}/issue-scopes/NOPE/templates`, { name: "Bug", body: "" }],
    ["PUT", `/v1/admin/orgs/${org}/issue-scopes/NOPE/templates/${id}`, { name: "Bug", body: "" }],
    ["DELETE", `/v1/admin/orgs/${org}/issue-scopes/NOPE/templates/${id}`],
  ];
  const superadminOnly: ReadonlyArray<readonly [string, string, object?]> = [
    ["POST", "/v1/admin/orgs", { name: "Mine" }],
    ["GET", "/v1/admin/users"],
    ["PATCH", `/v1/admin/users/${id}/role`, { role: "superadmin" }],
    ["POST", `/v1/admin/users/${id}/ban`, {}],
    ["POST", `/v1/admin/users/${id}/unban`],
    ["POST", `/v1/admin/users/${id}/revoke-sessions`],
    ["POST", `/v1/admin/orgs/${id}/suspend`, {}],
    ["POST", `/v1/admin/orgs/${id}/unsuspend`],
    ["POST", "/v1/admin/users", { email: "x@example.com", name: "X", password: PASSWORD }],
    ["POST", `/v1/admin/users/${id}/reset-password`, { password: PASSWORD }],
    ["DELETE", `/v1/admin/users/${id}`],
    ["GET", "/v1/admin/sso-providers"],
    [
      "POST",
      "/v1/admin/sso-providers",
      {
        providerId: "acme",
        issuer: "https://idp.invalid",
        clientId: "id",
        clientSecret: "secret",
        displayName: "Acme",
        domains: ["example.com"],
      },
    ],
    ["PATCH", "/v1/admin/sso-providers/acme", { enabled: false }],
    ["DELETE", "/v1/admin/sso-providers/acme"],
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

  it("limit how quickly someone invites", async () => {
    const eager = await cloud.signUp("Eager");
    const invite = (index: number) =>
      statusOf(eager, "POST", `/v1/admin/orgs/${eager.orgId}/invitations`, {
        email: `friend${index}@example.com`,
        role: "member",
      });
    const outcomes = await Promise.all(Array.from({ length: 21 }, (_, index) => invite(index)));
    expect(outcomes.filter((outcome) => outcome !== 200)).toEqual([429]);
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

describe("an organization's settings", () => {
  const DEFAULTS = {
    allowPublicShareLinks: true,
    maxShareLinkDays: null,
    mcpPolicyMode: "unrestricted",
    defaultGrantMaxHours: null,
    allowMemberApiKeys: true,
    usageReportingEnabled: false,
    allowGuestLinks: true,
    maxGuestLinksPerEnv: null,
    maxGuestLinkHours: null,
    maxGuestPermission: "prompt",
    requireMfaForPasswordUsers: false,
    sessionMaxAgeDays: null,
    updatedAt: null,
  };

  it("start from the defaults, and keep what a change leaves out", async () => {
    const org = await newOrg([[admin, "admin"]]);
    const path = `/v1/admin/orgs/${org}/settings`;
    expect((await admin.api("GET", path)).json).toEqual(DEFAULTS);

    const first = await admin.api("PATCH", path, {
      maxShareLinkDays: 7,
      allowMemberApiKeys: false,
    });
    const updatedAt = expect.any(String);
    const changed = { ...DEFAULTS, maxShareLinkDays: 7, allowMemberApiKeys: false, updatedAt };
    expect(first.json).toEqual(changed);
    const second = await root.api("PATCH", path, {
      maxShareLinkDays: null,
      allowMemberApiKeys: false,
      usageReportingEnabled: true,
    });
    const left = { ...changed, maxShareLinkDays: null, usageReportingEnabled: true };
    expect(second.json).toEqual(left);
    expect((await admin.api("GET", path)).json).toEqual(left);

    // What stayed the same is no change, and a request without any is not on record.
    expect((await root.api("PATCH", path, { usageReportingEnabled: true })).json).toEqual(
      second.json,
    );
    expect((await root.api("PATCH", path, {})).json).toEqual(second.json);
    const entries = (await auditOf(org)).filter(({ action }) => action === "org.settings_updated");
    expect(entries.map(({ actorUserId, metadata }) => ({ actorUserId, metadata }))).toEqual(
      expect.arrayContaining([
        {
          actorUserId: admin.id,
          metadata: {
            maxShareLinkDays: { from: null, to: 7 },
            allowMemberApiKeys: { from: true, to: false },
          },
        },
        {
          actorUserId: root.id,
          metadata: {
            maxShareLinkDays: { from: 7, to: null },
            usageReportingEnabled: { from: false, to: true },
          },
        },
      ]),
    );
    expect(entries).toHaveLength(2);
  });

  it("take no value outside their range, and none while the org is suspended", async () => {
    const org = await newOrg();
    const path = `/v1/admin/orgs/${org}/settings`;
    for (const bad of [
      { maxShareLinkDays: 2 },
      { defaultGrantMaxHours: 0 },
      { defaultGrantMaxHours: 1.5 },
      { defaultGrantMaxHours: 8_761 },
      { allowPublicShareLinks: "no" },
      { maxGuestLinksPerEnv: 0 },
      { maxGuestLinksPerEnv: 101 },
      { maxGuestLinkHours: 721 },
      { maxGuestPermission: "write" },
    ]) {
      expect(await status("PATCH", path, bad), JSON.stringify(bad)).toBe(400);
    }
    expect(await status("POST", `/v1/admin/orgs/${org}/suspend`, {})).toBe(200);
    expect(await status("PATCH", path, { allowPublicShareLinks: false })).toBe(409);
    expect((await root.api("GET", path)).json).toEqual(DEFAULTS);
  });
});

describe("a suspended organization", () => {
  it("stops at once, refuses every change, and picks up again when it is unsuspended", async () => {
    const boss = await cloud.signUp("Boss");
    const colleague = await cloud.signUp("Colleague");
    await cloud.join(boss, colleague, "member");
    const { machine, linked, host } = await cloud.onlineMachine(boss);
    await vi.waitFor(() => expect(host.revocations).toHaveLength(1));
    const invited = await boss.api("POST", `/v1/admin/orgs/${boss.orgId}/invitations`, {
      email: outsider.email,
      role: "member",
    });
    const { id: invitationId } = invited.json.invitation;
    const streamed = cloud.open("GET", `/v1/orgs/${boss.orgId}/issues/stream`, {
      headers: { authorization: `Bearer ${colleague.jwt}` },
    });
    streamed.request.end();
    const stream = await streamed.response;

    const suspend = `/v1/admin/orgs/${boss.orgId}/suspend`;
    const suspended = await root.api("POST", suspend, { reason: "Unpaid" });
    expect(suspended.json).toMatchObject({
      id: boss.orgId,
      suspendedAt: expect.any(String),
      suspendedReason: "Unpaid",
    });
    // The machine hears that its grantees are out before it loses its tunnel.
    expect(await host.closed).toBe(CABRICODE_TUNNEL_CLOSE.suspended);
    expect(host.revocations).toHaveLength(2);
    expect(host.revocations[1]).not.toHaveProperty("actorUserId");
    await NodeStreamConsumers.text(stream);
    expect((await root.api("POST", suspend, {})).status).toBe(409);
    expect((await root.api("POST", "/v1/admin/orgs/nope/suspend", {})).status).toBe(404);

    const activeOrgOf = async (who: CloudUser) =>
      (await who.auth("GET", "/api/auth/get-session")).json.session.activeOrganizationId;
    expect(await activeOrgOf(boss)).toBeNull();
    expect(await activeOrgOf(colleague)).toBe(colleague.orgId);

    const again = () =>
      cloud.connectHost(machine, linked.environmentCredential, linked.endpointRuntime!);
    expect(await again().closed).toBe(503);
    const recover = () =>
      cloud.client({ authorization: `Bearer ${linked.environmentCredential}` })(
        "POST",
        `/v1/environments/${machine.environmentId}/tunnel`,
        {},
      );
    expect((await recover()).status).toBe(500);

    const organizationId = boss.orgId;
    const raw = (path: string, body: object, who = boss) =>
      who.auth("POST", `/api/auth/organization/${path}`, body);
    const refusals = await Promise.all([
      raw("set-active", { organizationId }),
      raw("invite-member", { organizationId, email: "x@example.com", role: "member" }),
      raw("update", { organizationId, data: { name: "Renamed" } }),
      raw("cancel-invitation", { invitationId }),
      raw("accept-invitation", { invitationId }, outsider),
    ]);
    expect(refusals.map(({ json }) => json.code)).toEqual(
      refusals.map(() => "ORGANIZATION_SUSPENDED"),
    );
    const preview = `/v1/invitations/${invitationId}/preview`;
    expect((await cloud.client()("GET", preview)).status).toBe(404);
    expect(await statusOf(boss, "PUT", "/v1/account/active-org", { organizationId })).toBe(403);
    expect(
      await status("POST", `/v1/admin/orgs/${boss.orgId}/invitations`, {
        email: "x@example.com",
        role: "member",
      }),
    ).toBe(409);
    expect(
      await status(
        "POST",
        `/v1/admin/orgs/${boss.orgId}/environments/${machine.environmentId}/grants`,
        { subjectType: "user", subjectId: colleague.id, accessLevel: "connect" },
      ),
    ).toBe(409);

    const unsuspend = `/v1/admin/orgs/${boss.orgId}/unsuspend`;
    expect((await root.api("POST", unsuspend)).json).toMatchObject({
      suspendedAt: null,
      suspendedReason: null,
    });
    expect((await root.api("POST", unsuspend)).status).toBe(409);
    const back = again();
    expect(await back.next("welcome")).toMatchObject({ type: "welcome" });
    back.disconnect();
    expect(await statusOf(boss, "PUT", "/v1/account/active-org", { organizationId })).toBe(200);
    expect(await activeOrgOf(boss)).toBe(boss.orgId);
    expect(await auditOf(boss.orgId)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: "organization.suspended",
          actorUserId: root.id,
          metadata: { reason: "Unpaid" },
          ...AUDITED,
        }),
        expect.objectContaining({ action: "organization.unsuspended", actorUserId: root.id }),
      ]),
    );
  });
});

describe("users", () => {
  it("are created with their own org, and join another", async () => {
    const input = { email: "Made@Example.com", name: "Made", password: PASSWORD };
    const created = await root.api("POST", "/v1/admin/users", { ...input, orgId, role: "admin" });
    expect(created.json).toMatchObject({
      email: "made@example.com",
      name: "Made",
      instanceRole: "user",
      banned: false,
      orgCount: 2,
    });
    expect((await root.api("POST", "/v1/admin/users", input)).status).toBe(409);
    const signIn = await signInAs("made@example.com");
    const made = await cloud.signedIn(
      signIn.headers["set-auth-token"] as string,
      created.json.id,
      "made@example.com",
    );
    expect(await memberOf(orgId, made)).toMatchObject({ role: "admin" });
    const orgs = (await made.api("GET", "/v1/orgs")).json.orgs as Array<{ role: string }>;
    expect(orgs.map(({ role }) => role).toSorted()).toEqual(["admin", "owner"]);
    const audited = await auditOf(made.id);
    expect(audited.map(({ action }) => action)).toEqual(
      expect.arrayContaining(["user.created", "member.added"]),
    );
    expect(JSON.stringify(audited)).not.toContain(PASSWORD);
    expect(
      (await root.api("POST", "/v1/admin/users", { ...input, email: "b@example.com", orgId: "x" }))
        .status,
    ).toBe(404);
    expect((await listUsers("query=b%40example.com")).items).toEqual([]);
  });

  it("can be created without an org of their own, in the one they join", async () => {
    const input = { email: "org-only@example.com", name: "Nora", password: PASSWORD };
    const alone = { ...input, createPersonalOrg: false };
    for (const body of [alone, { ...alone, orgId: null }]) {
      expect(await root.api("POST", "/v1/admin/users", body)).toMatchObject({
        status: 400,
        json: { detail: "Select an organization when skipping personal workspace creation." },
      });
    }
    const created = await root.api("POST", "/v1/admin/users", { ...alone, orgId });
    expect(created.json).toMatchObject({ email: input.email, orgCount: 1 });
    expect(await auditOf(created.json.id)).toMatchObject([
      { action: "user.created", orgId, metadata: { joinedOrgId: orgId, role: "member" } },
      { action: "member.added", orgId },
    ]);
    const signIn = await signInAs(input.email);
    const guest = await cloud.signedIn(
      signIn.headers["set-auth-token"] as string,
      created.json.id,
      input.email,
    );
    const { session: current } = (await guest.auth("GET", "/api/auth/get-session")).json;
    expect(current.activeOrganizationId).toBe(orgId);
  });

  it("get a new password from a superadmin, which signs them out everywhere", async () => {
    const target = await cloud.signUp("Forgetful");
    const { host } = await cloud.onlineMachine(owner);
    await vi.waitFor(() => expect(host.revocations).toHaveLength(1));
    const { key } = (await target.auth("POST", "/api/auth/api-key/create", { name: "ci" })).json;
    const reset = (id: string) =>
      root.api("POST", `/v1/admin/users/${id}/reset-password`, { password: "a new password" });
    expect((await reset(root.id)).status).toBe(409);
    expect((await reset("nope")).status).toBe(404);
    expect((await reset(target.id)).json).toEqual({ ok: true, revokedSessions: 1 });
    expect(host.revocations.at(-1)).toMatchObject({ actorUserId: target.id });
    host.disconnect();
    for (const token of [target.jwt, target.sessionToken, key as string]) {
      const reply = await cloud.client({ authorization: `Bearer ${token}` })("GET", "/v1/orgs");
      expect(reply.status).toBe(401);
    }
    expect((await signInAs(target.email)).status).toBe(401);
    expect((await signInAs(target.email, "a new password")).status).toBe(200);
    const audited = await auditOf(target.id);
    expect(audited).toContainEqual(
      expect.objectContaining({
        action: "user.password_reset",
        actorUserId: root.id,
        metadata: { revokedSessions: 1, revokedCliTokens: 0, revokedApiKeys: 1 },
      }),
    );
    expect(JSON.stringify(audited)).not.toContain("a new password");
  });

  it("are deleted with everything that was theirs, but never the last owner of others", async () => {
    const target = await cloud.signUp("Doomed");
    const org = await newOrg([[target, "owner"]]);
    const remove = (id = target.id) => root.api("DELETE", `/v1/admin/users/${id}`);
    expect((await remove(root.id)).status).toBe(409);
    expect((await remove("nope")).status).toBe(404);

    const rootMembership = (await memberOf(org, root))!;
    await cloud.db.update(member).set({ role: "member" }).where(eq(member.id, rootMembership.id));
    expect((await remove()).status).toBe(409);
    expect(await statusOf(target, "GET", "/v1/orgs")).toBe(200);
    await cloud.db.update(member).set({ role: "owner" }).where(eq(member.id, rootMembership.id));

    const theirs = await cloud.onlineMachine(target);
    const others = await cloud.onlineMachine(owner);
    await vi.waitFor(() => {
      expect(theirs.host.revocations).toHaveLength(1);
      expect(others.host.revocations).toHaveLength(1);
    });
    const { key } = (await target.auth("POST", "/api/auth/api-key/create", { name: "ci" })).json;
    const shared = await target.api("POST", `/v1/orgs/${target.orgId}/shared-threads`, {
      environmentId: "env-1",
      threadId: "thread-1",
      title: "Shared",
      projectTitle: "web",
      visibility: "link",
      expiresInDays: 7,
      content: { version: 1, repository: null, branch: null, items: [{ kind: "user", text: "x" }] },
    });
    expect(shared.status, shared.text).toBe(200);

    expect((await remove()).json).toEqual({ deleted: true });
    expect(await theirs.host.closed).toBe(4403);
    expect(theirs.host.revocations.at(-1)).not.toHaveProperty("actorUserId");
    expect(others.host.revocations.at(-1)).toMatchObject({ actorUserId: target.id });
    others.host.disconnect();
    expect((await signInAs(target.email)).status).toBe(401);
    for (const token of [target.jwt, key as string]) {
      const reply = await cloud.client({ authorization: `Bearer ${token}` })("GET", "/v1/orgs");
      expect(reply.status).toBe(401);
    }
    expect((await listUsers("query=doomed")).items).toEqual([]);
    expect(await memberOf(org, target)).toBeUndefined();
    expect(
      await cloud.db
        .select()
        .from(environmentLinks)
        .where(eq(environmentLinks.environmentId, theirs.machine.environmentId)),
    ).toEqual([]);
    const { snapshot, url } = shared.json;
    const secret = new URL(url).hash.slice(1);
    expect(
      (
        await cloud.client({ authorization: `Bearer ${secret}` })(
          "GET",
          `/v1/shared-threads/${snapshot.id}`,
        )
      ).status,
    ).toBe(404);
    const [row] = await cloud.db
      .select()
      .from(sharedThreadSnapshots)
      .where(eq(sharedThreadSnapshots.id, snapshot.id));
    expect(row?.snapshot ?? null).toBeNull();
    // Nobody is left to run their own org; the other one goes on.
    const orgs = await cloud.db.select().from(organization);
    expect(orgs.find(({ id }) => id === target.orgId)!.suspendedAt).not.toBeNull();
    expect(orgs.find(({ id }) => id === org)!.suspendedAt).toBeNull();
    expect(await auditOf(target.id)).toContainEqual(
      expect.objectContaining({ action: "user.deleted", actorUserId: root.id }),
    );
  });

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
    const principal = (await loadAdminPrincipal(cloud.db, stale.id, null))!;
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
          service.suspendOrg(caller, org, {}),
          service.unsuspendOrg(caller, org),
          service.createUser(caller, {
            email: "late@example.com",
            name: "Late",
            password: Redacted.make(PASSWORD),
          }),
          service.resetUserPassword(caller, plain.id, { password: Redacted.make("another one") }),
          service.deleteUser(caller, plain.id),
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
      ...Array.from({ length: 16 }, () => "CabriCodeForbiddenError"),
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
      tunnelHostname: hostname,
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
      expiresAt: null,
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

  it("covers a period, its start included and its end not", async () => {
    const org = await newOrg();
    const days = ["2026-01-01", "2026-01-02", "2026-01-03"];
    await cloud.db.insert(auditLogs).values(
      days.map((day) => ({
        orgId: org,
        action: `test.${day}`,
        metadata: {},
        createdAt: sql`${`${day}T00:00:00.000Z`}::timestamptz`,
      })),
    );
    const actions = async (query: string) => {
      const listed = await status("GET", `/v1/admin/audit-logs?orgId=${org}&${query}`);
      expect(listed, query).toBe(200);
      const items = (await read(root, `orgId=${org}&until=2026-02-01&${query}`)).items;
      const exported = await root.api(
        "GET",
        `/v1/admin/audit-logs/export?format=json&orgId=${org}&until=2026-02-01&${query}`,
      );
      expect(exported.json).toEqual(items);
      return items.map((item) => (item as unknown as { action: string }).action.slice(5));
    };
    expect(await actions("")).toEqual(days.toReversed());
    expect(await actions("since=2026-01-02T00:00:00.000Z")).toEqual(days.slice(1).toReversed());
    // An offset counts: this is midnight UTC of the second day.
    expect(
      await actions(
        `since=${encodeURIComponent("2026-01-02T02:00:00+02:00")}&action=test.${days[1]}`,
      ),
    ).toEqual([days[1]]);
    const until = await read(root, `orgId=${org}&until=2026-01-02T00:00:00Z`);
    expect(until.items).toHaveLength(1);
    for (const path of ["audit-logs?", "audit-logs/export?format=csv&"]) {
      for (const bad of ["yesterday", "2026-13-01", "-271821-04-20T00:00:00.000Z", "' or true"]) {
        const query = `since=${encodeURIComponent(bad)}`;
        expect(await status("GET", `/v1/admin/${path}${query}`), bad).toBe(400);
      }
    }
  });

  it("exports as a download whose cells no spreadsheet runs", async () => {
    const org = await newOrg();
    const cells = [
      "=CMD()",
      "+1",
      "-1",
      "@SUM(A1)",
      "\tx",
      "\rx",
      'a "quoted", b',
      "two\nlines",
      "ok",
      "  =1+1",
      "\u00a0\u3000@x",
      "\n=1+1",
      "\uff1d1+1",
      "\uff0b1",
      "\uff0d1",
      "\uff201",
      " \uff1d1",
      "ok\n=1+1",
      "ok\r+1",
      "ok\n\t @x\n\uff1d1",
      "1 = 1",
      "a-b@c+d",
    ];
    await cloud.db.insert(auditLogs).values(
      cells.map((userAgent, index) => ({
        orgId: org,
        action: "test.cell",
        metadata: { note: "=1+1" },
        userAgent,
        createdAt: sql`timestamptz '2026-01-01T00:00:00Z' + make_interval(secs => ${index})`,
      })),
    );
    const path = `/v1/admin/audit-logs/export?orgId=${org}&action=test.cell&format=`;
    const csv = await root.api("GET", `${path}csv`);
    expect(csv.headers).toMatchObject({
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": 'attachment; filename="cabricode-audit-logs.csv"',
      "x-cabricode-export-truncated": "false",
    });
    const lines = csv.text.split("\r\n");
    expect(lines[0]).toBe(
      "id,createdAt,action,orgId,actorUserId,actorEmail,targetType,targetId,ipAddress,userAgent,metadata",
    );
    expect(lines.at(-1)).toBe("");
    const agents = lines
      .slice(1, -1)
      .toReversed()
      .map((line) => line.replace(/^(?:[^,]*,){9}/, "").replace(',"{""note"":""=1+1""}"', ""));
    expect(agents).toEqual([
      "'=CMD()",
      "'+1",
      "'-1",
      "'@SUM(A1)",
      "'\tx",
      `"'\rx"`,
      '"a ""quoted"", b"',
      '"two\nlines"',
      "ok",
      "'  =1+1",
      "'\u00a0\u3000@x",
      `"'\n'=1+1"`,
      "'\uff1d1+1",
      "'\uff0b1",
      "'\uff0d1",
      "'\uff201",
      "' \uff1d1",
      `"ok\n'=1+1"`,
      `"ok\r'+1"`,
      `"ok\n'\t @x\n'\uff1d1"`,
      "1 = 1",
      "a-b@c+d",
    ]);
    const json = await root.api("GET", `${path}json`);
    expect(json.headers).toMatchObject({
      "content-type": "application/json",
      "content-disposition": 'attachment; filename="cabricode-audit-logs.json"',
    });
    // As it was stored: no program runs JSON.
    expect(json.json.map((item: { userAgent: string }) => item.userAgent)).toEqual(
      cells.toReversed(),
    );
    expect(await status("GET", `${path}xml`)).toBe(400);
  });

  it("exports the newest entries and says so when there are more", async () => {
    const org = await newOrg();
    await cloud.db.execute(
      sql`insert into ${auditLogs} (org_id, action, metadata_json, created_at)
        select ${org}, 'test.many', '{}', timestamptz '2026-01-01T00:00:00Z' + make_interval(secs => n)
        from generate_series(1, 10001) n`,
    );
    const reply = await root.api(
      "GET",
      `/v1/admin/audit-logs/export?format=json&orgId=${org}&action=test.many`,
    );
    expect(reply.json).toHaveLength(10_000);
    expect(reply.json.at(-1).createdAt).toBe("2026-01-01T00:00:02.000Z");
    expect(reply.headers["x-cabricode-export-truncated"]).toBe("true");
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
