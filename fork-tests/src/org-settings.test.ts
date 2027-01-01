/**
 * What an org decides for its people, and what holds only for a while: public links, API keys,
 * temporary access to a machine, and accounts that belong to one org alone.
 */
import {
  type Cloud,
  type CloudUser,
  type HostConnection,
  type Machine,
  makeMachine,
} from "@cabricode/cloud/testkit/cloudServer";
import * as Effect from "effect/Effect";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";

import * as EnvironmentGrants from "../../apps/cloud/src/environments/EnvironmentGrants.ts";
import { done, type Instance, PASSWORD, startInstance } from "./instance.ts";

let instance: Instance;
let cloud: Cloud;
let root: CloudUser;
/** All in the owner's org, with that org active. */
let owner: CloudUser;
let admin: CloudUser;
let member: CloudUser;
let viewer: CloudUser;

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
  admin = await newMember("Adam", "admin");
  member = await newMember("Mia");
  viewer = await newMember("Vic", "viewer");
});
afterAll(() => cloud.stop());

const setSettings = (input: object, by = owner) =>
  done(by.api("PATCH", `/v1/admin/orgs/${owner.orgId}/settings`, input));
const withKey = (key: string) => cloud.client({ authorization: `Bearer ${key}` });
const orgIdsOf = async (call: CloudUser["api"]) =>
  ((await done(call("GET", "/v1/orgs"))).json.orgs as Array<{ id: string }>).map(({ id }) => id);
const newScope = async (key: string) => {
  await done(owner.api("POST", `/v1/orgs/${owner.orgId}/issue-scopes`, { key, name: key }));
  return `/v1/issue-scopes/${key}/issues`;
};
const ISSUE = { title: "Broken", body: "", labels: [], assignees: [] };
const ISSUE_LIST = "?state=all&involvement=all&sort=created&limit=50";

describe("public links", () => {
  const share = (expiresInDays: number | null, visibility = "link") =>
    member.api("POST", `/v1/orgs/${owner.orgId}/shared-threads`, {
      environmentId: "env",
      threadId: "thread",
      title: "Fix the login",
      projectTitle: "web",
      visibility,
      expiresInDays,
      content: { version: 1, repository: null, branch: null, items: [] },
    });
  const open = async (id: string, secret?: string) =>
    (
      await cloud.client(secret ? { authorization: `Bearer ${secret}` } : {})(
        "GET",
        `/v1/shared-threads/${id}`,
      )
    ).status;

  it("last no longer than the org allows, and close where it allows none", async () => {
    const { json } = await done(share(30));
    const { id } = json.snapshot;
    const secret = new URL(json.url).hash.slice(1);
    await setSettings({ maxShareLinkDays: 1 });
    expect(await share(7)).toMatchObject({
      status: 403,
      json: { detail: "Public share links in this organization may last at most 1 day." },
    });
    await done(share(1));
    expect(await open(id, secret)).toBe(200);

    await setSettings({ allowPublicShareLinks: false }, admin);
    expect(await share(1)).toMatchObject({
      status: 403,
      json: { detail: "Public share links are disabled for this organization." },
    });
    expect(await open(id, secret)).toBe(404);
    // Its own people may still show each other, for as long as they like.
    const internal = (await done(share(null, "org"))).json.snapshot.id;
    expect(await open(internal, viewer.jwt)).toBe(200);
    expect(await open(internal)).toBe(404);

    await setSettings({ allowPublicShareLinks: true, maxShareLinkDays: null }, root);
    expect(await open(id, secret)).toBe(200);
  });
});

