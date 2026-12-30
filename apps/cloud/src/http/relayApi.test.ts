import { eq, sql } from "drizzle-orm";
import {
  RELAY_HOST_REQUEST_TYP,
  RELAY_MANAGED_TUNNEL_RECOVERY_TYP,
} from "@t3tools/shared/relayJwt";
import { hostKeyThumbprint } from "@t3tools/shared/hostRequest";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import {
  member,
  organization,
  session as sessionTable,
  user as userTable,
} from "../persistence/auth-schema.ts";
import { auditLogs, orgSettings } from "../persistence/schema.ts";
import {
  type Cloud,
  type CloudUser,
  DPOP_TOKEN_PATH,
  type Machine,
  makeDpopKey,
  makeMachine,
  ORIGIN,
  startCloud,
} from "../testkit/cloudServer.ts";

let cloud: Cloud;
let ada: CloudUser;
beforeAll(async () => {
  cloud = await startCloud({ allowPublicSignup: true });
  ada = await cloud.signUp("Ada");
});
afterAll(() => cloud.stop());

const auditOf = (targetId: string) =>
  cloud.db
    .select({
      action: auditLogs.action,
      orgId: auditLogs.orgId,
      actorUserId: auditLogs.actorUserId,
      ipAddress: auditLogs.ipAddress,
    })
    .from(auditLogs)
    .where(eq(auditLogs.targetId, targetId));

describe("public metadata", () => {
  it("describes the server at its configured origin", async () => {
    const anonymous = cloud.client();
    expect((await anonymous("GET", "/health")).status).toBe(200);
    const metadata = await anonymous("GET", "/.well-known/oauth-authorization-server");
    expect(metadata.json).toMatchObject({
      issuer: ORIGIN,
      token_endpoint: `${ORIGIN}${DPOP_TOKEN_PATH}`,
    });
    expect((await anonymous("GET", "/no-such-route")).status).toBe(404);
    expect((await anonymous("GET", "/v1/environments")).status).toBe(401);
  });
});

describe("DPoP tokens", () => {
  it("are bound to the client's key and refuse a replayed proof", async () => {
    const key = makeDpopKey();
    const proof = key.proof("POST", DPOP_TOKEN_PATH);
    const token = await cloud.exchange(ada.jwt, key, proof);
    expect(token.json).toMatchObject({
      token_type: "DPoP",
      scope: "environment:connect environment:status",
    });
    expect((await cloud.exchange(ada.jwt, key, proof)).status).toBe(401);
    expect((await cloud.exchange(ada.jwt, key, key.proof("POST", "/v1/environments"))).status).toBe(
      401,
    );

    const machine = makeMachine();
    const path = `/v1/environments/${machine.environmentId}/status`;
    const call = await cloud.dpopClient(ada);
    expect((await call(path, path, makeDpopKey())).status).toBe(401);
    expect((await call(path, "/v1/environments/another/status")).status).toBe(401);
    // Accepted, but nothing is linked under this id.
    expect((await call(path)).status).toBe(403);
  });

  it("end with the session they were minted from", async () => {
    const user = await cloud.signUp("Leaver");
    const call = await cloud.dpopClient(user);
    const path = `/v1/environments/${makeMachine().environmentId}/status`;
    expect((await call(path)).status).toBe(403);
    expect((await user.auth("POST", "/api/auth/sign-out", {})).status).toBe(200);
    expect((await call(path)).status).toBe(401);
  });
});

