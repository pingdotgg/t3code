/** The second step of a sign-in with a password, and what orgs demand of their people's sign-ins. */
// oxlint-disable effecttsgo/global-date, t3code/no-wall-clock-in-tests -- plays an authenticator app, which has only the clock.
import { type CloudUser, makeMachine } from "@cabricode/cloud/testkit/cloudServer";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { totpCode, totpStepAt } from "../../apps/cloud/src/auth/totp.ts";
import { createDatabase } from "../../apps/cloud/src/testkit/realPostgres.ts";
import { done, type Instance, PASSWORD, startInstance } from "./instance.ts";

let instance: Instance;
beforeAll(async () => {
  instance = await startInstance();
});
afterAll(() => instance.cloud.stop());

const codeOf = (secret: string, stepsAhead = 0) =>
  totpCode(secret, totpStepAt(Date.now()) + stepsAhead);
/** As if some time had passed since the last code, which is worth only one use. */
const later = (who: { readonly id: string }) =>
  instance.rows(`update cabricode_user_mfa set last_used_step = null where user_id = '${who.id}'`);
const enroll = async (who: CloudUser) => {
  const { secret } = (
    await done(who.api("POST", "/v1/account/mfa/setup", { currentPassword: PASSWORD }))
  ).json as { secret: string };
  const { backupCodes } = (
    await done(who.api("POST", "/v1/account/mfa/verify", { code: codeOf(secret) }))
  ).json as { backupCodes: ReadonlyArray<string> };
  await later(who);
  return { secret, backupCodes };
};
/** Someone with an authenticator app. */
const newEnrolled = async (name: string) => {
  const who = await instance.cloud.signUp(name);
  return { who, ...(await enroll(who)) };
};
const challenge = async (who: CloudUser): Promise<string> => {
  const reply = await done(instance.trySignIn(who.email));
  expect(reply.json).toEqual({ mfaRequired: true, challengeToken: expect.any(String) });
  expect([reply.headers["set-cookie"], reply.headers["set-auth-token"]]).toEqual([
    undefined,
    undefined,
  ]);
  return reply.json.challengeToken;
};
const complete = (challengeToken: string, code: string) =>
  instance.cloud.client({ origin: "http://app.test" })("POST", "/v1/auth/mfa/complete", {
    challengeToken,
    code,
  });
const refused = async (reply: ReturnType<typeof complete>, code: string) => {
  const { status, headers, json } = await reply;
  expect([status, json.code]).toEqual([401, code]);
  expect([headers["set-cookie"], headers["set-auth-token"]]).toEqual([undefined, undefined]);
};
const sessionsOf = async (who: CloudUser) =>
  (await instance.rows(`select id from session where user_id = '${who.id}'`)).length;