describe("API keys", () => {
  const create = (who: CloudUser) => who.auth("POST", "/api/auth/api-key/create", { name: "ci" });
  const REFUSAL = "Personal API keys are disabled for this organization.";

  it("are for the org's managers and superadmins alone once it says so", async () => {
    const issues = await newScope("KEYS");
    const promoted = await newMember("Sue", "viewer");
    await done(root.api("PATCH", `/v1/admin/users/${promoted.id}/role`, { role: "superadmin" }));
    const before = await Promise.all(
      [member, viewer].map(async (who) => withKey((await done(create(who))).json.key)),
    );
    for (const call of before) await done(call("GET", issues + ISSUE_LIST));

    await setSettings({ allowMemberApiKeys: false });
    for (const who of [member, viewer]) {
      expect(await create(who)).toMatchObject({ status: 403, json: { message: REFUSAL } });
    }
    for (const call of before) {
      const calls: ReadonlyArray<readonly [string, string, object?]> = [
        ["GET", issues + ISSUE_LIST],
        ["POST", issues, ISSUE],
        ["GET", `/v1/orgs/${owner.orgId}/issues/stream`],
      ];
      for (const [method, path, body] of calls) {
        expect(await call(method, path, body), path).toMatchObject({
          status: 403,
          json: { detail: REFUSAL },
        });
      }
      expect(await orgIdsOf(call)).not.toContain(owner.orgId);
    }
    for (const who of [owner, admin, promoted]) {
      const call = withKey((await done(create(who))).json.key);
      await done(call("GET", issues + ISSUE_LIST));
      expect(await orgIdsOf(call)).toContain(owner.orgId);
    }
    // Nobody lost what they do while signed in.
    await done(member.api("POST", issues, ISSUE));
    await done(viewer.api("GET", issues + ISSUE_LIST));

    // A key made with another org active is good there, and still not here.
    await activate(member, member.orgId);
    const elsewhere = withKey((await done(create(member))).json.key);
    expect(await orgIdsOf(elsewhere)).toEqual([member.orgId]);
    expect((await elsewhere("GET", issues + ISSUE_LIST)).status).toBe(403);
    await activate(member, owner.orgId);

    await setSettings({ allowMemberApiKeys: true });
    await done(elsewhere("GET", issues + ISSUE_LIST));
    await done(create(member));
  });
});

describe("temporary access", () => {
  let machine: Machine;
  let host: HostConnection;
  beforeAll(async () => {
    ({ machine, host } = await cloud.onlineMachine(owner));
    // The request every connection starts with.
    await vi.waitFor(() => expect(host.revocations).toHaveLength(1));
  });
  const grant = (who: CloudUser, expiresInHours?: number | null) =>
    owner.api(
      "POST",
      `/v1/admin/orgs/${owner.orgId}/environments/${machine.environmentId}/grants`,
      {
        subjectType: "user",
        subjectId: who.id,
        accessLevel: "operate",
        expiresInHours,
      },
    );
  const listed = async (who: CloudUser) =>
    (await done(who.api("GET", "/v1/environments"))).json.environments.length as number;
  const sweep = () =>
    cloud.run(
      EnvironmentGrants.EnvironmentGrants.pipe(
        Effect.flatMap(({ sweepExpiredGrants }) => sweepExpiredGrants),
      ),
    );

  it("ends on time everywhere, then on the machine, and is on record", async () => {
    const { json } = await done(grant(member, 2));
    expect(Date.parse(json.expiresAt) - Date.parse(json.createdAt)).toBe(2 * 3_600_000);
    const call = await cloud.dpopClient(member);
    const paths = ["status", "connect"].map(
      (action) => `/v1/environments/${machine.environmentId}/${action}`,
    );
    expect(await listed(member)).toBe(1);
    for (const path of paths) {
      const [reply] = await Promise.all([call(path), host.answerCloud(machine)]);
      expect(reply.status, reply.text).toBe(200);
    }

    host.revocations.length = 0;
    await cloud.db.execute(
      `update cabricode_environment_grants set expires_at = now() where id = '${json.id}'`,
    );
    // No sweep has run: the time alone decides.
    expect(await listed(member)).toBe(0);
    for (const path of paths) expect((await call(path)).status).toBe(403);
    expect(host.revocations).toEqual([]);

    await sweep();
    expect(host.revocations).toMatchObject([{ actorUserId: member.id }]);
    const [entry] = await instance.audit("environment_grant.expired");
    expect(entry).toMatchObject({
      orgId: owner.orgId,
      actorUserId: null,
      targetId: machine.environmentId,
      metadata: { grantId: json.id, subjectId: member.id, accessLevel: "operate" },
    });
    await sweep();
    expect(await instance.audit("environment_grant.expired")).toHaveLength(1);
    // Asking again works, with the old one out of the way.
    await done(grant(member, 2));
    expect(await listed(member)).toBe(1);
  });

  it("is the only kind there is once the org sets a limit", async () => {
    await setSettings({ defaultGrantMaxHours: 8 });
    for (const hours of [undefined, null, 9]) {
      expect(await grant(viewer, hours), String(hours)).toMatchObject({
        status: 403,
        json: { detail: expect.stringContaining("within 8 hours") },
      });
    }
    await done(grant(viewer, 8));
    await setSettings({ defaultGrantMaxHours: null });
    expect((await done(grant(viewer))).json.expiresAt).toBeNull();
  });
});