describe("a linked machine", () => {
  it("is listed to its owner only, and answers status and connect through its tunnel", async () => {
    const { machine, linked, host, welcome } = await cloud.onlineMachine(ada);
    expect(linked).toMatchObject({
      ok: true,
      cloudUserId: ada.id,
      relayIssuer: ORIGIN,
      endpoint: {
        providerKind: "cabricode_tunnel",
        httpBaseUrl: `http://${welcome.hostname}/`,
        wsBaseUrl: `ws://${welcome.hostname}/ws`,
      },
      cloudMintPublicKey: expect.stringContaining("BEGIN PUBLIC KEY"),
    });
    const listed = (await ada.api("GET", "/v1/environments")).json.environments;
    expect(listed).toEqual([
      expect.objectContaining({ environmentId: machine.environmentId, label: expect.any(String) }),
    ]);
    const eve = await cloud.signUp("Eve");
    expect((await eve.api("GET", "/v1/environments")).json.environments).toEqual([]);

    const call = await cloud.dpopClient(ada);
    const statusPath = `/v1/environments/${machine.environmentId}/status`;
    const [status] = await Promise.all([call(statusPath), host.answerCloud(machine)]);
    expect(status.json).toMatchObject({ status: "online", descriptor: machine.descriptor });

    const connectPath = `/v1/environments/${machine.environmentId}/connect`;
    const [connected] = await Promise.all([call(connectPath), host.answerCloud(machine)]);
    expect(connected.json).toMatchObject({
      credential: "pairing-credential",
      endpoint: linked.endpoint,
    });
    // An answer to some other request is not taken for this one.
    const [replayed] = await Promise.all([
      call(connectPath),
      host.answerCloud(machine, { requestNonce: "older" }),
    ]);
    expect(replayed.status).toBe(502);
    expect(replayed.json).toMatchObject({ reason: "endpoint_response_invalid" });

    const eveCall = await cloud.dpopClient(eve);
    expect((await eveCall(connectPath)).status).toBe(403);

    host.disconnect();
    await expect
      .poll(async () => (await call(statusPath)).json)
      .toMatchObject({ status: "offline", endpointFailure: "tunnel_down" });
  });

  it("cannot be linked with another key, a used challenge, or a foreign origin", async () => {
    const machine = makeMachine();
    await cloud.link(ada, machine);
    await expect(cloud.link(ada, makeMachine(machine.environmentId))).rejects.toThrow(
      "environment_key_mismatch",
    );
    const capabilities = {
      notificationsEnabled: false,
      liveActivitiesEnabled: false,
      managedTunnelsEnabled: true,
    };
    const newChallenge = async () =>
      (await ada.api("POST", "/v1/client/environment-link-challenges", capabilities)).json
        .challenge as string;
    const link = (user: CloudUser, proof: string) =>
      user.api("POST", "/v1/client/environment-links", { ...capabilities, proof });
    const challenge = await newChallenge();
    expect((await link(ada, machine.linkProof(challenge))).status).toBe(200);
    expect((await link(ada, machine.linkProof(challenge))).json.reason).toBe("challenge_invalid");
    const lan = machine.linkProof(await newChallenge(), {
      origin: { localHttpHost: "192.168.1.1", localHttpPort: 80 },
    });
    expect((await link(ada, lan)).json.reason).toBe("origin_not_allowed");
    // A challenge is only good for the account that asked for it.
    const mallory = await cloud.signUp("Mallory");
    const stolen = await link(mallory, machine.linkProof(await newChallenge()));
    expect(stolen.json.reason).toBe("challenge_invalid");
  });

  it("joins the org its user has active, and is listed there only", async () => {
    const boss = await cloud.signUp("Boss");
    const dev = await cloud.signUp("Dev");
    await cloud.join(boss, dev, "member");
    const activate = async (organizationId: string) => {
      const reply = await dev.auth("POST", "/api/auth/organization/set-active", { organizationId });
      expect(reply.status).toBe(200);
    };
    const listed = async () =>
      (
        (await dev.api("GET", "/v1/environments")).json.environments as Array<{
          environmentId: string;
        }>
      ).map(({ environmentId }) => environmentId);
    const own = makeMachine();
    const work = makeMachine();
    await activate(dev.orgId);
    await cloud.link(dev, own);
    await activate(boss.orgId);
    await cloud.link(dev, work);
    expect(await listed()).toEqual([work.environmentId]);
    await activate(dev.orgId);
    expect(await listed()).toEqual([own.environmentId]);
    expect(await auditOf(work.environmentId)).toMatchObject([
      { action: "environment.linked", orgId: boss.orgId, ipAddress: expect.any(String) },
    ]);

    // A session keeps its active org after its user lost the right to add machines to it.
    await activate(boss.orgId);
    const members = (
      await boss.auth("GET", `/api/auth/organization/list-members?organizationId=${boss.orgId}`)
    ).json.members as Array<{ id: string; userId: string }>;
    const membership = members.find(({ userId }) => userId === dev.id)!.id;
    const demoted = await boss.api(
      "PATCH",
      `/v1/admin/orgs/${boss.orgId}/members/${membership}/role`,
      { role: "viewer" },
    );
    expect(demoted.status).toBe(204);
    expect(await listed()).toEqual([own.environmentId]);
  });

  it("records who took it over", async () => {
    const machine = makeMachine();
    const thief = await cloud.signUp("Taker");
    await cloud.link(ada, machine);
    await cloud.link(thief, machine);
    expect(await auditOf(machine.environmentId)).toContainEqual({
      action: "environment.taken_over",
      orgId: ada.orgId,
      actorUserId: thief.id,
      ipAddress: expect.any(String),
    });
  });

  it("recovers its tunnel with a new connector token, which retires the old one", async () => {
    const { machine, linked, host } = await cloud.onlineMachine(ada);
    const api = cloud.client({ authorization: `Bearer ${linked.environmentCredential}` });
    const base = `/v1/environments/${machine.environmentId}`;
    const request = (action: string, extra: object = {}) => {
      const body = { cloudUserId: ada.id, origin: machine.origin, ...extra };
      const proof = machine.sign(RELAY_MANAGED_TUNNEL_RECOVERY_TYP, { action, ...body });
      return { ...body, proof };
    };
    const { tunnelId } = linked.endpointRuntime!;
    expect(
      (await api("POST", `${base}/tunnel/recovery`, request("register", { tunnelId }))).json,
    ).toEqual({ status: "ready" });
    expect(
      (await api("POST", `${base}/tunnel/recovery`, request("register", { tunnelId: "gone" })))
        .json,
    ).toEqual({ status: "recovery_required" });

    // A proof for one action is not good for the other.
    expect((await api("POST", `${base}/tunnel`, request("register", { tunnelId }))).status).toBe(
      401,
    );
    const recovered = await api("POST", `${base}/tunnel`, request("recover"));
    expect(recovered.json.endpoint).toEqual(linked.endpoint);
    expect(await auditOf(machine.environmentId)).toContainEqual(
      expect.objectContaining({ action: "tunnel.recovered", ipAddress: expect.any(String) }),
    );
    const stale = cloud.connectHost(machine, linked.environmentCredential, linked.endpointRuntime!);
    expect(await stale.closed).toBe(409);
    const fresh = cloud.connectHost(
      machine,
      linked.environmentCredential,
      recovered.json.endpointRuntime,
    );
    await fresh.next("welcome");
    expect(await host.closed).toBe(4409);

    const readiness = await api("POST", `${base}/mint-key-readiness`, {
      generation: 1,
      keys: ["one", "two"],
    });
    expect(readiness.json).toEqual({ manifests: [] });
    const other = makeMachine();
    expect((await api("POST", `/v1/environments/${other.environmentId}/hooks/wake`)).status).toBe(
      401,
    );
  });

  it("loses its tunnel, then its link", async () => {
    const { machine, linked, host } = await cloud.onlineMachine(ada);
    const link = `/v1/client/environment-links/${machine.environmentId}`;
    expect((await ada.api("DELETE", `${link}/tunnel`)).status).toBe(200);
    expect(await host.closed).toBe(4409);
    const call = await cloud.dpopClient(ada);
    const status = await call(`/v1/environments/${machine.environmentId}/status`);
    expect(status.json).toMatchObject({ status: "offline", offlineReason: "tunnel_released" });

    const relinked = await cloud.link(ada, machine);
    expect(relinked.endpoint).toEqual(linked.endpoint);
    const again = cloud.connectHost(
      machine,
      relinked.environmentCredential,
      relinked.endpointRuntime!,
    );
    await again.next("welcome");
    expect((await ada.api("DELETE", link)).status).toBe(200);
    expect(await again.closed).toBe(4403);
    const refused = cloud.connectHost(
      machine,
      relinked.environmentCredential,
      relinked.endpointRuntime!,
    );
    expect(await refused.closed).toBe(401);
    const listed = (await ada.api("GET", "/v1/environments")).json.environments as Array<object>;
    expect(listed).not.toContainEqual(
      expect.objectContaining({ environmentId: machine.environmentId }),
    );
    for (const action of ["tunnel.released", "environment.unlinked"]) {
      expect(await auditOf(machine.environmentId)).toContainEqual({
        action,
        orgId: ada.orgId,
        actorUserId: ada.id,
        ipAddress: expect.any(String),
      });
    }
  });
});

