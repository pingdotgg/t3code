/**
 * Whom a company's identity provider may sign in: through the production server and a provider that
 * really signs its tokens, on an instance that is closed to everyone else.
 */
// oxlint-disable effecttsgo/node-builtin-import -- reads the browser's cookies outside the server.
import type * as NodeHttp from "node:http";

import type { Cloud, CloudUser } from "@cabricode/cloud/testkit/cloudServer";
import { startOidcProvider } from "@cabricode/cloud/testkit/oidcProvider";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { done, type Instance, PASSWORD, startInstance } from "./instance.ts";

const PATH = "/v1/admin/sso-providers";
const SECRETS = ["the-first-secret", "the-second-secret"] as const;

let instance: Instance;
let cloud: Cloud;
let root: CloudUser;
let idp: Awaited<ReturnType<typeof startOidcProvider>>;
let providers = 0;
let providerId: string;
beforeAll(async () => {
  [instance, idp] = await Promise.all([
    startInstance({ allowPublicSignup: false }),
    startOidcProvider(),
  ]);
  ({ cloud, root } = instance);
});
afterAll(() => Promise.all([cloud.stop(), idp.stop()]));

const configure = () =>
  root.api("POST", PATH, {
    providerId,
    issuer: idp.issuer,
    clientId: "cabricode",
    clientSecret: SECRETS[0],
    displayName: "Acme SSO",
    domains: ["example.com"],
    enabled: true,
  });
const update = (input: object) => done(root.api("PATCH", `${PATH}/${providerId}`, input));
beforeEach(async () => {
  providerId = `acme-${++providers}`;
  await done(configure());
});

const cookiesOf = (headers: NodeHttp.IncomingHttpHeaders) =>
  (headers["set-cookie"] ?? []).map((cookie) => cookie.split(";")[0]).join("; ");
const start = async (body: object = {}) => {
  const reply = await cloud.client({ origin: "http://app.test" })(
    "POST",
    "/api/auth/sign-in/social",
    { provider: providerId, callbackURL: "http://app.test/", ...body },
  );
  return { reply, cookie: cookiesOf(reply.headers) };
};
const person = (name: string, claims: object = {}) => ({
  sub: `sub-${name}`,
  name,
  email: `${name}@example.com`,
  email_verified: true,
  ...claims,
});
type Person = ReturnType<typeof person>;
/** The rest of a sign-in: the error it ended with, or whose session the browser has now. */
const finish = async ({ reply, cookie }: Awaited<ReturnType<typeof start>>, who: Person) => {
  expect(reply.status, reply.text).toBe(200);
  const query = new URLSearchParams(idp.authorize(reply.json.url, who));
  const callback = await cloud.client({ cookie })(
    "GET",
    `/api/auth/callback/${providerId}?${query}`,
  );
  const error = new URL(callback.headers.location!, "http://cloud.test").searchParams.get("error");
  const browser = cloud.client({ cookie: cookiesOf(callback.headers) });
  const session = (await browser("GET", "/api/auth/get-session")).json;
  return { error, userId: (session?.user.id ?? null) as string | null };
};
const signIn = async (who: Person) => finish(await start(), who);
const refuse = async (who: Person, error: string) => {
  const usersBefore = await instance.rows(`select id from "user" order by id`);
  expect(await signIn(who)).toEqual({ error, userId: null });
  expect(await instance.rows(`select id from "user" order by id`)).toEqual(usersBefore);
};
const newUser = async (name: string, joins: object = {}) => {
  const input = { email: `${name}@example.com`, name, password: PASSWORD, ...joins };
  return (await done(root.api("POST", "/v1/admin/users", input))).json.id as string;
};
const roleIn = async (orgId: string, userId: string) =>
  (
    await instance.rows(
      `select role from member where organization_id = '${orgId}' and user_id = '${userId}'`,
    )
  )[0]?.role;