describe("sandbox-only sharing", () => {
  const environmentPath = ({ environmentId }: Machine) =>
    `/v1/admin/orgs/${owner.orgId}/environments/${environmentId}`;
  const grant = (on: Machine, subjectType: string, subjectId: string, accessLevel: string) =>
    owner.api("POST", `${environmentPath(on)}/grants`, { subjectType, subjectId, accessLevel });
  const online = async () => {
    const { machine, host } = await cloud.onlineMachine(owner);
    // The request every connection starts with.
    await vi.waitFor(() => expect(host.revocations).toHaveLength(1));
    host.revocations.length = 0;
    return { machine, host };
  };
  const ACTIONS = ["status", "connect"];
  const enters = async (
    who: CloudUser,
    { machine, host }: { readonly machine: Machine; readonly host: HostConnection },
  ) => {
    const call = await cloud.dpopClient(who);
    for (const action of ACTIONS) {
      const path = `/v1/environments/${machine.environmentId}/${action}`;
      const [reply] = await Promise.all([call(path), host.answerCloud(machine)]);
      expect(reply.status, `${who.email} ${action}: ${reply.text}`).toBe(200);
    }
    expect(await listed(who)).toContain(machine.environmentId);
  };
  const isKeptOut = async (who: CloudUser, { environmentId }: Machine) => {
    const call = await cloud.dpopClient(who);
    for (const action of ACTIONS) {
      const reply = await call(`/v1/environments/${environmentId}/${action}`);
      expect(reply.status, `${who.email} ${action}`).toBe(403);
    }
    expect(await listed(who)).not.toContain(environmentId);
  };
  const listed = async (who: CloudUser) =>
    (
      (await done(who.api("GET", "/v1/environments"))).json.environments as Array<{
        environmentId: string;
      }>
    ).map(({ environmentId }) => environmentId);
  const pending = ({ environmentId }: Machine) =>
    instance.rows(
      `select actor, reason from cabricode_pending_actor_revocations where environment_id = '${environmentId}'`,
    );

  it("leaves a machine to its owner and its readers, until it is off again", async () => {
    const shared = await online();
    const readOnly = await online();
    const offline = makeMachine();
    await cloud.link(owner, offline);
    const orgOwned = await online();
    await done(
      owner.api("PATCH", `${environmentPath(orgOwned.machine)}/ownership`, {
        ownershipMode: "org",
        ownerUserId: admin.id,
      }),
    );
    const [byName, byTeam, byRole] = [
      await newMember("Nina"),
      await newMember("Theo"),
      await newMember("Ravi", "admin"),
    ];
    const org = `/v1/admin/orgs/${owner.orgId}`;
    const team = (await done(owner.api("POST", `${org}/teams`, { name: "Web" }))).json.id;
    await done(owner.api("POST", `${org}/teams/${team}/members`, { userId: byTeam.id }));

    // Off, as it is for every org that never touched it: each level opens the machine.
    expect((await done(owner.api("GET", `${org}/settings`))).json).toMatchObject({
      enforceSandboxOnlySharing: false,
    });
    await done(grant(shared.machine, "user", byName.id, "operate"));
    await done(grant(shared.machine, "team", team, "operate"));
    await done(grant(shared.machine, "role", "admin", "admin"));
    await done(grant(shared.machine, "user", viewer.id, "connect"));
    await done(grant(readOnly.machine, "user", viewer.id, "connect"));
    await done(grant(offline, "user", byName.id, "operate"));
    await done(grant(orgOwned.machine, "user", byName.id, "admin"));
    for (const who of [byName, byTeam, byRole, viewer, owner]) await enters(who, shared);
    for (const who of [byName, admin]) await enters(who, orgOwned);

    for (const { host } of [shared, readOnly, orgOwned]) host.revocations.length = 0;
    await setSettings({ enforceSandboxOnlySharing: true }, admin);
    // Every grantee's sessions ended where someone could run things, and nowhere else.
    for (const { machine, host } of [shared, orgOwned]) {
      expect(host.revocations).toHaveLength(1);
      expect(host.revocations[0]).not.toHaveProperty("actorUserId");
      expect(await pending(machine)).toEqual([]);
    }
    expect(readOnly.host.revocations).toEqual([]);
    expect(await pending(offline)).toEqual([
      { actor: "all-grantees", reason: "org.settings_updated" },
    ]);
    expect((await instance.audit("org.settings_updated"))[0]).toMatchObject({
      actorUserId: admin.id,
      metadata: { enforceSandboxOnlySharing: { from: false, to: true } },
    });

    for (const who of [byName, byTeam, byRole]) await isKeptOut(who, shared.machine);
    await isKeptOut(byName, orgOwned.machine);
    await isKeptOut(byName, offline);
    for (const who of [owner, viewer]) await enters(who, shared);
    await enters(viewer, readOnly);
    // Also an owner whom the machine itself knows only as a grantee.
    await enters(admin, orgOwned);

    // What is on already ends nobody's sessions again.
    await setSettings({ enforceSandboxOnlySharing: true });
    expect(shared.host.revocations).toHaveLength(1);

    for (const [type, id] of [
      ["user", member.id],
      ["team", team],
      ["role", "member"],
    ] as const) {
      for (const level of ["operate", "admin"]) {
        expect(await grant(readOnly.machine, type, id, level), `${type} ${level}`).toMatchObject({
          status: 403,
          json: { detail: expect.stringContaining("sandbox-only sharing") },
        });
      }
    }
    await isKeptOut(member, readOnly.machine);
    await done(grant(readOnly.machine, "user", member.id, "connect"));
    await enters(member, readOnly);
    // Whoever could operate it may be given read access instead.
    await done(grant(shared.machine, "user", byName.id, "connect"));
    await enters(byName, shared);

    await setSettings({ enforceSandboxOnlySharing: false });
    await enters(byTeam, shared);
    await done(grant(readOnly.machine, "user", member.id, "operate"));
    await enters(member, readOnly);
  });

  it("is not skipped for a machine that a sandbox's provisioner named", async () => {
    const { machine } = await online();
    await setSettings({ enforceSandboxOnlySharing: true });
    await cloud.db.execute(
      `insert into cabricode_sandbox_instances
         (id, org_id, requested_by_user_id, label, environment_id, status,
          idle_expires_at, max_expires_at, last_activity_at)
       values ('sandbox-only', '${owner.orgId}', '${owner.id}', 'Box', '${machine.environmentId}', 'running',
         now() + interval '1 hour', now() + interval '1 hour', now())`,
    );
    expect((await grant(machine, "user", member.id, "operate")).status).toBe(403);
    await setSettings({ enforceSandboxOnlySharing: false });
    await done(grant(machine, "user", member.id, "operate"));
  });

  it("is each org's own, and for its managers to set", async () => {
    const other = await cloud.signUp("Otto");
    const guest = await cloud.signUp("Gus");
    await cloud.join(other, guest, "member");
    await setSettings({ enforceSandboxOnlySharing: true });
    const machine = makeMachine();
    await cloud.link(other, machine);
    await done(
      other.api(
        "POST",
        `/v1/admin/orgs/${other.orgId}/environments/${machine.environmentId}/grants`,
        {
          subjectType: "user",
          subjectId: guest.id,
          accessLevel: "operate",
        },
      ),
    );
    await activate(guest, other.orgId);
    expect(await listed(guest)).toContain(machine.environmentId);
    for (const who of [member, viewer, other]) {
      const path = `/v1/admin/orgs/${owner.orgId}/settings`;
      const reply = await who.api("PATCH", path, { enforceSandboxOnlySharing: false });
      expect([403, 404], who.email).toContain(reply.status);
    }
    expect(
      (await done(owner.api("GET", `/v1/admin/orgs/${owner.orgId}/settings`))).json,
    ).toMatchObject({ enforceSandboxOnlySharing: true });
    await setSettings({ enforceSandboxOnlySharing: false });
  });
});

describe("an account made for an org", () => {
  it("lives in that one alone", async () => {
    const email = "guest@example.com";
    const input = { email, name: "Guest", password: PASSWORD };
    const issues = await newScope("GUEST");
    await done(root.api("POST", "/v1/admin/users", { ...input, orgId: owner.orgId }));
    const guest = await instance.signIn(email);
    const { session } = (await done(guest.auth("GET", "/api/auth/get-session"))).json;
    expect(session.activeOrganizationId).toBe(owner.orgId);

    await done(guest.api("POST", issues, ISSUE));
    expect((await done(guest.api("GET", issues + ISSUE_LIST))).json.items).toHaveLength(1);
    const machine = makeMachine();
    await cloud.link(guest, machine);
    // Also when no org is active, such as after a request from the command line.
    await cloud.db.execute(
      `update session set active_organization_id = null where user_id = '${guest.id}'`,
    );
    const second = makeMachine();
    await cloud.link(guest, second);
    const links = await instance.rows(
      `select distinct org_id from cabricode_environment_links where owner_user_id = '${guest.id}'`,
    );
    expect(links).toEqual([{ org_id: owner.orgId }]);
    expect(await orgIdsOf(guest.api)).toEqual([owner.orgId]);
  });
});
