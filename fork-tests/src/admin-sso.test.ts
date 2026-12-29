/**
 * Single sign-on to the dashboard, which has a hostname of its own: the provider returns the browser
 * to the cloud's, and no cookie may cross from one to the other.
 */
// oxlint-disable effecttsgo/node-builtin-import -- plays the browser outside the server.
import * as NodeCrypto from "node:crypto";

import { startOidcProvider } from "@cabricode/cloud/testkit/oidcProvider";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { done, type Instance, PASSWORD, startInstance } from "./instance.ts";

const CLOUD = "http://cloud.test";
const ADMIN = "http://admin.test";
const PROVIDER = "acme";

let instance: Instance;
let idp: Awaited<ReturnType<typeof startOidcProvider>>;
beforeAll(async () => {
  [instance, idp] = await Promise.all([
    startInstance({ allowPublicSignup: false, webOrigins: ["http://app.test", CLOUD, ADMIN] }),
    startOidcProvider(),
  ]);
  await done(
    instance.root.api("POST", "/v1/admin/sso-providers", {
      providerId: PROVIDER,
      issuer: idp.issuer,
      clientId: "cabricode",
      clientSecret: "the-client-secret",
      displayName: "Acme SSO",
      domains: ["example.com"],
      enabled: true,
      enforceSso: true,
    }),
  );
});
afterAll(() => Promise.all([instance.cloud.stop(), idp.stop()]));

let people = 0;
/** Someone in the root's org, and in no other. */
const newMember = async (role: string) => {
  const email = `person-${++people}@example.com`;
  const { json } = await done(
    instance.root.api("POST", "/v1/admin/users", {
      email,
      name: "Person",
      password: PASSWORD,
      orgId: instance.root.orgId,
      role,
      createPersonalOrg: false,
    }),
  );
  return { id: json.id as string, email };
};
type Person = Awaited<ReturnType<typeof newMember>>;

const newPkce = () => {
  const codeVerifier = NodeCrypto.randomBytes(32).toString("base64url");
  const codeChallenge = NodeCrypto.createHash("sha256").update(codeVerifier).digest("base64url");
  return { codeVerifier, codeChallenge };
};

/** Keeps each hostname's cookies to that hostname. The proxy sends both of them to the cloud. */
const newBrowser = (dashboard = ADMIN) => {
  const client = instance.cloud.client();
  const jars = new Map<string, Map<string, string>>();
  const request = async (method: string, url: string, body?: object, headers: object = {}) => {
    const { host, origin, pathname, search } = new URL(url);
    if (origin !== CLOUD && origin !== ADMIN) throw new Error(`Left for ${url}`);
    const jar = jars.get(host) ?? new Map<string, string>();
    jars.set(host, jar);
    const reply = await client(method, pathname + search, body, {
      host,
      headers: {
        cookie: [...jar].map((pair) => pair.join("=")).join("; "),
        ...(method === "POST" && { origin }),
        ...headers,
      },
    });
    for (const cookie of reply.headers["set-cookie"] ?? []) {
      expect(cookie).not.toMatch(/domain=/iu);
      const [name, value] = cookie.split(";")[0]!.split(/=(.*)/su) as [string, string];
      jar.set(name, value);
    }
    return reply;
  };
  const start = (codeChallenge: string, override: Record<string, string> = {}) =>
    request(
      "GET",
      `${CLOUD}/api/auth/admin-sso/start?${new URLSearchParams({
        providerId: PROVIDER,
        returnOrigin: dashboard,
        codeChallenge,
        ...override,
      })}`,
    );
  /** What the provider answers with goes to its one redirect address, on the cloud's hostname. */
  const callBack = async (query: Record<string, string>) => {
    const reply = await request(
      "GET",
      `${CLOUD}/api/auth/callback/${PROVIDER}?${new URLSearchParams(query)}`,
    );
    expect(reply.status, reply.text).toBe(302);
    return new URL(reply.headers.location!);
  };
  const authorize = async (who: Person, codeChallenge: string) => {
    const started = await start(codeChallenge);
    expect(started.status, started.text).toBe(302);
    const location = started.headers.location!;
    expect(new URL(location).searchParams.get("redirect_uri")).toBe(
      `${CLOUD}/api/auth/callback/${PROVIDER}`,
    );
    const claims = { sub: who.id, email: who.email, email_verified: true };
    return callBack(idp.authorize(location, claims));
  };
  const exchange = (code: string, codeVerifier: string, headers?: object) =>
    request("POST", `${dashboard}/api/auth/admin-sso/exchange`, { code, codeVerifier }, headers);
  /** Up to the code that the dashboard gets. */
  const codeFor = async (who: Person) => {
    const { codeVerifier, codeChallenge } = newPkce();
    const landed = await authorize(who, codeChallenge);
    expect(landed.origin + landed.pathname, landed.href).toBe(`${dashboard}/`);
    expect([...landed.searchParams.keys()]).toEqual(["sso_code"]);
    return { code: landed.searchParams.get("sso_code")!, codeVerifier };
  };
  const userAt = async (origin: string) =>
    (await request("GET", `${origin}/api/auth/get-session`)).json?.user.id as string | undefined;
  /** As the dashboard asks for it, with the session cookie of its own hostname. */
  const overview = async () => {
    const { token } = (await done(request("GET", `${dashboard}/api/auth/token`))).json;
    return instance.cloud.client({ authorization: `Bearer ${token}` })("GET", "/v1/admin/overview");
  };
  return { request, start, callBack, codeFor, exchange, userAt, overview };
};
type Browser = ReturnType<typeof newBrowser>;