describe("two-factor authentication", () => {
  it("is on only once a code was verified, and asks for the password first", async () => {
    const ada = await instance.cloud.signUp("Ada");
    const setup = (currentPassword?: string) =>
      ada.api("POST", "/v1/account/mfa/setup", currentPassword ? { currentPassword } : {});
    expect([(await setup()).status, (await setup("wrong")).status]).toEqual([403, 403]);
    const { secret, otpauthUri } = (await done(setup(PASSWORD))).json;
    expect(otpauthUri).toContain(`otpauth://totp/CabriCode:ada%40example.com?secret=${secret}`);
    const status = async () => (await done(ada.api("GET", "/v1/account/mfa"))).json;
    expect(await status()).toMatchObject({ enabled: false, remainingBackupCodes: 0 });
    expect((await done(instance.trySignIn(ada.email))).json.token).toEqual(expect.any(String));

    const verify = (code: string) => ada.api("POST", "/v1/account/mfa/verify", { code });
    expect((await verify(codeOf(secret, 5))).status).toBe(403);
    expect((await done(verify(codeOf(secret)))).json.backupCodes).toHaveLength(10);
    expect(await status()).toEqual({
      enabled: true,
      verifiedAt: expect.any(String),
      remainingBackupCodes: 10,
      requiredByOrgs: [],
    });
    expect((await setup(PASSWORD)).status).toBe(409);
    const [stored] = await instance.rows(
      `select secret_encrypted from cabricode_user_mfa where user_id = '${ada.id}'`,
    );
    expect(stored!.secret_encrypted).not.toContain(secret);
    expect(await instance.audit("mfa.enabled")).toContainEqual(
      expect.objectContaining({ actorUserId: ada.id }),
    );
  });

  it("is for the person's own session, not for an API key of theirs", async () => {
    const kay = await instance.cloud.signUp("Kay");
    const { key } = (await done(kay.auth("POST", "/api/auth/api-key/create", { name: "ci" }))).json;
    const withKey = instance.cloud.client({ authorization: `Bearer ${key}` });
    expect((await withKey("GET", "/v1/account/mfa")).status).toBe(401);
  });

  it("is turned off or given new backup codes only with a code", async () => {
    const { who, secret, backupCodes } = await newEnrolled("Barbara");
    const regenerate = (code: string) => who.api("POST", "/v1/account/mfa/backup-codes", { code });
    expect((await regenerate(codeOf(secret, 5))).status).toBe(403);
    const fresh = (await done(regenerate(codeOf(secret)))).json.backupCodes as Array<string>;
    expect(fresh.filter((code) => backupCodes.includes(code))).toEqual([]);
    const disable = (code: string, currentPassword = PASSWORD) =>
      who.api("POST", "/v1/account/mfa/disable", { code, currentPassword });
    expect((await disable(backupCodes[0]!)).status).toBe(403);
    expect((await disable(fresh[0]!, "wrong")).status).toBe(403);
    expect((await disable(fresh[0]!)).status).toBe(204);
    expect((await done(instance.trySignIn(who.email))).json.token).toEqual(expect.any(String));
    for (const action of ["mfa.backup_codes_regenerated", "mfa.disabled"]) {
      expect(await instance.audit(action)).toHaveLength(1);
    }
  });
});

describe("a sign-in with a password", () => {
  it("gives no session until the code is right, and takes each code once", async () => {
    const { who, secret } = await newEnrolled("Grace");
    const before = await sessionsOf(who);
    const token = await challenge(who);
    expect(await sessionsOf(who)).toBe(before);
    await refused(complete(token, codeOf(secret, 5)), "INVALID_MFA_CODE");
    const code = codeOf(secret);
    const signedIn = await done(complete(token, code));
    expect(signedIn.json).toMatchObject({
      token: expect.any(String),
      user: { id: who.id, email: who.email },
    });
    expect(signedIn.headers["set-cookie"]?.join()).toMatch(/cabricode\.session_token=/);
    expect(signedIn.headers["access-control-allow-origin"]).toBe("http://app.test");
    expect(signedIn.headers["access-control-allow-credentials"]).toBe("true");
    const again = await instance.cloud.signedIn(
      signedIn.headers["set-auth-token"] as string,
      who.id,
      who.email,
    );
    expect((await again.api("GET", "/v1/account/mfa")).status).toBe(200);
    expect(await instance.audit("session.created")).toContainEqual(
      expect.objectContaining({
        actorUserId: who.id,
        metadata: { path: "/api/auth/mfa/complete", mfa: "totp" },
      }),
    );
    await refused(complete(token, codeOf(secret, 1)), "MFA_CHALLENGE_EXPIRED");
    await refused(complete(await challenge(who), code), "INVALID_MFA_CODE");
  });

  it("takes a backup code once", async () => {
    const { who, backupCodes } = await newEnrolled("Hedy");
    await done(complete(await challenge(who), backupCodes[3]!.toLowerCase()));
    await refused(complete(await challenge(who), backupCodes[3]!), "INVALID_MFA_CODE");
    expect((await done(who.api("GET", "/v1/account/mfa"))).json.remainingBackupCodes).toBe(9);
    expect(await instance.audit("session.created")).toContainEqual(
      expect.objectContaining({
        actorUserId: who.id,
        metadata: expect.objectContaining({ mfa: "backup_code" }),
      }),
    );
  });

  it("starts over after five wrong codes or five minutes, and slows down who goes on", async () => {
    const { who, secret } = await newEnrolled("Joan");
    const token = await challenge(who);
    for (let attempt = 1; attempt < 5; attempt++) {
      await refused(complete(token, codeOf(secret, 5)), "INVALID_MFA_CODE");
    }
    await refused(complete(token, codeOf(secret, 5)), "MFA_CHALLENGE_EXPIRED");
    await refused(complete(token, codeOf(secret)), "MFA_CHALLENGE_EXPIRED");

    const late = await challenge(who);
    await instance.rows(
      `update cabricode_mfa_challenges set expires_at = now() where user_id = '${who.id}'`,
    );
    await refused(complete(late, codeOf(secret)), "MFA_CHALLENGE_EXPIRED");
    // A new challenge each time does not make for more guesses.
    const statuses: Array<number> = [];
    for (let attempt = 0; attempt < 6; attempt++) {
      statuses.push((await complete(await challenge(who), codeOf(secret, 5))).status);
    }
    expect(statuses.at(-1)).toBe(429);
  });

  it("and wrong password asks for no code", async () => {
    const { who } = await newEnrolled("Katherine");
    const reply = await instance.trySignIn(who.email, "wrong password");
    expect(reply.status).toBe(401);
    expect(reply.text).not.toContain("mfa");
  });

  it("hands the desktop app its code after the second step", async () => {
    const { who, secret } = await newEnrolled("Radia");
    const query = new URLSearchParams({
      client_id: "electron",
      state: "state-1",
      code_challenge: "c".repeat(43),
    });
    const browser = instance.cloud.client({ origin: "http://app.test" });
    const first = await done(
      browser("POST", `/api/auth/sign-in/email?${query}`, { email: who.email, password: PASSWORD }),
    );
    const second = await done(
      browser("POST", `/v1/auth/mfa/complete?${query}`, {
        challengeToken: first.json.challengeToken,
        code: codeOf(secret),
      }),
    );
    expect(second.json.electron_authorization_code).toEqual(expect.any(String));
  });
});

