/** Single sign-on over SAML 2.0, from the login page to the session, on both hostnames. */
// oxlint-disable effecttsgo/node-builtin-import -- plays the browser and the identity provider outside the server.
import * as NodeCrypto from "node:crypto";

import {
  makeSamlKeys,
  readLoginUrl,
  type SamlResponseInput,
  signedResponse,
  toSamlResponse,
} from "@cabricode/cloud/testkit/samlProvider";
import * as DateTime from "effect/DateTime";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { createDatabase } from "../../apps/cloud/src/testkit/realPostgres.ts";
import { done, type Instance, PASSWORD, startInstance } from "./instance.ts";

const CLOUD = "http://cloud.test";
const APP = "http://app.test";
const ADMIN = "http://admin.test";
const IDP = "https://idp.test/entity";
const PATH = "/v1/admin/saml-providers";
const keys = makeSamlKeys();

let instance: Instance;
let providers = 0;
let providerId: string;
const OPTIONS = { allowPublicSignup: false, webOrigins: [APP, CLOUD, ADMIN] };
beforeAll(async () => {
  instance = await startInstance(OPTIONS);
});
afterAll(() => instance.cloud.stop());

const configure = (input: object = {}) =>
  instance.root.api("POST", PATH, {
    providerId,
    displayName: "Acme SAML",
    entityId: IDP,
    ssoUrl: "https://idp.test/sso?tenant=1",
    certificatePem: keys.certificatePem,
    domains: ["example.com"],
    enabled: true,
    ...input,
  });
const update = (input: object) => done(instance.root.api("PATCH", `${PATH}/${providerId}`, input));
beforeEach(async () => {
  providerId = `saml-${++providers}`;
  await done(configure());
});

const start = async (query: Record<string, string> = {}, id = providerId) => {
  const reply = await instance.cloud.client()(
    "GET",
    `/v1/auth/saml/${id}/login?${new URLSearchParams(query)}`,
  );
  const cookie = reply.headers["set-cookie"]?.map((value) => value.split(";")[0]).join("; ") ?? "";
  return { reply, cookie };
};
type Person = Pick<SamlResponseInput, "nameId"> & Partial<SamlResponseInput>;
const person = (name: string, extra: Partial<SamlResponseInput> = {}): Person => ({
  nameId: `sub-${name}`,
  attributes: { email: `${name}@example.com`, displayName: name },
  ...extra,
});
/** The identity provider's page posts the form, from an origin of its own. */
const post = (xml: string, cookie: string, id = providerId) =>
  instance.cloud.client({
    origin: "https://idp.test",
    referer: "https://idp.test/",
    "sec-fetch-site": "cross-site",
    "sec-fetch-mode": "navigate",
    "content-type": "application/x-www-form-urlencoded",
    cookie: `cabricode.other=1; ${cookie}`,
  })(
    "POST",
    `/v1/auth/saml/${id}/acs`,
    new URLSearchParams({ SAMLResponse: toSamlResponse(xml), RelayState: "x" }).toString(),
  );
const answer = async (
  { reply, cookie }: Awaited<ReturnType<typeof start>>,
  who: Person,
  signWith = keys,
) => {
  expect(reply.status, reply.text).toBe(302);
  const request = readLoginUrl(reply.headers.location!);
  return post(signedResponse(signWith, { ...request, idpEntityId: IDP, ...who }), cookie);
};
/** Where the browser ends up, and as whom. */
const signIn = async (who: Person, query?: Record<string, string>) => {
  const reply = await answer(await start(query), who);
  expect(reply.status, reply.text).toBe(302);
  const landed = new URL(reply.headers.location!);
  const cookie = reply.headers["set-cookie"]?.map((value) => value.split(";")[0]).join("; ") ?? "";
  const session = await instance.cloud.client({ cookie })("GET", "/api/auth/get-session");
  return {
    landed,
    error: landed.searchParams.get("error"),
    userId: session.json?.user.id as string | undefined,
  };
};
const refused = async (reply: ReturnType<typeof post>, code: string) => {
  const { status, headers, json, text } = await reply;
  expect([status, json.code], text).toEqual([401, code]);
  expect(headers["set-cookie"]?.join() ?? "").not.toContain("session");
  expect(headers["set-auth-token"]).toBeUndefined();
};
const newUser = async (name: string) =>
  (
    await done(
      instance.root.api("POST", "/v1/admin/users", {
        email: `${name}@example.com`,
        name,
        password: PASSWORD,
      }),
    )
  ).json.id as string;
const roleOf = async (userId: string) =>
  (
    await instance.rows(
      `select role from member where user_id = '${userId}' and organization_id = '${instance.root.orgId}'`,
    )
  )[0]?.role as string | undefined;