const refuses = async (reply: ReturnType<Browser["exchange"]>, status = 401) => {
  const { headers, ...refused } = await reply;
  expect(refused.status, refused.text).toBe(status);
  expect(headers["set-cookie"]).toBeUndefined();
  expect(headers["set-auth-token"]).toBeUndefined();
};

describe("the dashboard lets in through a provider", () => {
  it.each(["owner", "admin"])("an org's %s whose password is refused", async (role) => {
    const who = await newMember(role);
    const byPassword = await instance.trySignIn(who.email);
    expect([byPassword.status, byPassword.json.code]).toEqual([403, "SSO_REQUIRED"]);

    const browser = newBrowser();
    const { code, codeVerifier } = await browser.codeFor(who);
    // The cloud's own hostname has a session by now, and the dashboard's has none.
    expect([await browser.userAt(CLOUD), await browser.userAt(ADMIN)]).toEqual([who.id, undefined]);
    const { text } = await done(browser.exchange(code, codeVerifier));
    expect(text).toBe('{"success":true}');
    expect(await browser.userAt(ADMIN)).toBe(who.id);
    const { status, json } = await browser.overview();
    expect([status, json.scope]).toEqual([200, "org"]);
    expect(await instance.audit("session.created")).toContainEqual(
      expect.objectContaining({
        actorUserId: who.id,
        metadata: { path: "/api/auth/admin-sso/exchange" },
      }),
    );
  });

  it("the same way when it shares the cloud's origin", async () => {
    const browser = newBrowser(CLOUD);
    const { code, codeVerifier } = await browser.codeFor(await newMember("owner"));
    await done(browser.exchange(code, codeVerifier));
    expect((await browser.overview()).json.scope).toBe("org");
  });

  it("nobody who administers nothing", async () => {
    const browser = newBrowser();
    const { code, codeVerifier } = await browser.codeFor(await newMember("member"));
    await done(browser.exchange(code, codeVerifier));
    expect((await browser.overview()).status).toBe(403);
  });

  it("and a superadmin still with a password", async () => {
    const browser = newBrowser();
    const { email } = instance.root;
    await done(
      browser.request("POST", `${ADMIN}/api/auth/sign-in/email`, { email, password: PASSWORD }),
    );
    expect((await browser.overview()).json.scope).toBe("instance");
  });
});

describe("a sign-in to the dashboard", () => {
  it("returns to no address but the configured ones", async () => {
    const { codeChallenge } = newPkce();
    for (const returnOrigin of [
      "http://evil.test",
      "http://admin.test.evil.test",
      "http://machine.tunnels.test",
      "http://admin.test@evil.test",
      "http://admin.test:81",
      "https://admin.test",
      "http://admin.test/",
      "//admin.test",
      "cabricode://",
      "null",
    ]) {
      const refused = await newBrowser().start(codeChallenge, { returnOrigin });
      expect(refused.status, returnOrigin).toBe(403);
      expect(refused.headers.location).toBeUndefined();
      expect(refused.headers["set-cookie"]).toBeUndefined();
    }
  });

  it("needs a S256 challenge", async () => {
    for (const codeChallenge of ["", "short", "+".repeat(43)]) {
      expect((await newBrowser().start(codeChallenge)).status).toBe(400);
    }
  });

  it("cannot be asked for through Better Auth's own endpoint", async () => {
    const { codeChallenge } = newPkce();
    const adminSso = { returnOrigin: ADMIN, codeChallenge };
    const who = await newMember("owner");
    const browser = newBrowser();
    const { json } = await done(
      browser.request(
        "POST",
        `${CLOUD}/api/auth/sign-in/social`,
        {
          provider: PROVIDER,
          callbackURL: "http://app.test/",
          additionalData: { adminSso, serverContext: { adminSso } },
        },
        { origin: "http://app.test" },
      ),
    );
    const claims = { sub: who.id, email: who.email, email_verified: true };
    const landed = await browser.callBack(idp.authorize(json.url, claims));
    expect(landed.href).toBe("http://app.test/");
  });

  it("comes back with the reason when it is refused", async () => {
    const browser = newBrowser();
    const { codeChallenge } = newPkce();
    const state = async () =>
      new URL((await browser.start(codeChallenge)).headers.location!).searchParams.get("state")!;
    const reasonIn = ({ origin, searchParams }: URL) => [
      origin,
      searchParams.get("sso_error"),
      searchParams.get("error"),
      searchParams.get("sso_code"),
    ];
    const canceled = await browser.callBack({ state: await state(), error: "access_denied" });
    expect(reasonIn(canceled)).toEqual([ADMIN, "sign_in_failed", "access_denied", null]);
    // Another browser than the one that started it.
    const stolen = await newBrowser().callBack({ state: await state(), code: "any" });
    expect(reasonIn(stolen)).toEqual([ADMIN, "sign_in_failed", "state_mismatch", null]);

    const unknown = await browser.start(codeChallenge, { providerId: "nope" });
    expect(reasonIn(new URL(unknown.headers.location!))).toEqual([
      ADMIN,
      "sign_in_failed",
      "oauth_provider_not_found",
      null,
    ]);
  });
});

