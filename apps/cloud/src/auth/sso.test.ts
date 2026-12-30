// oxlint-disable effecttsgo/node-builtin-import -- plays the browsers outside the server.
import type * as NodeHttp from "node:http";

import { generateCodeChallenge } from "better-auth/oauth2";
import { and, eq } from "drizzle-orm";
import type { JWTPayload } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { utcNow } from "../db.ts";
import { account, member, organization, user } from "../persistence/auth-schema.ts";
import { auditLogs, ssoProviders } from "../persistence/schema.ts";
import { type Cloud, type CloudUser, startCloud } from "../testkit/cloudServer.ts";
import { type Forgery, startOidcProvider } from "../testkit/oidcProvider.ts";
import { discover } from "./sso.ts";

const PASSWORD = "correct horse battery";
const CLIENT_SECRET = "the-client-secret";

let cloud: Cloud;
let idp: Awaited<ReturnType<typeof startOidcProvider>>;
let root: CloudUser;
let providers = 0;
let providerId: string;
beforeAll(async () => {
  [cloud, idp] = await Promise.all([startCloud(), startOidcProvider()]);
  const setup = await cloud.client()("POST", "/v1/bootstrap/setup", {
    secret: "bootstrap-secret-1",
    name: "Root",
    email: "root@example.com",
    password: PASSWORD,
    organizationName: "Acme",
  });
  expect(setup.status, setup.text).toBe(200);
  const signedIn = await cloud.client({ origin: "http://app.test" })(
    "POST",
    "/api/auth/sign-in/email",
    { email: "root@example.com", password: PASSWORD },
  );
  root = await cloud.signedIn(
    signedIn.headers["set-auth-token"] as string,
    signedIn.json.user.id,
    "root@example.com",
  );
});
afterAll(() => Promise.all([cloud.stop(), idp.stop()]));

const PATH = "/v1/admin/sso-providers";
const configure = (input: object = {}) =>
  root.api("POST", PATH, {
    providerId,
    issuer: idp.issuer,
    clientId: "cabricode",
    clientSecret: CLIENT_SECRET,
    displayName: "Acme SSO",
    domains: ["example.com"],
    enabled: true,
    ...input,
  });
const update = async (input: object) => {
  const reply = await root.api("PATCH", `${PATH}/${providerId}`, input);
  expect(reply.status, reply.text).toBe(200);
  return reply;
};
beforeEach(async () => {
  Object.assign(idp.state, { discovery: {}, moved: false });
  providerId = `acme-${++providers}`;
  const created = await configure();
  expect(created.status, created.text).toBe(200);
});

const cookiesOf = (headers: NodeHttp.IncomingHttpHeaders) =>
  (headers["set-cookie"] ?? []).map((cookie) => cookie.split(";")[0]).join("; ");
const start = async (body: object = {}) => {
  const browser = cloud.client({ origin: "http://app.test" });
  const reply = await browser("POST", "/api/auth/sign-in/social", {
    provider: providerId,
    callbackURL: "http://app.test/",
    ...body,
  });
  return { reply, cookie: cookiesOf(reply.headers) };
};
/** The rest of a sign-in: the error it ended with, or the user of the new session. */
const finish = async (
  { reply, cookie }: Awaited<ReturnType<typeof start>>,
  claims: JWTPayload,
  forged?: Forgery,
) => {
  expect(reply.status, reply.text).toBe(200);
  const query = new URLSearchParams(idp.authorize(reply.json.url, claims, forged));
  const callback = await cloud.client({ cookie })(
    "GET",
    `/api/auth/callback/${providerId}?${query}`,
  );
  expect(callback.status, callback.text).toBe(302);
  const error = new URL(callback.headers.location!, "http://cloud.test").searchParams.get("error");
  const session = await cloud.client({ cookie: cookiesOf(callback.headers) })(
    "GET",
    "/api/auth/get-session",
  );
  return { error, user: session.json?.user as { id: string; email: string } | undefined };
};
const signIn = async (claims: JWTPayload, forged?: Forgery) =>
  finish(await start(), claims, forged);
