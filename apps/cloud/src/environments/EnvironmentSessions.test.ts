import { and, eq, sql } from "drizzle-orm";
import * as Effect from "effect/Effect";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { member, user } from "../persistence/auth-schema.ts";
import {
  auditLogs,
  environmentGrants,
  environmentLinks,
  pendingActorRevocations,
} from "../persistence/schema.ts";
import {
  type Cloud,
  type CloudUser,
  type HostConnection,
  type Machine,
  makeMachine,
  startCloud,
} from "../testkit/cloudServer.ts";
import { ALL_GRANTEES } from "../tunnel/Tunnel.ts";
import * as TunnelRegistry from "../tunnel/TunnelRegistry.ts";
import * as EnvironmentGrants from "./EnvironmentGrants.ts";
import * as EnvironmentSessions from "./EnvironmentSessions.ts";

let cloud: Cloud;
let root: CloudUser;
let owner: CloudUser;
let guest: CloudUser;
let machine: Machine;
let host: HostConnection;

/** A machine whose first request, which ends every grantee's sessions, is over. */
const onlineMachine = async (who: CloudUser) => {
  const online = await cloud.onlineMachine(who);
  await vi.waitFor(() => expect(online.host.revocations).toHaveLength(1));
  return online;
};
const newMember = async (name: string) => {
  const who = await cloud.signUp(name);
  await cloud.join(owner, who, "member");
  await who.auth("POST", "/api/auth/organization/set-active", { organizationId: owner.orgId });
  return who;
};
beforeAll(async () => {
  cloud = await startCloud({ allowPublicSignup: true });
  [root, owner] = (await Promise.all(["Root", "Olive"].map((name) => cloud.signUp(name)))) as [
    CloudUser,
    CloudUser,
  ];
  await cloud.db.update(user).set({ role: "superadmin" }).where(eq(user.id, root.id));
  guest = await newMember("Gail");
  ({ machine, host } = await onlineMachine(owner));
});
afterAll(() => cloud.stop());
beforeEach(() => {
  host.revocations.length = 0;
  host.onRevoke = { ended: 0 };
});

const grantsPath = (on = machine) =>
  `/v1/admin/orgs/${owner.orgId}/environments/${on.environmentId}/grants`;
const grant = async (subjectType: string, subjectId: string, accessLevel = "connect") => {
  const reply = await owner.api("POST", grantsPath(), { subjectType, subjectId, accessLevel });
  expect(reply.status, reply.text).toBe(200);
  return `${grantsPath()}/${reply.json.id}`;
};
/** Whom each request named; `ALL_GRANTEES` when it named nobody. */
const revokedOn = (connection: HostConnection) =>
  connection.revocations.map(({ actorUserId }) => actorUserId ?? ALL_GRANTEES);
const auditOf = async (on = machine) =>
  (
    await cloud.db
      .select()
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.targetId, on.environmentId),
          eq(auditLogs.action, "environment.sessions_revoked"),
        ),
      )
      .orderBy(auditLogs.createdAt)
  ).map(({ actorUserId, orgId, metadata }) => ({ actorUserId, orgId, ...metadata }));
const liveTunnel = async (on = machine) => {
  const [link] = await cloud.db
    .select()
    .from(environmentLinks)
    .where(eq(environmentLinks.environmentId, on.environmentId));
  const tunnel = await cloud.run(
    TunnelRegistry.TunnelRegistry.pipe(Effect.map(({ get }) => get(link!.endpointKey)!)),
  );
  const retry = () =>
    cloud.run(
      EnvironmentSessions.EnvironmentSessions.pipe(
        Effect.flatMap((sessions) => sessions.retryPending(link!, tunnel)),
      ),
    );
  return { retry };
};
/** What the machine has not confirmed. */
const pendingOn = async (on = machine) =>
  (
    await cloud.db
      .select()
      .from(pendingActorRevocations)
      .where(eq(pendingActorRevocations.environmentId, on.environmentId))
  ).map(({ actor, attemptCount, lastError }) => ({ actor, attemptCount, lastError }));

describe("a machine that connects", () => {
  it("first ends every grantee's sessions, which it may have been offline for", async () => {
    const fresh = await onlineMachine(owner);
    expect(fresh.host.revocations).toEqual([
      expect.objectContaining({
        iss: "http://cloud.test",
        aud: `t3-env:${fresh.machine.environmentId}`,
        sub: owner.id,
        environmentId: fresh.machine.environmentId,
        nonce: expect.any(String),
        jti: expect.any(String),
        scope: ["environment:revoke-actor"],
      }),
    ]);
    expect(revokedOn(fresh.host)).toEqual([ALL_GRANTEES]);
    expect(fresh.host.revocations[0]).toMatchObject({ keepAwaitingApproval: true });
    // Reconnecting is routine: it is on record only when it ended something.
    expect(await auditOf(fresh.machine)).toEqual([]);
    fresh.host.disconnect();
  });
});