describe("a SAML sign-in", () => {
  it("asks the provider with the addresses that its metadata names", async () => {
    const { reply } = await start();
    const { url, xml, requestId, acsUrl, spEntityId, relayState } = readLoginUrl(
      reply.headers.location!,
    );
    expect(url.origin + url.pathname).toBe("https://idp.test/sso");
    expect(url.searchParams.get("tenant")).toBe("1");
    expect(xml).toContain('Destination="https://idp.test/sso?tenant=1"');
    expect(requestId).toMatch(/^_cabri_[0-9a-f]{40}$/);
    expect(relayState).toBe(requestId);
    const metadata = await instance.cloud.client()("GET", `/v1/auth/saml/${providerId}/metadata`);
    expect(metadata.status).toBe(200);
    expect(metadata.headers["content-type"]).toContain("application/samlmetadata+xml");
    expect(metadata.text).toContain(`entityID="${spEntityId}"`);
    expect(metadata.text).toContain(`Location="${acsUrl}"`);
    expect(acsUrl).toBe(`${CLOUD}/v1/auth/saml/${providerId}/acs`);
    const nowhere = await instance.cloud.client()("GET", "/v1/auth/saml/nope/metadata");
    expect(nowhere.status).toBe(404);
  });

  it("creates the account in the provider's org with the role its groups give", async () => {
    const { orgId } = instance.root;
    expect((await signIn(person("ada"))).error).toBe("invitation_required");
    await update({
      groupAttribute: "groups",
      autoProvisionOrgId: orgId,
      defaultRole: "viewer",
      groupMappings: [
        { groupName: "eng", orgId, role: "member" },
        { groupName: "leads", orgId, role: "admin" },
      ],
    });
    const inGroups = (name: string, groups: ReadonlyArray<string>) =>
      person(name, { attributes: { email: `${name}@example.com`, groups } });
    const { landed, userId } = await signIn(inGroups("ada", ["eng", "leads"]), {
      returnTo: `${APP}/issues?q=1`,
    });
    expect(landed.href).toBe(`${APP}/issues?q=1`);
    expect(await roleOf(userId!)).toBe("admin");
    expect((await signIn(inGroups("ada", ["eng"]))).userId).toBe(userId);
    expect(await roleOf(userId!)).toBe("member");
    expect(await roleOf((await signIn(inGroups("vic", []))).userId!)).toBe("viewer");
    // The provider's org is the only one they are in.
    expect(
      await instance.rows(`select organization_id from member where user_id = '${userId}'`),
    ).toEqual([{ organization_id: orgId }]);
    const linked = await instance.rows(
      `select provider_id, account_id from account where user_id = '${userId}'`,
    );
    expect(linked).toEqual([{ provider_id: `saml:${providerId}`, account_id: "sub-ada" }]);
    expect(
      await instance.rows(`select auth_method from session where user_id = '${userId}'`),
    ).toEqual([{ auth_method: "sso" }, { auth_method: "sso" }]);
  });

  it("refuses other domains, people who are banned, and a provider turned off halfway", async () => {
    await update({ autoProvisionOrgId: instance.root.orgId });
    const { landed, error, userId } = await signIn(
      person("eve", { attributes: { email: "eve@evil.test" } }),
      { errorReturnTo: `${APP}/sign-in?x=1` },
    );
    expect(landed.href).toBe(`${APP}/sign-in?x=1&error=email_domain_not_allowed`);
    expect([error, userId]).toEqual(["email_domain_not_allowed", undefined]);

    const id = await newUser("mallory");
    expect((await signIn(person("mallory"))).userId).toBe(id);
    await done(instance.root.api("POST", `/v1/admin/users/${id}/ban`, {}));
    expect((await signIn(person("mallory"))).error).toBe("account_disabled");

    const halfway = await start();
    await update({ enabled: false });
    await refused(answer(halfway, person("slow")), "SAML_PROVIDER_NOT_FOUND");
    const { reply } = await start();
    expect(reply.headers.location).toBe(`${APP}/sign-in?error=oauth_provider_not_found`);
  });

  it("takes each answer once, in the browser that asked, and from its provider only", async () => {
    await newUser("grace");
    const started = await start();
    const request = readLoginUrl(started.reply.headers.location!);
    const xml = signedResponse(keys, {
      ...request,
      idpEntityId: IDP,
      ...person("grace", { assertionId: "_once" }),
    });
    await refused(post(xml, ""), "SAML_REQUEST_EXPIRED");
    await refused(post(xml, (await start()).cookie), "SAML_REQUEST_EXPIRED");
    expect((await post(xml, started.cookie)).status).toBe(302);
    await refused(post(xml, started.cookie), "SAML_REQUEST_EXPIRED");
    // The same assertion for another request, which only a careless provider would sign.
    await refused(
      answer(await start(), person("grace", { assertionId: "_once" })),
      "SAML_ASSERTION_REPLAYED",
    );
    await refused(answer(await start(), person("grace"), makeSamlKeys()), "INVALID_SAML_RESPONSE");
    await refused(
      answer(await start(), person("grace", { assertionRequestId: "_x", requestId: "_x" })),
      "SAML_REQUEST_EXPIRED",
    );
    const first = providerId;
    providerId = `saml-${++providers}`;
    await done(configure());
    // Answers one provider's request at another, which has the same keys.
    const elsewhere = await start({}, first);
    await refused(
      post(
        signedResponse(keys, {
          ...readLoginUrl(elsewhere.reply.headers.location!),
          idpEntityId: IDP,
          ...person("grace"),
        }),
        elsewhere.cookie,
      ),
      "INVALID_SAML_RESPONSE",
    );
  });

  it("stops at large bodies and at other kinds", async () => {
    const send = (type: string, body: string) =>
      instance.cloud.client({ "content-type": type })(
        "POST",
        `/v1/auth/saml/${providerId}/acs`,
        body,
      );
    const form = "application/x-www-form-urlencoded";
    expect((await send(form, `SAMLResponse=${"A".repeat(257 * 1024)}`)).status).toBe(413);
    expect((await send("application/json", "{}")).status).toBe(415);
    await refused(send(form, "SAMLResponse=AAAA"), "SAML_REQUEST_EXPIRED");
  });

  it("reads no response for a browser that has no sign-in under way", async () => {
    // The refusal names what comes first: this is no response at all.
    const { cookie } = await start();
    await refused(post("<a", cookie), "INVALID_SAML_RESPONSE");
    const made = `cabricode.saml._cabri_${"0".repeat(40)}=1`;
    for (const none of ["", made, "cabricode.saml.=1"]) {
      await refused(post("<a", none), "SAML_REQUEST_EXPIRED");
    }
  });

  it("returns to no address but the configured ones", async () => {
    for (const address of [
      "https://evil.test/",
      "//evil.test",
      "http://app.test@evil.test/",
      "javascript:1",
    ]) {
      for (const name of ["returnTo", "errorReturnTo", "adminReturnOrigin"]) {
        const { reply } = await start({ [name]: address });
        expect([reply.status, reply.json.code], address).toEqual([403, "UNTRUSTED_ORIGIN"]);
      }
    }
  });
});