describe("a superadmin", () => {
  it("resets someone's lost second factor, which signs them out", async () => {
    const { who } = await newEnrolled("Mary");
    const reset = (by: CloudUser, userId = who.id) =>
      by.api("POST", `/v1/admin/users/${userId}/reset-mfa`);
    expect((await reset(who)).status).toBe(403);
    const { root } = instance;
    expect((await reset(root, "nobody")).status).toBe(404);
    expect((await reset(root, root.id)).status).toBe(409);
    const listed = async () =>
      (await done(root.api("GET", "/v1/admin/users?q=mary@example.com"))).json.items[0].mfaEnabled;
    expect(await listed()).toBe(true);
    expect((await reset(root)).status).toBe(204);
    expect(await listed()).toBe(false);
    expect((await who.api("GET", "/v1/account/mfa")).status).toBe(401);
    expect((await done(instance.trySignIn(who.email))).json.token).toEqual(expect.any(String));
    expect(await instance.audit("user.mfa_reset")).toContainEqual(
      expect.objectContaining({ actorUserId: root.id, targetId: who.id }),
    );
  });
});

describe("an org that wants more of a sign-in", () => {
  const ALLOWED = [200, undefined];
  const newTeam = async (name: string) => {
    const owner = await instance.cloud.signUp(`${name}-owner`);
    const member = await instance.cloud.signUp(`${name}-member`);
    await instance.cloud.join(owner, member, "member");
    return {
      owner,
      member,
      visit: async (who: CloudUser) => {
        const { status, json } = await who.api("GET", `/v1/orgs/${owner.orgId}/shared-threads`);
        return [status, json.code];
      },
      orgsOf: async (who: CloudUser) =>
        ((await done(who.api("GET", "/v1/orgs"))).json.orgs as Array<{ id: string }>).map(
          ({ id }) => id,
        ),
      set: (settings: object, by = owner) =>
        by.api("PATCH", `/v1/admin/orgs/${owner.orgId}/settings`, settings),
    };
  };

  it("keeps out who has only a password, until they set up a second factor", async () => {
    const { owner, member, visit, orgsOf, set } = await newTeam("strict");
    expect(await visit(member)).toEqual(ALLOWED);
    await done(set({ requireMfaForPasswordUsers: true }));
    expect(await visit(member)).toEqual([403, "MFA_REQUIRED"]);
    expect(await orgsOf(member)).toEqual([member.orgId]);
    // The one who set it is no exception.
    expect(await visit(owner)).toEqual([403, "MFA_REQUIRED"]);
    expect((await done(member.api("GET", "/v1/account/mfa"))).json.requiredByOrgs).toHaveLength(1);
    const { backupCodes } = await enroll(member);
    expect(await visit(member)).toEqual(ALLOWED);
    const disable = await member.api("POST", "/v1/account/mfa/disable", {
      code: backupCodes[0],
      currentPassword: PASSWORD,
    });
    expect([disable.status, disable.json.detail]).toEqual([
      403,
      expect.stringContaining("requires two-factor authentication"),
    ]);
  });

  it("leaves alone who signs in through a provider, and the superadmin who repairs it", async () => {
    const { owner, member, visit, set } = await newTeam("sso");
    await done(set({ requireMfaForPasswordUsers: true }));
    await instance.rows(`update session set auth_method = 'sso' where user_id = '${member.id}'`);
    expect(await visit(member)).toEqual(ALLOWED);
    const blocked = await set({ requireMfaForPasswordUsers: false });
    expect([blocked.status, blocked.json.code]).toEqual([403, "MFA_REQUIRED"]);
    await done(set({ requireMfaForPasswordUsers: false }, instance.root));
    expect(await visit(owner)).toEqual(ALLOWED);
  });

  it("refuses it on every route of the org, whatever the route is for", async () => {
    const { owner, member, set } = await newTeam("everywhere");
    const org = `/v1/orgs/${owner.orgId}`;
    const admin = `/v1/admin/orgs/${owner.orgId}`;
    const issue = { key: "EVERY", name: "Everywhere" };
    await done(owner.api("POST", `${admin}/issue-scopes`, issue));
    const machine = makeMachine();
    const { environmentId } = machine;
    const { environmentCredential } = await instance.cloud.link(owner, machine);
    const itself = instance.cloud.client({ authorization: `Bearer ${environmentCredential}` });
    const id = "00000000-0000-4000-8000-000000000001";
    const thread = { environmentId, threadId: "thread-1" };
    const visits: ReadonlyArray<readonly [CloudUser, string, string, object?]> = [
      [member, "GET", `${org}/workspace-defaults`],
      [member, "GET", `${org}/skills`],
      [member, "GET", `${org}/guest-policy`],
      [member, "GET", `${org}/budget-status`],
      [member, "GET", `${org}/handoffs`],
      [member, "GET", `${org}/handoff-recipients`],
      [member, "POST", `${org}/handoffs`, { ...thread, title: "Look", toUserId: owner.id }],
      [member, "PATCH", `${org}/handoffs/${id}`, { status: "resolved" }],
      [member, "DELETE", `${org}/handoffs/${id}`],
      [owner, "GET", `/v1/environments/${environmentId}/org`],
      [owner, "GET", `${org}/presence?${new URLSearchParams(thread)}`],
      [owner, "POST", `${org}/presence`, { ...thread, state: "viewing" }],
      [member, "GET", `${org}/sandbox-templates`],
      [member, "GET", `${org}/sandboxes`],
      [member, "POST", `${org}/sandboxes`, { templateId: id, label: "Try" }],
      [member, "POST", `${org}/sandboxes/${id}/heartbeat`],
      [member, "POST", `${org}/sandboxes/${id}/stop`],
      [
        member,
        "POST",
        "/v1/issue-scopes/EVERY/issues/EVERY-1/dispatch",
        { targetEnvironmentId: environmentId },
      ],
      ...[
        "themes",
        "skills",
        "handoffs",
        "budgets",
        "sandbox-templates",
        "dispatch-rules",
        "dispatches",
        "chatops-endpoints",
      ].map((path) => [owner, "GET", `${admin}/${path}`] as const),
      [owner, "PATCH", `${admin}/workspace-defaults`, {}],
    ];
    const answers = async () => {
      const found: Array<readonly [string, number, string | undefined]> = [];
      for (const [who, method, path, body] of visits) {
        const { status, text } = await who.api(method, path, body);
        const code = text === "" ? undefined : JSON.parse(text)?.code;
        found.push([`${method} ${path}`, status, code]);
      }
      return found;
    };
    const all = (status: number, code: string) =>
      visits.map(([, method, path]) => [`${method} ${path}`, status, code]);
    const refusals = (await answers()).filter(([, , code]) => code !== undefined);
    expect(refusals).toEqual([]);

    await done(set({ sessionMaxAgeDays: 1 }));
    await instance.rows(
      `update session set created_at = now() - interval '2 days'
       where user_id in ('${owner.id}', '${member.id}')`,
    );
    expect(await answers()).toEqual(all(401, "SESSION_EXPIRED_BY_ORG_POLICY"));
    await done(set({ sessionMaxAgeDays: null, requireMfaForPasswordUsers: true }, instance.root));
    expect(await answers()).toEqual(all(403, "MFA_REQUIRED"));
    // The machine has no sign-in, and goes on with its work.
    for (const path of [
      `${org}/skills`,
      `${org}/guest-policy`,
      `/v1/environments/${environmentId}/dispatches`,
    ]) {
      expect((await itself("GET", path)).status, path).toBe(200);
    }
  });

  it("ends a sign-in for itself alone once it is too old", async () => {
    const { member, visit, orgsOf, set } = await newTeam("fresh");
    for (const days of [0, 91, 1.5]) {
      expect((await set({ sessionMaxAgeDays: days })).status).toBe(400);
    }
    await done(set({ sessionMaxAgeDays: 3 }));
    const age = (days: string) =>
      instance.rows(
        `update session set created_at = now() - interval '${days}' where user_id = '${member.id}'`,
      );
    await age("2 days 23 hours");
    expect(await visit(member)).toEqual(ALLOWED);
    await age("3 days 1 minute");
    expect(await visit(member)).toEqual([401, "SESSION_EXPIRED_BY_ORG_POLICY"]);
    expect(await orgsOf(member)).toEqual([member.orgId]);
    expect((await member.api("GET", "/v1/account/sessions")).status).toBe(200);
    const again = await instance.signIn(member.email);
    expect(await visit(again)).toEqual(ALLOWED);
    await done(set({ sessionMaxAgeDays: null }));
    expect(await visit(member)).toEqual(ALLOWED);
  });
});

