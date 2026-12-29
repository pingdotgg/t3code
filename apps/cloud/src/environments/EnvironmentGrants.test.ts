import { and, eq, sql } from "drizzle-orm";
import { decodeJwt } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { member, user } from "../persistence/auth-schema.ts";
import { auditLogs, environmentGrants } from "../persistence/schema.ts";
import {
  type Cloud,
  type CloudUser,
  type HostConnection,
  type Machine,
  makeMachine,
  startCloud,
} from "../testkit/cloudServer.ts";

let cloud: Cloud;
let owner: CloudUser;
let outsider: CloudUser;
let machine: Machine;
let host: HostConnection;
beforeAll(async () => {
  cloud = await startCloud({ allowPublicSignup: true });
  [owner, outsider] = (await Promise.all(["Olive", "Oscar"].map((name) => cloud.signUp(name)))) as [
    CloudUser,
    CloudUser,
  ];
  ({ machine, host } = await cloud.onlineMachine(owner));
});
afterAll(() => cloud.stop());

const activate = async (who: CloudUser, organizationId: string) => {
  const reply = await who.auth("POST", "/api/auth/organization/set-active", { organizationId });
  expect(reply.status).toBe(200);
};
/** Someone in the owner's org, with that org active. */
const newMember = async (name: string, role = "member") => {
  const who = await cloud.signUp(name);
  await cloud.join(owner, who, role);
  await activate(who, owner.orgId);
  return who;
};
const grantsPath = () =>
  `/v1/admin/orgs/${owner.orgId}/environments/${machine.environmentId}/grants`;
const grant = async (subjectType: string, subjectId: string, accessLevel = "connect") => {
  const reply = await owner.api("POST", grantsPath(), { subjectType, subjectId, accessLevel });
  expect(reply.status, reply.text).toBe(200);
  return reply.json.id as string;
};
const revoke = async (id: string) =>
  expect((await owner.api("DELETE", `${grantsPath()}/${id}`)).status).toBe(204);
const listed = async (who: CloudUser) =>
  (
    (await who.api("GET", "/v1/environments")).json.environments as Array<{ environmentId: string }>
  ).map(({ environmentId }) => environmentId);
const removeFromOrg = async (who: CloudUser) => {
  const [row] = await cloud.db
    .select()
    .from(member)
    .where(and(eq(member.organizationId, owner.orgId), eq(member.userId, who.id)));
  const removed = await owner.api("DELETE", `/v1/admin/orgs/${owner.orgId}/members/${row!.id}`);
  expect(removed.status).toBe(204);
};

const statusPath = () => `/v1/environments/${machine.environmentId}/status`;
const connectPath = () => `/v1/environments/${machine.environmentId}/connect`;
type Call = Awaited<ReturnType<Cloud["dpopClient"]>>;
const reach = async (call: Call, path: string) =>
  (await Promise.all([call(path), host.answerCloud(machine)]))[0];
const expectRefused = async (call: Call) => {
  for (const path of [statusPath(), connectPath()]) {
    const reply = await call(path);
    expect(reply.status).toBe(403);
    expect(reply.json.reason).toBe("environment_link_not_found");
  }
};