it("hands the dashboard on another hostname a code that it trades once for its own session", async () => {
  await newUser("hedy");
  const codeVerifier = NodeCrypto.randomBytes(32).toString("base64url");
  const codeChallenge = NodeCrypto.createHash("sha256").update(codeVerifier).digest("base64url");
  const handoff = { adminReturnOrigin: ADMIN, codeChallenge };
  const { landed } = await signIn(person("hedy"), handoff);
  expect(landed.origin + landed.pathname).toBe(`${ADMIN}/`);
  const exchange = (verifier: string) =>
    instance.cloud.client({ origin: ADMIN })(
      "POST",
      "/api/auth/admin-sso/exchange",
      { code: landed.searchParams.get("sso_code"), codeVerifier: verifier },
      { host: "admin.test" },
    );
  const { headers } = await done(exchange(codeVerifier));
  expect(headers["set-cookie"]?.join()).toContain("session_token");
  expect((await exchange(codeVerifier)).status).toBe(401);
  const { landed: failed } = await signIn(
    person("eve", { attributes: { email: "eve@evil.test" } }),
    handoff,
  );
  expect(failed.href).toBe(`${ADMIN}/?sso_error=sign_in_failed&error=email_domain_not_allowed`);
});

describe("a SAML provider", () => {
  it("ends passwords for its domains when it enforces itself, except a superadmin's", async () => {
    await newUser("linus");
    await update({ enforceSso: true });
    const byPassword = await instance.trySignIn("linus@example.com");
    expect([byPassword.status, byPassword.json.code]).toEqual([403, "SSO_REQUIRED"]);
    expect((await instance.trySignIn(instance.root.email)).status).toBe(200);
    expect((await signIn(person("linus"))).error).toBeNull();
    await update({ enabled: false });
    expect((await instance.trySignIn("linus@example.com")).status).toBe(200);
  });

  it("is offered next to the others, under an id that none of them has", async () => {
    const listed = await instance.cloud.client()("GET", "/v1/auth/sso-providers");
    expect(listed.json.providers).toContainEqual({
      providerId,
      displayName: "Acme SAML",
      kind: "oidc",
      protocol: "saml",
    });
    expect(listed.text).not.toContain("CERTIFICATE");
    expect((await configure()).status).toBe(409);
    await instance.rows(
      `insert into cabricode_sso_providers (provider_id, display_name, issuer, client_id, client_secret_encrypted, scopes, domains)
       values ('taken', 'Taken', 'https://idp.test', 'x', 'x', '[]', '["x.test"]')`,
    );
    expect((await configure({ providerId: "taken" })).status).toBe(409);
  });

  it("is a superadmin's to set up, with a certificate that is of use", async () => {
    const { json } = await done(instance.root.api("GET", PATH));
    expect(json.providers).toContainEqual(
      expect.objectContaining({ providerId, certificateExpiresAt: "2049-01-01T00:00:00.000Z" }),
    );
    const owner = await newUser("olive").then(() => instance.signIn("olive@example.com"));
    expect((await owner.api("GET", PATH)).status).toBe(403);
    expect((await owner.api("DELETE", `${PATH}/${providerId}`)).status).toBe(403);
    const expired = makeSamlKeys(
      "rsa",
      DateTime.toDateUtc(DateTime.makeUnsafe("2021-01-01")),
    ).certificatePem;
    for (const [input, detail] of [
      [{ certificatePem: "nonsense!" }, "PEM"],
      [{ certificatePem: expired }, "expired"],
    ] as const) {
      const reply = await instance.root.api("PATCH", `${PATH}/${providerId}`, input);
      expect([reply.status, reply.json.detail]).toEqual([400, expect.stringContaining(detail)]);
    }
    for (const input of [{}, { ssoUrl: "http://idp.test/sso" }, { ssoUrl: "javascript:1" }]) {
      expect((await instance.root.api("PATCH", `${PATH}/${providerId}`, input)).status).toBe(400);
    }
  });

  it("takes its links along when deleted, so its id opens no account later", async () => {
    const id = await newUser("ida");
    await signIn(person("ida"));
    await done(instance.root.api("DELETE", `${PATH}/${providerId}`));
    expect(await instance.rows(`select provider_id from account where user_id = '${id}'`)).toEqual([
      { provider_id: "credential" },
    ]);
    expect(await instance.audit("saml_provider.deleted")).toContainEqual(
      expect.objectContaining({ targetId: providerId, metadata: { unlinkedAccounts: 1 } }),
    );
  });
});