const SERVER = process.env.CABRICODE_TEST_POSTGRES_URL ?? "";
const SIGN_IN_MIGRATION = "20261230073706";
type Database = Awaited<ReturnType<typeof createDatabase>>;

/** Needs a server of its own, which TRD.md says how to start. PGlite never waits for a lock. */
describe.skipIf(SERVER === "")("on a real PostgreSQL", () => {
  it("migrates a new database and one that is in use to the same schema", async () => {
    const [fresh, used] = await Promise.all([
      createDatabase(SERVER),
      createDatabase(SERVER, SIGN_IN_MIGRATION),
    ]);
    const rowsOf = async ({ db }: Database, query: string) =>
      ((await db.execute(query)) as unknown as { rows: Array<Record<string, unknown>> }).rows;
    await used.db.execute(`
      insert into "user" (id, name, email) values ('u1', 'Olive', 'olive@example.com');
      insert into organization (id, name, slug, created_at) values ('o1', 'Acme', 'acme', now());
      insert into member (id, organization_id, user_id, role, created_at) values ('m1', 'o1', 'u1', 'owner', now());
      insert into session (id, expires_at, token, created_at, updated_at, user_id)
        values ('s1', now() + interval '1 day', 't1', now(), now(), 'u1');
      insert into cabricode_org_settings (org_id) values ('o1');
    `);
    await Promise.all([fresh.upgrade(), used.upgrade()]);
    // The server does this each time it starts.
    await used.upgrade();
    expect(
      await rowsOf(
        used,
        `select s.id, s.auth_method, o.require_mfa_for_password_users, o.session_max_age_days
         from session s, cabricode_org_settings o`,
      ),
    ).toEqual([
      {
        id: "s1",
        auth_method: null,
        require_mfa_for_password_users: false,
        session_max_age_days: null,
      },
    ]);
    for (const days of [0, 91]) {
      await expect(
        used.db.execute(`update cabricode_org_settings set session_max_age_days = ${days}`),
      ).rejects.toThrow();
    }
    const schemaOf = (database: Database) =>
      Promise.all(
        [
          `select table_name, column_name, data_type, is_nullable, column_default
           from information_schema.columns where table_schema = 'public' order by 1, 2`,
          `select conrelid::regclass::text as table, conname, pg_get_constraintdef(oid) as definition
           from pg_constraint where connamespace = 'public'::regnamespace order by 1, 2`,
          "select indexname, indexdef from pg_indexes where schemaname = 'public' order by 1",
        ].map((query) => rowsOf(database, query)),
      );
    expect(await schemaOf(used)).toEqual(await schemaOf(fresh));
    await Promise.all([fresh.drop(), used.drop()]);
  });

  describe("with several requests at once", () => {
    let before: Instance;
    let database: Database;
    beforeAll(async () => {
      before = instance;
      database = await createDatabase(SERVER);
      await database.upgrade();
      instance = await startInstance({}, database.db);
    });
    afterAll(async () => {
      await instance.cloud.stop();
      instance = before;
      expect(await database.drop()).toBe(0);
    });
    const outcomes = async (replies: ReadonlyArray<ReturnType<typeof complete>>) =>
      (await Promise.all(replies)).map(({ status, json }) => (status === 200 ? 200 : json.code));

    it("takes a code once, whichever sign-in it is for", async () => {
      for (let round = 0; round < 12; round++) {
        const { who, secret, backupCodes } = await newEnrolled(`Racer${round}`);
        const sessions = await sessionsOf(who);
        const code = round % 2 ? codeOf(secret) : backupCodes[0]!;
        const tokens = [await challenge(who), await challenge(who)];
        const answers = await outcomes(
          [...tokens, ...tokens, ...tokens, ...tokens].map((token) => complete(token, code)),
        );
        expect(answers.filter((answer) => answer === 200)).toHaveLength(1);
        expect(await sessionsOf(who)).toBe(sessions + 1);
      }
    });

    it("ends a challenge at its fifth wrong code", async () => {
      const { who, secret } = await newEnrolled("Guessed");
      const token = await challenge(who);
      const wrong = codeOf(secret, 5);
      const answers = await outcomes(Array.from({ length: 8 }, () => complete(token, wrong)));
      expect(answers.filter((answer) => answer === "INVALID_MFA_CODE")).toHaveLength(4);
      expect(answers.filter((answer) => answer === "MFA_CHALLENGE_EXPIRED")).toHaveLength(4);
      await refused(complete(token, codeOf(secret)), "MFA_CHALLENGE_EXPIRED");
    });

    it("never deadlocks while it is used, turned off and reset", async () => {
      for (let round = 0; round < 12; round++) {
        const { who, secret, backupCodes } = await newEnrolled(`Busy${round}`);
        const token = await challenge(who);
        const replies = await Promise.all([
          complete(token, codeOf(secret)),
          who.api("POST", "/v1/account/mfa/disable", {
            code: backupCodes[0]!,
            currentPassword: PASSWORD,
          }),
          who.api("POST", "/v1/account/mfa/backup-codes", { code: codeOf(secret, 1) }),
          instance.root.api("POST", `/v1/admin/users/${who.id}/reset-mfa`),
        ]);
        for (const { status, text } of replies) {
          expect([200, 204, 401, 403, 409], text).toContain(status);
        }
        expect(replies[3]!.status).toBe(204);
        expect(
          await instance.rows(`select user_id from cabricode_user_mfa where user_id = '${who.id}'`),
        ).toEqual([]);
      }
    });
  });
});