describe("a grant to a user", () => {
  it("opens the machine to them alone, until it is revoked", async () => {
    const mia = await newMember("Mia");
    const max = await newMember("Max");
    const call = await cloud.dpopClient(mia);
    expect(await listed(mia)).toEqual([]);
    await expectRefused(call);

    const id = await grant("user", mia.id, "operate");
    expect(await listed(mia)).toEqual([machine.environmentId]);
    expect((await reach(call, statusPath())).json.status).toBe("online");
    expect((await reach(call, connectPath())).json.credential).toBe("pairing-credential");
    expect(await listed(max)).toEqual([]);
    await expectRefused(await cloud.dpopClient(max));

    // Shown with the org it belongs to.
    await activate(mia, mia.orgId);
    expect(await listed(mia)).toEqual([]);
    await activate(mia, owner.orgId);

    await revoke(id);
    expect(await listed(mia)).toEqual([]);
    await expectRefused(call);
  });

  it("names the owner to the machine and the real person to the audit log", async () => {
    const guest = await newMember("Gail");
    await grant("user", guest.id, "connect");
    const call = await cloud.dpopClient(guest);
    const answer = async () => {
      const open = await host.next("http.open");
      await host.next("http.end", open.streamId);
      const chunk = await host.next("http.chunk", open.streamId);
      const body = Buffer.from(chunk.data).toString();
      host.respond(open.streamId, machine.answerCloud(open.path, body), [
        ["content-type", "application/json"],
      ]);
      return decodeJwt(JSON.parse(body).proof);
    };
    const [connected, asked] = await Promise.all([call(connectPath()), answer()]);
    expect(connected.status).toBe(200);
    expect(asked).toMatchObject({
      sub: owner.id,
      actorUserId: guest.id,
      actorDisplayName: "Gail",
      grantAccessLevel: "connect",
    });
    expect(JSON.stringify(asked)).not.toContain(guest.email);
    const callAsOwner = await cloud.dpopClient(owner);
    const [, askedByOwner] = await Promise.all([callAsOwner(connectPath()), answer()]);
    expect(askedByOwner).toMatchObject({ sub: owner.id, actorUserId: owner.id });
    expect(askedByOwner).not.toHaveProperty("grantAccessLevel");

    const connects = () =>
      cloud.db
        .select()
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.action, "environment.connect.granted"),
            eq(auditLogs.actorUserId, guest.id),
          ),
        );
    expect(await connects()).toMatchObject([
      {
        orgId: owner.orgId,
        targetType: "environment",
        targetId: machine.environmentId,
        ipAddress: expect.any(String),
        metadata: { accessLevel: "connect", ownerUserId: owner.id },
      },
    ]);
    // The owner's own connects are not grants, and a refused one is not a connect.
    await reach(await cloud.dpopClient(owner), connectPath());
    const [forged] = await Promise.all([
      call(connectPath()),
      host.answerCloud(machine, { requestNonce: "older" }),
    ]);
    expect(forged.status).toBe(502);
    expect(await connects()).toHaveLength(1);
  });

  it("holds until it expires, whether or not anything has cleaned it up", async () => {
    const guest = await newMember("Tim");
    const call = await cloud.dpopClient(guest);
    const id = await grant("user", guest.id);
    const lasts = (interval: string) =>
      cloud.db
        .update(environmentGrants)
        .set({ expiresAt: sql`now() + ${interval}::interval` })
        .where(eq(environmentGrants.id, id));
    await lasts("1 hour");
    expect(await listed(guest)).toEqual([machine.environmentId]);
    expect((await reach(call, connectPath())).status).toBe(200);
    await lasts("-1 second");
    expect(await listed(guest)).toEqual([]);
    await expectRefused(call);
    expect((await owner.api("DELETE", `${grantsPath()}/${id}`)).status).toBe(204);
  });

  it("ends with the membership, and does not come back with it", async () => {
    const leaver = await newMember("Lee");
    const call = await cloud.dpopClient(leaver);
    await grant("user", leaver.id);
    expect(await listed(leaver)).toEqual([machine.environmentId]);
    await removeFromOrg(leaver);
    expect(await listed(leaver)).toEqual([]);
    await expectRefused(call);
    await cloud.join(owner, leaver, "member");
    await activate(leaver, owner.orgId);
    expect(await listed(leaver)).toEqual([]);

    // The same when the membership ends in a way that revokes no grant.
    await grant("user", leaver.id);
    expect(await listed(leaver)).toEqual([machine.environmentId]);
    await cloud.db
      .delete(member)
      .where(and(eq(member.organizationId, owner.orgId), eq(member.userId, leaver.id)));
    await expectRefused(call);
    await cloud.join(owner, leaver, "member");
    await expectRefused(call);
    await grant("user", leaver.id);
    expect((await reach(call, statusPath())).json.status).toBe("online");
  });

  it("ends with a ban, whether or not their sessions ended too", async () => {
    const banned = await newMember("Ben");
    await grant("user", banned.id);
    const call = await cloud.dpopClient(banned);
    expect((await reach(call, statusPath())).status).toBe(200);
    // Straight in the database, so the session is still there.
    await cloud.db.update(user).set({ banned: true }).where(eq(user.id, banned.id));
    expect((await call(statusPath())).status).toBe(401);
    expect((await call(connectPath())).status).toBe(401);
    expect((await banned.api("GET", "/v1/environments")).status).toBe(401);
  });
});

describe("a grantee's credential", () => {
  const expectWithheld = async (call: Call, forge: object) => {
    const [reply] = await Promise.all([call(connectPath()), host.answerCloud(machine, forge)]);
    expect(reply).toMatchObject({ status: 502, json: { reason: "endpoint_response_invalid" } });
  };

  it("is withheld unless the machine signed for exactly that person and level", async () => {
    const guest = await newMember("Gwen");
    await grant("user", guest.id, "operate");
    const call = await cloud.dpopClient(guest);
    // What a machine from before grantees answers, with the owner's own access.
    await expectWithheld(call, { actorUserId: undefined, grantAccessLevel: undefined });
    await expectWithheld(call, { actorUserId: undefined });
    await expectWithheld(call, { grantAccessLevel: undefined });
    await expectWithheld(call, { actorUserId: owner.id });
    await expectWithheld(call, { grantAccessLevel: "admin" });
    expect((await reach(call, connectPath())).status).toBe(200);
    // The owner still reaches such a machine.
    const callAsOwner = await cloud.dpopClient(owner);
    const [own] = await Promise.all([
      callAsOwner(connectPath()),
      host.answerCloud(machine, { actorUserId: undefined }),
    ]);
    expect(own.status).toBe(200);
  });

  it("is withheld when their access changed while the machine answered", async () => {
    const guest = await newMember("Greg");
    const connects = () =>
      cloud.db
        .select()
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.action, "environment.connect.granted"),
            eq(auditLogs.actorUserId, guest.id),
          ),
        );
    const changes: ReadonlyArray<readonly [string, (id: string) => Promise<unknown>]> = [
      ["revoked", revoke],
      ["another level", () => grant("user", guest.id, "admin")],
      ["signed out", () => guest.auth("POST", "/api/auth/sign-out", {})],
      ["banned", () => cloud.db.update(user).set({ banned: true }).where(eq(user.id, guest.id))],
    ];
    for (const [name, change] of changes) {
      const id = await grant("user", guest.id, "connect");
      const call = await cloud.dpopClient(guest);
      const pending = call(connectPath());
      const open = await host.next("http.open");
      await host.next("http.end", open.streamId);
      const chunk = await host.next("http.chunk", open.streamId);
      await change(id);
      const answer = machine.answerCloud(open.path, Buffer.from(chunk.data).toString());
      host.respond(open.streamId, answer, [["content-type", "application/json"]]);
      const reply = await pending;
      expect(reply.status, name).toBe(403);
      expect(reply.text, name).not.toContain("pairing-credential");
      if (name === "signed out") {
        const again = await cloud.client({ origin: "http://app.test" })(
          "POST",
          "/api/auth/sign-in/email",
          { email: guest.email, password: "correct horse battery" },
        );
        const token = again.headers["set-auth-token"] as string;
        Object.assign(guest, await cloud.signedIn(token, guest.id, guest.email));
      }
    }
    expect(await connects()).toEqual([]);
  });
});