describe("the end of a grant", () => {
  it("ends that person's sessions before the request is answered", async () => {
    const path = await grant("user", guest.id);
    expect(revokedOn(host)).toEqual([]);
    host.onRevoke = { ended: 2 };
    expect((await owner.api("DELETE", path)).status).toBe(204);
    expect(revokedOn(host)).toEqual([guest.id]);
    expect((await auditOf()).at(-1)).toEqual({
      orgId: owner.orgId,
      actorUserId: guest.id,
      revoked: 2,
      delivered: true,
    });
  });

  it("ends everyone's when it was given to a role", async () => {
    const path = await grant("role", "member");
    await owner.api("DELETE", path);
    expect(revokedOn(host)).toEqual([ALL_GRANTEES]);
    expect((await auditOf()).at(-1)).toMatchObject({ actorUserId: null, delivered: true });
  });

  it("includes being replaced by another level", async () => {
    await grant("user", guest.id, "admin");
    expect(revokedOn(host)).toEqual([]);
    const path = await grant("user", guest.id, "connect");
    expect(revokedOn(host)).toEqual([guest.id]);
    await owner.api("DELETE", path);
  });

  it("is repeated until the machine confirms it", async () => {
    const { retry } = await liveTunnel();
    expect(await pendingOn()).toEqual([]);
    host.onRevoke = { status: 500 };
    await owner.api("DELETE", await grant("user", guest.id));
    expect((await auditOf()).at(-1)).toMatchObject({
      actorUserId: guest.id,
      revoked: 0,
      delivered: false,
    });
    expect(await retry()).toBe(false);
    expect(await pendingOn()).toEqual([
      { actor: guest.id, attemptCount: 2, lastError: expect.stringMatching(/^[a-z_]+:500$/) },
    ]);
    host.onRevoke = { ended: 1 };
    expect(await retry()).toBe(true);
    expect(await pendingOn()).toEqual([]);
    expect((await auditOf()).at(-1)).toMatchObject({ revoked: 1, delivered: true });
    await retry();
    expect(revokedOn(host)).toEqual([guest.id, guest.id, guest.id]);
  });

  it("is settled by a machine too old to have grantees", async () => {
    host.onRevoke = { status: 404 };
    await owner.api("DELETE", await grant("user", guest.id));
    expect(await pendingOn()).toEqual([]);
    expect((await auditOf()).at(-1)).toMatchObject({
      revoked: 0,
      delivered: false,
      unsupported: true,
    });
  });

  it("while the machine is offline is told by name when it connects", async () => {
    const away = makeMachine();
    const linked = await cloud.link(owner, away);
    const reply = await owner.api("POST", grantsPath(away), {
      subjectType: "user",
      subjectId: guest.id,
      accessLevel: "connect",
    });
    await owner.api("DELETE", `${grantsPath(away)}/${reply.json.id}`);
    for (const expected of [[ALL_GRANTEES, guest.id], [ALL_GRANTEES]]) {
      const back = cloud.connectHost(away, linked.environmentCredential, linked.endpointRuntime!);
      await vi.waitFor(() => expect(revokedOn(back)).toEqual(expected));
      back.disconnect();
      await back.closed;
    }
  });

  it("reaches the machine even when the administrator hangs up and it does not answer", async () => {
    const path = await grant("user", guest.id);
    host.onRevoke = "silence";
    const { request } = cloud.open("DELETE", path, {
      headers: { authorization: `Bearer ${owner.jwt}` },
    });
    request.on("error", () => {});
    request.end();
    await expect.poll(() => revokedOn(host)).toEqual([guest.id]);
    request.destroy();
    await expect
      .poll(() => pendingOn(), { timeout: 6_000 })
      .toEqual([{ actor: guest.id, attemptCount: 1, lastError: "timeout" }]);
    host.onRevoke = { ended: 0 };
    const { retry } = await liveTunnel();
    expect(await retry()).toBe(true);
  });

  it("is still pending when an answer to an earlier end of it arrives", async () => {
    let answer = (_: { ended: number }) => {};
    host.onRevoke = new Promise((resolve) => (answer = resolve));
    const first = owner.api("DELETE", await grant("user", guest.id));
    await expect.poll(() => revokedOn(host)).toEqual([guest.id]);
    // The same access ends again, on a server that has no tunnel to the machine.
    await cloud.db
      .update(pendingActorRevocations)
      .set({ requestId: sql`gen_random_uuid()` })
      .where(eq(pendingActorRevocations.actor, guest.id));
    answer({ ended: 1 });
    expect((await first).status).toBe(204);
    expect(await pendingOn()).toMatchObject([{ actor: guest.id }]);
    const { retry } = await liveTunnel();
    expect(await retry()).toBe(true);
    expect(await pendingOn()).toEqual([]);
  });

  it("survives a restart, and keeps visitors out until the machine confirms it", async () => {
    const away = makeMachine();
    const linked = await cloud.link(owner, away);
    const reply = await owner.api("POST", grantsPath(away), {
      subjectType: "user",
      subjectId: guest.id,
      accessLevel: "connect",
    });
    await owner.api("DELETE", `${grantsPath(away)}/${reply.json.id}`);
    expect(await pendingOn(away)).toEqual([{ actor: guest.id, attemptCount: 0, lastError: null }]);

    const restarted = await startCloud({ allowPublicSignup: true }, cloud.db);
    try {
      let answer = (_: { ended: number }) => {};
      const back = restarted.connectHost(
        away,
        linked.environmentCredential,
        linked.endpointRuntime!,
      );
      back.onRevoke = new Promise((resolve) => (answer = resolve));
      const { hostname } = await back.next("welcome");
      const visit = restarted.send("GET", "/", { host: hostname });
      await expect.poll(() => back.revocations.length).toBe(1);
      expect(back.take("http.open")).toBeUndefined();
      answer({ ended: 0 });
      const { streamId } = await back.next("http.open");
      expect(revokedOn(back)).toEqual([ALL_GRANTEES, guest.id]);
      back.respond(streamId, "hello");
      expect((await visit).text).toBe("hello");
      expect(await pendingOn(away)).toEqual([]);
      back.disconnect();
    } finally {
      await restarted.stop();
    }
  });

  it.each([
    ["a person", () => ["user", guest.id]],
    ["a role", () => ["role", "member"]],
  ] as const)("given to %s keeps visitors out until it is confirmed", async (_, subject) => {
    const away = makeMachine();
    const linked = await cloud.link(owner, away);
    const [subjectType, subjectId] = subject();
    const reply = await owner.api("POST", grantsPath(away), {
      subjectType,
      subjectId,
      accessLevel: "connect",
    });
    await owner.api("DELETE", `${grantsPath(away)}/${reply.json.id}`);
    const back = cloud.connectHost(away, linked.environmentCredential, linked.endpointRuntime!);
    back.onRevoke = { status: 500 };
    const { hostname } = await back.next("welcome");
    const visit = await cloud.send("GET", "/", { host: hostname });
    expect(visit.status).toBe(503);
    expect(Number(visit.headers["retry-after"])).toBeGreaterThan(0);
    expect(back.take("http.open")).toBeUndefined();
    back.disconnect();
  });
});

