// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-timers -- plays the browsers and machines outside the server.
/** The production server on a system-picked port and PGlite, with the clients that talk to it. */
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeStreamConsumers from "node:stream/consumers";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import {
  CABRICODE_TUNNEL_CONNECT_PATH,
  CABRICODE_TUNNEL_PROOF_HEADER,
  CABRICODE_TUNNEL_PROOF_TYP,
  cabriCodeConnectorTokenGeneration,
  type CabriCodeTunnelFrame,
  decodeCabriCodeTunnelFrame,
  encodeCabriCodeTunnelFrame,
} from "@t3tools/contracts/cabricodeTunnel";
import type { RelayCloudRevokeActorProofPayload } from "@t3tools/contracts/cabricodeEnvironment";
import type {
  RelayEnvironmentLinkResponse,
  RelayManagedEndpointRuntimeConfig,
} from "@t3tools/contracts/relay";
import { computeDpopAccessTokenHash, computeDpopJwkThumbprint } from "@t3tools/shared/dpop";
import {
  RELAY_HEALTH_RESPONSE_TYP,
  RELAY_LINK_PROOF_TYP,
  RELAY_MINT_RESPONSE_TYP,
} from "@t3tools/shared/relayJwt";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import { eq } from "drizzle-orm";
import { decodeJwt } from "jose";
import { WebSocket } from "ws";

import { createOrganization } from "../auth/organizations.ts";
import * as CloudConfig from "../config.ts";
import * as CloudDb from "../db.ts";
import { session } from "../persistence/auth-schema.ts";
import * as Server from "../server.ts";
import { layerDb, TEST_CONFIG } from "./cloudDb.ts";

export const ORIGIN = TEST_CONFIG.publicOrigin;
export const DPOP_TOKEN_PATH = "/v1/client/dpop-token";

interface RequestOptions {
  readonly host?: string;
  readonly headers?: Readonly<Record<string, string>>;
  /** An object is sent as JSON. */
  readonly body?: object | string;
}

const base64url = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
const signJwt = (header: object, payload: object, key: NodeCrypto.KeyObject) => {
  const input = `${base64url(header)}.${base64url(payload)}`;
  const signature = NodeCrypto.sign(
    key.asymmetricKeyType === "ed25519" ? null : "sha256",
    Buffer.from(input),
    { key, dsaEncoding: "ieee-p1363" },
  );
  return `${input}.${signature.toString("base64url")}`;
};
export const epochSeconds = () => Math.floor(Date.now() / 1_000);
export const isoTime = (seconds: number) => new Date(seconds * 1_000).toISOString();

/** A client key that proves each request, as the web app holds one. */
export const makeDpopKey = (origin = ORIGIN) => {
  const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const { kty, crv, x, y } = publicKey.export({ format: "jwk" }) as Record<
    "kty" | "crv" | "x" | "y",
    string
  >;
  return {
    thumbprint: computeDpopJwkThumbprint({ kty: "EC", crv: "P-256", x, y }),
    /** `at` is the machine's address, for a request that goes to one. */
    proof: (method: string, path: string, accessToken?: string, at = origin) =>
      signJwt(
        { typ: "dpop+jwt", alg: "ES256", jwk: { kty, crv, x, y } },
        {
          htm: method,
          htu: `${at}${path}`,
          jti: NodeCrypto.randomUUID(),
          iat: epochSeconds(),
          ...(accessToken && { ath: computeDpopAccessTokenHash(accessToken) }),
        },
        privateKey,
      ),
  };
};

