/**
 * Handing a conversation to a teammate, and seeing who else has it open, over the production
 * server: who may, who may not, and what nobody is told.
 */
import {
  type Cloud,
  type CloudUser,
  type Machine,
  makeMachine,
} from "@cabricode/cloud/testkit/cloudServer";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { createDatabase } from "../../apps/cloud/src/testkit/realPostgres.ts";
import { done, type Instance, startInstance } from "./instance.ts";

let instance: Instance;
let cloud: Cloud;
let root: CloudUser;
/** All in the owner's org. Mia and Noa are on its one team, and Mia may open the machine. */
let owner: CloudUser;
let mia: CloudUser;
let noa: CloudUser;
let viewer: CloudUser;
let outsider: CloudUser;
let machine: Machine;
let teamId: string;
let org: string;

const newMember = async (name: string, role = "member") => {
  const who = await cloud.signUp(name);
  await cloud.join(owner, who, role);
  return who;
};
const addToTeam = (who: CloudUser) =>
  done(
    owner.api("POST", `/v1/admin/orgs/${owner.orgId}/teams/${teamId}/members`, {
      userId: who.id,
      role: "member",
    }),
  );
const grant = (who: CloudUser) =>
  done(
    owner.api(
      "POST",
      `/v1/admin/orgs/${owner.orgId}/environments/${machine.environmentId}/grants`,
      { subjectType: "user", subjectId: who.id, accessLevel: "connect" },
    ),
  );

beforeAll(async () => {
  instance = await startInstance();
  ({ cloud, root } = instance);
  owner = await cloud.signUp("Olive");
  org = `/v1/orgs/${owner.orgId}`;
  mia = await newMember("Mia");
  noa = await newMember("Noa");
  viewer = await newMember("Vic", "viewer");
  outsider = await cloud.signUp("Otto");
  machine = makeMachine();
  await cloud.link(owner, machine);
  teamId = (await done(owner.api("POST", `/v1/admin/orgs/${owner.orgId}/teams`, { name: "Web" })))
    .json.id;
  await addToTeam(mia);
  await addToTeam(noa);
  await grant(mia);
});
afterAll(() => cloud.stop());

const NOTE = "The retry loop looks wrong to me.";
const handoff = (to: object, changes: object = {}) => ({
  environmentId: machine.environmentId,
  threadId: "thread-1",
  title: "Flaky login test",
  note: NOTE,
  ...to,
  ...changes,
});
const send = (by: CloudUser, to: object, changes?: object) =>
  by.api("POST", `${org}/handoffs`, handoff(to, changes));
const sent = async (by: CloudUser, to: object, changes?: object) =>
  (await done(send(by, to, changes))).json;
const list = async (by: CloudUser, query = "") =>
  (await done(by.api("GET", `${org}/handoffs${query}`))).json.items as Array<Record<string, any>>;
const ids = (items: ReadonlyArray<Record<string, any>>) => items.map(({ id }) => id);
const setStatus = (by: CloudUser, id: string, status: string) =>
  by.api("PATCH", `${org}/handoffs/${id}`, { status });