const person = (name: string, claims: object = {}) => ({
  sub: `sub-${name}`,
  name,
  email: `${name}@example.com`,
  email_verified: true,
  ...claims,
});
const refused = async (claims: JWTPayload, error: string, forged?: Forgery) => {
  const outcome = await signIn(claims, forged);
  expect(outcome).toMatchObject({ error });
  expect(outcome.user).toBeUndefined();
};
const newUser = async (name: string) => {
  const reply = await root.api("POST", "/v1/admin/users", {
    email: `${name}@example.com`,
    name,
    password: PASSWORD,
  });
  expect(reply.status, reply.text).toBe(200);
  return reply.json.id as string;
};
const membershipsOf = (userId: string) =>
  cloud.db
    .select({ orgId: member.organizationId, role: member.role })
    .from(member)
    .where(eq(member.userId, userId));
const accountsOf = (userId: string) =>
  cloud.db
    .select()
    .from(account)
    .where(and(eq(account.userId, userId), eq(account.providerId, providerId)));
const auditOf = (targetId: string) =>
  cloud.db.select().from(auditLogs).where(eq(auditLogs.targetId, targetId));

describe("someone without an account", () => {
  it("gets one only when a superadmin invited their address", async () => {
    await refused(person("ada"), "invitation_required");
    // An org's owner may invite any address to it.
    const invited = await root.api("POST", "/v1/admin/orgs", { name: "Theirs" });
    await root.api("POST", "/v1/admin/users", {
      email: "inviter@example.com",
      name: "inviter",
      password: PASSWORD,
      orgId: invited.json.id,
      role: "owner",
    });
    const signedIn = await cloud.client({ origin: "http://app.test" })(
      "POST",
      "/api/auth/sign-in/email",
      { email: "inviter@example.com", password: PASSWORD },
    );
    const invite = (token: string, organizationId: string) =>
      cloud.client({ authorization: `Bearer ${token}`, origin: "http://app.test" })(
        "POST",
        "/api/auth/organization/invite-member",
        { email: "ada@example.com", role: "member", organizationId },
      );
    const theirs = await invite(signedIn.headers["set-auth-token"] as string, invited.json.id);
    expect(theirs.status, theirs.text).toBe(200);
    await refused(person("ada"), "invitation_required");
    expect((await invite(root.sessionToken, root.orgId)).status).toBe(200);
    const { error, user: ada } = await signIn(person("ada"));
    expect(error).toBeNull();
    expect(ada).toMatchObject({ email: "ada@example.com" });
    expect(await membershipsOf(ada!.id)).toEqual([]);
  });

  it("joins the provider's org when the account is created, and not again", async () => {
    await update({ autoProvisionOrgId: root.orgId, defaultRole: "admin" });
    const { error, user: grace } = await signIn(person("grace"));
    expect(error).toBeNull();
    const joined = { orgId: root.orgId, role: "admin" };
    expect(await membershipsOf(grace!.id)).toEqual([joined]);
    expect(await auditOf(grace!.id)).toContainEqual(
      expect.objectContaining({ action: "user.created", orgId: root.orgId }),
    );
    expect(await auditOf(grace!.id)).toContainEqual(
      expect.objectContaining({
        action: "member.added",
        orgId: root.orgId,
        metadata: { role: "admin", ssoProviderId: providerId },
      }),
    );
    await cloud.db
      .delete(member)
      .where(and(eq(member.userId, grace!.id), eq(member.organizationId, root.orgId)));
    expect((await signIn(person("grace"))).user?.id).toBe(grace!.id);
    expect(await membershipsOf(grace!.id)).toEqual([]);
  });

  it("is not let in by an org that is suspended", async () => {
    await update({ autoProvisionOrgId: root.orgId });
    const suspend = (suspendedAt: typeof utcNow | null) =>
      cloud.db.update(organization).set({ suspendedAt }).where(eq(organization.id, root.orgId));
    await suspend(utcNow);
    await refused(person("late"), "invitation_required");
    await suspend(null);
  });
});

