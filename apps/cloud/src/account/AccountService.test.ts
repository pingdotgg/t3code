// oxlint-disable effecttsgo/node-builtin-import -- plays the CLI outside the server.
import * as NodeCrypto from "node:crypto";

import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";

import {
  member,
  oauthRefreshToken,
  organization,
  session,
  user,
} from "../persistence/auth-schema.ts";
import { auditLogs, environmentGrants } from "../persistence/schema.ts";
import { CLI_LOOPBACK_REDIRECT_URI, CLI_OAUTH_CLIENT_ID } from "../auth/auth.ts";
import { utcNow } from "../db.ts";
import { type Cloud, type CloudUser, startCloud } from "../testkit/cloudServer.ts";

const PASSWORD = "correct horse battery";

let cloud: Cloud;
let owner: CloudUser;
beforeAll(async () => {
  cloud = await startCloud({ allowPublicSignup: true });
  owner = await cloud.signUp("Olive");
});
afterAll(() => cloud.stop());

const signIn = async (who: CloudUser, password = PASSWORD) => {
  const reply = await cloud.client({ origin: "http://app.test", "user-agent": "Second" })(
    "POST",
    "/api/auth/sign-in/email",
    { email: who.email, password },
  );
  expect(reply.status, reply.text).toBe(200);
  return cloud.signedIn(reply.headers["set-auth-token"] as string, who.id, who.email);
};
const newMember = async (name: string, role: string) => {
  const who = await cloud.signUp(name);
  await cloud.join(owner, who, role);
  return who;
};
const auditOf = (targetId: string) =>
  cloud.db.select().from(auditLogs).where(eq(auditLogs.targetId, targetId));
const leave = (who: CloudUser, orgId = owner.orgId) => who.api("POST", `/v1/orgs/${orgId}/leave`);

it("answers to a session alone", async () => {
  const { linked, host } = await cloud.onlineMachine(owner);
  const { key } = (await owner.auth("POST", "/api/auth/api-key/create", { name: "ci" })).json;
  for (const token of [key as string, linked.environmentCredential, owner.sessionToken]) {
    const client = cloud.client({ authorization: `Bearer ${token}` });
    expect((await client("GET", "/v1/account/sessions")).status).toBe(401);
    expect((await client("POST", `/v1/orgs/${owner.orgId}/leave`)).status).toBe(401);
  }
  host.disconnect();
});

it("replaces the endpoints of Better Auth that skip its checks", async () => {
  for (const [method, path] of [
    ["POST", "change-password"],
    ["POST", "verify-password"],
    ["GET", "list-sessions"],
    ["POST", "revoke-session"],
    ["POST", "revoke-sessions"],
    ["POST", "revoke-other-sessions"],
    ["POST", "organization/leave"],
  ] as const) {
    const reply = await owner.auth(method, `/api/auth/${path}`, method === "POST" ? {} : undefined);
    expect(reply.status, path).toBe(404);
  }
});

describe("the active organization", () => {
  it("is one of the person's own that is not suspended", async () => {
    const who = await newMember("Chooser", "member");
    const path = "/v1/account/active-org";
    const state = (await who.api("GET", path)).json;
    expect(state.activeOrganizationId).toBe(owner.orgId);
    expect(state.organizations).toMatchObject([
      { id: who.orgId, role: "owner", suspendedAt: null },
      { id: owner.orgId, role: "member", suspendedAt: null },
    ]);
    const choose = (organizationId: string | null) => who.api("PUT", path, { organizationId });
    expect((await choose(who.orgId)).json).toEqual({ activeOrganizationId: who.orgId });
    expect((await who.api("GET", path)).json.activeOrganizationId).toBe(who.orgId);
    const foreign = await cloud.signUp("Foreign");
    expect((await choose(foreign.orgId)).status).toBe(404);
    expect((await choose(null)).json).toEqual({ activeOrganizationId: null });

    await cloud.db
      .update(organization)
      .set({ suspendedAt: utcNow })
      .where(eq(organization.id, who.orgId));
    expect((await choose(who.orgId)).status).toBe(403);
    const [own] = (await who.api("GET", path)).json.organizations;
    expect(own.suspendedAt).toEqual(expect.any(String));
  });
});