/** A machine running CabriCode, identified by its Ed25519 key. It signs for the cloud at `cloud`. */
export const makeMachine = (environmentId: string = NodeCrypto.randomUUID(), cloud = ORIGIN) => {
  const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ed25519");
  const publicKeyPem = publicKey.export({ format: "pem", type: "spki" }).toString();
  const descriptor = {
    environmentId,
    label: `Machine ${environmentId.slice(0, 4)}`,
    platform: { os: "linux", arch: "x64" },
    serverVersion: "1.0.0",
    capabilities: { repositoryIdentity: true },
  };
  const sign = (typ: string, payload: object) => {
    const iat = epochSeconds();
    return signJwt(
      { alg: "EdDSA", typ },
      {
        iss: `t3-env:${environmentId}`,
        aud: cloud,
        sub: environmentId,
        jti: NodeCrypto.randomUUID(),
        iat,
        exp: iat + 300,
        environmentId,
        ...payload,
      },
      privateKey,
    );
  };
  return {
    environmentId,
    publicKeyPem,
    descriptor,
    origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
    sign,
    linkProof(challenge: string, overrides: object = {}) {
      return sign(RELAY_LINK_PROOF_TYP, {
        challenge,
        descriptor,
        environmentPublicKey: publicKeyPem,
        endpoint: {
          httpBaseUrl: "http://127.0.0.1:3773/",
          wsBaseUrl: "ws://127.0.0.1:3773/ws",
          providerKind: "manual",
        },
        origin: this.origin,
        scopes: ["managed_tunnels", "agent_activity_notifications"],
        ...overrides,
      });
    },
    /** The signed answer of a CabriCode server to the cloud's health or mint request. */
    answerCloud(path: string, requestBody: string, forge: object = {}) {
      const request = decodeJwt(JSON.parse(requestBody).proof) as {
        nonce: string;
        clientProofKeyThumbprint?: string;
        actorUserId?: string;
        grantAccessLevel?: string;
      };
      if (path === "/api/t3-connect/health") {
        const claims = {
          environmentId,
          status: "online",
          descriptor,
          checkedAt: isoTime(epochSeconds()),
        };
        const signed = { ...claims, requestNonce: request.nonce, ...forge };
        return JSON.stringify({ ...claims, proof: sign(RELAY_HEALTH_RESPONSE_TYP, signed) });
      }
      const exp = epochSeconds() + 120;
      const credential = "pairing-credential";
      return JSON.stringify({
        credential,
        expiresAt: isoTime(exp),
        proof: sign(RELAY_MINT_RESPONSE_TYP, {
          exp,
          credential,
          clientProofKeyThumbprint: request.clientProofKeyThumbprint,
          requestNonce: request.nonce,
          actorUserId: request.actorUserId,
          grantAccessLevel: request.grantAccessLevel,
          ...forge,
        }),
      });
    },
  };
};
export type Machine = ReturnType<typeof makeMachine>;

/** Far longer than any frame takes, so a missing one fails its test by name. */
const FRAME_TIMEOUT_MS = 5_000;

type RevokeAnswer = { readonly ended: number } | { readonly status: number } | "silence";

/** The machine's end of a tunnel. Tests read and write its frames themselves. */
export class HostConnection {
  /** The HTTP status of a refused handshake, or the close code. */
  readonly closed: Promise<number>;
  /** The proofs of the requests to end grantees' sessions, oldest first. */
  readonly revocations: Array<RelayCloudRevokeActorProofPayload> = [];
  /**
   * How it answers those, which no test reads as frames: a number of sessions it ended, an HTTP
   * status, or not at all. A promise answers once it settles.
   */
  onRevoke: RevokeAnswer | Promise<RevokeAnswer> = { ended: 0 };
  readonly #revokeStreams = new Set<number>();
  readonly #socket: WebSocket;
  readonly #frames: Array<CabriCodeTunnelFrame> = [];
  readonly #waiting = new Set<() => void>();