describe("the address", () => {
  it("must be verified, unless the provider is trusted with it", async () => {
    await update({ autoProvisionOrgId: root.orgId });
    await refused(person("una", { email_verified: false }), "email_not_verified");
    await update({ trustEmailClaim: true });
    expect((await signIn(person("una", { email_verified: undefined }))).error).toBeNull();
  });

  it("must be in one of the provider's domains", async () => {
    await update({ autoProvisionOrgId: root.orgId });
    for (const email of ["eve@evil.test", "eve@sub.example.com", "eve@example.com@evil.test"]) {
      await refused(person("eve", { email }), "email_domain_not_allowed");
    }
  });
});

describe("someone with an account", () => {
  it("is linked to it only when its own address was verified", async () => {
    const id = await newUser("linus");
    const verified = (emailVerified: boolean) =>
      cloud.db.update(user).set({ emailVerified }).where(eq(user.id, id));
    await verified(false);
    const outcome = await signIn(person("linus"));
    expect(outcome.error).toBe("account_not_linked");
    expect(outcome.user).toBeUndefined();
    expect(await accountsOf(id)).toEqual([]);
    await verified(true);
    expect(await signIn(person("linus"))).toMatchObject({ error: null, user: { id } });
    expect(await accountsOf(id)).toHaveLength(1);
  });

  it("stays out while banned", async () => {
    const id = await newUser("mallory");
    expect((await signIn(person("mallory"))).user?.id).toBe(id);
    expect((await root.api("POST", `/v1/admin/users/${id}/ban`, {})).status).toBe(204);
    await refused(person("mallory"), "account_disabled");
  });
});

describe("a sign-in", () => {
  it.each(["key", "nonce", "audience", "issuer"] as const)(
    "with an ID token of another %s is refused",
    async (forged) => {
      await update({ autoProvisionOrgId: root.orgId });
      const outcome = await signIn(person(`forged-${forged}`), forged);
      expect(outcome.error).toEqual(expect.any(String));
      expect(outcome.user).toBeUndefined();
    },
  );

  it("takes nothing but the provider's name from the browser", async () => {
    for (const extra of [
      { idToken: { token: "x" } },
      { scopes: ["admin"] },
      { additionalParams: { prompt: "none" } },
    ]) {
      expect((await start(extra)).reply.status).toBe(400);
    }
    const url = new URL((await start()).reply.json.url);
    expect(url.origin + url.pathname).toBe(`${idp.issuer}/authorize`);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: "cabricode",
      code_challenge_method: "S256",
      scope: "openid email profile",
      redirect_uri: `http://cloud.test/api/auth/callback/${providerId}`,
    });
  });

  it("ends when its provider is disabled, even halfway", async () => {
    await update({ autoProvisionOrgId: root.orgId });
    const halfway = await start();
    await update({ enabled: false });
    const { tokenRequests } = idp.state;
    const outcome = await finish(halfway, person("slow"));
    expect(outcome.error).toEqual(expect.any(String));
    expect(outcome.user).toBeUndefined();
    expect(idp.state.tokenRequests).toBe(tokenRequests);
    expect((await start()).reply.status).toBe(404);
    const listed = await cloud.client()("GET", "/v1/auth/sso-providers");
    expect(listed.text).not.toContain(`"${providerId}"`);
    await update({ enabled: true });
    expect((await signIn(person("slow"))).error).toBeNull();
  });
});