describe("a provider lets in", () => {
  it("someone who has an account with that verified address", async () => {
    const id = await newUser("ada");
    expect(await signIn(person("ada"))).toEqual({ error: null, userId: id });
    // And from then on by what the provider calls them, not by address.
    expect(await signIn(person("ada", { email: "lovelace@example.com" }))).toEqual({
      error: null,
      userId: id,
    });
    // Neither the first sign-in nor the next leaves the provider's ID token behind.
    expect(
      await instance.rows(
        `select id_token, access_token is null as bare from account
         where user_id = '${id}' and provider_id = '${providerId}'`,
      ),
    ).toEqual([{ id_token: null, bare: false }]);
  });

  it("someone a superadmin invited, and not someone anybody else did", async () => {
    const { id: orgId } = (await done(root.api("POST", "/v1/admin/orgs", { name: "Side" }))).json;
    await newUser("inviter", { orgId, role: "owner" });
    const inviter = await instance.signIn("inviter@example.com");
    const invite = (by: CloudUser) =>
      done(
        by.api("POST", `/v1/admin/orgs/${by.orgId}/invitations`, {
          email: "grace@example.com",
          role: "member",
        }),
      );
    await refuse(person("grace"), "invitation_required");
    await invite(inviter);
    await refuse(person("grace"), "invitation_required");
    await invite(root);
    const { error, userId } = await signIn(person("grace"));
    expect(error).toBeNull();
    // The invitation is still theirs to accept, and they get no org of their own meanwhile.
    expect(await instance.rows(`select id from member where user_id = '${userId}'`)).toEqual([]);
  });

  it("everyone of its domain once it adds them to an org, unless that is suspended", async () => {
    const { id: orgId } = (await done(root.api("POST", "/v1/admin/orgs", { name: "Staff" }))).json;
    await update({ autoProvisionOrgId: orgId, defaultRole: "admin" });
    const { error, userId } = await signIn(person("linus"));
    expect(error).toBeNull();
    expect(
      await instance.rows(
        `select organization_id as org, role from member where user_id = '${userId}'`,
      ),
    ).toEqual([{ org: orgId, role: "admin" }]);

    await done(root.api("POST", `/v1/admin/orgs/${orgId}/suspend`, {}));
    await refuse(person("late"), "invitation_required");
    await done(root.api("POST", `/v1/admin/orgs/${orgId}/unsuspend`));
    expect((await signIn(person("late"))).error).toBeNull();
  });
});

describe("a provider keeps out", () => {
  beforeEach(() => update({ autoProvisionOrgId: root.orgId }));

  it("an address it does not vouch for, or outside its domains", async () => {
    await refuse(person("una", { email_verified: false }), "email_not_verified");
    await refuse(person("una", { email_verified: undefined }), "email_not_verified");
    for (const email of ["eve@evil.test", "eve@sub.example.com", "eve@notexample.com"]) {
      await refuse(person("eve", { email }), "email_domain_not_allowed");
    }
  });

  it("someone who is banned, whether or not they used it before", async () => {
    for (const name of ["mallory", "oscar"]) {
      const id = await newUser(name);
      if (name === "mallory") expect((await signIn(person(name))).userId).toBe(id);
      await done(root.api("POST", `/v1/admin/users/${id}/ban`, {}));
      await refuse(person(name), "account_disabled");
      expect(await instance.rows(`select id from session where user_id = '${id}'`)).toEqual([]);
    }
  });

  it("a browser that brings a token of its own", async () => {
    await newUser("target");
    for (const extra of [
      { idToken: { token: "e30.e30.x" } },
      { idToken: { token: "e30.e30.x", nonce: "x" }, disableRedirect: true },
      { scopes: ["admin"] },
      { additionalParams: { prompt: "none" } },
    ]) {
      const { reply } = await start(extra);
      expect(reply.status).toBe(400);
      expect(reply.headers["set-auth-token"]).toBeUndefined();
    }
  });

  it("everyone from the moment it is disabled, also those halfway through", async () => {
    const halfway = await start();
    await update({ enabled: false });
    const { tokenRequests } = idp.state;
    const outcome = await finish(halfway, person("slow"));
    expect(outcome).toEqual({ error: expect.any(String), userId: null });
    // The code was not even traded.
    expect(idp.state.tokenRequests).toBe(tokenRequests);
    expect((await start()).reply.status).toBe(404);
    await update({ enabled: true });
    expect((await signIn(person("slow"))).error).toBeNull();
  });
});