const SERVER = process.env.CABRICODE_TEST_POSTGRES_URL ?? "";
/** Needs a server of its own, which TRD.md says how to start. PGlite never waits for a lock. */
describe.skipIf(SERVER === "")("on a real PostgreSQL", () => {
  let before: Instance;
  let database: Awaited<ReturnType<typeof createDatabase>>;
  beforeAll(async () => {
    before = instance;
    database = await createDatabase(SERVER);
    await database.upgrade();
    instance = await startInstance(OPTIONS, database.db);
  });
  afterAll(async () => {
    await instance.cloud.stop();
    instance = before;
    expect(await database.drop()).toBe(0);
  });

  it("opens one session for a response or assertion that arrives several times at once", async () => {
    const statuses = (replies: ReadonlyArray<Awaited<ReturnType<typeof post>>>) =>
      replies.map((reply) => (reply.status === 401 ? reply.json.code : reply.status)).sort();
    for (let round = 0; round < 15; round++) {
      const who = { ...person(`racer${round}`), idpEntityId: IDP };
      const userId = await newUser(`racer${round}`);
      const { reply, cookie } = await start();
      const xml = signedResponse(keys, { ...readLoginUrl(reply.headers.location!), ...who });
      const same = await Promise.all(Array.from({ length: 6 }, () => post(xml, cookie)));
      expect(statuses(same).filter((status) => status === 302)).toHaveLength(1);
      // Two requests, both answered with an assertion of the same id.
      const assertionId = `_shared-${round}`;
      const begun = await Promise.all([start(), start(), start()]);
      const shared = await Promise.all(begun.map((each) => answer(each, { ...who, assertionId })));
      expect(statuses(shared)).toEqual([302, "SAML_ASSERTION_REPLAYED", "SAML_ASSERTION_REPLAYED"]);
      const sessions = await instance.rows(`select id from session where user_id = '${userId}'`);
      expect(sessions).toHaveLength(2);
    }
  });

  it("never deadlocks while groups change roles and the provider is edited", async () => {
    const { orgId } = instance.root;
    const mapped = (role: string) => ({
      groupAttribute: "groups",
      autoProvisionOrgId: orgId,
      groupMappings: [{ groupName: "eng", orgId, role }],
    });
    await update(mapped("member"));
    for (let round = 0; round < 20; round++) {
      const attributes = { email: `mover${round % 4}@example.com`, groups: ["eng"] };
      const who = person(`mover${round % 4}`, { attributes });
      if (round < 4) await signIn(who);
      const [edited, ...answers] = await Promise.all([
        instance.root.api("PATCH", `${PATH}/${providerId}`, mapped(round % 2 ? "admin" : "viewer")),
        ...[1, 2, 3].map(() => signIn(who)),
      ]);
      expect(edited.status, edited.text).toBe(200);
      expect(answers.map(({ error }) => error)).toEqual([null, null, null]);
    }
  });
});