describe("a grant that expires", () => {
  const temporary = async (subjectType: string, subjectId: string) => {
    const reply = await owner.api("POST", grantsPath(), {
      subjectType,
      subjectId,
      accessLevel: "connect",
      expiresInHours: 2,
    });
    expect(reply.status, reply.text).toBe(200);
    return reply.json as { id: string; expiresAt: string; createdAt: string };
  };
  const rowOf = async (id: string) =>
    (await cloud.db.select().from(environmentGrants).where(eq(environmentGrants.id, id)))[0]!;
  const runOut = (id: string) =>
    cloud.db
      .update(environmentGrants)
      .set({ expiresAt: sql`now() - interval '1 second'` })
      .where(eq(environmentGrants.id, id));
  const sweep = () =>
    cloud.run(
      EnvironmentGrants.EnvironmentGrants.pipe(
        Effect.flatMap(({ sweepExpiredGrants }) => sweepExpiredGrants),
      ),
    );
  const expiries = async (id: string) =>
    (
      await cloud.db
        .select()
        .from(auditLogs)
        .where(eq(auditLogs.action, "environment_grant.expired"))
    ).filter(({ metadata }) => (metadata as { grantId: string }).grantId === id);

  it("ends its holder's sessions with the next sweep, once", async () => {
    const { id, expiresAt, createdAt } = await temporary("user", guest.id);
    expect(Date.parse(expiresAt) - Date.parse(createdAt)).toBe(2 * 3_600_000);
    const forever = await grant("role", "admin");
    await sweep();
    expect((await rowOf(id)).revokedAt).toBeNull();
    expect(revokedOn(host)).toEqual([]);

    await runOut(id);
    host.onRevoke = { ended: 1 };
    await Promise.all([sweep(), sweep()]);
    expect((await rowOf(id)).revokedAt).toBeInstanceOf(Date);
    expect(revokedOn(host)).toEqual([guest.id]);
    expect(await expiries(id)).toMatchObject([
      {
        orgId: owner.orgId,
        actorUserId: null,
        targetType: "environment",
        targetId: machine.environmentId,
        metadata: { subjectType: "user", subjectId: guest.id, accessLevel: "connect" },
      },
    ]);
    expect((await auditOf()).at(-1)).toMatchObject({ actorUserId: guest.id, revoked: 1 });
    expect((await owner.api("GET", grantsPath())).json.grants).toHaveLength(1);
    await owner.api("DELETE", forever);
  });

  it("ends everyone's when it was given to a role, and waits for a machine that is away", async () => {
    const { id } = await temporary("role", "member");
    await runOut(id);
    host.onRevoke = { status: 500 };
    await sweep();
    expect(revokedOn(host)).toEqual([ALL_GRANTEES]);
    expect(await pendingOn()).toMatchObject([{ actor: ALL_GRANTEES, attemptCount: 1 }]);
    host.onRevoke = { ended: 0 };
    const { retry } = await liveTunnel();
    expect(await retry()).toBe(true);
  });
});

