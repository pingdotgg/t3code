/**
 * What a restart of the cloud must not forget: whose access ended while their machine was away, and
 * who has already asked too often. A second server on the same database plays the restarted one.
 */
import {
  type Cloud,
  type CloudUser,
  type HostConnection,
  makeMachine,
  startCloud,
} from "@cabricode/cloud/testkit/cloudServer";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { done, type Instance, PASSWORD, startInstance } from "./instance.ts";

let instance: Instance;
let cloud: Cloud;
let restarted: Cloud;
let owner: CloudUser;
let guest: CloudUser;
beforeAll(async () => {
  instance = await startInstance();
  ({ cloud } = instance);
  restarted = await startCloud({ allowPublicSignup: true }, cloud.db);
  owner = await cloud.signUp("Olive");
  guest = await cloud.signUp("Gail");
  await cloud.join(owner, guest, "member");
});
afterAll(async () => {
  await restarted.stop();
  await cloud.stop();
});

const as = (on: Cloud, who: CloudUser) => on.client({ authorization: `Bearer ${who.jwt}` });

describe("access that ended while the machine was away", () => {
  const pendingOn = (environmentId: string) =>
    instance.rows(
      `select actor, attempt_count, request_id from cabricode_pending_actor_revocations
       where environment_id = '${environmentId}'`,
    );
  const revokedOn = (host: HostConnection) =>
    host.revocations.map(({ actorUserId }) => actorUserId ?? "every grantee");
  const toGuest = () => ({ subjectType: "user", subjectId: guest.id });
  const giveAndTake = async (environmentId: string, subject: object = toGuest()) => {
    const path = `/v1/admin/orgs/${owner.orgId}/environments/${environmentId}/grants`;
    const input = { ...subject, accessLevel: "operate" };
    const { id } = (await done(owner.api("POST", path, input))).json;
    return () => done(owner.api("DELETE", `${path}/${id}`));
  };
  /** A linked machine that was offline when the guest, or `subject`, lost their grant. */
  const awayMachine = async (subject?: object, actor = guest.id) => {
    const machine = makeMachine();
    const linked = await cloud.link(owner, machine);
    await (
      await giveAndTake(machine.environmentId, subject)
    )();
    expect(await pendingOn(machine.environmentId)).toMatchObject([{ actor, attempt_count: 0 }]);
    return {
      machine,
      connect: (to: Cloud) =>
        to.connectHost(machine, linked.environmentCredential, linked.endpointRuntime!),
    };
  };

  it("is told to it after a restart, before it serves anyone", async () => {
    const { machine, connect } = await awayMachine();
    const host = connect(restarted);
    const answer = Promise.withResolvers<{ ended: number }>();
    host.onRevoke = answer.promise;
    const { hostname } = await host.next("welcome");
    const visit = restarted.send("GET", "/", { host: hostname });
    await expect.poll(() => host.revocations.length).toBe(1);
    expect(host.take("http.open")).toBeUndefined();

    answer.resolve({ ended: 1 });
    const { path, streamId } = await host.next("http.open");
    expect(path).toBe("/");
    // By the time the visitor got through, the machine had confirmed both.
    expect(revokedOn(host)).toEqual(["every grantee", guest.id]);
    expect(await pendingOn(machine.environmentId)).toEqual([]);
    host.respond(streamId, "hello");
    expect((await visit).text).toBe("hello");
    host.disconnect();
  });

  it("stays queued when the answer is to an earlier end of it", async () => {
    const { machine, host } = await cloud.onlineMachine(owner);
    await expect.poll(() => host.revocations.length).toBe(1);
    const revoke = await giveAndTake(machine.environmentId);
    const answer = Promise.withResolvers<{ ended: number }>();
    host.onRevoke = answer.promise;
    const revoking = revoke();
    await expect.poll(() => revokedOn(host).at(-1)).toBe(guest.id);
    const [asked] = await pendingOn(machine.environmentId);
    // The same access ends again on the other server, which has no tunnel to the machine.
    await cloud.db.execute(
      `update cabricode_pending_actor_revocations set request_id = gen_random_uuid()
       where environment_id = '${machine.environmentId}'`,
    );
    answer.resolve({ ended: 1 });
    await revoking;
    const [queued] = await pendingOn(machine.environmentId);
    expect(queued!.actor).toBe(guest.id);
    expect(queued!.request_id).not.toBe(asked!.request_id);
    host.disconnect();
  });

  it.each([
    ["one person's", () => ({ subject: toGuest(), actor: guest.id })],
    [
      "a whole role's",
      () => ({ subject: { subjectType: "role", subjectId: "member" }, actor: "all-grantees" }),
    ],
  ] as const)("keeps visitors out until the machine confirms the end of %s", async (_, ended) => {
    const { subject, actor } = ended();
    const { machine, connect } = await awayMachine(subject, actor);
    const host = connect(restarted);
    host.onRevoke = { status: 500 };
    const { hostname } = await host.next("welcome");
    for (let visit = 0; visit < 2; visit++) {
      const refused = await restarted.send("GET", "/", { host: hostname });
      expect(refused.status).toBe(503);
      expect(Number(refused.headers["retry-after"])).toBeGreaterThan(0);
    }
    expect(host.take("http.open")).toBeUndefined();
    expect(await pendingOn(machine.environmentId)).toMatchObject([{ actor }]);
    host.disconnect();
  });
});

describe("a rate limit", () => {
  it("on password guesses goes on counting after a restart", async () => {
    const who = await cloud.signUp("Guessed");
    const guess = async (on: Cloud, currentPassword: string) =>
      as(on, who)("POST", "/v1/account/password", { currentPassword, newPassword: "another one" });
    for (const on of [cloud, cloud, cloud, restarted, restarted]) {
      expect((await guess(on, "a wrong guess")).status).toBe(403);
    }
    for (const on of [restarted, cloud]) {
      const limited = await guess(on, PASSWORD);
      expect(limited.status).toBe(429);
      expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
    }
  });

  it("of Better Auth's own does too, for each address", async () => {
    const attempt = async (on: Cloud, address: string) =>
      (
        await on.client({ origin: "http://app.test", "x-forwarded-for": address })(
          "POST",
          "/api/auth/sign-in/email",
          { email: "nobody@example.com", password: "a wrong guess" },
        )
      ).status;
    for (let index = 0; index < 10; index++) {
      expect(await attempt(index % 2 ? restarted : cloud, "10.9.9.9")).toBe(401);
    }
    for (const on of [cloud, restarted]) expect(await attempt(on, "10.9.9.9")).toBe(429);
    expect(await attempt(restarted, "10.9.9.10")).toBe(401);
    // Nor does Better Auth keep a second count of its own.
    expect(await instance.rows("select * from rate_limit")).toEqual([]);
  });
});
