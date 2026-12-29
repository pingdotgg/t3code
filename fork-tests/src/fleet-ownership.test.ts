/**
 * What an org sees of its machines, and what becomes of the machines it owns when people go. The
 * first part runs the production server in its own process, linked to the production cloud; the
 * second plays the machine, for every other way out of an org.
 */
import * as NodeOS from "node:os";

import {
  type CloudUser,
  makeMachine,
  type HostConnection,
} from "@cabricode/cloud/testkit/cloudServer";
import type { CabriCodeAdminEnvironment } from "@t3tools/contracts/cabricodeAdmin";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";

import {
  type Host,
  makeBrowser,
  type SecureCloud,
  startHost,
  startSecureCloud,
} from "../../apps/server/testkit/CabriCodeHost.ts";
import serverPackage from "../../apps/server/package.json" with { type: "json" };
import { done, type Instance, startInstance } from "./instance.ts";

const SLOW = 60_000;
/** Tunnels are checked again every 15 seconds, which must not pass for closing them at once. */
const AT_ONCE = { timeout: 10_000, interval: 100 };
const POLICY = { schemaVersion: 1, organization: "Acme", limits: { webhookTasks: false } };

type Cloud = SecureCloud["cloud"];
const rowsOf =
  (cloud: Cloud) =>
  async (query: string): Promise<Array<Record<string, any>>> =>
    ((await cloud.db.execute(query)) as { rows: Array<Record<string, any>> }).rows;
const memberPath = async (cloud: Cloud, orgId: string, who: CloudUser) => {
  const [row] = await rowsOf(cloud)(
    `select id from member where organization_id = '${orgId}' and user_id = '${who.id}'`,
  );
  return `/v1/admin/orgs/${orgId}/members/${row!.id}`;
};
const environment = async (who: CloudUser, environmentId: string, query = "") =>
  (
    (await done(who.api("GET", `/v1/admin/environments${query}`))).json
      .environments as ReadonlyArray<CabriCodeAdminEnvironment>
  ).find((row) => row.environmentId === environmentId);