describe("the code the dashboard gets", () => {
  let who: Person;
  let browser: Browser;
  let grant: Awaited<ReturnType<Browser["codeFor"]>>;
  beforeEach(async () => {
    who = await newMember("owner");
    browser = newBrowser();
    grant = await browser.codeFor(who);
  });

  it("works once", async () => {
    await done(browser.exchange(grant.code, grant.codeVerifier));
    await refuses(newBrowser().exchange(grant.code, grant.codeVerifier));
  });

  it("is worthless without the verifier, and spent by a wrong guess", async () => {
    await refuses(newBrowser().exchange(grant.code, newPkce().codeVerifier));
    await refuses(browser.exchange(grant.code, grant.codeVerifier));
  });

  it("is for the dashboard's own origin", async () => {
    await refuses(
      newBrowser().exchange(grant.code, grant.codeVerifier, { origin: "http://app.test" }),
    );
  });

  it("expires after a minute", async () => {
    const match = `identifier = 'admin-sso:${grant.code}'`;
    const [stored] = await instance.rows(
      `select extract(epoch from expires_at - created_at)::int as seconds from verification where ${match}`,
    );
    expect(stored!.seconds).toBeGreaterThan(55);
    expect(stored!.seconds).toBeLessThanOrEqual(60);
    await instance.cloud.db.execute(
      `update verification set expires_at = now() - interval '1 second' where ${match}`,
    );
    await refuses(browser.exchange(grant.code, grant.codeVerifier));
  });

  it("ends with the session behind it, and with a ban", async () => {
    await done(browser.request("POST", `${CLOUD}/api/auth/sign-out`, {}));
    await refuses(browser.exchange(grant.code, grant.codeVerifier));

    const banned = await browser.codeFor(who);
    await done(instance.root.api("POST", `/v1/admin/users/${who.id}/ban`, {}));
    await refuses(browser.exchange(banned.code, banned.codeVerifier));
    // Even if the ban had left the session open.
    await instance.cloud.db.execute(`update "user" set banned = false where id = '${who.id}'`);
    const open = await browser.codeFor(who);
    await instance.cloud.db.execute(`update "user" set banned = true where id = '${who.id}'`);
    await refuses(browser.exchange(open.code, open.codeVerifier), 403);
  });

  it("opens nothing for someone whose org is suspended", async () => {
    const orgPath = `/v1/admin/orgs/${instance.root.orgId}`;
    await done(browser.exchange(grant.code, grant.codeVerifier));
    await done(instance.root.api("POST", `${orgPath}/suspend`, {}));
    try {
      expect((await browser.overview()).status).toBe(403);
    } finally {
      await done(instance.root.api("POST", `${orgPath}/unsuspend`));
    }
  });
});

it("limits how often one address may try", async () => {
  const browser = newBrowser();
  const { code, codeVerifier } = { code: "guess", codeVerifier: "guess" };
  for (let attempt = 0; attempt < 10; attempt += 1) {
    await refuses(browser.exchange(code, codeVerifier));
  }
  expect((await browser.exchange(code, codeVerifier)).status).toBe(429);
  const [counted] = await instance.rows(
    `select count(*)::int as rows from cabricode_rate_limits where count > 10`,
  );
  expect(counted!.rows).toBe(1);
});