describe("a provider's configuration", () => {
  it("never gives its secret away", async () => {
    const changed = await update({ clientSecret: SECRETS[1] });
    expect(changed.json).toMatchObject({ hasClientSecret: true });
    const [stored] = await instance.rows(
      `select * from cabricode_sso_providers where provider_id = '${providerId}'`,
    );
    const seen = [
      changed.text,
      (await done(root.api("GET", PATH))).text,
      (await done(cloud.client()("GET", "/v1/auth/sso-providers"))).text,
      (await done(root.api("GET", "/v1/admin/audit-logs?limit=200"))).text,
      JSON.stringify(await instance.rows("select * from cabricode_audit_logs")),
    ].join("\n");
    expect(seen).toContain(providerId);
    for (const secret of [...SECRETS, stored!.client_secret_encrypted as string]) {
      expect(seen).not.toContain(secret);
    }
    for (const secret of SECRETS) expect(JSON.stringify(stored)).not.toContain(secret);
  });

  it("takes the links with it, so whoever gets its name opens no old account", async () => {
    const id = await newUser("victim");
    expect((await signIn(person("victim"))).userId).toBe(id);
    const links = () =>
      instance.rows(`select user_id from account where provider_id = '${providerId}'`);
    expect(await links()).toEqual([{ user_id: id }]);
    await done(root.api("DELETE", `${PATH}/${providerId}`));
    expect(await links()).toEqual([]);
    await done(configure());
    // The same subject, from what may be another provider by now.
    await refuse(person("victim", { email: "thief@example.com" }), "invitation_required");
  });
});

describe("a provider that is enforced", () => {
  const REQUIRED = {
    code: "SSO_REQUIRED",
    message: "Sign in with single sign-on for this email domain.",
  };
  const signUp = (email: string, on = cloud) =>
    on.client({ origin: "http://app.test" })("POST", "/api/auth/sign-up/email", {
      email,
      name: "New",
      password: PASSWORD,
    });

  it("refuses passwords for its domains, known or not, but never a superadmin's", async () => {
    await newUser("enid");
    const outside = { email: "enid@elsewhere.test", name: "Enid", password: PASSWORD };
    await done(root.api("POST", "/v1/admin/users", outside));
    await done(instance.trySignIn("enid@example.com"));

    await update({ enforceSso: true });
    for (const email of ["enid@example.com", "Enid@Example.com", "nobody@example.com"]) {
      const refused = await instance.trySignIn(email);
      expect([refused.status, refused.json], email).toEqual([403, REQUIRED]);
      expect(refused.headers["set-auth-token"]).toBeUndefined();
    }
    const signedUp = await signUp("fresh@example.com");
    expect([signedUp.status, signedUp.json]).toEqual([403, REQUIRED]);
    await done(instance.trySignIn("root@example.com"));
    await done(instance.trySignIn(outside.email));
    expect((await signIn(person("enid"))).error).toBeNull();

    // One that is off cannot sign anyone in, so it takes nobody's password either.
    await update({ enabled: false });
    await done(instance.trySignIn("enid@example.com"));
  });

  it("closes a public sign-up for its domains alone", async () => {
    const open = await startInstance({ allowPublicSignup: true });
    try {
      await done(
        open.root.api("POST", PATH, {
          providerId: "acme",
          issuer: idp.issuer,
          clientId: "cabricode",
          clientSecret: SECRETS[0],
          displayName: "Acme SSO",
          domains: ["acme.test"],
          enabled: true,
          enforceSso: true,
        }),
      );
      expect((await signUp("new@acme.test", open.cloud)).json).toEqual(REQUIRED);
      await done(signUp("new@example.com", open.cloud));
    } finally {
      await open.cloud.stop();
    }
  });
});