describe("leaving an organization", () => {
  it("takes along everything the person had in it", async () => {
    const leaver = await newMember("Leaver", "admin");
    const { machine, host } = await cloud.onlineMachine(owner);
    // Their own machine went to the org, which was active when they linked it.
    const own = await cloud.onlineMachine(leaver);
    await vi.waitFor(() => {
      expect(host.revocations).toHaveLength(1);
      expect(own.host.revocations).toHaveLength(1);
    });
    await owner.api(
      "POST",
      `/v1/admin/orgs/${owner.orgId}/environments/${machine.environmentId}/grants`,
      { subjectType: "user", subjectId: leaver.id, accessLevel: "connect" },
    );
    const invited = await leaver.api("POST", `/v1/admin/orgs/${owner.orgId}/invitations`, {
      email: "friend@example.com",
      role: "member",
    });

    expect((await leave(leaver)).json).toEqual({
      leftOrganizationId: owner.orgId,
      activeOrganizationId: leaver.orgId,
    });
    expect(host.revocations.at(-1)).toMatchObject({ actorUserId: leaver.id });
    expect(await own.host.closed).toBe(4403);
    expect(own.host.revocations).toHaveLength(2);
    host.disconnect();
    const grants = await cloud.db
      .select()
      .from(environmentGrants)
      .where(eq(environmentGrants.subjectId, leaver.id));
    expect(grants).toMatchObject([{ revokedAt: expect.any(Date) }]);
    const preview = `/v1/invitations/${invited.json.invitation.id}/preview`;
    expect((await cloud.client()("GET", preview)).status).toBe(404);
    expect(await auditOf(leaver.id)).toContainEqual(
      expect.objectContaining({
        action: "member.left",
        orgId: owner.orgId,
        actorUserId: leaver.id,
        metadata: { canceledInvitations: 1 },
      }),
    );
    expect((await leave(leaver)).status).toBe(404);
  });

  it("is refused to the last active owner, also when two leave at once", async () => {
    const [first, second, banned] = await Promise.all([
      cloud.signUp("First"),
      cloud.signUp("Second"),
      cloud.signUp("Banned"),
    ]);
    await cloud.join(first, second, "owner");
    await cloud.join(first, banned, "owner");
    await cloud.db.update(user).set({ banned: true }).where(eq(user.id, banned.id));
    const outcomes = await Promise.all([leave(first, first.orgId), leave(second, first.orgId)]);
    expect(outcomes.map(({ status }) => status).toSorted()).toEqual([200, 409]);
    const owners = await cloud.db
      .select({ userId: member.userId })
      .from(member)
      .where(and(eq(member.organizationId, first.orgId), eq(member.role, "owner")));
    expect(owners).toHaveLength(2);
  });
});

describe("changing the password", () => {
  const change = (who: CloudUser, currentPassword: string, newPassword: string) =>
    who.api("POST", "/v1/account/password", { currentPassword, newPassword });

  it("signs out everything else", async () => {
    const who = await cloud.signUp("Careful");
    const other = await signIn(who);
    const { host } = await cloud.onlineMachine(owner);
    await vi.waitFor(() => expect(host.revocations).toHaveLength(1));
    const { key } = (await who.auth("POST", "/api/auth/api-key/create", { name: "ci" })).json;

    expect((await change(who, "a wrong password", "my next password")).status).toBe(403);
    expect((await other.api("GET", "/v1/orgs")).status).toBe(200);
    expect((await change(who, PASSWORD, "my next password")).json).toEqual({
      ok: true,
      revokedSessions: 1,
      revokedApiKeys: 1,
    });
    expect(host.revocations.at(-1)).toMatchObject({ actorUserId: who.id });
    host.disconnect();
    expect((await who.api("GET", "/v1/account/sessions")).json.sessions).toMatchObject([
      { current: true },
    ]);
    for (const token of [other.jwt, key as string]) {
      const reply = await cloud.client({ authorization: `Bearer ${token}` })("GET", "/v1/orgs");
      expect(reply.status).toBe(401);
    }
    await signIn(who, "my next password");
    const audited = await auditOf(who.id);
    expect(audited.map(({ action }) => action)).toEqual(
      expect.arrayContaining(["account.password_rejected", "account.password_changed"]),
    );
    expect(JSON.stringify(audited)).not.toMatch(/my next password|a wrong password|correct horse/);
  });

  it("happens once when two sessions try at the same moment", async () => {
    const who = await cloud.signUp("Twice");
    const other = await signIn(who);
    const outcomes = await Promise.all([
      change(who, PASSWORD, "the first password"),
      change(other, PASSWORD, "the second password"),
    ]);
    const statuses = outcomes.map(({ status }) => status);
    expect(statuses.filter((status) => status === 200)).toHaveLength(1);
    // The other one was too late to know the password, or was signed out.
    expect([401, 403, 409]).toContain(statuses.find((status) => status !== 200));
    await signIn(who, statuses[0] === 200 ? "the first password" : "the second password");
  });

  it("allows five guesses a minute", async () => {
    const who = await cloud.signUp("Guessed");
    for (let index = 0; index < 5; index++) {
      expect((await change(who, `guess number ${index}`, "whatever it is")).status).toBe(403);
    }
    const limited = await change(who, PASSWORD, "whatever it is");
    expect(limited.status).toBe(429);
    expect(limited.json).toMatchObject({
      _tag: "CabriCodeRateLimitError",
      retryAfterSeconds: Number(limited.headers["retry-after"]),
    });
  });
});