describe("a machine that runs the production server", () => {
  let secure: SecureCloud;
  let cloud: Cloud;
  let host: Host;
  let root: CloudUser;
  /** Owns the org. Lin, one of its admins, links the machine. */
  let owner: CloudUser;
  let linker: CloudUser;
  let heir: CloudUser;
  let guest: CloudUser;

  const activate = (who: CloudUser) =>
    done(who.auth("POST", "/api/auth/organization/set-active", { organizationId: owner.orgId }));
  const newMember = async (name: string, role: string) => {
    const who = await cloud.signUp(name);
    await cloud.join(owner, who, role);
    await activate(who);
    return who;
  };
  const org = () => `/v1/admin/orgs/${owner.orgId}`;
  const setOwnership = (by: CloudUser, input: object) =>
    by.api("PATCH", `${org()}/environments/${host.environmentId}/ownership`, input);
  const grant = async (by: CloudUser, subjectType: string, subjectId: string, level: string) =>
    done(
      by.api("POST", `${org()}/environments/${host.environmentId}/grants`, {
        subjectType,
        subjectId,
        accessLevel: level,
      }),
    );
  const askFor = async (who: CloudUser, browser = makeBrowser(cloud, secure.publicOrigin)) =>
    (await cloud.dpopClient(who, browser.key))(`/v1/environments/${host.environmentId}/connect`);
  const enter = async (who: CloudUser) => {
    const browser = makeBrowser(cloud, secure.publicOrigin);
    const reply = await askFor(who, browser);
    expect(reply.status, reply.text).toBe(200);
    const machine = browser.dial(reply.json.endpoint.httpBaseUrl);
    const session = await machine.redeem(reply.json.credential);
    expect(session.status, session.text).toBe(200);
    const token = session.json.access_token as string;
    const rpc = await machine.openRpc(token);
    let open = true;
    void rpc.closed.then(() => (open = false));
    const readSession = async () =>
      (await machine.request("GET", "/api/auth/session", { token })).json as {
        authenticated: boolean;
        permissions?: ReadonlyArray<string>;
      };
    return { machine, token, rpc, isOpen: () => open, readSession };
  };
  type Visit = Awaited<ReturnType<typeof enter>>;
  const isEnded = async (visit: Visit, who: CloudUser) => {
    await expect.poll(visit.isOpen, AT_ONCE).toBe(false);
    expect((await visit.readSession()).authenticated).toBe(false);
    expect([403, 404]).toContain((await askFor(who)).status);
    await visit.rpc.close();
  };
  const shown = () => environment(owner, host.environmentId);

  beforeAll(async () => {
    secure = await startSecureCloud();
    ({ cloud } = secure);
    root = await cloud.signUp("Root");
    await cloud.db.execute(`update "user" set role = 'superadmin' where id = '${root.id}'`);
    owner = await cloud.signUp("Olive");
    linker = await newMember("Lin", "admin");
    heir = await newMember("Adam", "admin");
    guest = await newMember("Mia", "member");
    host = await startHost(secure);
    await host.link(linker);
    await vi.waitFor(async () => expect((await askFor(linker)).status).toBe(200), AT_ONCE);
  }, SLOW);
  afterAll(async () => {
    await host?.goOffline();
    await secure?.stop();
  }, SLOW);

  it("says what it runs as soon as it is connected", async () => {
    await expect.poll(async () => (await shown())?.lastHeartbeatAt, AT_ONCE).toBeTruthy();
    const row = (await shown())!;
    expect(row).toMatchObject({
      ownerUserId: linker.id,
      ownershipMode: "personal",
      serverVersion: serverPackage.version,
      osPlatform: HostProcess.Platform.defaultValue(),
      hostname: NodeOS.hostname(),
      policyFingerprint: null,
      policyOrganization: null,
      policyCompliance: "no_policy",
    });
    expect(row.activeProviders).toEqual(expect.arrayContaining(["claudeAgent", "codex"]));
    await done(owner.api("PUT", `${org()}/policy`, { document: POLICY }));
    expect(await shown()).toMatchObject({
      policyCompliance: "unmanaged",
      expectedPolicyFingerprint: expect.stringMatching(/^[0-9a-f]{12}$/u),
    });
  });

  it(
    "outlives everyone who had it, once the org owns it",
    async () => {
      const team = (await done(owner.api("POST", `${org()}/teams`, { name: "Web" }))).json.id;
      await done(owner.api("POST", `${org()}/teams/${team}/members`, { userId: guest.id }));
      await grant(owner, "team", team, "operate");
      const [linkers, guests] = [await enter(linker), await enter(guest)];
      const promoted = await done(setOwnership(owner, { ownershipMode: "org" }));
      expect(promoted.json).toMatchObject({ ownershipMode: "org", ownerUserId: linker.id });
      // Nobody lost it, so nobody is disconnected.
      expect([linkers.isOpen(), guests.isOpen()]).toEqual([true, true]);

      // Whoever linked it is removed. The machine still knows only them.
      await done(owner.api("DELETE", await memberPath(cloud, owner.orgId, linker)));
      await isEnded(linkers, linker);
      expect(await shown()).toMatchObject({
        ownerUserId: owner.id,
        ownershipMode: "org",
        online: true,
        activeGrantCount: 1,
      });
      expect(guests.isOpen()).toBe(true);
      await (await enter(guest)).rpc.close();

      // Its new owner is a stranger to it, so not even they can change the link or pair devices.
      const owners = await enter(owner);
      const { permissions } = await owners.readSession();
      expect(permissions).toContain("environment:maintain");
      expect(permissions!.filter((scope) => /^(access|relay):/u.test(scope))).toEqual([]);

      // Back with a grant, whoever linked it has that and no more.
      await cloud.join(owner, linker, "member");
      expect([403, 404]).toContain((await askFor(linker)).status);
      await grant(owner, "user", linker.id, "connect");
      const again = await enter(linker);
      expect((await again.readSession()).permissions).toEqual(["orchestration:read"]);
      const pairing = await again.machine.request("POST", "/api/auth/pairing-token", {
        token: again.token,
        body: {},
      });
      expect(pairing.status).toBe(403);

      const moved = await done(setOwnership(owner, { ownerUserId: heir.id }));
      expect(moved.json).toMatchObject({ ownerUserId: heir.id, ownershipMode: "org" });
      await isEnded(owners, owner);
      const heirs = await enter(heir);

      // It restarts with what it stored when it was linked.
      await host.goOffline();
      await host.start();
      await vi.waitFor(async () => {
        const reply = await askFor(guest);
        expect(reply.status, reply.text).toBe(200);
      }, AT_ONCE);
      const returned = await enter(linker);

      await done(root.api("DELETE", `/v1/admin/users/${linker.id}`));
      await expect.poll(returned.isOpen, AT_ONCE).toBe(false);
      expect((await returned.readSession()).authenticated).toBe(false);
      await done(root.api("POST", `/v1/admin/users/${heir.id}/ban`, {}));
      await expect.poll(async () => (await shown())?.ownerUserId, AT_ONCE).toBe(owner.id);
      expect((await heirs.readSession()).authenticated).toBe(false);
      expect(await shown()).toMatchObject({ online: true, ownershipMode: "org" });
      const last = await enter(guest);
      expect((await last.readSession()).permissions).toContain("orchestration:operate");
      await Promise.all(
        [guests, again, heirs, returned, last].map((visit) => visit.rpc.close().catch(() => {})),
      );
    },
    2 * SLOW,
  );
});