describe("a provider", () => {
  it("is offered to everyone by name, and never shows its secret", async () => {
    const listed = await cloud.client()("GET", "/v1/auth/sso-providers");
    expect(listed.json.providers).toContainEqual({
      providerId,
      displayName: "Acme SSO",
      kind: "oidc",
      protocol: "oidc",
    });
    expect(listed.json.authOrigin).toBe("http://cloud.test");
    const changed = await update({ clientSecret: "another-secret", displayName: "Acme" });
    expect(changed.json).toMatchObject({ hasClientSecret: true, displayName: "Acme" });
    const [row] = await cloud.db
      .select()
      .from(ssoProviders)
      .where(eq(ssoProviders.providerId, providerId));
    expect(row!.clientSecretEncrypted).toMatch(/^v1(\.[\w-]+){3}$/);
    await update({ displayName: "Acme again" });
    const [kept] = await cloud.db
      .select()
      .from(ssoProviders)
      .where(eq(ssoProviders.providerId, providerId));
    expect(kept!.clientSecretEncrypted).toBe(row!.clientSecretEncrypted);
    const audited = await auditOf(providerId);
    expect(audited.map(({ action, metadata }) => [action, metadata.clientSecretChanged])).toEqual(
      expect.arrayContaining([
        ["sso_provider.created", true],
        ["sso_provider.updated", true],
        ["sso_provider.updated", false],
      ]),
    );
    const visible = [listed.text, changed.text, (await root.api("GET", PATH)).text];
    expect(visible.join() + JSON.stringify([audited, row])).not.toMatch(
      /the-client-secret|another-secret/,
    );
    expect(visible.join()).not.toContain(row!.clientSecretEncrypted);
  });

  it("is refused when it is taken, unreachable, or names another issuer", async () => {
    expect((await configure()).status).toBe(409);
    expect((await configure({ providerId: "nowhere", issuer: `${idp.issuer}/x` })).status).toBe(
      400,
    );
    idp.state.discovery = { issuer: "http://evil.test" };
    const refusal = await configure({ providerId: "evil" });
    expect(refusal.status).toBe(400);
    expect(refusal.json.detail).toContain("http://evil.test");
    expect((await root.api("PATCH", `${PATH}/nope`, { enabled: true })).status).toBe(404);
    expect((await root.api("PATCH", `${PATH}/${providerId}`, {})).status).toBe(400);
  });

  it.each([
    ["is too large", { discovery: { padding: "x".repeat(256 * 1024) } }, "discovery document"],
    ["is a redirect", { moved: true }, "could not be reached"],
  ])("is refused when its discovery document %s", async (_, state, detail) => {
    Object.assign(idp.state, state);
    const refusal = await configure({ providerId: "odd" });
    expect(refusal.status).toBe(400);
    expect(refusal.json.detail).toContain(detail);
    // Nor does one that turned so later sign anyone in.
    expect((await start()).reply.status).not.toBe(200);
  });

  it("is refused when it sends this server into the network behind it", async () => {
    for (const address of [
      "http://169.254.169.254/latest/meta-data",
      "https://169.254.169.254/token",
      "https://10.0.0.1/token",
      "https://[::ffff:10.0.0.1]/token",
      "https://[fd00:ec2::254]/token",
      "https://0x0a000001/token",
      "http://idp.example.com/token",
      "file:///etc/passwd",
    ]) {
      for (const name of [
        "authorization_endpoint",
        "token_endpoint",
        "userinfo_endpoint",
        "jwks_uri",
      ]) {
        idp.state.discovery = { [name]: address };
        const refusal = await configure({ providerId: "inside" });
        expect(refusal.status, `${name} ${address}`).toBe(400);
        expect(refusal.json.detail).toContain(name);
      }
      if (address.startsWith("https:")) {
        const refusal = await configure({ providerId: "inside", issuer: new URL(address).origin });
        expect(refusal.json.detail, address).toContain("not allowed");
      }
    }
    idp.state.discovery = { token_endpoint: "https://10.0.0.1/token" };
    expect((await start()).reply.status).not.toBe(200);
    expect(await cloud.db.select().from(ssoProviders)).not.toContainEqual(
      expect.objectContaining({ providerId: "inside" }),
    );
  });

  it("on this machine is for an issuer on this machine", async () => {
    const answer = (issuer: string) => async () =>
      Response.json({
        issuer,
        authorization_endpoint: "https://idp.example.com/authorize",
        token_endpoint: "http://127.0.0.1:5432/token",
        jwks_uri: "https://idp.example.com/jwks",
        id_token_signing_alg_values_supported: ["RS256"],
      });
    const discoverAt = (issuer: string) => discover(issuer, answer(issuer) as typeof fetch);
    await expect(discoverAt("https://idp.example.com")).rejects.toThrow("token_endpoint");
    await expect(discoverAt("http://localhost:8080")).resolves.toMatchObject({
      issuer: "http://localhost:8080",
    });
  });

  it("has its discovery document read once for a sign-in", async () => {
    const { discoveryRequests } = idp.state;
    expect((await start()).reply.status).toBe(200);
    expect(idp.state.discoveryRequests).toBe(discoveryRequests + 1);
  });

  it("takes its links along when deleted, so its id opens no account later", async () => {
    const id = await newUser("victim");
    expect((await signIn(person("victim"))).user?.id).toBe(id);
    const remove = () => root.api("DELETE", `${PATH}/${providerId}`);
    expect((await remove()).json).toEqual({ deleted: true });
    expect((await remove()).status).toBe(404);
    expect(await accountsOf(id)).toEqual([]);
    expect((await configure()).status).toBe(200);
    // The same subject, from what may be another provider by now.
    await refused(person("victim", { email: "thief@example.com" }), "invitation_required");
    expect(await auditOf(providerId)).toContainEqual(
      expect.objectContaining({
        action: "sso_provider.deleted",
        metadata: { unlinkedAccounts: 1 },
      }),
    );
  });
});

