/**
 * Who may do what on the cloud: every boundary is proven from both sides, against the production
 * server on a migrated Postgres.
 */
// oxlint-disable effecttsgo/node-builtin-import -- forges tokens as an attacker outside the server would.
import * as NodeCrypto from "node:crypto";

import { CabriCodeCloudApi } from "@cabricode/cloud";
import {
  type Cloud,
  type CloudUser,
  makeDpopKey,
  makeMachine,
  startCloud,
} from "@cabricode/cloud/testkit/cloudServer";
import { CabriCodeCloudAuth } from "@t3tools/contracts/cabricodeCloud";
import { RELAY_HOST_REQUEST_TYP } from "@t3tools/shared/relayJwt";
import { hostKeyThumbprint } from "@t3tools/shared/hostRequest";
import * as HttpApi from "effect/http-api/HttpApi";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

const PASSWORD = "correct horse battery";
const APP_ORIGIN = { origin: "http://app.test" };
const setupInput = (email: string, secret = "bootstrap-secret-1") => ({
  secret,
  name: "Root",
  email,
  password: PASSWORD,
  organizationName: "Acme",
});

/** Rows of a query the test wrote itself. */
const rows = async (cloud: Cloud, query: string) =>
  ((await cloud.db.execute(query)) as { rows: Array<Record<string, any>> }).rows;

const signIn = async (cloud: Cloud, email: string) => {
  const reply = await cloud.client(APP_ORIGIN)("POST", "/api/auth/sign-in/email", {
    email,
    password: PASSWORD,
  });
  expect(reply.status, reply.text).toBe(200);
  return cloud.signedIn(reply.headers["set-auth-token"] as string, reply.json.user.id, email);
};

const bootstrap = async (cloud: Cloud) => {
  const reply = await cloud.client()("POST", "/v1/bootstrap/setup", setupInput("root@example.com"));
  expect(reply.status, reply.text).toBe(200);
  return signIn(cloud, "root@example.com");
};

describe("first-run setup", () => {
  let cloud: Cloud;
  beforeAll(async () => {
    cloud = await startCloud();
  });
  afterAll(() => cloud.stop());

  it("creates one superadmin for the holder of the secret, then closes for good", async () => {
    const setup = (email: string, secret?: string) =>
      cloud.client()("POST", "/v1/bootstrap/setup", setupInput(email, secret));
    expect((await setup("mallory@example.com", "a guess")).status).toBe(401);
    expect(await rows(cloud, `select id from "user"`)).toEqual([]);

    const race = await Promise.all(
      Array.from({ length: 8 }, (_, index) => setup(`root${index}@example.com`)),
    );
    expect(race.map(({ status }) => status).toSorted()).toEqual([200, ...Array(7).fill(409)]);
    const winner = race.findIndex(({ status }) => status === 200);
    const users = await rows(cloud, `select email, role from "user"`);
    expect(users).toEqual([{ email: `root${winner}@example.com`, role: "superadmin" }]);

    // The right secret no longer helps, and a wrong one is not told that.
    expect((await setup("late@example.com")).status).toBe(409);
    expect((await setup("late@example.com", "a guess")).status).toBe(401);
    expect((await cloud.client()("GET", "/v1/bootstrap/status")).json).toEqual({
      setupRequired: false,
    });
  });
});