describe("a grant to a role", () => {
  it("follows who holds the role now", async () => {
    const vic = await newMember("Vic", "viewer");
    const mel = await newMember("Mel");
    const call = await cloud.dpopClient(vic);
    const id = await grant("role", "viewer");
    // A viewer cannot link machines to the org, but sees what is shared there.
    expect(await listed(vic)).toEqual([machine.environmentId]);
    expect((await reach(call, statusPath())).status).toBe(200);
    expect((await reach(call, connectPath())).status).toBe(200);
    expect(await listed(mel)).toEqual([]);
    await expectRefused(await cloud.dpopClient(mel));

    const setRole = (role: string) =>
      cloud.db
        .update(member)
        .set({ role })
        .where(and(eq(member.organizationId, owner.orgId), eq(member.userId, vic.id)));
    await setRole("member");
    await expectRefused(call);
    await setRole("member, viewer");
    expect((await reach(call, statusPath())).status).toBe(200);
    // Someone with that role in another org has nothing here.
    await cloud.db.update(member).set({ role: "viewer" }).where(eq(member.userId, outsider.id));
    await expectRefused(await cloud.dpopClient(outsider));
    await revoke(id);
    await expectRefused(call);
    expect(await listed(vic)).toEqual([]);
  });

  it("gives the highest of several levels", async () => {
    const both = await newMember("Bo");
    await grant("user", both.id, "admin");
    const roleGrant = await grant("role", "member", "connect");
    await reach(await cloud.dpopClient(both), connectPath());
    const [entry] = await cloud.db
      .select()
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.action, "environment.connect.granted"),
          eq(auditLogs.actorUserId, both.id),
        ),
      );
    expect(entry!.metadata).toMatchObject({ accessLevel: "admin" });
    await revoke(roleGrant);
  });
});

describe("a granted environment", () => {
  it("cannot be replaced by another member's machine of the same id", async () => {
    const grantee = await newMember("Gus");
    const mallory = await newMember("Mallory");
    await grant("user", grantee.id);
    await cloud.link(mallory, makeMachine(machine.environmentId));
    const shown = (await grantee.api("GET", "/v1/environments")).json.environments;
    expect(shown).toHaveLength(1);
    expect(shown[0].label).toBe(machine.descriptor.label);
    const status = await reach(await cloud.dpopClient(grantee), statusPath());
    expect(status.json).toMatchObject({ status: "online", descriptor: machine.descriptor });
    // Mallory reaches their own, which gives them nothing of the owner's.
    const own = await (await cloud.dpopClient(mallory))(statusPath());
    expect(own.json).toMatchObject({ status: "offline" });
  });

  it("is out of reach once its owner cannot vouch for it", async () => {
    const lender = await newMember("Lena");
    const borrower = await newMember("Bob");
    const lent = makeMachine();
    await cloud.link(lender, lent);
    const path = `/v1/admin/orgs/${owner.orgId}/environments/${lent.environmentId}/grants`;
    const granted = await owner.api("POST", path, {
      subjectType: "user",
      subjectId: borrower.id,
      accessLevel: "admin",
    });
    expect(granted.status).toBe(200);
    expect(await listed(borrower)).toEqual([lent.environmentId]);
    await cloud.db.update(user).set({ banned: true }).where(eq(user.id, lender.id));
    expect(await listed(borrower)).toEqual([]);
    await cloud.db.update(user).set({ banned: false }).where(eq(user.id, lender.id));
    expect(await listed(borrower)).toEqual([lent.environmentId]);
    await cloud.db.execute(
      sql`update organization set suspended_at = now() where id = ${owner.orgId}`,
    );
    expect(await listed(borrower)).toEqual([]);
    await cloud.db.execute(
      sql`update organization set suspended_at = null where id = ${owner.orgId}`,
    );
  });
});