describe("a handoff", () => {
  it("reaches one person, who acknowledges, resolves and reopens it", async () => {
    const made = await sent(owner, { toUserId: mia.id });
    expect(made).toMatchObject({
      fromName: "Olive",
      toName: "Mia",
      toTeamId: null,
      note: NOTE,
      status: "open",
      resolvedAt: null,
    });
    expect(ids(await list(mia))).toContain(made.id);
    expect(ids(await list(mia, "?box=sent"))).not.toContain(made.id);
    expect(ids(await list(owner))).not.toContain(made.id);
    expect(ids(await list(owner, "?box=sent&status=open"))).toContain(made.id);
    for (const box of ["inbox", "sent", "all"]) {
      expect(ids(await list(noa, `?box=${box}`)), box).not.toContain(made.id);
    }

    await done(setStatus(mia, made.id, "acknowledged"));
    const resolved = (await done(setStatus(mia, made.id, "resolved"))).json;
    expect(resolved).toMatchObject({ status: "resolved", resolvedByUserId: mia.id });
    expect(resolved.resolvedAt).toEqual(expect.any(String));
    expect(ids(await list(mia, "?status=resolved"))).toContain(made.id);
    expect((await done(setStatus(owner, made.id, "open"))).json).toMatchObject({
      status: "open",
      resolvedAt: null,
      resolvedByUserId: null,
    });
    // Setting what it already is changes nothing, so it is not on record either.
    await done(setStatus(owner, made.id, "open"));
    const updates = (await instance.audit("handoff.updated")).filter(
      ({ targetId }) => targetId === made.id,
    );
    expect(updates.map(({ metadata }) => metadata)).toEqual([
      { from: "resolved", to: "open" },
      { from: "acknowledged", to: "resolved" },
      { from: "open", to: "acknowledged" },
    ]);
  });

  it("reaches a whole team, as long as someone is in it", async () => {
    const pat = await newMember("Pat");
    const made = await sent(owner, { toTeamId: teamId });
    expect(made).toMatchObject({ toName: "Web", toUserId: null });
    expect(ids(await list(noa))).toContain(made.id);
    expect(ids(await list(pat))).not.toContain(made.id);
    await addToTeam(pat);
    await done(setStatus(pat, made.id, "acknowledged"));
    await done(
      owner.api("DELETE", `/v1/admin/orgs/${owner.orgId}/teams/${teamId}/members/${pat.id}`),
    );
    expect(ids(await list(pat))).not.toContain(made.id);
    expect((await setStatus(pat, made.id, "resolved")).status).toBe(404);
  });

  it("goes only to someone in the org, about a machine the sender can open", async () => {
    const other = makeMachine();
    await cloud.link(outsider, other);
    const { json: theirs } = await done(
      outsider.api("POST", `/v1/admin/orgs/${outsider.orgId}/teams`, { name: "Theirs" }),
    );
    const refusals: ReadonlyArray<readonly [string, number, ReturnType<typeof send>]> = [
      ["to a stranger", 404, send(owner, { toUserId: outsider.id })],
      ["to nobody known", 404, send(owner, { toUserId: "nobody" })],
      ["to another org's team", 404, send(owner, { toTeamId: theirs.id })],
      ["to no team", 404, send(owner, { toTeamId: "web" })],
      ["by a stranger", 404, send(outsider, { toUserId: mia.id })],
      ["without a grant", 404, send(noa, { toUserId: mia.id })],
      [
        "about another org's machine",
        404,
        send(owner, { toUserId: mia.id }, { environmentId: other.environmentId }),
      ],
      ["to oneself", 400, send(owner, { toUserId: owner.id })],
      ["to nobody", 400, send(owner, {})],
      ["to both", 400, send(owner, { toUserId: mia.id, toTeamId: teamId })],
      ["without a title", 400, send(owner, { toUserId: mia.id }, { title: " " })],
      ["with a long title", 400, send(owner, { toUserId: mia.id }, { title: "x".repeat(201) })],
      ["with a long note", 400, send(owner, { toUserId: mia.id }, { note: "x".repeat(1_001) })],
      ["with a NUL", 400, send(owner, { toUserId: mia.id }, { threadId: "a\u0000b" })],
    ];
    for (const [what, status, reply] of refusals) expect((await reply).status, what).toBe(status);
    // Whoever may open the machine may ask, whatever their role.
    await sent(mia, { toUserId: viewer.id });

    const machineCredential = (await cloud.link(owner, machine)).environmentCredential;
    const { key } = (await done(owner.auth("POST", "/api/auth/api-key/create", { name: "ci" })))
      .json;
    for (const credential of [machineCredential, key]) {
      const call = cloud.client({ authorization: `Bearer ${credential}` });
      expect((await call("GET", `${org}/handoffs`)).status).toBe(401);
      expect((await call("GET", `${org}/presence`)).status).toBe(401);
    }
  });

  it("is changed by its two sides and managers alone, and deleted by its sender or a manager", async () => {
    const made = await sent(mia, { toUserId: viewer.id });
    const path = `${org}/handoffs/${made.id}`;
    for (const stranger of [noa, outsider]) {
      expect((await setStatus(stranger, made.id, "resolved")).status).toBe(404);
      expect((await stranger.api("DELETE", path)).status).toBe(404);
    }
    // Known by its id alone, it is not found through another org either.
    expect(
      (
        await outsider.api("PATCH", `/v1/orgs/${outsider.orgId}/handoffs/${made.id}`, {
          status: "resolved",
        })
      ).status,
    ).toBe(404);
    expect((await viewer.api("DELETE", path)).status).toBe(403);
    await done(setStatus(viewer, made.id, "resolved"));
    await done(setStatus(owner, made.id, "open"));
    await done(mia.api("DELETE", path));
    expect((await mia.api("DELETE", path)).status).toBe(404);
    const second = await sent(mia, { toUserId: viewer.id });
    await done(owner.api("DELETE", `${org}/handoffs/${second.id}`));
    expect((await instance.audit("handoff.deleted")).map(({ targetId }) => targetId)).toEqual([
      second.id,
      made.id,
    ]);
  });

  it("pages, and tells administrators everything but the note", async () => {
    const made = [];
    for (let count = 0; count < 3; count++) made.push(await sent(owner, { toUserId: noa.id }));
    const paged: Array<string> = [];
    let next = "";
    do {
      const page = (
        await done(noa.api("GET", `${org}/handoffs?limit=1${next && `&cursor=${next}`}`))
      ).json;
      paged.push(...ids(page.items));
      next = page.nextCursor ?? "";
    } while (next);
    expect(paged).toEqual(ids(await list(noa)));
    expect(new Set(paged).size).toBe(paged.length);
    expect(paged).toEqual(expect.arrayContaining(ids(made)));
    expect((await noa.api("GET", `${org}/handoffs?cursor=x`)).status).toBe(400);

    const admin = `/v1/admin/orgs/${owner.orgId}/handoffs`;
    for (const by of [owner, root]) {
      const { items } = (await done(by.api("GET", `${admin}?status=open`))).json;
      expect(ids(items)).toEqual(expect.arrayContaining(ids(made)));
      expect(JSON.stringify(items)).not.toContain(NOTE);
      expect(items[0]).not.toHaveProperty("note");
    }
    expect((await mia.api("GET", admin)).status).toBe(404);
    expect((await outsider.api("GET", admin)).status).toBe(404);
    const created = await instance.audit("handoff.created");
    expect(created).toContainEqual(
      expect.objectContaining({ targetId: made[0].id, actorUserId: owner.id }),
    );
    expect(JSON.stringify(created)).not.toContain(NOTE);
    expect(JSON.stringify(created)).not.toContain("Flaky login test");
  });

  it("offers the org's other people and teams, by name alone", async () => {
    // Someone who gave their address as their name.
    const shy = await cloud.signUp("Shy");
    await cloud.join(owner, shy, "member");
    await cloud.db.execute(`update "user" set name = email where id = '${shy.id}'`);
    const { text, json } = await done(mia.api("GET", `${org}/handoff-recipients`));
    expect(json.members).toContainEqual({ userId: shy.id, displayName: "shy" });
    expect(json.members).toContainEqual({ userId: owner.id, displayName: "Olive" });
    expect(
      ids(json.members.map(({ userId }: { userId: string }) => ({ id: userId }))),
    ).not.toContain(mia.id);
    expect(json.teams).toEqual([{ teamId, name: "Web" }]);
    expect(text).not.toContain("@");
    expect((await outsider.api("GET", `${org}/handoff-recipients`)).status).toBe(404);
  });

  it("goes with its team and with either account", async () => {
    const gone = await newMember("Gone");
    const { id: team } = (
      await done(owner.api("POST", `/v1/admin/orgs/${owner.orgId}/teams`, { name: "Short" }))
    ).json;
    const toTeam = await sent(owner, { toTeamId: team });
    const toPerson = await sent(owner, { toUserId: gone.id });
    const byThem = await sent(owner, { toUserId: mia.id });
    await cloud.db.execute(
      `update cabricode_thread_handoffs set status = 'resolved', resolved_by_user_id = '${gone.id}' where id = '${byThem.id}'`,
    );
    await done(owner.api("DELETE", `/v1/admin/orgs/${owner.orgId}/teams/${team}`));
    await done(root.api("DELETE", `/v1/admin/users/${gone.id}`));
    const left = ids(await list(owner, "?box=sent&limit=200"));
    expect(left).not.toContain(toTeam.id);
    expect(left).not.toContain(toPerson.id);
    expect(left).toContain(byThem.id);
  });
});