describe("invite-only registration", () => {
  let cloud: Cloud;
  let root: CloudUser;
  beforeAll(async () => {
    cloud = await startCloud();
    root = await bootstrap(cloud);
  });
  afterAll(() => cloud.stop());

  const invite = async (email: string, by = root) => {
    const reply = await by.auth("POST", "/api/auth/organization/invite-member", {
      email,
      role: "member",
      organizationId: by.orgId,
    });
    expect(reply.status, reply.text).toBe(200);
    return reply.json.id as string;
  };
  const signUp = (email: string, invitation?: string) =>
    cloud.client({
      ...APP_ORIGIN,
      ...(invitation && { "x-cabricode-invitation-id": invitation }),
    })("POST", "/api/auth/sign-up/email", { name: "Someone", email, password: PASSWORD });
  const expectDenied = async (email: string, invitation?: string) => {
    const reply = await signUp(email, invitation);
    expect(reply).toMatchObject({ status: 403, json: { code: "INVITATION_REQUIRED" } });
    expect(await rows(cloud, `select id from "user" where email = '${email}'`)).toEqual([]);
  };

  it("lets in the invited address only", async () => {
    await expectDenied("eve@example.com");
    const invitation = await invite("ada@example.com");
    await expectDenied("eve@example.com", invitation);
    await expectDenied("ada@example.com", NodeCrypto.randomUUID());
    // Being invited is not enough: the sign-up must hold the invitation.
    await expectDenied("ada@example.com");
    expect((await signUp("Ada@Example.com", invitation)).status).toBe(200);
  });

  it("takes an instance admin's word only: everyone else owns an org to invite to as well", async () => {
    const invitation = await invite("hedy@example.com");
    const hedy = await cloud.signUp("Hedy", { "x-cabricode-invitation-id": invitation });
    await expectDenied("friend@example.com", await invite("friend@example.com", hedy));

    const promoted = await root.api("PATCH", `/v1/admin/users/${hedy.id}/role`, {
      role: "superadmin",
    });
    expect(promoted.status, promoted.text).toBe(204);
    const asAdmin = await invite("colleague@example.com", hedy);
    expect((await signUp("colleague@example.com", asAdmin)).status).toBe(200);
  });

  it("refuses an invitation once its inviter could not send it anymore", async () => {
    const hired = await invite("ivy@example.com");
    const ivy = await cloud.signUp("Ivy", { "x-cabricode-invitation-id": hired });
    const set = (change: string) =>
      cloud.db.execute(`update "user" set ${change} where id = '${ivy.id}'`);
    await set("role = 'superadmin'");
    const invitation = await invite("jack@example.com", ivy);
    // Straight in the database, so nothing has canceled the invitation.
    for (const [change, undo] of [
      ["banned = true", "banned = false"],
      ["role = 'user'", "role = 'superadmin'"],
    ] as const) {
      await set(change);
      await expectDenied("jack@example.com", invitation);
      await set(undo);
    }
    expect((await signUp("jack@example.com", invitation)).status).toBe(200);
  });

  it("refuses an invitation that was used, canceled or has expired", async () => {
    const used = await invite("grace@example.com");
    const grace = await cloud.signUp("Grace", { "x-cabricode-invitation-id": used });
    const accept = () =>
      grace.auth("POST", "/api/auth/organization/accept-invitation", { invitationId: used });
    expect((await accept()).status).toBe(200);
    expect((await accept()).status).toBe(400);
    await expectDenied("eve@example.com", used);
    // Not even for the same address, once its account is gone.
    await cloud.db.execute(`delete from "user" where id = '${grace.id}'`);
    await expectDenied("grace@example.com", used);

    const canceled = await invite("linus@example.com");
    const cancel = { invitationId: canceled };
    expect(
      (await root.auth("POST", "/api/auth/organization/cancel-invitation", cancel)).status,
    ).toBe(200);
    await expectDenied("linus@example.com", canceled);

    const expired = await invite("ken@example.com");
    await cloud.db.execute(
      `update invitation set expires_at = now() - interval '1 second' where id = '${expired}'`,
    );
    await expectDenied("ken@example.com", expired);
  });
});

describe("session cookies", () => {
  const cookiesAt = async (publicOrigin: string) => {
    const cloud = await startCloud({ allowPublicSignup: true, publicOrigin });
    try {
      const anonymous = cloud.client(APP_ORIGIN);
      const account = { name: "Cookie", email: "cookie@example.com", password: PASSWORD };
      const signedUp = await anonymous("POST", "/api/auth/sign-up/email", account);
      const signedIn = await anonymous("POST", "/api/auth/sign-in/email", account);
      const cookies = [signedUp, signedIn].flatMap(({ headers }) => headers["set-cookie"] ?? []);
      const session = cookies.findLast((cookie) => cookie.includes("cabricode.session_token="))!;
      const cookie = session.split(";")[0]!;
      const current = await cloud.client({ cookie })("GET", "/api/auth/get-session");
      expect(current.json.user.email).toBe(account.email);
      return cookies;
    } finally {
      await cloud.stop();
    }
  };

  it("belong to the cloud's own host on https, so no tunnel page can plant one", async () => {
    const cookies = await cookiesAt("https://cloud.test");
    for (const cookie of cookies) {
      expect(cookie).toMatch(/^__Host-cabricode\./);
      const attributes = cookie.toLowerCase().split("; ").slice(1);
      expect(attributes).toEqual(expect.arrayContaining(["secure", "httponly", "path=/"]));
      expect(cookie).not.toMatch(/;\s*domain=/i);
    }
  });

  it("work without https for local development", async () => {
    for (const cookie of await cookiesAt("http://cloud.test")) {
      expect(cookie).toMatch(/^cabricode\./);
      expect(cookie).not.toMatch(/;\s*(domain=|secure)/i);
    }
  });
});