it("signs in to the dashboard over HTTPS with a cookie of that hostname alone", async () => {
  const admin = "https://admin.test";
  const secure = await startCloud(
    { publicOrigin: "https://cloud.test", webOrigins: ["https://cloud.test", admin] },
    cloud.db,
  );
  try {
    const id = await newUser("hedy");
    const verifier = "v".repeat(43);
    const query = new URLSearchParams({
      providerId,
      returnOrigin: admin,
      codeChallenge: await generateCodeChallenge(verifier),
    });
    const started = await secure.client()("GET", `/api/auth/admin-sso/start?${query}`);
    const grant = new URLSearchParams(idp.authorize(started.headers.location!, person("hedy")));
    const returned = await secure.client({ cookie: cookiesOf(started.headers) })(
      "GET",
      `/api/auth/callback/${providerId}?${grant}`,
    );
    const landed = new URL(returned.headers.location!);
    expect(landed.origin).toBe(admin);
    const exchanged = await secure.client({ origin: admin })(
      "POST",
      "/api/auth/admin-sso/exchange",
      { code: landed.searchParams.get("sso_code"), codeVerifier: verifier },
      { host: "admin.test" },
    );
    expect(exchanged.status, exchanged.text).toBe(200);
    const cookies = exchanged.headers["set-cookie"] ?? [];
    expect(cookies.length).toBeGreaterThan(0);
    for (const cookie of cookies) {
      expect(cookie).toMatch(/^__Host-cabricode\./u);
      expect(cookie).toMatch(/; Secure/iu);
      expect(cookie).toMatch(/; HttpOnly/iu);
      expect(cookie).not.toMatch(/; Domain=/iu);
    }
    const session = await secure.client({ cookie: cookiesOf(exchanged.headers) })(
      "GET",
      "/api/auth/get-session",
    );
    expect(session.json.user.id).toBe(id);
  } finally {
    await secure.stop();
  }
});