describe("presence", () => {
  const thread = (threadId = "thread-1") => ({ environmentId: machine.environmentId, threadId });
  const query = (threadId?: string) => `?${new URLSearchParams(thread(threadId))}`;
  const beat = (who: Pick<CloudUser, "api">, state = "viewing", extra: object = {}) =>
    who.api("POST", `${org}/presence`, { ...thread(), state, ...extra });
  const present = async (who: CloudUser, threadId?: string) =>
    (await done(who.api("GET", `${org}/presence${query(threadId)}`))).json.participants as Array<
      Record<string, any>
    >;

  it("shows who has the conversation open, and never an address", async () => {
    await done(beat(owner, "viewing", { deviceLabel: "Desktop" }));
    const { json, text } = await done(beat(mia, "typing"));
    expect(json.participants).toHaveLength(2);
    expect(json.participants).toContainEqual({
      userId: owner.id,
      displayName: "Olive",
      state: "viewing",
      deviceLabel: "Desktop",
      updatedAt: expect.any(String),
    });
    expect(text).not.toContain("@");
    expect(await present(owner, "thread-2")).toEqual([]);

    // Once for each person, by the most active of what they have open.
    const phone = await instance.signIn(mia.email);
    await done(beat(phone, "idle", { deviceLabel: "iOS" }));
    const states = async () =>
      Object.fromEntries((await present(owner)).map(({ userId, state }) => [userId, state]));
    expect(await states()).toEqual({ [owner.id]: "viewing", [mia.id]: "typing" });
    await done(mia.api("DELETE", `${org}/presence${query()}`));
    expect(await states()).toEqual({ [owner.id]: "viewing", [mia.id]: "idle" });
    await done(phone.api("DELETE", `${org}/presence${query()}`));
    expect(await states()).toEqual({ [owner.id]: "viewing" });
  });

  it("is closed to whoever may not open the machine, and writes nothing", async () => {
    for (const who of [noa, outsider]) {
      expect((await beat(who)).status).toBe(404);
      expect((await who.api("GET", `${org}/presence${query()}`)).status).toBe(404);
      expect((await who.api("GET", `/v1/environments/${machine.environmentId}/org`)).status).toBe(
        404,
      );
    }
    // The owner's machine is not in the other org, whoever asks there.
    const elsewhere = `/v1/orgs/${outsider.orgId}/presence`;
    expect((await owner.api("POST", elsewhere, { ...thread(), state: "viewing" })).status).toBe(
      404,
    );
    expect((await outsider.api("POST", elsewhere, { ...thread(), state: "idle" })).status).toBe(
      404,
    );
    expect((await beat(mia, "sleeping")).status).toBe(400);
    expect((await beat(mia, "viewing", { deviceLabel: "x".repeat(41) })).status).toBe(400);
    expect(
      (await done(mia.api("GET", `/v1/environments/${machine.environmentId}/org`))).json,
    ).toEqual({ orgId: owner.orgId });

    const counts = async () =>
      instance.rows(
        `select (select count(*) from cabricode_audit_logs) as audited, (select count(*) from cabricode_rate_limits) as limited`,
      );
    const before = await counts();
    await done(beat(mia));
    await done(beat(mia, "typing"));
    expect(await counts()).toEqual(before);
  });

  it("ends at once with the session, the membership and the org", async () => {
    const kim = await newMember("Kim");
    await grant(kim);
    const sees = async () => (await present(owner)).some(({ userId }) => userId === kim.id);
    const laptop = await instance.signIn(kim.email);
    await done(beat(laptop));
    expect(await sees()).toBe(true);
    await done(laptop.auth("POST", "/api/auth/sign-out", {}));
    expect(await sees()).toBe(false);

    await done(beat(kim));
    expect(await sees()).toBe(true);
    await done(kim.api("POST", `${org}/leave`));
    expect(await sees()).toBe(false);
    expect((await beat(kim)).status).toBe(404);

    const lou = await newMember("Lou");
    await grant(lou);
    await done(beat(lou));
    await done(root.api("POST", `/v1/admin/users/${lou.id}/ban`, {}));
    expect((await present(owner)).map(({ userId }) => userId)).not.toContain(lou.id);
  });
});