describe("a change to a person", () => {
  const memberPath = async (who: CloudUser) => {
    const [row] = await cloud.db
      .select()
      .from(member)
      .where(and(eq(member.organizationId, owner.orgId), eq(member.userId, who.id)));
    return `/v1/admin/orgs/${owner.orgId}/members/${row!.id}`;
  };

  it("of their role ends their sessions on the org's machines", async () => {
    const elsewhere = await onlineMachine(root);
    const reply = await owner.api("PATCH", `${await memberPath(guest)}/role`, { role: "viewer" });
    expect(reply.status).toBe(204);
    expect(revokedOn(host)).toEqual([guest.id]);
    expect(elsewhere.host.revocations).toHaveLength(1);
    elsewhere.host.disconnect();
  });

  it("who is signed out everywhere ends their sessions on every machine", async () => {
    const before = (await auditOf()).length;
    const target = await cloud.signUp("Sid");
    expect((await root.api("POST", `/v1/admin/users/${target.id}/revoke-sessions`)).status).toBe(
      204,
    );
    expect(revokedOn(host)).toEqual([target.id]);
    // They had none here, which is nothing to tell the machine's org.
    expect(await auditOf()).toHaveLength(before);
  });

  it("who is signed out everywhere loses their sessions on their own machines too", async () => {
    const target = await cloud.signUp("Sue");
    const own = await onlineMachine(target);
    own.host.onRevoke = { ended: 1 };
    await root.api("POST", `/v1/admin/users/${target.id}/revoke-sessions`);
    expect(revokedOn(own.host)).toEqual([ALL_GRANTEES, target.id]);
    expect(await auditOf(own.machine)).toMatchObject([
      { actorUserId: target.id, revoked: 1, delivered: true },
    ]);
    own.host.disconnect();
  });

  it.each(["removed", "banned"])(
    "who is %s ends theirs, and those on their machines before the tunnel closes",
    async (how) => {
      const leaver = await newMember(`Leaver-${how}`);
      const theirs = await onlineMachine(leaver);
      theirs.host.onRevoke = { ended: 1 };
      const reply =
        how === "removed"
          ? await owner.api("DELETE", await memberPath(leaver))
          : await root.api("POST", `/v1/admin/users/${leaver.id}/ban`, {});
      expect(reply.status).toBe(204);
      expect(revokedOn(host)).toEqual([leaver.id]);
      expect(await theirs.host.closed).toBe(4403);
      expect(revokedOn(theirs.host)).toEqual([ALL_GRANTEES, ALL_GRANTEES]);
      expect(theirs.host.revocations.at(-1)!.sub).toBe(leaver.id);
      expect((await auditOf(theirs.machine)).at(-1)).toMatchObject({ revoked: 1, delivered: true });
    },
  );
});

describe("a machine that leaves", () => {
  it.each([
    [
      "its owner",
      (on: Machine) => owner.api("DELETE", `/v1/client/environment-links/${on.environmentId}`),
    ],
    [
      "an administrator",
      (on: Machine) => root.api("DELETE", `/v1/admin/environments/${on.environmentId}`),
    ],
    ["another account", (on: Machine) => cloud.link(root, on)],
  ])("because of %s ends every grantee's sessions, then its tunnel", async (_by, leave) => {
    const leaving = await onlineMachine(owner);
    await leave(leaving.machine);
    expect(await leaving.host.closed).toBe(4403);
    expect(revokedOn(leaving.host)).toEqual([ALL_GRANTEES, ALL_GRANTEES]);
    // The machine still knows its old owner, and no other.
    expect(leaving.host.revocations.at(-1)!.sub).toBe(owner.id);
    expect(await auditOf(leaving.machine)).toEqual([
      expect.objectContaining({ orgId: owner.orgId, actorUserId: null, delivered: true }),
    ]);
  });

  it("offline leaves the attempt on record", async () => {
    const away = makeMachine();
    await cloud.link(owner, away);
    await owner.api("DELETE", `/v1/client/environment-links/${away.environmentId}`);
    expect(await auditOf(away)).toMatchObject([{ revoked: 0, delivered: false }]);
  });
});
