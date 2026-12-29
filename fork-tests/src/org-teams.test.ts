/**
 * Teams of an org, and machines shared with a whole team: who may set them up, whom a grant to a
 * team lets in and for how long, and that nobody keeps access after leaving one.
 */
import {
  type Cloud,
  type CloudUser,
  type HostConnection,
  type Machine,
  makeMachine,
} from "@cabricode/cloud/testkit/cloudServer";
import * as Effect from "effect/Effect";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import * as EnvironmentGrants from "../../apps/cloud/src/environments/EnvironmentGrants.ts";
import { done, type Instance, startInstance } from "./instance.ts";

const NOBODY = "00000000-0000-4000-8000-000000000000";

let instance: Instance;
let cloud: Cloud;
let root: CloudUser;
/** Owner and admin of one org, and the owner of another. */
let owner: CloudUser;
let admin: CloudUser;
let outsider: CloudUser;

const activate = (who: CloudUser, organizationId: string) =>
  done(who.api("PUT", "/v1/account/active-org", { organizationId }));
const newMember = async (name: string, role = "member") => {
  const who = await cloud.signUp(name);
  await cloud.join(owner, who, role);
  await activate(who, owner.orgId);
  return who;
};
beforeAll(async () => {
  instance = await startInstance();
  ({ cloud, root } = instance);
  owner = await cloud.signUp("Olive");
  outsider = await cloud.signUp("Oscar");
  admin = await newMember("Adam", "admin");
});
afterAll(() => cloud.stop());

const teamsPath = (orgId = owner.orgId) => `/v1/admin/orgs/${orgId}/teams`;
const memberPath = (teamId: string, who: { readonly id: string }) =>
  `${teamsPath()}/${teamId}/members/${who.id}`;
const addTo = (teamId: string, who: { readonly id: string }, by = owner, role?: string) =>
  by.api("POST", `${teamsPath()}/${teamId}/members`, { userId: who.id, role });
let made = 0;
const newTeam = async (...members: ReadonlyArray<CloudUser>): Promise<string> => {
  const { id } = (await done(owner.api("POST", teamsPath(), { name: `Team ${++made}` }))).json;
  for (const who of members) await done(addTo(id, who));
  return id;
};
const membersOf = async (teamId: string) =>
  (await done(owner.api("GET", `${teamsPath()}/${teamId}/members`))).json.members;
const orgMemberPath = async (who: CloudUser) => {
  const [row] = await instance.rows(
    `select id from member where organization_id = '${owner.orgId}' and user_id = '${who.id}'`,
  );
  return `/v1/admin/orgs/${owner.orgId}/members/${row!.id}`;
};
const teamRowsOf = (who: CloudUser) =>
  instance.rows(`select * from cabricode_team_members where user_id = '${who.id}'`);
const audited = async (action: string, targetId: string) =>
  (await instance.audit(action)).filter((entry) => entry.targetId === targetId);

const grantsPath = (machine: Machine) =>
  `/v1/admin/orgs/${owner.orgId}/environments/${machine.environmentId}/grants`;
const give = (
  machine: Machine,
  subjectType: string,
  subjectId: string,
  accessLevel = "connect",
  by = owner,
  expiresInHours: number | null = null,
) => by.api("POST", grantsPath(machine), { subjectType, subjectId, accessLevel, expiresInHours });
const listed = async (who: CloudUser): Promise<ReadonlyArray<string>> =>
  (await done(who.api("GET", "/v1/environments"))).json.environments.map(
    ({ environmentId }: { environmentId: string }) => environmentId,
  );
const connect = async (who: CloudUser, machine: Machine, host: HostConnection) => {
  const call = await cloud.dpopClient(who);
  const [reply] = await Promise.all([
    call(`/v1/environments/${machine.environmentId}/connect`),
    host.answerCloud(machine),
  ]);
  return reply;
};
const refused = async (who: CloudUser, machine: Machine) => {
  expect(await listed(who)).not.toContain(machine.environmentId);
  const call = await cloud.dpopClient(who);
  for (const operation of ["status", "connect"]) {
    expect((await call(`/v1/environments/${machine.environmentId}/${operation}`)).status).toBe(403);
  }
};
/** A machine that has answered the request every connection starts with. */
const onlineMachine = async (who = owner) => {
  const online = await cloud.onlineMachine(who);
  await vi.waitFor(() => expect(online.host.revocations).toHaveLength(1));
  online.host.revocations.length = 0;
  return online;
};
const revokedOn = (host: HostConnection) =>
  host.revocations.map(({ actorUserId }) => actorUserId ?? "every grantee");