  constructor(url: string, headers: Record<string, string>) {
    this.#socket = new WebSocket(url, { headers, perMessageDeflate: false });
    this.closed = new Promise((resolve) => {
      this.#socket.on("close", resolve);
      this.#socket.on("unexpected-response", (request, response) => {
        resolve(response.statusCode ?? 0);
        request.destroy();
      });
    });
    this.#socket.on("error", () => {});
    this.#socket.on("message", (data: Buffer) => {
      const frame = Result.getOrThrow(decodeCabriCodeTunnelFrame(data));
      if (frame.type === "ping") return this.send({ type: "pong" });
      if (this.#takeRevocation(frame)) return;
      this.#frames.push(frame);
      for (const check of this.#waiting) check();
    });
  }

  #takeRevocation(frame: CabriCodeTunnelFrame): boolean {
    if (frame.type === "http.open" && frame.path === "/api/cabricode/cloud/revoke-actor") {
      this.#revokeStreams.add(frame.streamId);
      return true;
    }
    if (!("streamId" in frame) || !this.#revokeStreams.has(frame.streamId)) return false;
    const { streamId } = frame;
    if (frame.type === "http.chunk") {
      this.revocations.push(decodeJwt(JSON.parse(Buffer.from(frame.data).toString()).proof));
    } else if (frame.type === "http.end") void this.#answerRevocation(streamId);
    return true;
  }

  async #answerRevocation(streamId: number): Promise<void> {
    const answer = await this.onRevoke;
    if (answer === "silence") return;
    if ("status" in answer) {
      this.send({ type: "http.response", streamId, status: answer.status, headers: [] });
      this.send({ type: "http.end", streamId });
      return;
    }
    const body = { ok: true, revokedSessions: answer.ended, revokedLinks: 0 };
    this.respond(streamId, JSON.stringify(body), [["content-type", "application/json"]]);
  }

  send(frame: CabriCodeTunnelFrame): void {
    this.#socket.send(Result.getOrThrow(encodeCabriCodeTunnelFrame(frame)));
  }

  sendRaw(bytes: Uint8Array): void {
    this.#socket.send(bytes);
  }

  /** Stops reading, so what the cloud sends has to wait there. */
  pause(): void {
    this.#socket.pause();
  }

  resume(): void {
    this.#socket.resume();
  }

  /** The oldest unread frame of this type, if one has arrived. */
  take<Type extends CabriCodeTunnelFrame["type"]>(type: Type, streamId?: number) {
    const index = this.#frames.findIndex(
      (frame) =>
        frame.type === type &&
        (streamId === undefined || ("streamId" in frame && frame.streamId === streamId)),
    );
    if (index === -1) return undefined;
    return this.#frames.splice(index, 1)[0] as Extract<
      CabriCodeTunnelFrame,
      { readonly type: Type }
    >;
  }

  /** Like `take`, but waits for the frame. */
  next<Type extends CabriCodeTunnelFrame["type"]>(
    type: Type,
    streamId?: number,
  ): Promise<Extract<CabriCodeTunnelFrame, { readonly type: Type }>> {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.#waiting.delete(check);
        const unread = this.#frames.map((frame) => frame.type).join(", ");
        reject(new Error(`No ${type} frame arrived. Unread: ${unread || "none"}`));
      }, FRAME_TIMEOUT_MS);
      const check = () => {
        const frame = this.take(type, streamId);
        if (!frame) return;
        clearTimeout(timeout);
        this.#waiting.delete(check);
        resolve(frame);
      };
      this.#waiting.add(check);
      check();
    });
  }

  /** Reads `bytes` body bytes of a stream without granting any credit back. */
  async body(streamId: number, bytes: number): Promise<Buffer> {
    const chunks: Array<Uint8Array> = [];
    for (let read = 0; read < bytes; read += chunks.at(-1)!.byteLength) {
      chunks.push((await this.next("http.chunk", streamId)).data);
    }
    return Buffer.concat(chunks);
  }

  /** Answers one request in full. */
  respond(streamId: number, body: string, headers: ReadonlyArray<readonly [string, string]> = []) {
    this.send({ type: "http.response", streamId, status: 200, headers });
    this.send({ type: "http.chunk", streamId, data: Buffer.from(body) });
    this.send({ type: "http.end", streamId });
  }

  /** Answers the next health or mint request as `machine` would. */
  async answerCloud(machine: Machine, forge?: object) {
    const open = await this.next("http.open");
    await this.next("http.end", open.streamId);
    const chunk = await this.next("http.chunk", open.streamId);
    const body = machine.answerCloud(open.path, Buffer.from(chunk.data).toString(), forge);
    this.respond(open.streamId, body, [["content-type", "application/json"]]);
  }

  disconnect(): void {
    this.#socket.terminate();
  }
}