describe("an open instance", () => {
  let cloud: Cloud;
  let root: CloudUser;
  beforeAll(async () => {
    cloud = await startCloud({ allowPublicSignup: true });
    root = await bootstrap(cloud);
  });
  afterAll(() => cloud.stop());

  describe("the DPoP token exchange", () => {
    it("takes a session JWT, and nothing else this instance or an attacker signed", async () => {
      const user = await cloud.signUp("Trudy");
      const allowed = await cloud.exchange(user.jwt, makeDpopKey());
      expect(allowed).toMatchObject({ status: 200, json: { token_type: "DPoP" } });

      // The OAuth provider signs ID tokens with the very keys that sign session JWTs.
      const cli = cloud.client({ "content-type": "application/x-www-form-urlencoded" });
      const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();
      const client_id = "cabricode-cli";
      const { device_code, user_code: userCode } = (
        await cli("POST", "/api/auth/device/code", form({ client_id, scope: "openid" }))
      ).json;
      await user.auth("GET", `/api/auth/device?user_code=${userCode}`);
      await user.auth("POST", "/api/auth/device/approve", { userCode });
      const grant_type = "urn:ietf:params:oauth:grant-type:device_code";
      const { id_token: idToken } = (
        await cli("POST", "/api/auth/oauth2/token", form({ grant_type, device_code, client_id }))
      ).json;
      const decode = (part: string | undefined) =>
        JSON.parse(Buffer.from(part!, "base64url").toString());
      const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
      const [header, payload, signature] = user.jwt.split(".") as [string, string, string];
      expect(decode(payload).aud).toBe("cabricode:relay-session");
      expect(decode(idToken.split(".")[0]).kid).toBe(decode(header).kid);
      expect(decode(idToken.split(".")[1])).toMatchObject({ aud: client_id, sub: user.id });

      const attacker = NodeCrypto.generateKeyPairSync("ed25519").privateKey;
      const resigned = NodeCrypto.sign(null, Buffer.from(`${header}.${payload}`), attacker);
      const victim = encode({ ...decode(payload), sub: root.id });
      const denied = {
        "another audience": idToken,
        "a swapped subject": `${header}.${victim}.${signature}`,
        "another signing key": `${header}.${payload}.${resigned.toString("base64url")}`,
        "no signature": `${encode({ ...decode(header), alg: "none" })}.${payload}.`,
        "a session token": user.sessionToken,
        nonsense: "nonsense",
      };
      const replies = await Promise.all(
        Object.entries(denied).map(async ([name, token]) => [
          name,
          (await cloud.exchange(token, makeDpopKey())).status,
        ]),
      );
      expect(Object.fromEntries(replies)).toEqual(
        Object.fromEntries(Object.keys(denied).map((name) => [name, 401])),
      );

      // Signing out ends the JWT at once, though it has not expired.
      expect((await user.auth("POST", "/api/auth/sign-out", {})).status).toBe(200);
      expect((await cloud.exchange(user.jwt, makeDpopKey())).status).toBe(401);
    });
  });

  describe("a DPoP token", () => {
    const REVOCATIONS: Array<{ how: string; revoke: (user: CloudUser) => Promise<unknown> }> = [
      {
        how: "signs out",
        revoke: async (user) =>
          expect((await user.auth("POST", "/api/auth/sign-out", {})).status).toBe(200),
      },
      {
        how: "revokes that session from another device",
        revoke: async (user) => {
          const other = await signIn(cloud, user.email);
          const path = "/v1/account/sessions";
          const { sessions } = (await user.api("GET", path)).json as {
            sessions: Array<{ id: string; current: boolean }>;
          };
          const { id } = sessions.find(({ current }) => current)!;
          const reply = await other.api("DELETE", `${path}/${id}`);
          expect(reply.status, reply.text).toBe(200);
        },
      },
    ];

    it.each(REVOCATIONS)("ends at once when its user $how", async (row) => {
      const user = await cloud.signUp(`Leaver${REVOCATIONS.indexOf(row)}`);
      const elsewhere = await signIn(cloud, user.email);
      const [call, callElsewhere] = [
        await cloud.dpopClient(user),
        await cloud.dpopClient(elsewhere),
      ];
      const path = `/v1/environments/${makeMachine().environmentId}/status`;
      // Accepted, though nothing is linked under this id.
      expect((await call(path)).status).toBe(403);
      await row.revoke(user);
      expect((await call(path)).status).toBe(401);
      expect((await callElsewhere(path)).status).toBe(403);
    });
  });

  it("has replaced Better Auth's own endpoints for passwords and sessions", async () => {
    const user = await cloud.signUp("Raw");
    const other = await signIn(cloud, user.email);
    const token = other.sessionToken.split(".")[0]!;
    const calls: ReadonlyArray<readonly [string, string, object?]> = [
      ["POST", "change-password", { currentPassword: PASSWORD, newPassword: "another password" }],
      ["POST", "verify-password", { password: PASSWORD }],
      ["GET", "list-sessions"],
      ["POST", "revoke-session", { token }],
      ["POST", "revoke-sessions", {}],
      ["POST", "revoke-other-sessions", {}],
    ];
    for (const [method, path, body] of calls) {
      for (const by of [user.auth, cloud.client(APP_ORIGIN)]) {
        for (const spelled of [path, `${path}/`, `/${path}`]) {
          const reply = await by(method, `/api/auth/${spelled}`, body);
          expect(reply.status, spelled).toBe(404);
        }
      }
    }
    // Nothing happened, and what replaces them answers.
    expect((await other.api("GET", "/v1/account/sessions")).json.sessions).toHaveLength(2);
    await signIn(cloud, user.email);
  });

  it("refuses a forged page cursor as a bad request, not a failure of its own", async () => {
    const user = await cloud.signUp("Curt");
    const scope = "/v1/issue-scopes/CURSOR";
    await user.api("POST", `/v1/orgs/${user.orgId}/issue-scopes`, { key: "CURSOR", name: "C" });
    const issue = { title: "One", body: "", labels: [], assignees: [] };
    const { key } = (await user.api("POST", `${scope}/issues`, issue)).json;
    await user.api("POST", `${scope}/issues`, issue);
    await Promise.all(
      Array.from({ length: 51 }, () =>
        user.api("POST", `${scope}/issues/${key}/comments`, { body: "Hi" }),
      ),
    );
    const issues = `${scope}/issues?state=all&involvement=all&sort=created&limit=1`;
    const comments = `${scope}/issues/${key}/comments?`;
    const { nextCursor } = (await user.api("GET", issues)).json;
    const { commentsCursor } = (await user.api("GET", `${scope}/issues/${key}`)).json;
    const at = "2026-99-99T99:99:99.999Z";
    const pages = [
      [issues, nextCursor, [{ at }, { number: 2 ** 31 }, { number: -(2 ** 31) - 1 }]],
      [comments, commentsCursor, [{ at }]],
    ] as const;
    for (const [path, cursor, forgeries] of pages) {
      const page = async (text: string) =>
        (await user.api("GET", `${path}&cursor=${encodeURIComponent(text)}`)).status;
      expect(await page(cursor)).toBe(200);
      const valid = JSON.parse(Buffer.from(cursor, "base64url").toString());
      for (const change of forgeries) {
        const forged = Buffer.from(JSON.stringify({ ...valid, ...change })).toString("base64url");
        expect(await page(forged), JSON.stringify(change)).toBe(400);
      }
    }
  });

  describe("roles", () => {
    type Api = CloudUser["api"];
    interface Target {
      readonly orgId: string;
      readonly environmentId: string;
      readonly scope: string;
      readonly issue: string;
      /** The second page of an issue's comments, which only a cursor names. */
      readonly olderComments: string;
      /** Unique per caller, for what it creates. */
      readonly tag: string;
    }
    type Level = "read" | "write" | "manage" | "machine";
    const newIssue = { title: "New", body: "", labels: [], assignees: [] };
    const threadLink = { threadId: "thread-1", canonicalRepoKey: null, source: "manual" };
    const status = async (reply: ReturnType<Api>) => (await reply).status;

    /** Every org-owned endpoint, and the least a caller needs for it. */
    const OPERATIONS: Record<string, readonly [Level, (by: Api, on: Target) => Promise<number>]> = {
      "GET /v1/orgs/:orgId/repo-bindings": [
        "read",
        (by, { orgId }) => status(by("GET", `/v1/orgs/${orgId}/repo-bindings`)),
      ],
      "GET /v1/orgs/:orgId/workspace-defaults": [
        "read",
        (by, { orgId }) => status(by("GET", `/v1/orgs/${orgId}/workspace-defaults`)),
      ],
      "GET /v1/orgs/:orgId/guest-policy": [
        "read",
        (by, { orgId }) => status(by("GET", `/v1/orgs/${orgId}/guest-policy`)),
      ],
      "GET /v1/issue-scopes/:scopeKey/issues": [
        "read",
        (by, { scope }) =>
          status(by("GET", `${scope}/issues?state=all&involvement=all&sort=created&limit=5`)),
      ],
      "GET /v1/issue-scopes/:scopeKey/candidates": [
        "read",
        (by, { scope }) => status(by("GET", `${scope}/candidates`)),
      ],
      "GET /v1/issue-scopes/:scopeKey/templates": [
        "read",
        (by, { scope }) => status(by("GET", `${scope}/templates`)),
      ],
      "GET /v1/issue-scopes/:scopeKey/issues/:issueKey": [
        "read",
        (by, { issue }) => status(by("GET", issue)),
      ],
      "GET /v1/issue-scopes/:scopeKey/issues/:issueKey/comments": [
        "read",
        (by, { olderComments }) => status(by("GET", olderComments)),
      ],
      "GET /v1/issue-scopes/:scopeKey/issues/:issueKey/thread-links": [
        "read",
        (by, { issue }) => status(by("GET", `${issue}/thread-links`)),
      ],
      "GET /v1/orgs/:orgId/issues/stream": [
        "read",
        (by, { orgId }) => status(by("GET", `/v1/orgs/${orgId}/issues/stream`)),
      ],
      "GET /v1/orgs/:orgId/skills": [
        "read",
        (by, { orgId }) => status(by("GET", `/v1/orgs/${orgId}/skills`)),
      ],
      "POST /v1/issue-scopes/:scopeKey/issues": [
        "write",
        (by, { scope }) => status(by("POST", `${scope}/issues`, newIssue)),
      ],
      "PATCH /v1/issue-scopes/:scopeKey/issues/:issueKey": [
        "write",
        (by, { issue }) => status(by("PATCH", issue, { title: "Changed" })),
      ],
      "POST /v1/issue-scopes/:scopeKey/issues/:issueKey/state": [
        "write",
        (by, { issue }) => status(by("POST", `${issue}/state`, { state: "Done" })),
      ],
      "POST /v1/issue-scopes/:scopeKey/issues/:issueKey/comments": [
        "write",
        (by, { issue }) => status(by("POST", `${issue}/comments`, { body: "Hi" })),
      ],
      "POST /v1/issue-scopes/:scopeKey/issues/:issueKey/reactions": [
        "write",
        (by, { issue }) =>
          status(by("POST", `${issue}/reactions`, { content: "heart", reacted: true })),
      ],
      "POST /v1/orgs/:orgId/issue-scopes": [
        "manage",
        (by, { orgId, tag }) =>
          status(by("POST", `/v1/orgs/${orgId}/issue-scopes`, { key: `NEW${tag}`, name: "New" })),
      ],
      "PUT /v1/orgs/:orgId/repo-bindings": [
        "manage",
        (by, { orgId, tag }) =>
          status(
            by("PUT", `/v1/orgs/${orgId}/repo-bindings`, {
              canonicalRepoKey: `github.com/acme/${tag}`,
              scopeKey: "RBAC",
            }),
          ),
      ],
      "DELETE /v1/orgs/:orgId/repo-bindings": [
        "manage",
        (by, { orgId }) =>
          status(
            by("DELETE", `/v1/orgs/${orgId}/repo-bindings?canonicalRepoKey=github.com/acme/kept`),
          ),
      ],
      "POST /v1/issue-scopes/:scopeKey/issues/:issueKey/thread-links": [
        "machine",
        (by, { issue, environmentId }) =>
          status(by("POST", `${issue}/thread-links`, { ...threadLink, environmentId })),
      ],
      "DELETE /v1/issue-scopes/:scopeKey/issues/:issueKey/thread-links": [
        "machine",
        (by, { issue, environmentId }) =>
          status(
            by("DELETE", `${issue}/thread-links?environmentId=${environmentId}&threadId=thread-1`),
          ),
      ],
      "PUT /v1/orgs/:orgId/environments/:environmentId/thread-links": [
        "machine",
        (by, { orgId, environmentId }) =>
          status(
            by("PUT", `/v1/orgs/${orgId}/environments/${environmentId}/thread-links`, {
              links: [],
            }),
          ),
      ],
    };

    const READ = ["read"] as const;
    const WRITE = [...READ, "write"] as const;
    const MANAGE = [...WRITE, "manage"] as const;
    const ALL = [...MANAGE, "machine"] as const;
    const CALLERS: Array<{ caller: string; allowed: ReadonlyArray<Level>; refusal: number }> = [
      { caller: "nobody", allowed: [], refusal: 401 },
      // Another org's existence is not confirmed, not even to the instance's superadmin.
      { caller: "outsider", allowed: [], refusal: 404 },
      { caller: "outsider's machine", allowed: [], refusal: 404 },
      { caller: "superadmin", allowed: [], refusal: 404 },
      { caller: "viewer", allowed: READ, refusal: 403 },
      { caller: "member", allowed: WRITE, refusal: 403 },
      { caller: "admin", allowed: MANAGE, refusal: 403 },
      { caller: "owner", allowed: ALL, refusal: 403 },
      { caller: "owner's machine", allowed: ALL, refusal: 403 },
    ];

    let owner: CloudUser;
    let environmentId: string;
    let olderComments: string;
    const apis = new Map<string, Api>();
    beforeAll(async () => {
      owner = await cloud.signUp("Olga");
      const outsider = await cloud.signUp("Oscar");
      apis.set("nobody", cloud.client());
      apis.set("superadmin", root.api);
      apis.set("owner", owner.api);
      apis.set("outsider", outsider.api);
      for (const role of ["viewer", "member", "admin"]) {
        const user = await cloud.signUp(`Role-${role}`);
        await cloud.join(owner, user, role);
        apis.set(role, user.api);
      }
      const machineOf = async (user: CloudUser) => {
        const machine = makeMachine();
        const { environmentCredential } = await cloud.link(user, machine);
        apis.set(
          user === owner ? "owner's machine" : "outsider's machine",
          cloud.client({ authorization: `Bearer ${environmentCredential}` }),
        );
        return machine.environmentId;
      };
      environmentId = await machineOf(owner);
      await machineOf(outsider);
      const scope = { key: "RBAC", name: "Rbac" };
      expect((await owner.api("POST", `/v1/orgs/${owner.orgId}/issue-scopes`, scope)).status).toBe(
        200,
      );
      const { key } = (await owner.api("POST", "/v1/issue-scopes/RBAC/issues", newIssue)).json;
      const long = `/v1/issue-scopes/RBAC/issues/${key}`;
      await Promise.all(
        Array.from({ length: 51 }, () => owner.api("POST", `${long}/comments`, { body: "Hi" })),
      );
      const { commentsCursor } = (await owner.api("GET", long)).json;
      olderComments = `${long}/comments?cursor=${encodeURIComponent(commentsCursor)}`;
    });

    it("leave no guarded endpoint out of the table below", () => {
      const guarded: Array<string> = [];
      HttpApi.reflect(CabriCodeCloudApi, {
        onGroup: () => undefined,
        onEndpoint: ({ endpoint, middleware }) => {
          if ([...middleware].some(({ key }) => key === CabriCodeCloudAuth.key)) {
            guarded.push(`${endpoint.method} ${endpoint.path}`);
          }
        },
      });
      // These two answer everyone signed in, with what is theirs.
      const listings = ["GET /v1/orgs", "GET /v1/issue-scopes"];
      // No org role counts for these: fleet-ownership.test.ts, issue-dispatch.test.ts and
      // usage-analytics.test.ts have their callers.
      const reports = [
        "POST /v1/environments/:environmentId/posture",
        "GET /v1/environments/:environmentId/dispatches",
        "POST /v1/environments/:environmentId/dispatches/:dispatchId/claim",
        "POST /v1/environments/:environmentId/dispatches/:dispatchId/complete",
        "POST /v1/usage/report",
      ];
      expect(guarded.toSorted()).toEqual(
        [...Object.keys(OPERATIONS), ...listings, ...reports].toSorted(),
      );
    });

    it.each(CALLERS)("$caller: allowed $allowed, else $refusal", async (row) => {
      const { caller, allowed, refusal } = row;
      const by = apis.get(caller)!;
      const scope = "/v1/issue-scopes/RBAC";
      const { key } = (await owner.api("POST", `${scope}/issues`, newIssue)).json;
      const bindings = `/v1/orgs/${owner.orgId}/repo-bindings`;
      const kept = { canonicalRepoKey: "github.com/acme/kept", scopeKey: "RBAC" };
      await owner.api("PUT", bindings, kept);
      const issue = `${scope}/issues/${key}`;
      const state = async () => {
        const { updatedAt: _updatedAt, ...detail } = (await owner.api("GET", issue)).json;
        return {
          detail,
          bindings: (await owner.api("GET", bindings)).json,
          scopes: (await owner.api("GET", "/v1/issue-scopes")).json,
        };
      };
      const before = await state();
      const target: Target = {
        orgId: owner.orgId,
        environmentId,
        scope,
        issue,
        olderComments,
        tag: String(CALLERS.indexOf(row)),
      };

      const outcomes: Record<string, "allowed" | number> = {};
      for (const [endpoint, [, run]] of Object.entries(OPERATIONS)) {
        const answered = await run(by, target);
        outcomes[endpoint] = answered < 300 ? "allowed" : answered;
      }
      expect(outcomes).toEqual(
        Object.fromEntries(
          Object.entries(OPERATIONS).map(([endpoint, [level]]) => [
            endpoint,
            allowed.includes(level) ? "allowed" : refusal,
          ]),
        ),
      );
      // A refusal must also have changed nothing.
      if (!allowed.includes("write")) expect(await state()).toEqual(before);
      else expect(await state()).not.toEqual(before);
    });

    it("show each caller only its own orgs and scopes", async () => {
      const orgIds = async (caller: string) =>
        (await apis.get(caller)!("GET", "/v1/orgs")).json.orgs.map(({ id }: { id: string }) => id);
      const scopeKeys = async (caller: string) =>
        (await apis.get(caller)!("GET", "/v1/issue-scopes")).json.scopes.map(
          (scope: { key: string }) => scope.key,
        );
      expect(await orgIds("viewer")).toContain(owner.orgId);
      expect(await scopeKeys("viewer")).toContain("RBAC");
      expect(await orgIds("owner's machine")).toEqual([owner.orgId]);
      for (const caller of ["outsider", "outsider's machine", "superadmin"]) {
        expect(await orgIds(caller)).not.toContain(owner.orgId);
        expect(await scopeKeys(caller)).not.toContain("RBAC");
      }
      for (const path of ["/v1/orgs", "/v1/issue-scopes"]) {
        expect((await cloud.client()("GET", path)).status).toBe(401);
      }
    });
  });

  describe("a linked machine", () => {
    const statusOf = (environmentId: string) => `/v1/environments/${environmentId}/status`;
    const connectTo = (environmentId: string) => `/v1/environments/${environmentId}/connect`;

    it("is reached by its owner, and by no one else, whatever they share", async () => {
      const owner = await cloud.signUp("Uma");
      const colleague = await cloud.signUp("Colin");
      await cloud.join(owner, colleague, "admin");
      const { machine, host } = await cloud.onlineMachine(owner);
      const { environmentId } = machine;
      const call = await cloud.dpopClient(owner);
      const [status] = await Promise.all([
        call(statusOf(environmentId)),
        host.answerCloud(machine),
      ]);
      expect(status).toMatchObject({ status: 200, json: { status: "online" } });
      const [connected] = await Promise.all([
        call(connectTo(environmentId)),
        host.answerCloud(machine),
      ]);
      expect(connected).toMatchObject({ status: 200, json: { credential: expect.any(String) } });

      for (const other of [colleague, await cloud.signUp("Stranger")]) {
        const refused = await cloud.dpopClient(other);
        expect((await refused(statusOf(environmentId))).status).toBe(403);
        expect((await refused(connectTo(environmentId))).status).toBe(403);
        const link = `/v1/client/environment-links/${environmentId}`;
        for (const path of [link, `${link}/tunnel`]) {
          expect((await other.api("DELETE", path)).json).toEqual({ ok: false });
        }
        expect((await other.api("GET", "/v1/environments")).json).toEqual({ environments: [] });
      }
      // The refused calls never reached the machine, whose tunnel is still up.
      expect(host.take("http.open")).toBeUndefined();
      const [again] = await Promise.all([call(statusOf(environmentId)), host.answerCloud(machine)]);
      expect(again.json).toMatchObject({ status: "online" });
      host.disconnect();
    });

    it("belongs to the org its user has active, and is listed there only", async () => {
      const boss = await cloud.signUp("Bonnie");
      const user = await cloud.signUp("Dana");
      await cloud.join(boss, user, "member");
      const activate = async (organizationId: string) => {
        const reply = await user.auth("POST", "/api/auth/organization/set-active", {
          organizationId,
        });
        return reply.status;
      };
      const listed = async () =>
        (await user.api("GET", "/v1/environments")).json.environments.map(
          (environment: { environmentId: string }) => environment.environmentId,
        );
      const [own, work] = [makeMachine(), makeMachine()];
      expect(await activate(user.orgId)).toBe(200);
      await cloud.link(user, own);
      expect(await activate(boss.orgId)).toBe(200);
      await cloud.link(user, work);
      expect(await listed()).toEqual([work.environmentId]);
      expect(await activate(user.orgId)).toBe(200);
      expect(await listed()).toEqual([own.environmentId]);
      // No one can activate an org they are not in, and a stored one stops counting once they left.
      const stranger = await cloud.signUp("Stan");
      expect(await activate(stranger.orgId)).toBe(403);
      expect(await activate(boss.orgId)).toBe(200);
      await cloud.db.execute(
        `delete from member where user_id = '${user.id}' and organization_id = '${boss.orgId}'`,
      );
      expect(await listed()).toEqual([own.environmentId]);
    });

    const CUTOFFS: Array<{
      cutoff: string;
      /** Of the owner's own calls; a ban ends the session, and with it the token. */
      refusal: 401 | 403;
      /** Of a new tunnel. A host stops for good on a 401, and comes back after a 503. */
      handshake: 401 | 503;
      cut: (user: CloudUser, id: string) => Promise<unknown>;
    }> = [
      {
        cutoff: "its owner is banned",
        refusal: 401,
        handshake: 401,
        cut: async ({ id }) =>
          expect((await root.api("POST", `/v1/admin/users/${id}/ban`, {})).status).toBe(204),
      },
      {
        cutoff: "its org is suspended",
        refusal: 403,
        handshake: 503,
        cut: ({ orgId }) =>
          cloud.db.execute(`update organization set suspended_at = now() where id = '${orgId}'`),
      },
      {
        cutoff: "its owner left the org",
        refusal: 403,
        handshake: 401,
        cut: ({ orgId }) =>
          cloud.db.execute(`delete from member where organization_id = '${orgId}'`),
      },
      {
        cutoff: "it is unlinked",
        refusal: 403,
        handshake: 401,
        cut: async (user, id) =>
          expect((await user.api("DELETE", `/v1/client/environment-links/${id}`)).json).toEqual({
            ok: true,
          }),
      },
    ];

    it.each(CUTOFFS)("is cut off everywhere once $cutoff", async (row) => {
      const user = await cloud.signUp(`Cut${CUTOFFS.indexOf(row)}`);
      const { machine, host, hostname, linked } = await cloud.onlineMachine(user);
      const { environmentId } = machine;
      const call = await cloud.dpopClient(user);
      const asMachine = cloud.client({ authorization: `Bearer ${linked.environmentCredential}` });
      const visit = () => cloud.send("GET", "/", { host: hostname });

      const [status] = await Promise.all([
        call(statusOf(environmentId)),
        host.answerCloud(machine),
      ]);
      expect(status.json).toMatchObject({ status: "online" });
      const visited = visit();
      const { streamId } = await host.next("http.open");
      host.respond(streamId, "home");
      expect(await visited).toMatchObject({ status: 200, text: "home" });
      expect((await asMachine("GET", "/v1/orgs")).status).toBe(200);

      await row.cut(user, environmentId);
      // The access token has not expired; what it opened is closed all the same.
      expect((await call(statusOf(environmentId))).status).toBe(row.refusal);
      expect((await call(connectTo(environmentId))).status).toBe(row.refusal);
      expect((await visit()).status).toBe(530);
      expect((await asMachine("GET", "/v1/orgs")).status).toBe(401);
      const again = cloud.connectHost(
        machine,
        linked.environmentCredential,
        linked.endpointRuntime!,
      );
      expect(await again.closed).toBe(row.handshake);
      host.disconnect();
    });
  });

  it("writes security events to the audit log, with who did it and from where", async () => {
    const owner = await cloud.signUp("Audrey");
    const user = await cloud.signUp("Mo");
    await cloud.join(owner, user, "viewer");
    const [membership] = await rows(
      cloud,
      `select id from member where organization_id = '${owner.orgId}' and user_id = '${user.id}'`,
    );
    const machine = makeMachine();
    await cloud.link(owner, machine);
    const member = `/v1/admin/orgs/${owner.orgId}/members/${membership!.id}`;
    expect((await owner.api("PATCH", `${member}/role`, { role: "admin" })).status).toBe(204);
    expect((await owner.api("DELETE", member)).status).toBe(204);
    const replies = [
      await owner.api("DELETE", `/v1/client/environment-links/${machine.environmentId}`),
      await owner.auth("POST", "/api/auth/sign-out", {}),
    ];
    expect(replies.map(({ status }) => status)).toEqual(replies.map(() => 200));
    expect((await root.api("POST", `/v1/admin/users/${user.id}/ban`, {})).status).toBe(204);

    const logged = await rows(
      cloud,
      `select action, org_id, actor_user_id, target_id, ip_address, metadata_json from cabricode_audit_logs
       where actor_user_id in ('${owner.id}', '${user.id}')
          or target_id in ('${owner.id}', '${user.id}')
          or metadata_json->>'userId' = '${owner.id}'`,
    );
    const inOrg = { org_id: owner.orgId, actor_user_id: owner.id };
    const expected = [
      { action: "user.created", org_id: null, actor_user_id: owner.id, target_id: owner.id },
      { action: "session.created", actor_user_id: owner.id },
      { action: "invitation.created", ...inOrg },
      { action: "invitation.accepted", org_id: owner.orgId, actor_user_id: user.id },
      { action: "member.role_changed", ...inOrg, target_id: user.id },
      { action: "member.removed", ...inOrg, target_id: user.id },
      { action: "environment.linked", ...inOrg, target_id: machine.environmentId },
      { action: "environment.unlinked", ...inOrg, target_id: machine.environmentId },
      { action: "user.banned", actor_user_id: root.id, target_id: user.id },
      {
        action: "session.revoked",
        metadata_json: expect.objectContaining({ userId: owner.id, path: "/api/auth/sign-out" }),
      },
    ];
    for (const event of expected) {
      expect(logged, event.action).toContainEqual(expect.objectContaining(event));
    }
    const fromPlugins = logged.filter(({ action }) => !action.startsWith("environment."));
    expect(fromPlugins.map(({ ip_address: ip }) => ip)).toEqual(
      fromPlugins.map(() => expect.stringMatching(/^10\.0\./)),
    );
    const [setup] = await rows(
      cloud,
      `select actor_user_id from cabricode_audit_logs where action = 'instance.bootstrapped'`,
    );
    expect(setup).toEqual({ actor_user_id: root.id });
  });

  it("audits what happens to machines, with the address and the client it came from", async () => {
    const from = async (name: string, ip: string) => {
      const user = await cloud.signUp(name);
      const headers = { "x-forwarded-for": ip, "user-agent": `${name}/1.0` };
      const api = cloud.client({ authorization: `Bearer ${user.jwt}`, ...headers });
      const origin = { actor_user_id: user.id, ip_address: ip, user_agent: `${name}/1.0` };
      return { user: { ...user, api }, api, origin };
    };
    const first = await from("Lena", "203.0.113.7");
    const second = await from("Theo", "203.0.113.8");
    const auditOf = (targetId: string) =>
      rows(
        cloud,
        `select action, actor_user_id, ip_address, user_agent from cabricode_audit_logs
         where target_id = '${targetId}' order by created_at`,
      );

    const machine = makeMachine();
    await cloud.link(first.user, machine);
    // Whoever holds the machine's key may link it to another account.
    await cloud.link(second.user, machine);
    const link = `/v1/client/environment-links/${machine.environmentId}`;
    expect((await second.api("DELETE", link)).json).toEqual({ ok: true });
    const audited = await auditOf(machine.environmentId);
    expect(audited).toEqual(
      expect.arrayContaining([
        { action: "environment.linked", ...first.origin },
        { action: "environment.taken_over", ...second.origin },
        { action: "environment.linked", ...second.origin },
        { action: "environment.unlinked", ...second.origin },
      ]),
    );

    await cloud.db.execute(`update "user" set email_verified = true where id = '${first.user.id}'`);
    for (const [decision, action] of [
      ["approve", "host_request.approved"],
      ["reject", "host_request.rejected"],
    ]) {
      const host = makeMachine();
      const asked = await cloud.client()("POST", "/v1/host-requests", {
        proof: host.sign(RELAY_HOST_REQUEST_TYP, {
          action: "create",
          environmentPublicKey: host.publicKeyPem,
          address: first.user.email,
          managedTunnelsEnabled: true,
          reported: { hostName: "box-1", platform: "linux", arch: "x64", version: "1.0.0" },
        }),
      });
      const { requestId } = asked.json;
      const decided = await first.api(
        "POST",
        `/v1/client/host-requests/${requestId}/${decision}`,
        decision === "approve"
          ? { hostKeyThumbprint: hostKeyThumbprint(host.publicKeyPem)! }
          : undefined,
      );
      expect(decided.status, decided.text).toBe(200);
      expect(await auditOf(requestId)).toEqual([{ action, ...first.origin }]);
    }
  });
});