describe("the guest policy", () => {
  const POLICY = {
    allowGuestLinks: false,
    maxGuestLinksPerEnv: 3,
    maxGuestLinkHours: 8,
    maxGuestPermission: "read",
  };
  const DEFAULTS = {
    allowGuestLinks: true,
    maxGuestLinksPerEnv: null,
    maxGuestLinkHours: null,
    maxGuestPermission: "prompt",
  };
  const read = (call: CloudUser["api"]) => call("GET", `${org}/guest-policy`);
  const settings = () => `/v1/admin/orgs/${owner.orgId}/settings`;

  it("is set by managers, and read by members and the org's machines", async () => {
    const asMachine = cloud.client({
      authorization: `Bearer ${(await cloud.link(owner, machine)).environmentCredential}`,
    });
    const theirMachine = cloud.client({
      authorization: `Bearer ${(await cloud.link(outsider, makeMachine())).environmentCredential}`,
    });
    expect((await done(read(asMachine))).json).toEqual(DEFAULTS);
    expect((await done(owner.api("PATCH", settings(), POLICY))).json).toMatchObject(POLICY);
    expect((await instance.audit("org.settings_updated"))[0]).toMatchObject({
      actorUserId: owner.id,
      metadata: { allowGuestLinks: { from: true, to: false } },
    });
    for (const call of [asMachine, viewer.api]) {
      expect((await done(read(call))).json).toEqual(POLICY);
    }
    for (const call of [theirMachine, outsider.api]) expect((await read(call)).status).toBe(404);
    expect((await cloud.client()("GET", `${org}/guest-policy`)).status).toBe(401);
    expect((await mia.api("PATCH", settings(), DEFAULTS)).status).toBe(404);
    for (const bad of [
      { maxGuestLinksPerEnv: 0 },
      { maxGuestLinksPerEnv: 101 },
      { maxGuestLinkHours: 0 },
      { maxGuestLinkHours: 721 },
      { maxGuestPermission: "admin" },
    ]) {
      expect((await owner.api("PATCH", settings(), bad)).status, JSON.stringify(bad)).toBe(400);
    }
    await done(owner.api("PATCH", settings(), DEFAULTS));
  });

  // Last, because it takes the org away.
  it("and everything else here ends while the org is suspended", async () => {
    const made = await sent(owner, { toUserId: mia.id });
    await done(root.api("POST", `/v1/admin/orgs/${owner.orgId}/suspend`, {}));
    expect((await root.api("PATCH", settings(), POLICY)).status).toBe(409);
    expect((await read(owner.api)).status).toBe(404);
    expect((await send(owner, { toUserId: mia.id })).status).toBe(404);
    expect((await setStatus(mia, made.id, "resolved")).status).toBe(404);
    expect((await owner.api("GET", `${org}/handoffs`)).status).toBe(404);
    expect(
      (
        await owner.api("POST", `${org}/presence`, {
          environmentId: machine.environmentId,
          threadId: "thread-1",
          state: "viewing",
        })
      ).status,
    ).toBe(404);
    await done(root.api("POST", `/v1/admin/orgs/${owner.orgId}/unsuspend`));
    await done(setStatus(mia, made.id, "resolved"));
  });
});

