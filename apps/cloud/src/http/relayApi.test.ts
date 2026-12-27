import { eq } from "drizzle-orm";
import {
  RELAY_HEALTH_RESPONSE_TYP,
  RELAY_HOST_REQUEST_TYP,
  RELAY_MANAGED_TUNNEL_RECOVERY_TYP,
  RELAY_MINT_RESPONSE_TYP,
} from "@t3tools/shared/relayJwt";
import { hostKeyThumbprint } from "@t3tools/shared/hostRequest";
import { decodeJwt } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { user as userTable } from "../persistence/auth-schema.ts";
import {
  type Cloud,
  type CloudUser,
  epochSeconds,
  type HostConnection,
  isoTime,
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

const TOKEN_PATH = "/v1/client/dpop-token";
const exchange = (
  user: CloudUser,
  key: ReturnType<typeof makeDpopKey>,
  proof = key.proof("POST", TOKEN_PATH),
) =>
  cloud.client({ dpop: proof, "content-type": "application/x-www-form-urlencoded" })(
    "POST",
    TOKEN_PATH,
    new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: user.jwt,
      subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
      requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
      resource: ORIGIN,
      scope: "environment:connect environment:status",
      client_id: "t3-web",
    }).toString(),
  );

/** Calls a DPoP endpoint as the web app does. */
const dpopClient = async (user: CloudUser) => {
  const key = makeDpopKey();
  const { access_token: token } = (await exchange(user, key)).json;
  return (path: string, signedPath = path, signer = key) =>
    cloud.client({
      authorization: `DPoP ${token}`,
      dpop: signer.proof("POST", signedPath, token),
    })("POST", path, { clientProofKeyThumbprint: key.thumbprint });
};

/** Answers the next health or mint request as `machine` would. */
const answer = async (host: HostConnection, machine: Machine, forge: object = {}) => {
  const open = await host.next("http.open");
  await host.next("http.end", open.streamId);
  const chunk = await host.next("http.chunk", open.streamId);
  const { proof } = JSON.parse(Buffer.from(chunk.data).toString());
  const request = decodeJwt(proof) as { nonce: string; clientProofKeyThumbprint?: string };
  const reply = (body: object) =>
    host.respond(open.streamId, JSON.stringify(body), [["content-type", "application/json"]]);
  if (open.path === "/api/t3-connect/health") {
    const claims = {
      environmentId: machine.environmentId,
      status: "online",
      descriptor: machine.descriptor,
      checkedAt: isoTime(epochSeconds()),
    };
    reply({
      ...claims,
      proof: machine.sign(RELAY_HEALTH_RESPONSE_TYP, {
        ...claims,
        requestNonce: request.nonce,
        ...forge,
      }),
    });
  } else {
    const exp = epochSeconds() + 120;
    const credential = "pairing-credential";
    reply({
      credential,
      expiresAt: isoTime(exp),
      proof: machine.sign(RELAY_MINT_RESPONSE_TYP, {
        exp,
        credential,
        clientProofKeyThumbprint: request.clientProofKeyThumbprint,
        requestNonce: request.nonce,
        ...forge,
      }),
    });
  }
  return { open, proof };
};

describe("public metadata", () => {
  it("describes the server at its configured origin", async () => {
    const anonymous = cloud.client();
    expect((await anonymous("GET", "/health")).status).toBe(200);
    const metadata = await anonymous("GET", "/.well-known/oauth-authorization-server");
    expect(metadata.json).toMatchObject({
      issuer: ORIGIN,
      token_endpoint: `${ORIGIN}${TOKEN_PATH}`,
    });
    expect((await anonymous("GET", "/no-such-route")).status).toBe(404);
    expect((await anonymous("GET", "/v1/environments")).status).toBe(401);
  });
});

describe("DPoP tokens", () => {
  it("are bound to the client's key and refuse a replayed proof", async () => {
    const key = makeDpopKey();
    const proof = key.proof("POST", TOKEN_PATH);
    const token = await exchange(ada, key, proof);
    expect(token.json).toMatchObject({
      token_type: "DPoP",
      scope: "environment:connect environment:status",
    });
    expect((await exchange(ada, key, proof)).status).toBe(401);
    expect((await exchange(ada, key, key.proof("POST", "/v1/environments"))).status).toBe(401);

    const machine = makeMachine();
    const path = `/v1/environments/${machine.environmentId}/status`;
    const call = await dpopClient(ada);
    expect((await call(path, path, makeDpopKey())).status).toBe(401);
    expect((await call(path, "/v1/environments/another/status")).status).toBe(401);
    // Accepted, but nothing is linked under this id.
    expect((await call(path)).status).toBe(403);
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

    const call = await dpopClient(ada);
    const statusPath = `/v1/environments/${machine.environmentId}/status`;
    const [status] = await Promise.all([call(statusPath), answer(host, machine)]);
    expect(status.json).toMatchObject({ status: "online", descriptor: machine.descriptor });

    const connectPath = `/v1/environments/${machine.environmentId}/connect`;
    const [connected] = await Promise.all([call(connectPath), answer(host, machine)]);
    expect(connected.json).toMatchObject({
      credential: "pairing-credential",
      endpoint: linked.endpoint,
    });
    // An answer to some other request is not taken for this one.
    const [replayed] = await Promise.all([
      call(connectPath),
      answer(host, machine, { requestNonce: "older" }),
    ]);
    expect(replayed.status).toBe(502);
    expect(replayed.json).toMatchObject({ reason: "endpoint_response_invalid" });

    const eveCall = await dpopClient(eve);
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
    const call = await dpopClient(ada);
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

  it("answer the same for an address nobody has", async () => {
    const created = await ask(makeMachine(), "nobody@example.com");
    expect(created.json).toMatchObject({ status: "pending", challenge: null });
  });
});