const pendingOn = async (machine: Machine) =>
  (
    await instance.rows(
      `select actor, reason from cabricode_pending_actor_revocations where environment_id = '${machine.environmentId}'`,
    )
  ).map(({ actor, reason }) => [actor, reason]);

describe("a team", () => {
  it("is made, changed and deleted by the org's managers, under a slug of its own", async () => {
    for (const [index, by] of [owner, admin, root].entries()) {
      const name = `Équipe Web ${index}`;
      const input = { name, description: "Runs the site" };
      const { json: team } = await done(by.api("POST", teamsPath(), input));
      expect(team).toMatchObject({
        orgId: owner.orgId,
        name,
        slug: `equipe-web-${index}`,
        description: "Runs the site",
        memberCount: 0,
      });
      const path = `${teamsPath()}/${team.id}`;
      const slug = `web-${index}`;
      expect((await done(by.api("PATCH", path, { name: "Web" }))).json).toMatchObject({
        name: "Web",
        slug: team.slug,
        description: "Runs the site",
      });
      const changed = (
        await done(by.api("PATCH", path, { slug: ` Web ${index}! `, description: null }))
      ).json;
      expect(changed).toMatchObject({ name: "Web", slug, description: null });
      // Nothing to change is no change, so it leaves no entry.
      expect((await done(by.api("PATCH", path, { slug }))).json).toEqual(changed);
      expect((await done(by.api("GET", teamsPath()))).json.teams).toContainEqual(changed);
      expect((await by.api("DELETE", path)).status).toBe(204);
      expect((await by.api("DELETE", path)).status).toBe(404);

      const entry = { orgId: owner.orgId, actorUserId: by.id };
      expect(await audited("team.created", team.id)).toMatchObject([
        { ...entry, metadata: { name, slug: team.slug } },
      ]);
      expect(await audited("team.updated", team.id)).toMatchObject([
        { ...entry, metadata: { slug: { from: team.slug, to: slug }, description: { to: null } } },
        { ...entry, metadata: { name: { from: name, to: "Web" } } },
      ]);
      expect(await audited("team.deleted", team.id)).toMatchObject([
        { ...entry, metadata: { name: "Web", slug, removedMembers: 0, revokedGrants: 0 } },
      ]);
    }
  });

  it("shares its slug with no other of its org, and with any elsewhere", async () => {
    const create = (by: CloudUser, input: object) => by.api("POST", teamsPath(by.orgId), input);
    await done(create(owner, { name: "Platform" }));
    await done(create(outsider, { name: "Platform" }));
    expect(await create(owner, { name: "platform!" })).toMatchObject({
      status: 409,
      json: { detail: expect.stringContaining('"platform"') },
    });
    const { json: other } = await done(create(owner, { name: "Platform", slug: "Platform 2" }));
    expect(other.slug).toBe("platform-2");
    const patch = (input: object) => owner.api("PATCH", `${teamsPath()}/${other.id}`, input);
    expect((await patch({ slug: "PLATFORM" })).status).toBe(409);
    expect((await patch({ slug: "!!" })).status).toBe(400);
    // Nothing in this name can go into a slug, so it needs one.
    expect((await create(owner, { name: "日本" })).status).toBe(400);
    expect((await done(create(owner, { name: "日本", slug: "japan" }))).json.name).toBe("日本");
    const both = await Promise.all([1, 2].map(() => create(owner, { name: "Twins" })));
    expect(both.map(({ status }) => status).toSorted()).toEqual([200, 409]);
    await expect(
      cloud.db.execute(
        `insert into cabricode_teams (org_id, name, slug) values ('${owner.orgId}', 'x', 'platform')`,
      ),
    ).rejects.toMatchObject({ cause: { code: "23505" } });
  });

  it("takes members of its own org alone", async () => {
    const [mia, vic] = [await newMember("Mia"), await newMember("Vic", "viewer")];
    const team = await newTeam();
    expect((await done(addTo(team, mia, admin, "lead"))).json).toMatchObject({
      userId: mia.id,
      email: mia.email,
      orgRole: "member",
      role: "lead",
    });
    expect((await done(addTo(team, vic))).json).toMatchObject({
      orgRole: "viewer",
      role: "member",
    });
    expect((await addTo(team, mia)).status).toBe(409);
    for (const stranger of [outsider, root, { id: NOBODY }]) {
      expect((await addTo(team, stranger)).status).toBe(404);
    }
    expect((await addTo(team, mia, owner, "boss")).status).toBe(400);
    for (const missing of [NOBODY, "not-a-uuid"]) {
      expect((await addTo(missing, vic)).status).toBe(404);
      expect((await owner.api("GET", `${teamsPath()}/${missing}/members`)).status).toBe(404);
      expect((await owner.api("PATCH", `${teamsPath()}/${missing}`, { name: "x" })).status).toBe(
        404,
      );
    }

    const setRole = (who: { readonly id: string }, role: string) =>
      admin.api("PATCH", memberPath(team, who), { role });
    expect((await setRole(vic, "lead")).status).toBe(204);
    expect((await setRole(vic, "lead")).status).toBe(204);
    expect((await setRole(outsider, "lead")).status).toBe(404);
    expect((await membersOf(team)).map(({ role }: { role: string }) => role)).toEqual([
      "lead",
      "lead",
    ]);
    expect((await admin.api("DELETE", memberPath(team, mia))).status).toBe(204);
    expect((await admin.api("DELETE", memberPath(team, mia))).status).toBe(404);
    expect(await membersOf(team)).toMatchObject([{ userId: vic.id }]);
    const { teams } = (await done(owner.api("GET", teamsPath()))).json;
    expect(teams.find(({ id }: { id: string }) => id === team).memberCount).toBe(1);

    expect(await audited("team.member_added", team)).toMatchObject([
      { actorUserId: owner.id, metadata: { userId: vic.id, role: "member" } },
      { actorUserId: admin.id, metadata: { userId: mia.id, role: "lead" } },
    ]);
    // Once: the second time changed nothing.
    expect(await audited("team.member_role_changed", team)).toMatchObject([
      { actorUserId: admin.id, metadata: { userId: vic.id, from: "member", to: "lead" } },
    ]);
    expect(await audited("team.member_removed", team)).toMatchObject([
      { actorUserId: admin.id, metadata: { userId: mia.id, role: "lead" } },
    ]);
    await expect(
      cloud.db.execute(
        `insert into cabricode_team_members (team_id, user_id, role) values ('${team}', '${mia.id}', 'boss')`,
      ),
    ).rejects.toMatchObject({ cause: { code: "23514" } });
  });

  it("does not change while its org is suspended", async () => {
    const boss = await cloud.signUp("Boss");
    const path = teamsPath(boss.orgId);
    const { id } = (await done(boss.api("POST", path, { name: "Web" }))).json;
    await done(boss.api("POST", `${path}/${id}/members`, { userId: boss.id }));
    await done(root.api("POST", `/v1/admin/orgs/${boss.orgId}/suspend`, {}));
    for (const [method, suffix, body] of [
      ["POST", "", { name: "New" }],
      ["PATCH", `/${id}`, { name: "New" }],
      ["DELETE", `/${id}`],
      ["POST", `/${id}/members`, { userId: boss.id }],
      ["PATCH", `/${id}/members/${boss.id}`, { role: "lead" }],
      ["DELETE", `/${id}/members/${boss.id}`],
    ] as const) {
      expect((await root.api(method, path + suffix, body)).status, method + suffix).toBe(409);
    }
    expect((await done(root.api("GET", path))).json.teams).toMatchObject([
      { name: "Web", memberCount: 1 },
    ]);
  });
});