/** With `database`, that of another cloud, it is the same cloud after a restart. */
export const startCloud = async (
  overrides: Partial<CloudConfig.CloudConfig["Service"]> = {},
  database?: CloudDb.CloudDatabase,
) => {
  const runtime = ManagedRuntime.make(
    Server.layerServices.pipe(
      Layer.provideMerge(
        database ? Layer.succeed(CloudDb.CloudDb, CloudDb.make(database)) : layerDb,
      ),
      Layer.provideMerge(
        // Every client below comes from its own address, so sign-up limits do not meet.
        Layer.succeed(CloudConfig.CloudConfig, { ...TEST_CONFIG, trustProxy: true, ...overrides }),
      ),
      Layer.provideMerge(NodeHttpServer.layerHttpServices),
    ),
  );
  const { publicOrigin } = { ...TEST_CONFIG, ...overrides };
  const scope = Scope.makeUnsafe();
  const port = await runtime.runPromise(Server.serve.pipe(Scope.provide(scope)));
  const db = await runtime.runPromise(
    CloudDb.CloudDb.pipe(Effect.map((service) => service.handle)),
  );

  const open = (method: string, path: string, options: RequestOptions = {}) => {
    const { host = new URL(publicOrigin).host, headers, body } = options;
    const request = NodeHttp.request({
      host: "127.0.0.1",
      port,
      method,
      path,
      agent: false,
      headers: {
        host,
        ...(typeof body === "object" && { "content-type": "application/json" }),
        ...headers,
      },
    });
    const response = new Promise<NodeHttp.IncomingMessage>((resolve, reject) => {
      request.on("response", resolve);
      request.on("error", reject);
    });
    response.catch(() => {});
    return { request, response };
  };

  const send = async (method: string, path: string, options: RequestOptions = {}) => {
    const { request, response } = open(method, path, options);
    request.end(typeof options.body === "object" ? JSON.stringify(options.body) : options.body);
    const message = await response;
    const { statusCode: status = 0, headers } = message;
    // An event stream has no end to wait for; `open` reads one.
    const endless = headers["content-type"]?.startsWith("text/event-stream");
    if (endless) message.destroy();
    const text = endless ? "" : await NodeStreamConsumers.text(message);
    return {
      status,
      headers,
      text,
      // Tests assert on the shape, so naming each one would only repeat the contracts.
      get json(): any {
        return JSON.parse(text);
      },
    };
  };

  let clients = 0;
  /** Requests as one browser or machine: its own address, its own credential. */
  const client = (headers: Readonly<Record<string, string>> = {}) => {
    const address = `10.0.${Math.floor(++clients / 250)}.${(clients % 250) + 1}`;
    return (method: string, path: string, body?: object | string, extra?: RequestOptions) =>
      send(method, path, {
        ...extra,
        headers: { "x-forwarded-for": address, ...headers, ...extra?.headers },
        ...(body !== undefined && { body }),
      });
  };

  /** Belongs to no org, like everyone who signs up, so `orgId` holds nothing. */
  const signUpAlone = async (name: string, headers: Record<string, string> = {}) => {
    const email = `${name.toLowerCase()}@example.com`;
    const anonymous = client({ origin: "http://app.test", ...headers });
    const reply = await anonymous("POST", "/api/auth/sign-up/email", {
      name,
      email,
      password: "correct horse battery",
    });
    if (reply.status !== 200) throw new Error(`Sign-up failed: ${reply.status} ${reply.text}`);
    return signedIn(reply.headers["set-auth-token"] as string, reply.json.user.id, email);
  };

  /** Signs up and owns an org named after them, active in their session. */
  const signUp = async (name: string, headers?: Record<string, string>) => {
    const user = await signUpAlone(name, headers);
    const org = await db.transaction((tx) =>
      createOrganization(tx, { name, ownerUserId: user.id }),
    );
    await db
      .update(session)
      .set({ activeOrganizationId: org.id })
      .where(eq(session.userId, user.id));
    return { ...user, orgId: org.id as string };
  };

  const signedIn = async (sessionToken: string, id: string, email: string) => {
    const auth = client({ authorization: `Bearer ${sessionToken}`, origin: "http://app.test" });
    const { token: jwt } = (await auth("GET", "/api/auth/token")).json as { token: string };
    const api = client({ authorization: `Bearer ${jwt}` });
    const { orgs } = (await api("GET", "/v1/orgs")).json as {
      orgs: ReadonlyArray<{ id: string; name: string; role: string }>;
    };
    return { id, email, sessionToken, jwt, auth, api, orgId: orgs[0]?.id as string };
  };
  type User = Awaited<ReturnType<typeof signedIn>>;

  /** Trades a session JWT for an access token bound to `key`. */
  const exchange = (
    subjectToken: string,
    key: ReturnType<typeof makeDpopKey>,
    proof = key.proof("POST", DPOP_TOKEN_PATH),
  ) =>
    client({ dpop: proof, "content-type": "application/x-www-form-urlencoded" })(
      "POST",
      DPOP_TOKEN_PATH,
      new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
        subject_token: subjectToken,
        subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
        requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
        resource: publicOrigin,
        scope: "environment:connect environment:status",
        client_id: "t3-web",
      }).toString(),
    );

  /** Calls a DPoP endpoint as the web app does. */
  const dpopClient = async (user: User, key = makeDpopKey(publicOrigin)) => {
    const { access_token: token } = (await exchange(user.jwt, key)).json;
    return (path: string, signedPath = path, signer = key) =>
      client({ authorization: `DPoP ${token}`, dpop: signer.proof("POST", signedPath, token) })(
        "POST",
        path,
        { clientProofKeyThumbprint: key.thumbprint },
      );
  };

  /** A visitor's WebSocket to a machine's public hostname. */
  const openSocket = (hostname: string, path: string, protocols: Array<string> = []) =>
    new WebSocket(`ws://127.0.0.1:${port}${path}`, protocols, { headers: { host: hostname } });

  /** Adds `user` to the org of `owner`. */
  const join = async (owner: User, user: User, role: string) => {
    // From an address of its own, so an owner of many never meets the limit on invitations.
    const invite = client({
      authorization: `Bearer ${owner.sessionToken}`,
      origin: "http://app.test",
    });
    const invited = await invite("POST", "/api/auth/organization/invite-member", {
      email: user.email,
      role,
      organizationId: owner.orgId,
    });
    const accepted = await user.auth("POST", "/api/auth/organization/accept-invitation", {
      invitationId: invited.json.id,
    });
    if (accepted.status !== 200) throw new Error(`Joining failed: ${accepted.text}`);
  };

  const link = async (user: User, machine: Machine, managed = true) => {
    const capabilities = {
      notificationsEnabled: false,
      liveActivitiesEnabled: false,
      managedTunnelsEnabled: managed,
    };
    const challenge = await user.api(
      "POST",
      "/v1/client/environment-link-challenges",
      capabilities,
    );
    const linked = await user.api("POST", "/v1/client/environment-links", {
      ...capabilities,
      proof: machine.linkProof(challenge.json.challenge),
    });
    if (linked.status !== 200) throw new Error(`Linking failed: ${linked.text}`);
    return linked.json as RelayEnvironmentLinkResponse;
  };

  const connectHost = (
    machine: Machine,
    credential: string,
    { connectorToken, tunnelId }: RelayManagedEndpointRuntimeConfig,
    proof: object = {},
  ) =>
    new HostConnection(`ws://127.0.0.1:${port}${CABRICODE_TUNNEL_CONNECT_PATH}`, {
      host: new URL(publicOrigin).host,
      authorization: `Bearer ${credential}`,
      [CABRICODE_TUNNEL_PROOF_HEADER]: machine.sign(CABRICODE_TUNNEL_PROOF_TYP, {
        tunnelId,
        generation: cabriCodeConnectorTokenGeneration(connectorToken),
        connectorTokenHash: NodeCrypto.createHash("sha256")
          .update(connectorToken)
          .digest("base64url"),
        ...proof,
      }),
    });

  /** A linked machine whose tunnel is up. */
  const onlineMachine = async (user: User) => {
    const machine = makeMachine(undefined, publicOrigin);
    const linked = await link(user, machine);
    const host = connectHost(machine, linked.environmentCredential, linked.endpointRuntime!);
    const welcome = await host.next("welcome");
    return { machine, linked, host, welcome, hostname: welcome.hostname };
  };

  const stop = async () => {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    await runtime.dispose();
  };
  return {
    port,
    db,
    /** Runs an effect with the server's own services. */
    run: runtime.runPromise,
    open,
    send,
    client,
    signUp,
    signUpAlone,
    signedIn,
    exchange,
    dpopClient,
    openSocket,
    join,
    link,
    connectHost,
    onlineMachine,
    stop,
  };
};
export type Cloud = Awaited<ReturnType<typeof startCloud>>;
export type CloudUser = Awaited<ReturnType<Cloud["signUp"]>>;
