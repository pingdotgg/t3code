// oxlint-disable effecttsgo/node-builtin-import -- plays the clients outside the server.
import * as NodeCrypto from "node:crypto";

import { and, eq, sql } from "drizzle-orm";
import * as Option from "effect/Option";
import { decodeJwt } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { deviceCode, member, organization } from "../persistence/auth-schema.ts";
import { auditLogs, rateLimits } from "../persistence/schema.ts";
import { type Cloud, type CloudUser, startCloud } from "../testkit/cloudServer.ts";
import { pruneAuditLogs } from "./audit.ts";
import { CLI_OAUTH_CLIENT_ID, DEVICE_CODE_GRANT, SESSION_JWT_AUDIENCE } from "./auth.ts";

const SETUP = {
  secret: "bootstrap-secret-1",
  name: "Root",
  email: "root@example.com",
  password: "correct horse battery",
  organizationName: "Acme",
};

describe("a new instance", () => {
  let cloud: Cloud;
  let root: CloudUser;
  beforeAll(async () => {
    cloud = await startCloud();
  });
  afterAll(() => cloud.stop());

  const auditActions = async () =>
    (await cloud.db.select({ action: auditLogs.action }).from(auditLogs)).map((row) => row.action);
  const signUp = (email: string, headers: Record<string, string> = {}) =>
    cloud.client({ origin: "http://app.test", ...headers })("POST", "/api/auth/sign-up/email", {
      name: "Someone",
      email,
      password: "correct horse battery",
    });
  const invite = async (email: string, role = "member") =>
    (
      await root.auth("POST", "/api/auth/organization/invite-member", {
        email,
        role,
        organizationId: root.orgId,
      })
    ).json.id as string;

  it("is set up once, with the operator's secret, by one of many concurrent callers", async () => {
    const setup = cloud.client();
    expect((await setup("GET", "/v1/bootstrap/status")).json).toEqual({ setupRequired: true });
    const denied = await setup("POST", "/v1/bootstrap/setup", { ...SETUP, secret: "a guess" });
    expect(denied.status).toBe(401);
    expect(await signUp("early@example.com")).toMatchObject({ status: 403 });

    const attempts = await Promise.all(
      Array.from({ length: 5 }, (_, index) =>
        cloud.client()("POST", "/v1/bootstrap/setup", {
          ...SETUP,
          email: `root${index}@example.com`,
        }),
      ),
    );
    expect(attempts.map(({ status }) => status).toSorted()).toEqual([200, 409, 409, 409, 409]);
    const created = attempts.findIndex(({ status }) => status === 200);
    expect(attempts[created]!.json).toMatchObject({ name: "Acme", role: "owner" });
    expect((await setup("GET", "/v1/bootstrap/status")).json).toEqual({ setupRequired: false });
    expect((await setup("POST", "/v1/bootstrap/setup", SETUP)).status).toBe(409);
    expect(await auditActions()).toEqual(["instance.bootstrapped"]);

    const email = `root${created}@example.com`;
    const signIn = await cloud.client({ origin: "http://app.test" })(
      "POST",
      "/api/auth/sign-in/email",
      { email, password: SETUP.password },
    );
    expect(signIn.json.user).toMatchObject({ emailVerified: true });
    root = await cloud.signedIn(
      signIn.headers["set-auth-token"] as string,
      signIn.json.user.id,
      email,
    );
    expect((await root.api("GET", "/v1/admin/users")).json.items).toMatchObject([
      { id: root.id, instanceRole: "superadmin" },
    ]);
    // Without an active org, clients cannot offer to invite anyone.
    const session = (await root.auth("GET", "/api/auth/get-session")).json.session;
    expect(session.activeOrganizationId).toBe(root.orgId);
  });

  it("refuses sign-up without a pending invitation for that very address", async () => {
    const invitation = await invite("ada@example.com");
    expect((await signUp("ada@example.com")).json.code).toBe("INVITATION_REQUIRED");
    const wrongAddress = await signUp("eve@example.com", {
      "x-cabricode-invitation-id": invitation,
    });
    expect(wrongAddress.status).toBe(403);
    const unknown = await signUp("ada@example.com", { "x-cabricode-invitation-id": "nope" });
    expect(unknown.status).toBe(403);
  });

  it("signs up an invitee, who joins the org they were invited to and no other", async () => {
    const invitation = await invite("Grace@example.com", "viewer");
    const preview = await cloud.client()("GET", `/v1/invitations/${invitation}/preview`);
    expect(preview.json).toEqual({
      id: invitation,
      organizationName: "Acme",
      email: "grace@example.com",
      role: "viewer",
      expiresAt: expect.any(String),
    });

    const grace = await cloud.signUpAlone("Grace", { "x-cabricode-invitation-id": invitation });
    // The admin vouched for the address, so machines may be offered to it.
    const session = await grace.auth("GET", "/api/auth/get-session");
    expect(session.json.user).toMatchObject({ emailVerified: true, role: "user" });
    expect(session.json.session.activeOrganizationId).toBeNull();
    expect((await grace.api("GET", "/v1/orgs")).json.orgs).toEqual([]);
    expect(
      await cloud.db
        .select({ orgId: auditLogs.orgId })
        .from(auditLogs)
        .where(and(eq(auditLogs.action, "user.created"), eq(auditLogs.targetId, grace.id))),
    ).toEqual([{ orgId: root.orgId }]);

    await grace.auth("POST", "/api/auth/organization/accept-invitation", {
      invitationId: invitation,
    });
    expect((await grace.api("GET", "/v1/orgs")).json.orgs).toMatchObject([
      { id: root.orgId, role: "viewer" },
    ]);
    const joined = (await grace.auth("GET", "/api/auth/get-session")).json.session;
    expect(joined.activeOrganizationId).toBe(root.orgId);
    expect(await cloud.db.select({ id: organization.id }).from(organization)).toHaveLength(1);
    // Used up: neither a second sign-up nor its preview is possible.
    expect((await cloud.client()("GET", `/v1/invitations/${invitation}/preview`)).status).toBe(404);
    expect(await auditActions()).toEqual(
      expect.arrayContaining([
        "invitation.created",
        "user.created",
        "session.created",
        "invitation.accepted",
      ]),
    );

    // An org's owner may invite to it, which must not open sign-up to outsiders.
    const { id: organizationId } = (await root.api("POST", "/v1/admin/orgs", { name: "Side" }))
      .json;
    await cloud.db.insert(member).values({
      id: "grace-side",
      organizationId,
      userId: grace.id,
      role: "owner",
      createdAt: sql`now()`,
    });
    const inviteAs = async (email: string) =>
      (
        await grace.auth("POST", "/api/auth/organization/invite-member", {
          email,
          role: "member",
          organizationId,
        })
      ).json.id as string;
    const outsider = await signUp("friend@example.com", {
      "x-cabricode-invitation-id": await inviteAs("friend@example.com"),
    });
    expect(outsider).toMatchObject({ status: 403 });
    expect(outsider.json.code).toBe("INVITATION_REQUIRED");

    const banned = await root.api("POST", `/v1/admin/users/${grace.id}/ban`, {});
    expect(banned.status).toBe(204);
    expect((await grace.api("GET", "/v1/orgs")).status).toBe(401);
  });

  it("forgets audit entries past the retention period", async () => {
    const kept = await auditActions();
    await cloud.db.insert(auditLogs).values([
      { action: "old", metadata: {}, createdAt: sql`now() - interval '31 days'` },
      { action: "recent", metadata: {}, createdAt: sql`now() - interval '29 days'` },
    ]);
    await pruneAuditLogs(cloud.db, 30);
    expect((await auditActions()).toSorted()).toEqual([...kept, "recent"].toSorted());
  });
});