describe("the machines of an org", () => {
  let instance: Instance;
  let owner: CloudUser;
  let admin: CloudUser;
  let member: CloudUser;
  let outsider: CloudUser;

  const org = () => `/v1/admin/orgs/${owner.orgId}`;
  const newMember = async (name: string, role: string) => {
    const who = await instance.cloud.signUp(name);
    await instance.cloud.join(owner, who, role);
    await done(who.api("PUT", "/v1/account/active-org", { organizationId: owner.orgId }));
    return who;
  };
  const setOwnership = (by: CloudUser, environmentId: string, input: object) =>
    by.api("PATCH", `${org()}/environments/${environmentId}/ownership`, input);
  const report = (credential: string, environmentId: string, posture: object = {}) =>
    instance.cloud.client({ authorization: `Bearer ${credential}` })(
      "POST",
      `/v1/environments/${environmentId}/posture`,
      {
        serverVersion: "1.2.3",
        osPlatform: "linux",
        hostname: "build-1",
        policyFingerprint: null,
        policyOrganization: null,
        activeProviders: ["codex"],
        ...posture,
      },
    );
  const isUp = (host: HostConnection) =>
    Promise.race([host.closed.then(() => false), Promise.resolve(true)]);

  beforeAll(async () => {
    instance = await startInstance();
    owner = await instance.cloud.signUp("Olive");
    outsider = await instance.cloud.signUp("Oscar");
    admin = await newMember("Adam", "admin");
    member = await newMember("Mia", "member");
  });
  afterAll(() => instance.cloud.stop());

  it("are compared with the policy the org publishes now", async () => {
    const { cloud, root } = instance;
    const machine = makeMachine();
    const { environmentCredential } = await cloud.link(owner, machine);
    const compliance = async () =>
      (await environment(owner, machine.environmentId))!.policyCompliance;
    expect(await compliance()).toBe("no_policy");
    const policy = `${org()}/policy`;
    await done(owner.api("PUT", policy, { document: POLICY }));
    expect(await compliance()).toBe("unknown");
    expect(await environment(owner, machine.environmentId)).toMatchObject({
      serverVersion: null,
      hostname: null,
      activeProviders: [],
      lastHeartbeatAt: null,
    });
    await done(report(environmentCredential, machine.environmentId));
    expect(await compliance()).toBe("unmanaged");
    const { fingerprint } = (await done(owner.api("GET", policy))).json.policy;
    const loaded = { policyFingerprint: fingerprint, policyOrganization: "Acme" };
    await done(report(environmentCredential, machine.environmentId, loaded));
    expect(await environment(owner, machine.environmentId)).toMatchObject({
      ...loaded,
      policyCompliance: "compliant",
      expectedPolicyFingerprint: fingerprint,
      serverVersion: "1.2.3",
      osPlatform: "linux",
      hostname: "build-1",
      activeProviders: ["codex"],
    });
    const limits = { webhookTasks: false, telemetry: false };
    await done(owner.api("PUT", policy, { document: { ...POLICY, limits } }));
    expect(await compliance()).toBe("drift");

    const { json } = await done(
      owner.api("POST", "/v1/admin/tokens", {
        orgId: owner.orgId,
        name: "SIEM",
        scopes: ["environments:read"],
      }),
    );
    const siem = cloud.client({ authorization: `Bearer ${json.token}` });
    for (const api of [owner.api, admin.api, root.api, siem]) {
      const ids = async (query: string) =>
        (await done(api("GET", `/v1/admin/environments?${query}`))).json.environments.map(
          (row: CabriCodeAdminEnvironment) => row.environmentId,
        );
      expect(await ids("policyCompliance=drift")).toEqual([machine.environmentId]);
      expect(await ids("policyCompliance=drift&ownershipMode=personal")).toEqual([
        machine.environmentId,
      ]);
      expect(await ids("policyCompliance=compliant")).toEqual([]);
      expect(await ids(`orgId=${owner.orgId}&ownershipMode=org`)).toEqual([]);
      expect((await api("GET", "/v1/admin/environments?policyCompliance=fine")).status).toBe(400);
    }
    const path = `${org()}/environments/${machine.environmentId}/ownership`;
    expect((await siem("PATCH", path, { ownershipMode: "org" })).status).toBe(401);
    await done(owner.api("DELETE", policy));
    expect(await compliance()).toBe("no_policy");
  });

  it("report for themselves alone, and nothing but short plain text", async () => {
    const { cloud } = instance;
    const [machine, other] = [makeMachine(), makeMachine()];
    const { environmentCredential } = await cloud.link(owner, machine);
    const theirs = await cloud.link(outsider, other);
    const { environmentId } = machine;
    for (const credential of [theirs.environmentCredential, owner.jwt]) {
      expect((await report(credential, environmentId)).status).toBe(403);
    }
    expect((await report("t3env_made_up", environmentId)).status).toBe(401);
    for (const posture of [
      { hostname: "a\0b" },
      { hostname: "a".repeat(254) },
      { serverVersion: "" },
      { policyFingerprint: "/etc/policy.json" },
      { activeProviders: Array.from({ length: 33 }, (_, index) => `provider-${index}`) },
    ]) {
      expect((await report(environmentCredential, environmentId, posture)).status).toBe(400);
    }
    expect(await environment(owner, environmentId)).toMatchObject({ lastHeartbeatAt: null });
    await done(owner.api("DELETE", `/v1/admin/environments/${environmentId}`));
    expect((await report(environmentCredential, environmentId)).status).toBe(401);
  });

  it("change hands only through those who may, and to those who can look after them", async () => {
    const { cloud, root } = instance;
    const [owners, admins] = [makeMachine(), makeMachine()];
    await cloud.link(owner, owners);
    await cloud.link(admin, admins);
    const deputy = await newMember("Dee", "admin");
    const statusOf = async (by: CloudUser, machine: typeof owners, input: object) =>
      (await setOwnership(by, machine.environmentId, input)).status;
    const promote = { ownershipMode: "org" };
    // An admin has no say over a machine of an owner.
    for (const input of [promote, { ownershipMode: "personal" }, { ownerUserId: deputy.id }]) {
      expect(await statusOf(admin, owners, input)).toBe(403);
    }
    // Both manage only an org of their own.
    expect(await statusOf(member, admins, promote)).toBe(404);
    expect(await statusOf(outsider, admins, promote)).toBe(404);
    expect(await statusOf(owner, makeMachine(), promote)).toBe(404);
    expect(await statusOf(owner, admins, {})).toBe(400);
    expect(await statusOf(owner, admins, { ownershipMode: "shared" })).toBe(400);
    expect(await statusOf(owner, admins, { ownerUserId: outsider.id })).toBe(404);
    expect(await statusOf(owner, admins, { ownerUserId: member.id })).toBe(400);
    // Taking a machine is access that someone else would have to give.
    for (const [by, machine] of [
      [deputy, admins],
      [owner, admins],
    ] as const) {
      expect(await statusOf(by, machine, { ownerUserId: by.id })).toBe(403);
    }
    expect((await instance.audit("environment.ownership_updated")).length).toBe(0);

    expect(await statusOf(deputy, admins, promote)).toBe(200);
    expect(await statusOf(owner, admins, promote)).toBe(200);
    expect(await statusOf(root, admins, { ownerUserId: deputy.id })).toBe(200);
    expect(await instance.audit("environment.ownership_updated")).toMatchObject([
      {
        actorUserId: root.id,
        orgId: owner.orgId,
        targetId: admins.environmentId,
        metadata: {
          previousOwnershipMode: "org",
          ownershipMode: "org",
          previousOwnerUserId: admin.id,
          ownerUserId: deputy.id,
        },
      },
      // The second promotion changed nothing.
      {
        actorUserId: deputy.id,
        metadata: { previousOwnershipMode: "personal", ownershipMode: "org" },
      },
    ]);

    // Whoever linked it first cannot take its address back with another machine.
    await expect(cloud.link(admin, makeMachine(admins.environmentId))).rejects.toThrow(
      "environment_key_mismatch",
    );
    await done(root.api("POST", `/v1/admin/users/${admin.id}/ban`, {}));
    expect(await statusOf(owner, admins, { ownerUserId: admin.id })).toBe(400);
    await done(root.api("POST", `/v1/admin/users/${admin.id}/unban`));
    admin = await instance.signIn(admin.email);

    await done(root.api("POST", `${org()}/suspend`, {}));
    expect(await statusOf(root, admins, { ownershipMode: "personal" })).toBe(409);
    await done(root.api("POST", `${org()}/unsuspend`));
  });

  const scimDelete = async (who: CloudUser, orgId: string | null) => {
    const { json } = await done(
      instance.root.api("POST", "/v1/admin/scim-tokens", { orgId, name: "Okta" }),
    );
    return instance.cloud.client({ authorization: `Bearer ${json.secret}` })(
      "DELETE",
      `/v1/scim/v2/Users/${who.id}`,
    );
  };
  const WAYS_OUT: Record<string, (who: CloudUser) => ReturnType<CloudUser["api"]>> = {
    "are removed": async (who) =>
      owner.api("DELETE", await memberPath(instance.cloud, owner.orgId, who)),
    leave: (who) => who.api("POST", `/v1/orgs/${owner.orgId}/leave`),
    "are banned": (who) => instance.root.api("POST", `/v1/admin/users/${who.id}/ban`, {}),
    "are deleted": (who) => instance.root.api("DELETE", `/v1/admin/users/${who.id}`),
    "are deprovisioned by the org's directory": (who) => scimDelete(who, owner.orgId),
    "are deprovisioned by the instance's directory": (who) => scimDelete(who, null),
  };

  it.each(Object.keys(WAYS_OUT))("stay with the org when their owners %s", async (way) => {
    const { cloud, rows } = instance;
    const who = await newMember(`Lin-${Object.keys(WAYS_OUT).indexOf(way)}`, "admin");
    const [shared, own] = [await cloud.onlineMachine(who), await cloud.onlineMachine(who)];
    const { environmentId } = shared.machine;
    await done(setOwnership(owner, environmentId, { ownershipMode: "org" }));
    for (const [subjectType, subjectId] of [
      ["user", member.id],
      ["role", "viewer"],
      ["user", who.id],
    ]) {
      await done(
        owner.api("POST", `${org()}/environments/${environmentId}/grants`, {
          subjectType,
          subjectId,
          accessLevel: "connect",
        }),
      );
    }

    await done(WAYS_OUT[way]!(who));
    // Their own machine goes as it always did.
    expect(await own.host.closed).toBe(4403);
    expect(await isUp(shared.host)).toBe(true);
    expect(await environment(owner, environmentId)).toMatchObject({
      ownerUserId: owner.id,
      ownershipMode: "org",
      online: true,
    });
    const link = `select host_subject_user_id from cabricode_environment_links
      where environment_id = '${environmentId}' and revoked_at is null`;
    expect(await rows(link)).toEqual([{ host_subject_user_id: who.id }]);
    const grants = `select subject_id from cabricode_environment_grants
      where environment_id = '${environmentId}' and revoked_at is null order by subject_id`;
    expect((await rows(grants)).map(({ subject_id }) => subject_id)).toEqual(
      [member.id, "viewer"].toSorted(),
    );
    // Only their sessions end, in the name the machine knows.
    const named = shared.host.revocations.filter(({ actorUserId }) => actorUserId !== undefined);
    expect(named).toMatchObject([{ sub: who.id, actorUserId: who.id }]);
    // Besides the sweep each connection starts with.
    expect(
      shared.host.revocations.every((proof) => proof.actorUserId ?? proof.keepAwaitingApproval),
    ).toBeTruthy();
    expect(
      (await instance.audit("environment.ownership_reassigned")).filter(
        ({ targetId }) => targetId === environmentId,
      ),
    ).toMatchObject([
      {
        orgId: owner.orgId,
        metadata: { previousOwnerUserId: who.id, ownerUserId: owner.id },
      },
    ]);
    // It keeps the credential it has.
    await done(report(shared.linked.environmentCredential, environmentId));
    shared.host.disconnect();
  });

  it("go to an admin without another owner, and end like any other without either", async () => {
    const { cloud, root } = instance;
    const boss = await cloud.signUp("Bea");
    const clerk = await cloud.signUp("Clem");
    const helper = await cloud.signUp("Hal");
    await cloud.join(boss, clerk, "member");
    await cloud.join(boss, helper, "admin");
    const { machine, host } = await cloud.onlineMachine(boss);
    const path = `/v1/admin/orgs/${boss.orgId}/environments/${machine.environmentId}/ownership`;
    await done(boss.api("PATCH", path, { ownershipMode: "org" }));
    // Bans spare no owner, unlike removals.
    await done(root.api("POST", `/v1/admin/users/${boss.id}/ban`, {}));
    expect(await environment(root, machine.environmentId)).toMatchObject({
      ownerUserId: helper.id,
      online: true,
    });
    await done(root.api("POST", `/v1/admin/users/${helper.id}/ban`, {}));
    expect(await host.closed).toBe(4403);
    expect(await environment(root, machine.environmentId)).toMatchObject({
      ownerUserId: helper.id,
      online: false,
    });
  });

  it("can be linked again by their new owner, who then has them in full", async () => {
    const { cloud, rows } = instance;
    const who = await newMember("Pat", "admin");
    const { machine, hostname } = await cloud.onlineMachine(who);
    await done(setOwnership(owner, machine.environmentId, { ownershipMode: "org" }));
    await done(owner.api("DELETE", await memberPath(cloud, owner.orgId, who)));
    const linked = await cloud.link(owner, machine);
    expect(new URL(linked.endpoint.httpBaseUrl).hostname).toBe(hostname);
    expect(
      await rows(
        `select owner_user_id, host_subject_user_id, ownership_mode from cabricode_environment_links
         where environment_id = '${machine.environmentId}' and revoked_at is null`,
      ),
    ).toEqual([{ owner_user_id: owner.id, host_subject_user_id: null, ownership_mode: "org" }]);
  });
});