const SERVER = process.env.CABRICODE_TEST_POSTGRES_URL ?? "";
const MIGRATION = "20261229203339";

describe.skipIf(SERVER === "")("on a real PostgreSQL", () => {
  it("migrates a new database and one in use to the same schema, which refuses nonsense", async () => {
    const [fresh, used] = await Promise.all([
      createDatabase(SERVER),
      createDatabase(SERVER, MIGRATION),
    ]);
    const rowsOf = async ({ db }: typeof used, query: string) =>
      ((await db.execute(query)) as unknown as { rows: Array<Record<string, any>> }).rows;
    await used.db.execute(`
      insert into "user" (id, name, email) values ('u1', 'Olive', 'o@example.com'), ('u2', 'Mia', 'm@example.com');
      insert into organization (id, name, slug, created_at) values ('o1', 'Acme', 'acme', now());
      insert into cabricode_org_settings (org_id, allow_public_share_links) values ('o1', false);
    `);
    await Promise.all([fresh.upgrade(), used.upgrade()]);
    await used.upgrade();
    expect(
      await rowsOf(
        used,
        `select allow_public_share_links, allow_guest_links, max_guest_links_per_env,
           max_guest_link_hours, max_guest_permission from cabricode_org_settings`,
      ),
    ).toEqual([
      {
        allow_public_share_links: false,
        allow_guest_links: true,
        max_guest_links_per_env: null,
        max_guest_link_hours: null,
        max_guest_permission: "prompt",
      },
    ]);
    const schemaOf = (database: typeof used) =>
      rowsOf(
        database,
        `select conrelid::regclass::text as at, conname as name, pg_get_constraintdef(oid) as is
           from pg_constraint where connamespace = 'public'::regnamespace
         union all select tablename, indexname, indexdef from pg_indexes where schemaname = 'public'
         union all select table_name, column_name, data_type || is_nullable || coalesce(column_default, '')
           from information_schema.columns where table_schema = 'public' order by 1, 2, 3`,
      );
    expect(await schemaOf(used)).toEqual(await schemaOf(fresh));

    for (const set of [
      "max_guest_links_per_env = 0",
      "max_guest_links_per_env = 101",
      "max_guest_link_hours = 721",
      "max_guest_permission = 'admin'",
    ]) {
      await expect(
        used.db.execute(`update cabricode_org_settings set ${set}`),
        set,
      ).rejects.toMatchObject({ cause: { code: "23514" } });
    }
    const insert = (values: Record<string, string>) => {
      const row = {
        org_id: "'o1'",
        environment_id: "'e1'",
        thread_id: "'t1'",
        title: "'Look'",
        from_user_id: "'u1'",
        to_user_id: "'u2'",
        ...values,
      };
      return used.db.execute(
        `insert into cabricode_thread_handoffs (${Object.keys(row)}) values (${Object.values(row)})`,
      );
    };
    await insert({});
    for (const values of [
      { to_user_id: "null" },
      { to_team_id: "gen_random_uuid()" },
      { status: "'done'" },
      { title: "repeat('x', 201)" },
      { note: "repeat('x', 1001)" },
      { environment_id: "repeat('x', 192)" },
      { thread_id: "E'a\\nb'" },
    ]) {
      await expect(insert(values), JSON.stringify(values)).rejects.toMatchObject({
        cause: { code: "23514" },
      });
    }
    await used.db.execute(`delete from "user" where id = 'u2'`);
    expect(await rowsOf(used, "select id from cabricode_thread_handoffs")).toEqual([]);
    await Promise.all([fresh.drop(), used.drop()]);
  });

  it("never deadlocks while handoffs, teams, members and accounts change at once", async () => {
    const database = await createDatabase(SERVER);
    await database.upgrade();
    const busy = await startInstance({}, database.db);
    const boss = await busy.cloud.signUp("Boss");
    const base = `/v1/orgs/${boss.orgId}`;
    const admin = `/v1/admin/orgs/${boss.orgId}`;
    const box = makeMachine();
    await busy.cloud.link(boss, box);
    const outcomes: Record<number, number> = {};
    const note = async (reply: ReturnType<CloudUser["api"]>, ...allowed: Array<number>) => {
      const answered = await reply;
      const { status, text } = answered;
      outcomes[status] = (outcomes[status] ?? 0) + 1;
      expect([200, 204, ...allowed], text).toContain(status);
      return status === 200 && text ? answered.json : null;
    };
    for (let round = 0; round < 12; round++) {
      const people: Array<CloudUser> = [];
      for (const name of ["Ann", "Ben", "Cas"]) {
        const who = await busy.cloud.signUp(`${name}${round}`);
        await busy.cloud.join(boss, who, "member");
        people.push(who);
      }
      const [ann, ben, cas] = people as [CloudUser, CloudUser, CloudUser];
      await done(
        boss.api("POST", `${admin}/environments/${box.environmentId}/grants`, {
          subjectType: "role",
          subjectId: "member",
          accessLevel: "connect",
        }),
      ).catch(() => undefined);
      const team = (await done(boss.api("POST", `${admin}/teams`, { name: `T${round}` }))).json.id;
      for (const who of people) {
        await done(
          boss.api("POST", `${admin}/teams/${team}/members`, { userId: who.id, role: "member" }),
        );
      }
      const exchange = async (from: CloudUser, to: object) => {
        for (let count = 0; count < 4; count++) {
          const made = await note(
            from.api("POST", `${base}/handoffs`, {
              environmentId: box.environmentId,
              threadId: `t${count}`,
              title: "Look",
              ...to,
            }),
            401,
            404,
          );
          if (!made) return;
          await Promise.all([
            note(boss.api("PATCH", `${base}/handoffs/${made.id}`, { status: "resolved" }), 404),
            note(ben.api("PATCH", `${base}/handoffs/${made.id}`, { status: "open" }), 401, 404),
          ]);
        }
      };
      await Promise.all([
        exchange(ann, { toUserId: ben.id }),
        exchange(ben, { toUserId: ann.id }),
        exchange(cas, { toTeamId: team }),
        exchange(ann, { toTeamId: team }),
        note(boss.api("DELETE", `${admin}/teams/${team}`)),
        note(busy.root.api("DELETE", `/v1/admin/users/${ann.id}`), 409),
        note(cas.api("POST", `${base}/leave`)),
        note(boss.api("PATCH", `${admin}/settings`, { maxGuestLinkHours: round + 1 })),
      ]);
    }
    expect(outcomes[200]).toBeGreaterThan(50);
    await busy.cloud.stop();
    expect(await database.drop()).toBe(0);
  });
});