describe("sessions", () => {
  /** Signs the CLI in through the browser that has `who`'s session. */
  const cliOf = async (who: CloudUser) => {
    const verifier = NodeCrypto.randomBytes(32).toString("base64url");
    const authorize = new URLSearchParams({
      client_id: CLI_OAUTH_CLIENT_ID,
      redirect_uri: CLI_LOOPBACK_REDIRECT_URI,
      response_type: "code",
      scope: "openid offline_access",
      state: "state",
      code_challenge: NodeCrypto.createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
    });
    const asked = await who.auth("GET", `/api/auth/oauth2/authorize?${authorize}`);
    let answered = new URL(asked.headers.location!);
    // Asked of each person once.
    if (answered.pathname === "/oauth/consent") {
      const consent = await who.auth("POST", "/api/auth/oauth2/consent", {
        accept: true,
        oauth_query: answered.search.slice(1),
      });
      expect(consent.status, consent.text).toBe(200);
      answered = new URL(consent.json.url);
    }
    const token = (fields: Record<string, string>) =>
      cloud.client({ "content-type": "application/x-www-form-urlencoded" })(
        "POST",
        "/api/auth/oauth2/token",
        new URLSearchParams({ client_id: CLI_OAUTH_CLIENT_ID, ...fields }).toString(),
      );
    const minted = await token({
      grant_type: "authorization_code",
      code: answered.searchParams.get("code")!,
      redirect_uri: CLI_LOOPBACK_REDIRECT_URI,
      code_verifier: verifier,
    });
    expect(minted.status, minted.text).toBe(200);
    const { access_token, refresh_token } = minted.json;
    return {
      list: async () =>
        (await cloud.client({ authorization: `Bearer ${access_token}` })("GET", "/v1/environments"))
          .status,
      refresh: async () => (await token({ grant_type: "refresh_token", refresh_token })).status,
    };
  };

  it("take the CLI that signed in through them along when they end", async () => {
    const who = await cloud.signUp("Terminal");
    const other = await signIn(who);
    const [kept, ended] = [await cliOf(who), await cliOf(other)];
    expect(await ended.list()).toBe(200);
    const { sessions } = (await who.api("GET", "/v1/account/sessions")).json;
    const { id } = sessions.find(({ current }: { current: boolean }) => !current);
    expect((await who.api("DELETE", `/v1/account/sessions/${id}`)).status).toBe(200);
    expect(await ended.list()).toBe(401);
    expect(await ended.refresh()).toBe(400);
    // Kept without its session, a refresh token could be brought back by anything that trusts it.
    const tokens = await cloud.db
      .select({ sessionId: oauthRefreshToken.sessionId })
      .from(oauthRefreshToken)
      .where(eq(oauthRefreshToken.userId, who.id));
    expect(tokens).toEqual([{ sessionId: expect.any(String) }]);
    expect(await kept.list()).toBe(200);
    expect(await kept.refresh()).toBe(200);
  });

  it("are listed without their tokens, and ended one by one by their owner", async () => {
    const who = await cloud.signUp("Lister");
    const other = await signIn(who);
    const reply = await who.api("GET", "/v1/account/sessions");
    const sessions = reply.json.sessions as Array<{ id: string; current: boolean }>;
    expect(sessions).toHaveLength(2);
    const second = sessions.find(({ current }) => !current)!;
    expect(second).toEqual({
      id: expect.any(String),
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
      expiresAt: expect.any(String),
      ipAddress: expect.any(String),
      userAgent: "Second",
      current: false,
    });
    const rows = await cloud.db.select().from(session).where(eq(session.userId, who.id));
    for (const { token } of rows) expect(reply.text).not.toContain(token);

    const { host } = await cloud.onlineMachine(who);
    await vi.waitFor(() => expect(host.revocations).toHaveLength(1));
    const path = `/v1/account/sessions/${second.id}`;
    expect((await owner.api("DELETE", path)).status).toBe(404);
    expect((await other.api("GET", "/v1/orgs")).status).toBe(200);
    expect((await who.api("DELETE", path)).json).toEqual({ revoked: true });
    expect((await other.api("GET", "/v1/orgs")).status).toBe(401);
    expect((await who.api("GET", "/v1/orgs")).status).toBe(200);
    // Also on their own machine, which may not tell where a session of its own came from.
    expect(host.revocations.at(-1)).toMatchObject({ actorUserId: who.id });
    host.disconnect();
    expect((await who.api("DELETE", path)).status).toBe(404);
    expect(await auditOf(second.id)).toContainEqual(
      expect.objectContaining({ action: "session.revoked", actorUserId: who.id }),
    );
  });
});