describe("a grant to a team", () => {
  let machine: Machine;
  let host: HostConnection;
  beforeAll(async () => {
    ({ machine, host } = await onlineMachine());
  });
  beforeEach(() => {
    host.revocations.length = 0;
  });

  it("opens a machine to whoever is in the team, over its live tunnel", async () => {
    const [ann, ben] = [await newMember("Ann"), await newMember("Ben")];
    const team = await newTeam(ann);
    await refused(ann, machine);
    // A uuid in capitals is the same uuid.
    const { json: grant } = await done(give(machine, "team", team.toUpperCase(), "operate"));
    expect(grant).toMatchObject({ subjectType: "team", subjectId: team, accessLevel: "operate" });
    expect(grant.subjectLabel).toMatch(/^Team \d+$/u);
    expect(await connect(ann, machine, host)).toMatchObject({
      status: 200,
      json: { credential: "pairing-credential" },
    });
    await refused(ben, machine);
    await done(addTo(team, ben));
    expect((await connect(ben, machine, host)).status).toBe(200);

    await done(owner.api("PATCH", `${teamsPath()}/${team}`, { name: "Renamed" }));
    const { grants } = (await done(owner.api("GET", grantsPath(machine)))).json;
    expect(grants).toMatchObject([{ id: grant.id, subjectLabel: "Renamed" }]);
    // The next one replaces it.
    const { json: next } = await done(give(machine, "team", team));
    expect((await owner.api("DELETE", `${grantsPath(machine)}/${grant.id}`)).status).toBe(404);
    expect((await owner.api("DELETE", `${grantsPath(machine)}/${next.id}`)).status).toBe(204);
    await refused(ann, machine);
  });

  it("counts beside those to the person and their role, and the highest wins", async () => {
    const pia = await newMember("Pia", "viewer");
    const [first, second] = [await newTeam(pia), await newTeam(pia)];
    const levelOf = async () => {
      expect((await connect(pia, machine, host)).status).toBe(200);
      const [entry] = (await instance.audit("environment.connect.granted")).filter(
        ({ actorUserId }) => actorUserId === pia.id,
      );
      return entry!.metadata.accessLevel;
    };
    const subjects = { user: pia.id, role: "viewer", team: first };
    const levels = ["connect", "operate", "admin"];
    for (const highest of ["user", "role", "team"] as const) {
      const others = Object.keys(subjects).filter((type) => type !== highest);
      const order = [others[0]!, others[1]!, highest] as Array<keyof typeof subjects>;
      const ids: Array<string> = [];
      for (const [index, type] of order.entries()) {
        ids.push((await done(give(machine, type, subjects[type], levels[index]))).json.id);
        expect(await levelOf(), `${type} of ${order}`).toBe(levels[index]);
      }
      for (const [index, id] of ids.entries()) {
        expect(await levelOf()).toBe("admin");
        expect(
          (await owner.api("DELETE", `${grantsPath(machine)}/${id}`)).status,
          order[index],
        ).toBe(204);
      }
      await refused(pia, machine);
    }
    await done(give(machine, "team", first, "connect"));
    await done(give(machine, "team", second, "operate"));
    expect(await levelOf()).toBe("operate");
    for (const team of [first, second]) await done(owner.api("DELETE", `${teamsPath()}/${team}`));
  });

  it("never reaches into another org, whatever the database says", async () => {
    const theirs = (await done(outsider.api("POST", teamsPath(outsider.orgId), { name: "Spies" })))
      .json.id;
    const eve = await newMember("Eve");
    await cloud.join(outsider, eve, "member");
    for (const who of [outsider, eve]) {
      await done(
        outsider.api("POST", `${teamsPath(outsider.orgId)}/${theirs}/members`, { userId: who.id }),
      );
    }
    expect((await give(machine, "team", theirs)).status).toBe(404);
    // A row that no handler would write.
    await cloud.db.execute(
      `insert into cabricode_environment_grants (org_id, environment_id, subject_type, subject_id, access_level)
       values ('${owner.orgId}', '${machine.environmentId}', 'team', '${theirs}', 'admin')`,
    );
    await activate(eve, owner.orgId);
    for (const who of [outsider, eve]) await refused(who, machine);
    await cloud.db.execute(
      `delete from cabricode_environment_grants where subject_id = '${theirs}'`,
    );
  });

  it("ends on time, then on the machine for every grantee", async () => {
    const tim = await newMember("Tim");
    const team = await newTeam(tim);
    const { json } = await done(give(machine, "team", team, "operate", owner, 2));
    expect(Date.parse(json.expiresAt) - Date.parse(json.createdAt)).toBe(2 * 3_600_000);
    expect((await connect(tim, machine, host)).status).toBe(200);
    await cloud.db.execute(
      `update cabricode_environment_grants set expires_at = now() where id = '${json.id}'`,
    );
    // No sweep has run: the time alone decides.
    await refused(tim, machine);
    expect(revokedOn(host)).toEqual([]);
    await cloud.run(
      EnvironmentGrants.EnvironmentGrants.pipe(
        Effect.flatMap(({ sweepExpiredGrants }) => sweepExpiredGrants),
      ),
    );
    expect(revokedOn(host)).toEqual(["every grantee"]);
    expect(await audited("environment_grant.expired", machine.environmentId)).toMatchObject([
      { metadata: { grantId: json.id, subjectType: "team", subjectId: team } },
    ]);
  });

  it("gives nobody more than they may give away", async () => {
    const [lender, friend] = [await newMember("Lena"), await newMember("Fred")];
    const lent = makeMachine();
    await cloud.link(lender, lent);
    const [theirs, withAdmin, withOwner] = [
      await newTeam(friend),
      await newTeam(admin),
      await newTeam(owner),
    ];
    const status = async (...input: Parameters<typeof give>) => (await give(...input)).status;
    // An owner's machine, on an admin's word.
    expect(await status(machine, "team", theirs, "connect", admin)).toBe(403);
    // Someone else's, to oneself.
    expect(await status(lent, "team", withAdmin, "connect", admin)).toBe(403);
    expect(await status(lent, "team", withOwner, "connect", owner)).toBe(403);
    expect(
      await instance.rows(
        `select id from cabricode_environment_grants where subject_id in ('${theirs}', '${withAdmin}', '${withOwner}')`,
      ),
    ).toEqual([]);

    // Nor by joining after granting it.
    expect(await status(lent, "team", theirs, "connect", admin)).toBe(200);
    for (const by of [admin, owner]) {
      expect(await addTo(theirs, by, by)).toMatchObject({
        status: 403,
        json: { detail: expect.stringContaining("someone else's machine") },
      });
    }
    await refused(admin, lent);
    expect(await listed(friend)).toContain(lent.environmentId);
    // Another administrator decides that, as with a grant to the person.
    await done(addTo(theirs, admin, owner));
    expect(await listed(admin)).toContain(lent.environmentId);
    // One's own machine is no one else's.
    const own = await newTeam();
    expect(await status(machine, "team", own)).toBe(200);
    await done(addTo(own, owner, owner));
    await done(owner.api("DELETE", `${teamsPath()}/${own}`));
    // Whoever only linked it sees which team has access, and can end that.
    const { grants } = (await done(lender.api("GET", grantsPath(lent)))).json;
    expect(grants).toMatchObject([{ subjectLabel: expect.stringMatching(/^Team/u) }]);
    expect((await lender.api("DELETE", `${grantsPath(lent)}/${grants[0].id}`)).status).toBe(204);
    await refused(friend, lent);
  });
});