describe("a provider's groups", () => {
  const newOrg = async (name: string): Promise<string> =>
    (await done(root.api("POST", "/v1/admin/orgs", { name }))).json.id;
  const audited = async (action: string, userId: string) =>
    (await instance.audit(action)).filter(({ targetId }) => targetId === userId);

  it("give the highest role they are mapped to, in every org, at every sign-in", async () => {
    const [web, ops, shut] = [await newOrg("Web"), await newOrg("Ops"), await newOrg("Shut")];
    await update({
      groupClaim: "roles",
      groupMappings: [
        { groupName: "everyone", orgId: web, role: "viewer" },
        { groupName: "leads", orgId: web, role: "admin" },
        { groupName: "leads", orgId: ops, role: "member" },
        { groupName: "everyone", orgId: shut, role: "member" },
      ],
    });
    await done(root.api("POST", `/v1/admin/orgs/${shut}/suspend`, {}));
    const as = (roles: unknown) => signIn(person("gwen", { roles }));

    // Nobody invited them, and no group of theirs leads anywhere.
    await refuse(
      person("gwen", { roles: ["strangers"], groups: ["leads"] }),
      "invitation_required",
    );
    const { error, userId } = await as([" leads ", "everyone", 7, ""]);
    expect(error).toBeNull();
    const id = userId!;
    const roles = async () => [
      await roleIn(web, id),
      await roleIn(ops, id),
      await roleIn(shut, id),
    ];
    expect(await roles()).toEqual(["admin", "member", undefined]);
    const source = { source: "sso_group_mapping", providerId };
    expect(await audited("member.added", id)).toHaveLength(2);
    expect((await audited("member.added", id)).map(({ metadata }) => metadata)).toEqual(
      expect.arrayContaining([
        { role: "admin", ...source },
        { role: "member", ...source },
      ]),
    );

    // One group can come as a text. What no group speaks of stays as it is.
    await as("everyone");
    expect(await roles()).toEqual(["viewer", "member", undefined]);
    expect(await audited("member.role_changed", id)).toMatchObject([
      { orgId: web, metadata: { from: "admin", to: "viewer", ...source } },
    ]);
    await as([]);
    expect(await roles()).toEqual(["viewer", "member", undefined]);
  });

  it("never make or unmake an owner", async () => {
    const orgId = await newOrg("Owned");
    for (const role of ["owner", "superadmin"]) {
      const mapping = { groupName: "bosses", orgId, role };
      const refused = await root.api("PATCH", `${PATH}/${providerId}`, {
        groupMappings: [mapping],
      });
      expect(refused.status).toBe(400);
    }
    await update({ groupMappings: [{ groupName: "interns", orgId, role: "viewer" }] });
    const id = await newUser("olga");
    await signIn(person("olga", { groups: ["interns"] }));
    await cloud.db.execute(`update member set role = 'owner' where user_id = '${id}'`);
    await signIn(person("olga", { groups: ["interns"] }));
    expect(await roleIn(orgId, id)).toBe("owner");
  });

  it("are mapped to orgs that exist and are not suspended", async () => {
    const orgId = await newOrg("Later shut");
    const mapping = { groupName: "staff", orgId, role: "member" };
    const map = (groupMappings: ReadonlyArray<object>) =>
      root.api("PATCH", `${PATH}/${providerId}`, { groupMappings });
    expect((await map([{ ...mapping, orgId: "nowhere" }])).status).toBe(404);
    expect((await map([mapping, { ...mapping, role: "admin" }])).status).toBe(400);
    await done(root.api("POST", `/v1/admin/orgs/${orgId}/suspend`, {}));
    expect((await map([mapping])).status).toBe(409);
    await done(root.api("POST", `/v1/admin/orgs/${orgId}/unsuspend`));
    expect((await done(map([mapping]))).json.groupMappings).toEqual([mapping]);
    expect((await done(map([]))).json.groupMappings).toEqual([]);
  });
});