it("locks cookies to the host on https, where tunnel pages could plant their own", async () => {
  const cloud = await startCloud({
    allowPublicSignup: true,
    publicOrigin: "https://cloud.test",
  });
  try {
    const reply = await cloud.client({ origin: "http://app.test" })(
      "POST",
      "/api/auth/sign-up/email",
      { name: "Cookie", email: "cookie@example.com", password: "correct horse battery" },
    );
    const cookies = reply.headers["set-cookie"]!;
    const session = cookies.find((value) => value.startsWith("__Host-cabricode.session_token="))!;
    expect(session).toMatch(/; Path=\/;.*HttpOnly; Secure; SameSite=Lax/i);
    // Browsers drop a `__Host-` cookie that names a domain.
    expect(cookies.join("\n")).not.toMatch(/domain=/i);
    const cookie = session.split(";")[0]!;
    const current = await cloud.client({ cookie })("GET", "/api/auth/get-session");
    expect(current.json.user.email).toBe("cookie@example.com");
  } finally {
    await cloud.stop();
  }
});

describe("credentials", () => {
  let cloud: Cloud;
  beforeAll(async () => {
    cloud = await startCloud({ allowPublicSignup: true, bootstrapSecret: Option.none() });
  });
  afterAll(() => cloud.stop());

  it("cannot be bootstrapped without a configured secret", async () => {
    const guess = cloud.client();
    const attempt = (client = guess) => client("POST", "/v1/bootstrap/setup", SETUP);
    for (let index = 0; index < 5; index++) expect((await attempt()).status).toBe(401);
    const limited = await attempt();
    expect(limited.status).toBe(429);
    expect(limited.json).toMatchObject({ _tag: "CabriCodeRateLimitError" });
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
    expect((await attempt(cloud.client())).status).toBe(401);
  });

  it("limits raw invitations, and lets no client hold its own limit down by retrying", async () => {
    const user = await cloud.signUp("Inviter");
    const invite = (index: number) =>
      user.auth("POST", "/api/auth/organization/invite-member", {
        email: `invitee${index}@example.com`,
        role: "member",
        organizationId: user.orgId,
      });
    for (let index = 0; index < 20; index++) expect((await invite(index)).status).toBe(200);
    expect((await invite(20)).status).toBe(429);
    expect((await invite(21)).status).toBe(429);
    // The window ends when it would have without the refused requests.
    const limits = await cloud.db.select().from(rateLimits).where(eq(rateLimits.count, 21));
    expect(limits).toHaveLength(1);
    expect(limits[0]!.key).toMatch(/^auth:[\w-]{43}$/);
    await cloud.db.update(rateLimits).set({ resetsAt: sql`now()` });
    expect((await invite(22)).status).toBe(200);
  });

  it("counts all paths of a client that are no route as one, and routes by their pattern", async () => {
    const statuses = async (paths: ReadonlyArray<string>) => {
      const client = cloud.client();
      const seen: Array<number> = [];
      for (const path of paths) seen.push((await client("GET", `/api/auth/${path}`)).status);
      return seen;
    };
    const { length: before } = await cloud.db.select().from(rateLimits);
    const probes = Array.from({ length: 50 }, (_, index) =>
      index % 2 ? `probe-${index}` : `probe-${index}|/get-session`,
    );
    expect(await statuses(probes)).toEqual([
      ...Array.from({ length: 30 }, () => 404),
      ...Array.from({ length: 20 }, () => 429),
    ]);
    expect(await cloud.db.select().from(rateLimits)).toHaveLength(before + 1);
    await statuses(Array.from({ length: 5 }, (_, index) => `callback/provider-${index}`));
    expect(await cloud.db.select().from(rateLimits)).toHaveLength(before + 2);
  });

  it("keeps cookies on this host and refuses them from other origins", async () => {
    const reply = await cloud.client({ origin: "http://app.test" })(
      "POST",
      "/api/auth/sign-up/email",
      { name: "Cookie", email: "cookie@example.com", password: "correct horse battery" },
    );
    const cookies = reply.headers["set-cookie"]!;
    expect(cookies.some((cookie) => cookie.startsWith("cabricode.session_token="))).toBe(true);
    expect(cookies.some((cookie) => /domain=/i.test(cookie))).toBe(false);
    const cookie = cookies.map((value) => value.split(";")[0]).join("; ");
    for (const origin of ["http://evil.test", "http://abc.tunnels.test"]) {
      const forged = await cloud.client({ origin, cookie })("POST", "/api/auth/sign-out", {});
      expect(forged.status).toBe(403);
      const crossOrigin = await cloud.client({ origin })("GET", "/api/auth/get-session");
      expect(crossOrigin.headers["access-control-allow-origin"]).toBeUndefined();
    }
  });

  it("accepts session JWTs, sessions and API keys, but no JWT with another audience", async () => {
    const user = await cloud.signUp("Linus");
    expect(decodeJwt(user.jwt)).toMatchObject({ aud: SESSION_JWT_AUDIENCE, sub: user.id });
    const key = (await user.auth("POST", "/api/auth/api-key/create", { name: "ci" })).json.key;
    for (const token of [user.jwt, user.sessionToken, key as string]) {
      const reply = await cloud.client({ authorization: `Bearer ${token}` })("GET", "/v1/orgs");
      expect(reply.json.orgs).toHaveLength(1);
    }
    const [header, payload, signature] = user.jwt.split(".") as [string, string, string];
    const claims = { ...JSON.parse(Buffer.from(payload, "base64url").toString()), aud: "other" };
    const forged = `${header}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.${signature}`;
    for (const token of [forged, "nonsense", ""]) {
      const reply = await cloud.client({ authorization: `Bearer ${token}` })("GET", "/v1/orgs");
      expect(reply.status).toBe(401);
    }
  });

  it("does not call a session invalid because the database could not say", async () => {
    const user = await cloud.signUp("Steady");
    const statuses = async (token: string) => {
      const ask = cloud.client({ authorization: `Bearer ${token}` });
      const replies = ["/v1/orgs", "/v1/environments"].map((path) => ask("GET", path));
      return (await Promise.all(replies)).map(({ status }) => status);
    };
    await cloud.db.execute(`alter table jwks rename to jwks_away`);
    try {
      expect(await statuses(user.jwt)).toEqual([500, 500]);
    } finally {
      await cloud.db.execute(`alter table jwks_away rename to jwks`);
    }
    expect(await statuses(user.jwt)).toEqual([200, 200]);
    expect(await statuses(`${user.jwt.slice(0, -8)}AAAAAAAA`)).toEqual([401, 401]);
    expect(await statuses("no.jwt.either")).toEqual([401, 401]);
  });

  it("signs the CLI in with a form-encoded device code", async () => {
    const user = await cloud.signUp("Device");
    const cli = cloud.client({ "content-type": "application/x-www-form-urlencoded" });
    const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();
    const started = await cli(
      "POST",
      "/api/auth/device/code",
      form({ client_id: CLI_OAUTH_CLIENT_ID, scope: "openid offline_access" }),
    );
    expect(started.json).toMatchObject({ verification_uri: "http://app.test/device" });
    const poll = () =>
      cli(
        "POST",
        "/api/auth/oauth2/token",
        form({
          grant_type: DEVICE_CODE_GRANT,
          device_code: started.json.device_code,
          client_id: CLI_OAUTH_CLIENT_ID,
        }),
      );
    expect((await poll()).json.error).toBe("authorization_pending");
    const { user_code: userCode } = started.json;
    await user.auth("GET", `/api/auth/device?user_code=${userCode}`);
    const approved = await user.auth("POST", "/api/auth/device/approve", { userCode });
    expect(approved.status).toBe(200);
    // The CLI waits this long between polls; the server enforces it.
    await cloud.db.update(deviceCode).set({ lastPolledAt: null });
    const token = (await poll()).json;
    expect(token.refresh_token).toEqual(expect.any(String));
    const cliApi = cloud.client({ authorization: `Bearer ${token.access_token}` });
    expect((await cliApi("GET", "/v1/environments")).json).toEqual({ environments: [] });
  });

  it("hands a browser sign-in to the desktop app once, bound to its PKCE verifier", async () => {
    const user = await cloud.signUp("Desk");
    const verifier = NodeCrypto.randomBytes(32).toString("base64url");
    const transfer = async () => {
      const query = new URLSearchParams({
        client_id: "electron",
        state: "state-1",
        code_challenge: NodeCrypto.createHash("sha256").update(verifier).digest("base64url"),
      });
      const reply = await user.auth("POST", `/api/auth/electron/transfer-user?${query}`, {});
      return reply.json.electron_authorization_code as string;
    };
    const redeem = (token: string, code_verifier = verifier) =>
      cloud.client({ origin: "cabricode://app" })("POST", "/api/auth/electron/token", {
        token,
        state: "state-1",
        code_verifier,
      });
    expect((await redeem(await transfer(), "another verifier")).status).toBe(400);
    const code = await transfer();
    const redeemed = await redeem(code);
    expect(redeemed.json).toMatchObject({ token: expect.any(String), user: { id: user.id } });
    expect((await redeem(code)).status).toBe(404);
  });
});