describe("access through a team ends at once", () => {
  /** Two machines of the team, one of them offline, and one that is not the team's. */
  const share = async (...members: ReadonlyArray<CloudUser>) => {
    const team = await newTeam(...members);
    const [online, other] = [await onlineMachine(), await onlineMachine()];
    const offline = makeMachine();
    await cloud.link(owner, offline);
    const { id } = (await done(give(online.machine, "team", team, "operate"))).json;
    await done(give(offline, "team", team));
    for (const who of members) {
      expect((await connect(who, online.machine, online.host)).status).toBe(200);
    }
    return { team, online, other, offline, grantId: id as string };
  };

  it("for whoever leaves the team, and only for them", async () => {
    const [ivy, jon] = [await newMember("Ivy"), await newMember("Jon")];
    const { team, online, other, offline } = await share(ivy, jon);
    online.host.onRevoke = { ended: 1 };
    expect((await admin.api("DELETE", memberPath(team, ivy))).status).toBe(204);
    expect(revokedOn(online.host)).toEqual([ivy.id]);
    expect(revokedOn(other.host)).toEqual([]);
    expect(await pendingOn(online.machine)).toEqual([]);
    expect(await pendingOn(offline)).toEqual([[ivy.id, "team.member_removed"]]);
    expect(
      await audited("environment.sessions_revoked", online.machine.environmentId),
    ).toMatchObject([
      { actorUserId: admin.id, metadata: { actorUserId: ivy.id, revoked: 1, delivered: true } },
    ]);
    await refused(ivy, online.machine);
    expect((await connect(jon, online.machine, online.host)).status).toBe(200);
  });

  it("when its grant is revoked", async () => {
    const kim = await newMember("Kim");
    const { online, offline, grantId } = await share(kim);
    expect((await owner.api("DELETE", `${grantsPath(online.machine)}/${grantId}`)).status).toBe(
      204,
    );
    expect(revokedOn(online.host)).toEqual(["every grantee"]);
    expect(await pendingOn(offline)).toEqual([]);
    await refused(kim, online.machine);
    expect(await listed(kim)).toEqual([offline.environmentId]);
  });

  it("when the team is deleted, with every grant to it", async () => {
    const lou = await newMember("Lou");
    const { team, online, other, offline } = await share(lou);
    expect((await admin.api("DELETE", `${teamsPath()}/${team}`)).status).toBe(204);
    expect(revokedOn(online.host)).toEqual(["every grantee"]);
    expect(revokedOn(other.host)).toEqual([]);
    expect(await pendingOn(offline)).toEqual([["all-grantees", "team.deleted"]]);
    expect(await listed(lou)).toEqual([]);
    await refused(lou, online.machine);
    expect(await teamRowsOf(lou)).toEqual([]);
    expect(
      await instance.rows(
        `select id from cabricode_environment_grants where subject_id = '${team}' and revoked_at is null`,
      ),
    ).toEqual([]);
    expect(await audited("team.deleted", team)).toMatchObject([
      { metadata: { removedMembers: 1, revokedGrants: 2 } },
    ]);
  });

  it.each([
    [
      "is removed from the org",
      async (who: CloudUser) => owner.api("DELETE", await orgMemberPath(who)),
    ],
    ["leaves the org", (who: CloudUser) => who.api("POST", `/v1/orgs/${owner.orgId}/leave`)],
    [
      "is deprovisioned by the org's directory",
      async (who: CloudUser) => {
        const input = { orgId: owner.orgId, name: "Okta" };
        const { secret } = (await done(owner.api("POST", "/v1/admin/scim-tokens", input))).json;
        const scim = cloud.client({ authorization: `Bearer ${secret}` });
        return scim("DELETE", `/v1/scim/v2/Users/${who.id}`);
      },
    ],
  ] as const)("for whoever %s, and it does not return with them", async (_, leave) => {
    const who = await newMember(`Leaver-${++made}`);
    const { team, online, offline } = await share(who);
    // Their teams elsewhere are none of this org's business.
    const elsewhere = teamsPath(who.orgId);
    const { id: own } = (await done(who.api("POST", elsewhere, { name: "Mine" }))).json;
    await done(who.api("POST", `${elsewhere}/${own}/members`, { userId: who.id }));

    await done(leave(who));
    expect(revokedOn(online.host)).toEqual([who.id]);
    expect((await pendingOn(offline)).map(([actor]) => actor)).toEqual([who.id]);
    expect(await teamRowsOf(who)).toMatchObject([{ team_id: own }]);
    expect(await membersOf(team)).toEqual([]);
    await cloud.join(owner, who, "member");
    await activate(who, owner.orgId);
    await refused(who, online.machine);
  });

  it("for an account that is deleted", async () => {
    const gone = await newMember("Gone");
    const { team, online } = await share(gone);
    await done(root.api("DELETE", `/v1/admin/users/${gone.id}`));
    expect(revokedOn(online.host)).toEqual([gone.id]);
    expect(await teamRowsOf(gone)).toEqual([]);
    expect(await membersOf(team)).toEqual([]);
  });
});