describe("host requests", () => {
  const ask = (machine: Machine, address: string) =>
    cloud.client()("POST", "/v1/host-requests", {
      proof: machine.sign(RELAY_HOST_REQUEST_TYP, {
        action: "create",
        environmentPublicKey: machine.publicKeyPem,
        address,
        managedTunnelsEnabled: true,
        reported: { hostName: "box-1", platform: "linux", arch: "x64", version: "1.0.0" },
      }),
    });

  it("let the verified owner of an address add a machine nobody signed in on", async () => {
    const owner = await cloud.signUp("Owner");
    const machine = makeMachine();
    const created = await ask(machine, owner.email);
    expect(created.json).toMatchObject({ status: "pending", challenge: null });
    const { requestId } = created.json;
    const act = (action: string) =>
      cloud.client()("POST", `/v1/host-requests/${requestId}/${action}`, {
        proof: machine.sign(RELAY_HOST_REQUEST_TYP, {
          action,
          environmentPublicKey: machine.publicKeyPem,
          requestId,
        }),
      });
    const list = async (user: CloudUser) =>
      (await user.api("GET", "/v1/client/host-requests")).json.requests as Array<object>;
    // Anyone can sign up with any address, so an unverified one sees nothing.
    expect(await list(owner)).toEqual([]);
    await cloud.db.update(userTable).set({ emailVerified: true }).where(eq(userTable.id, owner.id));
    expect(await list(owner)).toMatchObject([{ requestId, reported: { hostName: "box-1" } }]);

    const thumbprint = hostKeyThumbprint(machine.publicKeyPem)!;
    const approve = (hostKey: string, user = owner) =>
      user.api("POST", `/v1/client/host-requests/${requestId}/approve`, {
        hostKeyThumbprint: hostKey,
      });
    expect((await approve("another-key")).status).toBe(400);
    expect((await approve(thumbprint, ada)).status).toBe(404);
    expect((await approve(thumbprint)).status).toBe(200);
    expect(await auditOf(requestId)).toMatchObject([
      { action: "host_request.approved", actorUserId: owner.id, ipAddress: expect.any(String) },
    ]);

    const { challenge } = (await act("poll")).json;
    const link = () =>
      cloud.client()("POST", `/v1/host-requests/${requestId}/link`, {
        proof: machine.linkProof(challenge),
      });
    const linked = await link();
    expect(linked.json).toMatchObject({ cloudUserId: owner.id, ok: true });
    // One approval links one machine once.
    expect((await link()).status).toBeGreaterThanOrEqual(400);
    const host = cloud.connectHost(
      machine,
      linked.json.environmentCredential,
      linked.json.endpointRuntime,
    );
    expect((await host.next("welcome")).hostname).toMatch(/\.tunnels\.test$/);
  });

  it("ask of the approver what the org asks of a sign-in, also when the machine links", async () => {
    const owner = await cloud.signUp("Strict");
    await cloud.db.update(userTable).set({ emailVerified: true }).where(eq(userTable.id, owner.id));
    const demand = (days: number | null) =>
      cloud.db
        .insert(orgSettings)
        .values({ orgId: owner.orgId, sessionMaxAgeDays: days })
        .onConflictDoUpdate({ target: orgSettings.orgId, set: { sessionMaxAgeDays: days } });
    const signedInDaysAgo = (days: number) =>
      cloud.db
        .update(sessionTable)
        .set({ createdAt: sql`now() - make_interval(days => ${days})` })
        .where(eq(sessionTable.userId, owner.id));
    const newRequest = async () => {
      const machine = makeMachine();
      const { requestId } = (await ask(machine, owner.email)).json;
      const approve = () =>
        owner.api("POST", `/v1/client/host-requests/${requestId}/approve`, {
          hostKeyThumbprint: hostKeyThumbprint(machine.publicKeyPem)!,
        });
      const link = async () => {
        const anonymous = cloud.client();
        const proof = machine.sign(RELAY_HOST_REQUEST_TYP, {
          action: "poll",
          environmentPublicKey: machine.publicKeyPem,
          requestId,
        });
        const polled = await anonymous("POST", `/v1/host-requests/${requestId}/poll`, { proof });
        return anonymous("POST", `/v1/host-requests/${requestId}/link`, {
          proof: machine.linkProof(polled.json.challenge),
        });
      };
      return { approve, link };
    };
    const refusal = { status: 401, json: { policyCode: "SESSION_EXPIRED_BY_ORG_POLICY" } };

    await demand(1);
    await signedInDaysAgo(3);
    const late = await newRequest();
    expect(await late.approve()).toMatchObject(refusal);
    await signedInDaysAgo(0);
    expect((await late.approve()).status).toBe(200);
    expect((await late.link()).status).toBe(200);

    await demand(null);
    await signedInDaysAgo(3);
    const early = await newRequest();
    expect((await early.approve()).status).toBe(200);
    await demand(1);
    expect(await early.link()).toMatchObject(refusal);
  });

  it("are refused to someone who may link in none of their orgs, who gets none either", async () => {
    const orgs = async () => (await cloud.db.select().from(organization)).length;
    const refusal = {
      status: 403,
      json: {
        _tag: "RelayEnvironmentConnectNotAuthorizedError",
        policyCode: "LINKING_ORG_REQUIRED",
        detail: "You must belong to an active organization with permission to link machines.",
      },
    };
    const capabilities = {
      notificationsEnabled: false,
      liveActivitiesEnabled: false,
      managedTunnelsEnabled: true,
    };
    const loner = await cloud.signUpAlone("Loner");
    const viewer = await cloud.signUpAlone("Watcher");
    const setRole = (role: string) =>
      cloud.db.update(member).set({ role }).where(eq(member.userId, viewer.id));
    await cloud.join(ada, viewer, "viewer");
    const before = await orgs();
    for (const user of [loner, viewer]) {
      const challenge = () =>
        user.api("POST", "/v1/client/environment-link-challenges", capabilities);
      expect(await challenge()).toMatchObject(refusal);
      expect(await user.api("GET", "/v1/environments")).toMatchObject({
        status: 200,
        json: { environments: [] },
      });
      await cloud.db
        .update(userTable)
        .set({ emailVerified: true })
        .where(eq(userTable.id, user.id));
      const machine = makeMachine();
      const { requestId } = (await ask(machine, user.email)).json;
      const approval = await user.api("POST", `/v1/client/host-requests/${requestId}/approve`, {
        hostKeyThumbprint: hostKeyThumbprint(machine.publicKeyPem)!,
      });
      expect(approval).toMatchObject(refusal);
      expect(await auditOf(requestId)).toEqual([]);
    }

    // Demoted between the challenge and the link, on a machine that is new or linked already.
    await setRole("member");
    const linked = makeMachine();
    await cloud.link(viewer, linked);
    for (const machine of [makeMachine(), linked]) {
      await setRole("member");
      const { challenge } = (
        await viewer.api("POST", "/v1/client/environment-link-challenges", capabilities)
      ).json;
      await setRole("viewer");
      const proof = machine.linkProof(challenge);
      expect(
        await viewer.api("POST", "/v1/client/environment-links", { ...capabilities, proof }),
      ).toMatchObject(refusal);
    }
    expect(await orgs()).toBe(before);
  });

  it("record who rejected them", async () => {
    const owner = await cloud.signUp("Refuser");
    await cloud.db.update(userTable).set({ emailVerified: true }).where(eq(userTable.id, owner.id));
    const { requestId } = (await ask(makeMachine(), owner.email)).json;
    const rejected = await owner.api("POST", `/v1/client/host-requests/${requestId}/reject`);
    expect(rejected.status).toBe(200);
    expect(await auditOf(requestId)).toMatchObject([
      { action: "host_request.rejected", actorUserId: owner.id, ipAddress: expect.any(String) },
    ]);
  });

  it("are limited for each network", async () => {
    const client = cloud.client();
    const machine = makeMachine();
    const request = () =>
      client("POST", "/v1/host-requests", {
        proof: machine.sign(RELAY_HOST_REQUEST_TYP, {
          action: "create",
          environmentPublicKey: machine.publicKeyPem,
          address: "flood@example.com",
          managedTunnelsEnabled: true,
          reported: { hostName: "box-1", platform: "linux", arch: "x64", version: "1.0.0" },
        }),
      });
    const replies = await Promise.all(Array.from({ length: 21 }, request));
    expect(replies.filter(({ status }) => status === 429)).toHaveLength(1);
    expect((await ask(makeMachine(), "calm@example.com")).status).toBe(200);
  });

  it("answer the same for an address nobody has", async () => {
    const created = await ask(makeMachine(), "nobody@example.com");
    expect(created.json).toMatchObject({ status: "pending", challenge: null });
  });
});
