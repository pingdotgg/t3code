import * as PeerClientPairing from "./PeerClientPairing.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthAccessWriteScope,
  buildSshBridgePathPrefix,
  SSH_BRIDGE_INTERNAL_SCHEME,
} from "@t3tools/contracts";
import * as NetService from "@t3tools/shared/Net";
import * as SshTunnel from "@t3tools/ssh/tunnel";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSshEnvironmentManager from "../ssh/ServerSshEnvironmentManager.ts";
import * as SshBridgeProxy from "../ssh/SshBridgeProxy.ts";
import * as SshBridgeTickets from "../ssh/SshBridgeTickets.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { initializeConnectNoise, noiseHostPublicKey } from "@t3tools/shared/connectNoiseWasm";
import * as ConnectNoise from "../auth/connectNoise.ts";
import { noiseHostKeyName } from "../auth/noiseHostIdentity.ts";
import * as NoiseIngress from "../auth/noiseIngress.ts";
import { serveNoiseMedia } from "../auth/noiseMedia.ts";
import { GuestShareService } from "../guest/GuestShareService.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { PeerTrust, peerHostPin, type TrustedPeer } from "./noiseTrust.ts";
import { NoiseCaller } from "../auth/noiseTrust.ts";
import * as ConfigProvider from "effect/ConfigProvider";
import { NodeHttpServer } from "@effect/platform-node";
import { type ExecutionEnvironmentDescriptor, OrchestratorMcpFailure } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { Tool, Toolkit } from "effect/ai";
import {
  FetchHttpClient,
  HttpBody,
  HttpClient,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  descriptorOf,
  layerEnvironmentAuth,
  layerLinkingEnvironment,
  servePeer,
  type ServedPeer,
} from "./PeerLinks.testkit.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import * as PeerNameLookup from "./PeerNameLookup.ts";

import { layerReaderDatabase, traceSqlRouting } from "../persistence/testkit/SqliteRouting.ts";

/** What B's probe saw: the calling client and the modes it may start work with. */
const Probe = Schema.Struct({ caller: Schema.String, modes: Schema.String });

const ProbeToolkit = Toolkit.make(
  Tool.make("probe", {
    description: "Reports the calling client and the modes it may start work with.",
    success: Probe,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [McpInvocationContext.McpInvocationContext],
  }),
  Tool.make("refuse", {
    description: "Always refuses.",
    success: Probe,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
  }),
);

const probeHandlers = McpToolAccess.toLayer(ProbeToolkit, {
  probe: McpToolAccess.reads(() =>
    McpInvocationContext.McpInvocationContext.pipe(
      Effect.map((scope) => {
        const modes = McpInvocationContext.clientModeCeiling(scope.client);
        return {
          caller: scope.client?.label ?? "none",
          modes: `${modes.runtimeMode}/${modes.interactionMode}`,
        };
      }),
    ),
  ),
  refuse: McpToolAccess.reads(() =>
    Effect.fail(
      new OrchestratorMcpFailure({ code: "thread_not_found", message: "No such thread." }),
    ),
  ),
});

const serveB = (descriptor: ExecutionEnvironmentDescriptor) =>
  servePeer(descriptor, McpHttpServer.toolkitRegistration(ProbeToolkit, probeHandlers));

/** Environment A, which links to B. */
const makeA = (
  descriptor: ExecutionEnvironmentDescriptor,
  secrets?: typeof ServerSecretStore.layer,
) =>
  layerLinkingEnvironment(descriptor, secrets).pipe(
    Layer.build,
    Effect.map((context) => ({
      links: Context.get(context, PeerLinks.PeerLinks),
      peer: Context.get(context, PeerMcpClient.PeerMcpClient),
      sql: Context.get(context, SqlClient.SqlClient),
      settings: Context.get(context, ServerSettings.ServerSettingsService),
    })),
  );

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box");
const probe = (
  a: Effect.Success<ReturnType<typeof makeA>>,
  limits: PeerMcpClient.PeerCallLimits = { runtimeMode: "full-access", interactionMode: "default" },
  tool = "probe",
) =>
  a.peer.call({
    environmentId: box.environmentId,
    tool,
    arguments: {},
    limits,
    success: Probe,
  });

const linkedSessions = (b: ServedPeer) => b.linkedSessions;

/** Another environment on a socket of its own, answering as `descriptor`. */
const serveApart = (descriptor: ExecutionEnvironmentDescriptor) =>
  Layer.build(Layer.fresh(NodeHttpServer.layerTest)).pipe(
    Effect.flatMap((server) => serveB(descriptor).pipe(Effect.provideContext(server))),
  );

it.live(
  "two Noise-only environments pair over pinned channels, make MCP calls and revoke the link",
  () =>
    Effect.gen(function* () {
      const aServer = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest));
      const bServer = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest));
      const cServer = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest));
      const origin = (server: typeof aServer) => {
        const a = Context.get(server, HttpServer.HttpServer).address;
        if (a._tag === "UnixPathAddress") throw new Error("test expected TCP listener");
        return `http://127.0.0.1:${a.port}`;
      };
      yield* Effect.promise(initializeConnectNoise);
      const token = Buffer.alloc(32, 3).toString("base64url");
      const host = (
        server: typeof aServer,
        descriptor: ExecutionEnvironmentDescriptor,
        seed: number,
        shared = token,
      ) => {
        const key = Buffer.alloc(32, seed);
        const pinned = {
          origin: origin(server),
          environmentId: descriptor.environmentId,
          pin: Buffer.from(noiseHostPublicKey(key)).toString("base64url"),
          token: shared,
        };
        return { server, descriptor, key, pinned };
      };
      const home = host(aServer, laptop, 17);
      const target = host(
        bServer,
        descriptorOf(box.environmentId, box.label, {
          linkClientPairing: true,
          linkPairingForLink: true,
        }),
        29,
      );
      const desk = host(
        cServer,
        descriptorOf("environment-desk", "Desk"),
        42,
        Buffer.alloc(32, 6).toString("base64url"),
      );
      const builderForDesk = { ...target.pinned, token: desk.pinned.token };
      const start = Effect.fn("test.serveNoisePeer")(function* (
        here: typeof home,
        ...peers: ReadonlyArray<TrustedPeer>
      ) {
        const noiseRoutes = Layer.unwrap(
          Effect.gen(function* () {
            const router = yield* HttpRouter.HttpRouter;
            yield* (yield* ServerSecretStore.ServerSecretStore).set(noiseHostKeyName, here.key);
            return ConnectNoise.routeLayer(
              () => Effect.die("A peer obtained device access"),
              undefined,
              (request, principal, socket) =>
                serveNoiseMedia(request, principal, socket, router).pipe(
                  Effect.provide(Layer.mock(GuestShareService)({})),
                ),
            );
          }),
        ).pipe(Layer.provide(ManagedPolicy.layerTest()));
        return yield* servePeer(
          here.descriptor,
          McpHttpServer.toolkitRegistration(ProbeToolkit, probeHandlers),
          Layer.merge(noiseRoutes, NoiseIngress.layer),
        ).pipe(
          Effect.provideContext(here.server),
          Effect.provideService(PeerTrust, { origin: here.pinned.origin, peers }),
        );
      });
      const serviceA = yield* start(home, target.pinned);
      const serviceB = yield* start(target, home.pinned, desk.pinned);
      yield* start(desk, builderForDesk);
      const linking = (here: typeof home, peer: TrustedPeer) =>
        makeA(here.descriptor).pipe(
          Effect.provideService(PeerTrust, { origin: here.pinned.origin, peers: [peer] }),
        );
      const a = yield* linking(home, target.pinned);
      const b = yield* linking(target, home.pinned);
      const pair = (from: typeof a, to: typeof serviceB) =>
        to.auth.issuePairingCredential({ access: "full-access", purpose: "peer-link" }).pipe(
          Effect.flatMap((grant) =>
            from.links.link({
              url: to.url,
              pairingCode: grant.credential,
              access: "full-access",
            }),
          ),
        );
      expect((yield* pair(a, serviceB)).environmentId).toBe(box.environmentId);
      expect((yield* pair(b, serviceA)).environmentId).toBe(laptop.environmentId);
      expect(yield* probe(a)).toMatchObject({ caller: "T3 Code · Laptop" });
      expect(
        yield* HttpClient.get(serviceB.url + "/.well-known/t3/environment").pipe(
          Effect.map((r) => r.status),
          Effect.provide(FetchHttpClient.layer),
        ),
      ).toBe(403);
      const request = (peer: TrustedPeer) =>
        PeerLinks.peerHttpClient.pipe(
          Effect.provideService(PeerTrust, { origin: home.pinned.origin, peers: [peer] }),
          Effect.flatMap((client) => client.get(peer.origin + "/.well-known/t3/environment")),
          Effect.provide(FetchHttpClient.layer),
        );
      expect(yield* Effect.isFailure(request({ ...target.pinned, pin: home.pinned.pin }))).toBe(
        true,
      );
      expect(yield* Effect.isFailure(request({ ...target.pinned, token: "f".repeat(43) }))).toBe(
        true,
      );
      expect(
        yield* Effect.isFailure(request({ ...target.pinned, environmentId: laptop.environmentId })),
      ).toBe(true);
      const trust = { origin: home.pinned.origin, peers: [target.pinned] };
      const normal = yield* serviceB.auth.issueMcpClientSession({
        label: "Local MCP app",
        access: "auto",
        peerLink: false,
        client: { deviceType: "bot" },
      });
      const transport = yield* PeerLinks.peerHttpClient.pipe(
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(PeerTrust, trust),
      );
      expect(
        (yield* transport.post(serviceB.url + "/mcp", {
          headers: { authorization: "Bearer " + normal.token },
        })).status,
      ).toBe(401);
      expect(yield* Effect.isFailure(transport.get(serviceB.url + "/api/auth/session"))).toBe(true);
      const peer = yield* a.links.resolve(box.environmentId);
      expect(
        (yield* transport.post(serviceB.url + "/api/attachments/upload/invalid.signature", {
          headers: { authorization: "Bearer " + peer.token },
          body: HttpBody.text("test", "application/octet-stream"),
        })).status,
      ).toBe(404);
      expect(
        (yield* transport.post(serviceB.url + "/api/attachments/upload/invalid.signature", {
          headers: { authorization: "Bearer " + normal.token },
          body: HttpBody.text("test", "application/octet-stream"),
        })).status,
      ).toBe(401);
      expect(
        yield* Effect.isFailure(transport.post(serviceB.url + "/api/attachments/upload/one/two")),
      ).toBe(true);

      const ordinaryRegistration = yield* transport.post(serviceB.url + "/oauth/mcp/register", {
        body: HttpBody.jsonUnsafe({
          client_name: "Ordinary app",
          redirect_uris: ["https://app.example/callback"],
        }),
      });
      expect(ordinaryRegistration.status).toBe(400);
      const revokeOrdinary = yield* transport.post(serviceB.url + "/oauth/mcp/revoke", {
        body: HttpBody.text(
          new URLSearchParams({ token: normal.token }).toString(),
          "application/x-www-form-urlencoded",
        ),
      });
      expect(revokeOrdinary.status).toBe(200);
      expect(
        (yield* serviceB.auth.listSessions()).some((s) => s.sessionId === normal.sessionId),
      ).toBe(true);

      const pairing = yield* PeerClientPairing.PeerClientPairing.pipe(
        Effect.provide(PeerClientPairing.layer),
        Effect.provideService(EnvironmentAuth.EnvironmentAuth, serviceA.auth),
        Effect.provideService(PeerLinks.PeerLinks, a.links),
        Effect.provideService(PeerTrust, trust),
        Effect.provide(FetchHttpClient.layer),
      );
      const phone = yield* serviceA.auth.issueSession({ scopes: [AuthAccessWriteScope] });
      const ask = pairing.requestForLink(
        { environmentId: box.environmentId, access: "auto" },
        phone,
      );
      const ordinary = yield* ask;
      expect(ordinary.type).toBe("noise");
      expect(ordinary).not.toHaveProperty("credential");
      const invitation = yield* ask.pipe(Effect.provideService(NoiseCaller, true));
      if (invitation.type !== "noise-link")
        return yield* Effect.die("Expected a protected peer-link invitation");
      const input = {
        url: target.pinned.origin,
        expectedEnvironmentId: box.environmentId,
        pairingCode: invitation.credential,
        access: "auto" as const,
        expectedNoisePin: invitation.hostPin,
      };
      expect(
        yield* Effect.isFailure(
          a.links.link({ ...input, expectedNoisePin: peerHostPin(home.pinned) }),
        ),
      ).toBe(true);
      expect(
        yield* Effect.isFailure(
          a.links.link({ ...input, alternateUrls: ["https://elsewhere.example"] }),
        ),
      ).toBe(true);
      expect(
        yield* Effect.isFailure(
          a.links.link({ ...input, expectedEnvironmentId: laptop.environmentId }),
        ),
      ).toBe(true);
      expect(yield* a.links.unlink(box.environmentId)).toEqual({ removed: true, endedThere: true });
      expect(yield* serviceB.linkedSessions).toEqual([]);
      expect(yield* Effect.isFailure(probe(a))).toBe(true);
      const c = yield* linking(desk, builderForDesk);
      expect((yield* c.links.link(input)).access).toBe("auto");
      expect(yield* probe(c)).toMatchObject({ caller: "T3 Code · Desk" });
      const restart = (configured: typeof trust | null) =>
        layerLinkingEnvironment(
          desk.descriptor,
          ServerSecretStore.layer,
          Layer.succeed(SqlClient.SqlClient, c.sql),
        ).pipe(
          Layer.build,
          Effect.map((context) => Context.get(context, PeerLinks.PeerLinks)),
          Effect.provideService(PeerTrust, configured),
          Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
        );
      // A previously direct link adopts the host pin once. Removing trust must never downgrade its bearer.
      yield* c.sql`UPDATE peer_environment_links SET noise_pin = NULL`;
      const adopted = yield* restart({ origin: desk.pinned.origin, peers: [builderForDesk] });
      expect(Option.getOrThrow(yield* adopted.get(box.environmentId)).urls).toEqual([
        target.pinned.origin,
      ]);
      const withoutPin = yield* restart(null);
      expect(Option.getOrThrow(yield* withoutPin.get(box.environmentId)).urls).toEqual([]);
      expect(yield* Effect.isFailure(withoutPin.resolve(box.environmentId))).toBe(true);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_NOISE_ONLY: "true" } })),
      ),
    ),
);
it.effect("only returns configured private HTTPS origins for an encrypted caller", () =>
  Effect.gen(function* () {
    const { links, sql } = yield* makeA(laptop);
    const direct = "https://box.example.ts.net:8443";
    yield* sql`
      INSERT INTO peer_environment_links (
        environment_id, secret_name, label, urls_json, access, linked_at, expires_at, fenced
      ) VALUES (
        ${box.environmentId}, 'test-secret', 'Box',
        ${JSON.stringify(["https://relay.example.com", direct, "https://user@box.example.ts.net:8443", "https://box.example.ts.net"])}, 'auto',
        '2026-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z', 1
      )
    `;
    const stored = yield* links
      .get(box.environmentId)
      .pipe(Effect.provideService(NoiseCaller, true));
    expect(Option.getOrThrow(stored).urls).toEqual([direct]);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnv({
          env: {
            T3CODE_NOISE_PEER_ORIGINS: "https://relay.example.com,https://box.example.ts.net:8443",
          },
        }),
      ),
    ),
  ),
);

it.effect(
  "a saved link without a host pin still works for a Noise caller, though a new one is refused",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* serveB(box);
        const a = yield* makeA(laptop);
        const pairing = yield* b.auth.issuePairingCredential();
        yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });

        // This host has no Noise pin, so the stored row records none.
        expect(yield* a.sql`SELECT noise_pin FROM peer_environment_links`).toEqual([
          { noise_pin: null },
        ]);

        // A Noise caller may still use the link this host already saved.
        const stored = yield* a.links
          .get(box.environmentId)
          .pipe(Effect.provideService(NoiseCaller, true));
        expect(Option.getOrThrow(stored).urls).toEqual([b.url]);
        expect(
          (yield* a.links.list.pipe(Effect.provideService(NoiseCaller, true))).map(
            (link) => link.status,
          ),
        ).toEqual(["reachable"]);
        expect(
          (yield* a.links.resolve(box.environmentId).pipe(Effect.provideService(NoiseCaller, true)))
            .url,
        ).toBe(b.url);
        expect(
          yield* a.links.unlink(box.environmentId).pipe(Effect.provideService(NoiseCaller, true)),
        ).toEqual({ removed: true, endedThere: true });
        expect(yield* linkedSessions(b)).toEqual([]);

        // A new link would send its pairing code where nothing here vouches for it.
        const again = yield* b.auth.issuePairingCredential();
        const refused = yield* a.links
          .link({ url: b.url, pairingCode: again.credential, access: "auto" })
          .pipe(Effect.provideService(NoiseCaller, true), Effect.flip);
        expect(refused.reason).toBe("unreachable");
        expect(yield* linkedSessions(b)).toEqual([]);
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeHttpServer.layerTest,
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
        ),
      ),
    ),
);

it.effect(
  "a saved link without a pin is filtered out on a Noise-only host, not reported as merely asleep",
  () =>
    Effect.gen(function* () {
      const secrets = new Map<string, Uint8Array>();
      const secretStore = Layer.succeed(ServerSecretStore.ServerSecretStore, {
        get: (name) => Effect.succeed(Option.fromNullishOr(secrets.get(name))),
        set: (name, value) => Effect.sync(() => void secrets.set(name, value)),
        create: (name, value) => Effect.sync(() => void secrets.set(name, value)),
        getOrCreateRandom: () => Effect.die("unused in this test"),
        remove: (name) => Effect.sync(() => void secrets.delete(name)),
      });
      const a = yield* makeA(laptop, secretStore);
      yield* a.sql`
        INSERT INTO peer_environment_links (
          environment_id, secret_name, label, urls_json, access, linked_at, expires_at, fenced
        ) VALUES (
          ${box.environmentId}, 'test-secret', 'Box',
          ${JSON.stringify(["https://box.example.ts.net:8443"])}, 'auto',
          '2026-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z', 1
        )
      `;
      secrets.set("test-secret", new TextEncoder().encode("token"));

      expect(Option.getOrThrow(yield* a.links.get(box.environmentId)).urls).toEqual([]);
      expect((yield* a.links.list).map((link) => [link.urls, link.status])).toEqual([
        [[], "unreachable"],
      ]);
      const refused = yield* a.links.resolve(box.environmentId).pipe(Effect.flip);
      expect(refused.reason).toBe("unreachable");
      expect(refused.message).toBe(PeerLinks.NOISE_LINK_POLICY_BLOCKED);
      expect(refused.message).not.toContain("did not answer at .");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_NOISE_ONLY: "true" } })),
      ),
    ),
);

it.effect("a stored link stays filtered when only public peer origins are configured", () =>
  Effect.gen(function* () {
    const a = yield* makeA(laptop);
    yield* a.sql`
        INSERT INTO peer_environment_links (
          environment_id, secret_name, label, urls_json, access, linked_at, expires_at, fenced
        ) VALUES (
          ${box.environmentId}, 'test-secret', 'Box',
          ${JSON.stringify(["https://box.example.ts.net:8443"])}, 'auto',
          '2026-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z', 1
        )
      `;
    expect(Option.getOrThrow(yield* a.links.get(box.environmentId)).urls).toEqual([]);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnv({ env: { T3CODE_NOISE_PEER_ORIGINS: "https://relay.example.com" } }),
      ),
    ),
  ),
);

it.effect("routes peer reads to readers and sees uncommitted link updates", () =>
  Effect.gen(function* () {
    const context = yield* layerLinkingEnvironment(
      laptop,
      ServerSecretStore.layer,
      layerReaderDatabase,
    ).pipe(Layer.build);
    const links = Context.get(context, PeerLinks.PeerLinks);
    const sql = Context.get(context, SqlClient.SqlClient);
    yield* sql`
      INSERT INTO peer_environment_links (
        environment_id, secret_name, label, urls_json, access, linked_at, expires_at, fenced
      ) VALUES (
        ${box.environmentId}, 'test-secret', 'Box', '[]', 'auto',
        '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z', 1
      )
    `;
    const { queries, trace } = traceSqlRouting();
    yield* links.list.pipe(trace);
    expect(Option.getOrThrow(yield* links.get(box.environmentId).pipe(trace)).label).toBe("Box");
    const reads = queries.filter(({ query }) =>
      query.includes("SELECT * FROM peer_environment_links"),
    );
    expect(reads).toHaveLength(2);
    expect(reads.map((row) => row.connection)).toEqual(["reader", "reader"]);
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`UPDATE peer_environment_links SET label = 'Uncommitted box'`;
        expect(Option.getOrThrow(yield* links.get(box.environmentId)).label).toBe(
          "Uncommitted box",
        );
        expect((yield* links.list)[0]?.label).toBe("Uncommitted box");
      }),
    );
    expect(yield* links.unlink(box.environmentId)).toEqual({ removed: true, endedThere: false });
    expect(yield* links.list).toEqual([]);
  }),
);

it.effect("links with a pairing code, and the peer holds its agents to the limits they carry", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const a = yield* makeA(laptop);

      const refused = yield* a.links
        .link({ url: b.url, pairingCode: "not-a-code", access: "auto" })
        .pipe(Effect.flip);
      expect(refused.reason).toBe("pairing_rejected");
      expect(yield* linkedSessions(b)).toEqual([]);

      const pairing = yield* b.auth.issuePairingCredential({
        access: "auto",
        purpose: "peer-link",
      });
      const linked = yield* a.links.link({
        url: b.url,
        pairingCode: pairing.credential,
        access: "auto",
      });
      expect(linked).toMatchObject({
        environmentId: box.environmentId,
        label: "Box",
        urls: [b.url],
        access: "auto",
      });
      // B lists the link under A's name, where it can be revoked.
      expect((yield* linkedSessions(b)).map((session) => session.client.label)).toEqual([
        "T3 Code · Laptop",
      ]);
      expect(
        (yield* a.links.list).map(({ environmentId, status }) => [environmentId, status]),
      ).toEqual([[box.environmentId, "reachable"]]);

      // The caller's limits narrow the link's access; they never widen it.
      expect(
        yield* probe(a, { runtimeMode: "approval-required", interactionMode: "plan" }),
      ).toEqual({ caller: "T3 Code · Laptop", modes: "approval-required/plan" });
      expect(yield* probe(a)).toEqual({ caller: "T3 Code · Laptop", modes: "auto/default" });

      // A refusal keeps the peer's reason.
      const notFound = yield* probe(a, undefined, "refuse").pipe(Effect.flip);
      expect(notFound).toMatchObject({ code: "thread_not_found", message: "No such thread." });

      // Unlinking ends the session on B too, instead of leaving a live credential behind.
      expect(yield* a.links.unlink(box.environmentId)).toEqual({ removed: true, endedThere: true });
      expect(yield* linkedSessions(b)).toEqual([]);

      // An address that now answers as another environment never receives the token.
      const other = yield* serveApart(descriptorOf("environment-other", "Other"));
      const relink = yield* b.auth.issuePairingCredential({ access: "auto", purpose: "peer-link" });
      yield* a.links.link({ url: b.url, pairingCode: relink.credential, access: "auto" });
      yield* a.sql`UPDATE peer_environment_links SET urls_json = ${JSON.stringify([other.url])}`;
      expect(yield* a.links.unlink(box.environmentId)).toEqual({
        removed: true,
        endedThere: false,
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("the peer names a linked environment by its current name after it is renamed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const renamable: { -readonly [K in keyof typeof laptop]: (typeof laptop)[K] } = { ...laptop };
      const a = yield* makeA(renamable);
      yield* a.links.link({
        url: b.url,
        pairingCode: (yield* b.auth.issuePairingCredential({
          access: "auto",
          purpose: "peer-link",
        })).credential,
        access: "auto",
      });
      expect((yield* probe(a)).caller).toBe("T3 Code · Laptop");

      renamable.label = "Desk";
      expect((yield* probe(a)).caller).toBe("T3 Code · Desk");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** A bare HTTP server on a socket of its own, answering with `handle`. */
const serveRaw = <E, R>(
  handle: (
    request: HttpServerRequest.HttpServerRequest,
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
) =>
  Layer.build(Layer.fresh(NodeHttpServer.layerTest)).pipe(
    Effect.flatMap((server) =>
      Effect.gen(function* () {
        yield* HttpServer.serve(Effect.flatMap(HttpServerRequest.HttpServerRequest, handle)).pipe(
          Layer.build,
        );
        const address = (yield* HttpServer.HttpServer).address;
        if (address._tag === "UnixPathAddress") return yield* Effect.die("expected a TCP address");
        return `http://127.0.0.1:${address.port}`;
      }).pipe(Effect.provideContext(server)),
    ),
  );

it.effect("never follows a peer's redirect with the pairing code", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const received = yield* Ref.make<ReadonlyArray<string>>([]);
      const elsewhere = yield* serveRaw((request) =>
        Ref.update(received, (seen) => [...seen, `${request.method} ${request.url}`]).pipe(
          Effect.as(HttpServerResponse.empty({ status: 404 })),
        ),
      );
      // Answers as B, then sends every linking request on to another address.
      const front = yield* serveRaw((request) =>
        request.url.startsWith("/.well-known/t3/environment")
          ? HttpClient.get(`${b.url}${request.url}`).pipe(
              Effect.flatMap((response) => response.text),
              Effect.map((body) =>
                HttpServerResponse.text(body, { contentType: "application/json" }),
              ),
              Effect.provide(FetchHttpClient.layer),
              Effect.orDie,
            )
          : Effect.succeed(
              HttpServerResponse.empty({
                status: 307,
                headers: { location: `${elsewhere}${request.url}` },
              }),
            ),
      );
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links
        .link({ url: front, pairingCode: pairing.credential, access: "auto" })
        .pipe(Effect.flip);
      expect(yield* Ref.get(received)).toEqual([]);
      expect(yield* a.links.list).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("never sends a link's token to an address that stops answering as that peer", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });
      yield* probe(a);
      expect((yield* Ref.get(b.bearers)).length).toBeGreaterThan(0);

      // The address now answers as another environment, as a reused LAN address would.
      yield* Ref.set(b.descriptor, descriptorOf("environment-impostor", "Impostor"));
      yield* Ref.set(b.bearers, []);
      const failed = yield* probe(a).pipe(Effect.flip);
      expect(failed.message).toContain("Box did not answer");
      expect(yield* Ref.get(b.bearers)).toEqual([]);
      expect((yield* a.links.list).map((link) => link.status)).toEqual(["unreachable"]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("lists a peer asleep at every address as unreachable within one probe budget", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      // Another address of the same machine, asleep too.
      const wake = yield* Deferred.make<void>();
      const elsewhere = yield* serveRaw(() =>
        Deferred.await(wake).pipe(Effect.as(HttpServerResponse.empty({ status: 503 }))),
      );
      yield* Effect.addFinalizer(() => Deferred.succeed(wake, undefined));
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({
        url: b.url,
        alternateUrls: [elsewhere],
        pairingCode: pairing.credential,
        access: "auto",
      });

      yield* Ref.set(b.asleep, true);
      const listing = yield* a.links.list.pipe(Effect.forkScoped);
      yield* Queue.take(b.unanswered);
      yield* TestClock.adjust(Duration.seconds(3));
      const listed = yield* Fiber.join(listing);
      expect(listed.map((link) => link.status)).toEqual(["unreachable"]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("waits past the direct listing timeout for a cold-waking SSH-bridged link", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const descriptorBody = yield* HttpClient.get(`${b.url}/.well-known/t3/environment`).pipe(
        Effect.flatMap((response) => response.text),
        Effect.provide(FetchHttpClient.layer),
      );
      const requested = yield* Queue.unbounded<void>();
      let wake = yield* Deferred.make<void>();
      const relayOrigin = yield* serveRaw(() =>
        Effect.gen(function* () {
          yield* Queue.offer(requested, undefined);
          yield* Deferred.await(wake);
          return HttpServerResponse.text(descriptorBody, {
            contentType: "application/json",
          });
        }),
      );
      yield* Effect.addFinalizer(() => Deferred.succeed(wake, undefined));
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });
      const bridgeUrl = `${relayOrigin}/api/ssh-bridge/bridge_1234`;
      yield* a.sql`
        UPDATE peer_environment_links SET urls_json = ${JSON.stringify([bridgeUrl])}
        WHERE environment_id = ${box.environmentId}
      `;

      // Cold SSH wakeup finishes after 8s (> 5s direct listing timeout, < 20s bridged timeout).
      const listing = yield* a.links.list.pipe(Effect.forkScoped);
      yield* Queue.take(requested);
      yield* TestClock.adjust(Duration.seconds(8));
      yield* Deferred.succeed(wake, undefined);
      expect((yield* Fiber.join(listing)).map((link) => link.status)).toEqual(["reachable"]);

      // A bridged target that stays silent past the 20s bridged budget still settles as unreachable.
      wake = yield* Deferred.make<void>();
      const timedOutListing = yield* a.links.list.pipe(Effect.forkScoped);
      yield* Queue.take(requested);
      yield* TestClock.adjust(Duration.seconds(20));
      expect((yield* Fiber.join(timedOutListing)).map((link) => link.status)).toEqual([
        "unreachable",
      ]);
      yield* Deferred.succeed(wake, undefined);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** The served peer's address under a host name that is not this machine's own `localhost`. */
const byHostName = (peer: ServedPeer) => peer.url.replace("127.0.0.1", "localhost.");

const LOOPBACK = [{ address: "127.0.0.1", family: 4 }];

/** The served peer's address under another host name, which the test's resolver decides. */
const underName = (peer: ServedPeer, host: string) => peer.url.replace("127.0.0.1", host);

/** One more link, listed under `label`, to an environment whose only address is `url`. */
const linkAlso = (a: Effect.Success<ReturnType<typeof makeA>>, url: string, label: string) => a.sql`
  INSERT INTO peer_environment_links (
    environment_id, secret_name, label, urls_json, access, linked_at, expires_at,
    last_reached_at, last_error, fenced
  )
  SELECT ${`environment-${label}`}, secret_name, ${label}, ${JSON.stringify([url])}, access,
    linked_at, expires_at, last_reached_at, last_error, fenced
  FROM peer_environment_links WHERE environment_id = ${box.environmentId}
`;

it.effect("reaches a peer saved under a host name while other peers' names do not resolve", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const slow = Array.from({ length: 8 }, (_, index) => `asleep-${index}.tailnet.ts.net`);
      const stalled = new Map<string, (addresses: typeof LOOPBACK) => void>();
      const allStalled = yield* Deferred.make<void>();
      const a = yield* makeA(laptop).pipe(
        Effect.provideService(PeerNameLookup.Resolver, {
          concurrent: 32,
          lookup: (host) =>
            slow.includes(host)
              ? new Promise((resolve) => {
                  stalled.set(host, resolve);
                  if (stalled.size === slow.length) Deferred.doneUnsafe(allStalled, Effect.void);
                })
              : Promise.resolve(LOOPBACK),
        }),
      );
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });
      yield* a.sql`
        UPDATE peer_environment_links SET urls_json = ${JSON.stringify([byHostName(b)])}
      `;
      // Eight more links, listed before Box, whose names the resolver does not answer.
      for (const [index, host] of slow.entries()) {
        yield* linkAlso(a, underName(b, host), `A sleeper ${index}`);
      }

      const listing = yield* a.links.list.pipe(Effect.forkScoped);
      yield* Deferred.await(allStalled);
      // A call goes through while all eight lookups are still held.
      expect((yield* probe(a)).caller).toContain("Laptop");
      // The resolver answers at last, with an address where another environment lives.
      for (const resolve of stalled.values()) resolve(LOOPBACK);
      const listed = yield* Fiber.join(listing);
      expect(listed.map((link) => link.status)).toEqual([
        ...slow.map(() => "unreachable"),
        "reachable",
      ]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("reaches a peer by host name while unseen slow names are held and more names queue", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const aliases = Array.from({ length: 8 }, (_, index) => `box-${index}.tailnet.ts.net`);
      const lookedUp: Array<string> = [];
      const sleepers = ["asleep-a.tailnet.ts.net", "asleep-b.tailnet.ts.net"];
      const release: Array<(addresses: typeof LOOPBACK) => void> = [];
      const stalled = yield* Deferred.make<void>();
      const a = yield* makeA(laptop).pipe(
        Effect.provideService(PeerNameLookup.Resolver, {
          concurrent: 3,
          lookup: (host) => {
            lookedUp.push(host);
            if (!sleepers.includes(host)) return Promise.resolve(LOOPBACK);
            return new Promise((resolve) => {
              release.push(resolve);
              if (release.length === sleepers.length) Deferred.doneUnsafe(stalled, Effect.void);
            });
          },
        }),
      );
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });
      // More names than may be looked up at once, all of them Box's. Its session uses the first.
      yield* a.sql`
        UPDATE peer_environment_links
        SET urls_json = ${JSON.stringify([byHostName(b), ...aliases.map((host) => underName(b, host))])}
      `;
      for (const [index, host] of sleepers.entries()) {
        yield* linkAlso(a, underName(b, host), `A sleeper ${index}`);
      }

      const listing = yield* a.links.list.pipe(Effect.forkScoped);
      yield* Deferred.await(stalled);
      // The sleepers hold two of the three slots; the calls to Box queue for the third.
      expect((yield* probe(a)).caller).toContain("Laptop");
      expect(lookedUp).toEqual(expect.arrayContaining([...aliases, "localhost."]));
      for (const resolve of release) resolve(LOOPBACK);
      const listed = yield* Fiber.join(listing);
      expect(listed.map((link) => link.status)).toEqual([
        "unreachable",
        "unreachable",
        "reachable",
      ]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("lists a peer as reachable at another address while its first one sleeps", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const described = yield* HttpClient.get(`${b.url}/.well-known/t3/environment`).pipe(
        Effect.flatMap((response) => response.text),
        Effect.provide(FetchHttpClient.layer),
      );
      // Another address of the same machine that answers.
      const elsewhere = yield* serveRaw(() =>
        Effect.succeed(HttpServerResponse.text(described, { contentType: "application/json" })),
      );
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({
        url: b.url,
        alternateUrls: [elsewhere],
        pairingCode: pairing.credential,
        access: "auto",
      });

      yield* Ref.set(b.asleep, true);
      expect((yield* a.links.list).map((link) => link.status)).toEqual(["reachable"]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("resolves a link at its answering address without waiting out a sleeping first", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const described = yield* HttpClient.get(`${b.url}/.well-known/t3/environment`).pipe(
        Effect.flatMap((response) => response.text),
        Effect.provide(FetchHttpClient.layer),
      );
      // Answer only after the first address is asleep, without advancing either probe's timeout.
      const elsewhere = yield* serveRaw(() =>
        Queue.take(b.unanswered).pipe(
          Effect.as(HttpServerResponse.text(described, { contentType: "application/json" })),
        ),
      );
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({
        url: b.url,
        alternateUrls: [elsewhere],
        pairingCode: pairing.credential,
        access: "auto",
      });

      yield* Ref.set(b.asleep, true);
      expect((yield* a.links.resolve(box.environmentId)).url).toBe(elsewhere);

      // The clock never moves: both the initial resolve and later resolves must race the addresses.
      expect((yield* a.links.resolve(box.environmentId)).url).toBe(elsewhere);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("tells the agent to link again once the peer revokes the link or it expires", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });
      yield* probe(a);

      const [session] = yield* linkedSessions(b);
      yield* b.auth.revokeSession(session!.sessionId);
      const revoked = yield* probe(a).pipe(Effect.flip);
      expect(revoked.code).toBe("capability_denied");
      expect(revoked.message).toContain("revoked there");

      yield* a.links.link({
        url: b.url,
        pairingCode: (yield* b.auth.issuePairingCredential()).credential,
        access: "auto",
      });
      // A link made with a peer that later answers without the fence, as
      // one made before the fence or a peer moved back to such a version.
      yield* Ref.set(b.descriptor, descriptorOf("environment-box", "Box", { linkFence: false }));
      yield* Ref.set(b.bearers, []);
      const unfenced = yield* probe(a).pipe(Effect.flip);
      expect(unfenced.code).toBe("capability_denied");
      expect(unfenced.message).toContain("cannot keep a linked agent's limits");
      expect(yield* Ref.get(b.bearers)).toEqual([]);
      yield* Ref.set(b.descriptor, box);

      // A link stored before links were marked: its session there is not a
      // link's, so the peer would not fence its work even though it can.
      yield* a.sql`UPDATE peer_environment_links SET fenced = 0`;
      // Linking again is its only way back, as for an expired link.
      expect((yield* a.links.list).map((link) => link.status)).toEqual(["expired"]);
      const legacy = yield* probe(a).pipe(Effect.flip);
      expect(legacy.code).toBe("capability_denied");
      expect(legacy.message).toContain("Link it again");
      expect(yield* Ref.get(b.bearers)).toEqual([]);
      yield* a.links.link({
        url: b.url,
        pairingCode: (yield* b.auth.issuePairingCredential()).credential,
        access: "auto",
      });
      yield* probe(a);

      yield* TestClock.adjust(Duration.days(31));
      expect((yield* a.links.list).map((link) => link.status)).toEqual(["expired"]);
      expect(yield* a.links.names).toEqual([]);
      yield* Ref.set(b.bearers, []);
      const expired = yield* probe(a).pipe(Effect.flip);
      expect(expired.code).toBe("capability_denied");
      expect(expired.message).toContain("expired");
      expect(yield* Ref.get(b.bearers)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "refuses to link itself, plain http off this machine and the tailnet, or a peer that cannot hold a linked agent to its limits",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* serveB(
          descriptorOf("environment-box", "Box", { mcpModeLimitHeader: false }),
        );
        const a = yield* makeA(laptop);
        const pairing = yield* b.auth.issuePairingCredential();
        const older = yield* a.links
          .link({ url: b.url, pairingCode: pairing.credential, access: "auto" })
          .pipe(Effect.flip);
        expect(older.reason).toBe("incompatible");
        // Nor one whose link's work could reach the user's own threads there.
        yield* Ref.set(b.descriptor, descriptorOf("environment-box", "Box", { linkFence: false }));
        const unfenced = yield* a.links
          .link({ url: b.url, pairingCode: pairing.credential, access: "auto" })
          .pipe(Effect.flip);
        expect(unfenced.reason).toBe("incompatible");

        // Plain http to a LAN address would carry the code and token in clear.
        const lan = yield* a.links
          .link({
            url: "http://192.168.1.20:3773",
            pairingCode: pairing.credential,
            access: "auto",
          })
          .pipe(Effect.flip);
        expect(lan.message).toContain("plain http");
        const lanAlternate = yield* a.links
          .link({
            url: b.url,
            alternateUrls: ["http://192.168.1.20:3773"],
            pairingCode: pairing.credential,
            access: "auto",
          })
          .pipe(Effect.flip);
        expect(lanAlternate.message).toContain("plain http");

        yield* Ref.set(b.descriptor, laptop);
        const self = yield* a.links
          .link({ url: b.url, pairingCode: pairing.credential, access: "auto" })
          .pipe(Effect.flip);
        expect(self.reason).toBe("self");
        // Neither attempt spent the pairing code on a session.
        expect(yield* linkedSessions(b)).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "linking a picked machine skips an address that answers as another, and never signs in there",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const impostor = yield* serveApart(descriptorOf("environment-impostor", "Impostor"));
        const b = yield* serveB(box);
        const a = yield* makeA(laptop);
        const pairing = yield* b.auth.issuePairingCredential();
        const linked = yield* a.links.link({
          url: impostor.url,
          alternateUrls: [b.url],
          pairingCode: pairing.credential,
          access: "auto",
          expectedEnvironmentId: box.environmentId,
        });
        expect(linked).toMatchObject({ environmentId: box.environmentId, urls: [b.url] });
        // A picked machine is never linked at this machine's own loopback.
        const own = yield* a.links
          .link({
            url: b.url.replace("127.0.0.1", "localhost"),
            pairingCode: pairing.credential,
            access: "auto",
            expectedEnvironmentId: box.environmentId,
          })
          .pipe(Effect.flip);
        expect(own.message).toContain("is this machine");
        yield* probe(a);
        expect(yield* linkedSessions(impostor)).toEqual([]);
        expect(yield* Ref.get(impostor.bearers)).toEqual([]);
        expect((yield* linkedSessions(b)).length).toBe(1);

        // An address alone that answers as the linked box never takes over its link.
        yield* Ref.set(impostor.descriptor, box);
        const second = yield* impostor.auth.issuePairingCredential();
        const taken = yield* a.links
          .link({ url: impostor.url, pairingCode: second.credential, access: "auto" })
          .pipe(Effect.flip);
        expect(taken.message).toContain("already linked");
        expect(yield* linkedSessions(impostor)).toEqual([]);
        expect(Option.getOrUndefined(yield* a.links.get(box.environmentId))?.urls).toEqual([b.url]);
        // The address the link already has still renews it.
        const renewal = yield* b.auth.issuePairingCredential();
        expect(
          yield* a.links.link({ url: b.url, pairingCode: renewal.credential, access: "auto" }),
        ).toMatchObject({ urls: [b.url] });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.live(
  "links C -> A (SshBridgeProxy) -> B end-to-end, supports direct A -> B ssh-bridge://, and supports Noise transitive hop pinning",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        // 1. Start isolated peer B (never directly contacted by C).
        const b = yield* serveApart(
          descriptorOf(box.environmentId, box.label, {
            linkClientPairing: true,
            linkPairingForLink: true,
          }),
        );
        const bWsUrl = b.url.replace(/^http:/u, "ws:");

        // 2. Start relay host A hosting ServerSshEnvironmentManager + SshBridgeProxy + ConnectNoise.
        yield* Effect.promise(initializeConnectNoise);
        const relayServer = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest));
        const relayAddr = Context.get(relayServer, HttpServer.HttpServer).address;
        if (relayAddr._tag === "UnixPathAddress") throw new Error("test expected TCP listener");
        const relayOrigin = `http://127.0.0.1:${relayAddr.port}`;
        const relayDescriptor = descriptorOf("environment-relay-a", "Relay A");
        const relayKey = Buffer.alloc(32, 71);
        const sharedNoiseToken = Buffer.alloc(32, 9).toString("base64url");
        const relayPinned: TrustedPeer = {
          origin: relayOrigin,
          environmentId: relayDescriptor.environmentId,
          pin: Buffer.from(noiseHostPublicKey(relayKey)).toString("base64url"),
          token: sharedNoiseToken,
        };
        const serverCOrigin = "http://127.0.0.1:49999";
        const serverCDescriptor = descriptorOf("environment-server-c", "Server C");
        const serverCKey = Buffer.alloc(32, 73);
        const serverCPinned: TrustedPeer = {
          origin: serverCOrigin,
          environmentId: serverCDescriptor.environmentId,
          pin: Buffer.from(noiseHostPublicKey(serverCKey)).toString("base64url"),
          token: sharedNoiseToken,
        };

        let overrideTunnelUrl: string | null = null;
        let tunnelEnsures = 0;
        const fakeTunnel = Layer.succeed(
          SshTunnel.SshEnvironmentManager,
          SshTunnel.SshEnvironmentManager.of({
            ensureEnvironment: (target) =>
              Effect.sync(() => {
                tunnelEnsures += 1;
                if (overrideTunnelUrl !== null) {
                  const nextUrl = overrideTunnelUrl;
                  overrideTunnelUrl = null;
                  return {
                    target,
                    remotePort: Number(new URL(nextUrl).port),
                    httpBaseUrl: nextUrl,
                    wsBaseUrl: nextUrl.replace(/^http/, "ws") + "/ws",
                    pairingToken: null,
                    remoteServerKind: "managed" as const,
                  };
                }
                return {
                  target,
                  remotePort: new URL(b.url).port ? Number(new URL(b.url).port) : 80,
                  httpBaseUrl: b.url,
                  wsBaseUrl: bWsUrl,
                  pairingToken: null,
                  remoteServerKind: "managed" as const,
                };
              }),
            finishTunnelClaim: () => Effect.void,
            disconnectEnvironment: () => Effect.void,
            closeAllTunnels: Effect.void,
            markTunnelsUnverified: Effect.void,
          }),
        );
        const relayBase = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          FetchHttpClient.layer,
          NetService.layer,
        );
        const relayConfig = ServerConfig.layerTest(process.cwd(), { prefix: "t3-ssh-relay-" }).pipe(
          Layer.provide(relayBase),
        );
        const relaySqlite = SqlitePersistence.layerMemory;
        const relaySecrets = ServerSecretStore.layer.pipe(
          Layer.provide(relayConfig),
          Layer.provide(relayBase),
        );
        const relayPolicy = ManagedPolicy.layerTest();
        const relaySettings = ServerSettings.layer.pipe(
          Layer.provide(relayPolicy),
          Layer.provide(relaySecrets),
          Layer.provide(relaySqlite),
          Layer.provide(relayConfig),
          Layer.provide(relayBase),
        );
        const relayEnv = Layer.mergeAll(
          Layer.succeed(ServerEnvironment.ServerEnvironment, {
            getEnvironmentId: Effect.succeed(relayDescriptor.environmentId),
            getDescriptor: Effect.succeed(relayDescriptor),
          }),
          Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
            getEnvironmentId: Effect.succeed(relayDescriptor.environmentId),
          }),
        );
        const relayAuth = EnvironmentAuth.layer.pipe(
          Layer.provideMerge(relaySqlite),
          Layer.provide(relayPolicy),
          Layer.provide(relaySecrets),
          Layer.provide(relayEnv),
          Layer.provide(relayConfig),
          Layer.provide(relayBase),
        );
        const relayTickets = SshBridgeTickets.layer.pipe(
          Layer.provide(relaySecrets),
          Layer.provide(relayConfig),
          Layer.provide(relayBase),
        );
        const relaySshManager = ServerSshEnvironmentManager.layerWithTunnelManager.pipe(
          Layer.provide(fakeTunnel),
          Layer.provide(relayTickets),
          Layer.provide(relayEnv),
          Layer.provide(relaySecrets),
          Layer.provide(relaySqlite),
          Layer.provide(relayConfig),
          Layer.provide(relayBase),
        );
        const relayPeerTrust = Layer.succeed(PeerTrust, {
          origin: relayOrigin,
          peers: [serverCPinned],
        });
        const relayNoiseRoutes = Layer.unwrap(
          Effect.gen(function* () {
            const router = yield* HttpRouter.HttpRouter;
            yield* (yield* ServerSecretStore.ServerSecretStore).set(noiseHostKeyName, relayKey);
            return ConnectNoise.routeLayer(
              () => Effect.die("A peer obtained device access"),
              undefined,
              (request, principal, socket) =>
                serveNoiseMedia(request, principal, socket, router).pipe(
                  Effect.provideService(GuestShareService, {
                    untilRevoked: () => Effect.never,
                  } as unknown as GuestShareService["Service"]),
                ),
            );
          }),
        ).pipe(Layer.provide(relayPolicy));

        const relayAllRoutes = Layer.mergeAll(SshBridgeProxy.layer, relayNoiseRoutes);
        const relayPeerServices = Layer.mergeAll(PeerMcpClient.layer, PeerClientPairing.layer).pipe(
          Layer.provideMerge(PeerLinks.layer),
        );
        const relayRuntime = Layer.mergeAll(
          HttpRouter.serve(relayAllRoutes, { disableListenLog: true, disableLogger: true }),
          relayPeerServices,
        ).pipe(
          Layer.provideMerge(relaySshManager),
          Layer.provide(relayTickets),
          Layer.provideMerge(relayAuth),
          Layer.provide(relaySettings),
          Layer.provide(relayEnv),
          Layer.provide(relaySecrets),
          Layer.provide(relaySqlite),
          Layer.provide(relayConfig),
          Layer.provide(relayPeerTrust),
          Layer.provide(relayBase),
          Layer.provide(Layer.succeedContext(relayServer)),
          Layer.fresh,
        );
        const relayCtx = yield* Layer.build(relayRuntime);
        const sshManager = Context.get(
          relayCtx,
          ServerSshEnvironmentManager.ServerSshEnvironmentManager,
        );
        const relayPeerLinks = Context.get(relayCtx, PeerLinks.PeerLinks);
        const relayPeerMcp = Context.get(relayCtx, PeerMcpClient.PeerMcpClient);
        const relayClientPairing = Context.get(relayCtx, PeerClientPairing.PeerClientPairing);
        const relayAuthSvc = Context.get(relayCtx, EnvironmentAuth.EnvironmentAuth);

        // Add B on relay host A with bridge_enabled = false initially.
        const added = yield* sshManager.add({
          target: { alias: "isolated-b", hostname: "10.0.0.2", username: "dev", port: 22 },
          label: "Box",
        });
        expect(added.bridgeEnabled).toBe(false);

        // Direct A -> B peer link over internal ssh-bridge:// works WITHOUT enabling bridge sharing.
        const directPairing = yield* b.auth.issuePairingCredential({
          access: "full-access",
          purpose: "peer-link",
        });
        const directLink = yield* relayPeerLinks.link({
          url: `${SSH_BRIDGE_INTERNAL_SCHEME}${added.id}`,
          pairingCode: directPairing.credential,
          access: "full-access",
        });
        expect(directLink.bridged).toBe(true);
        expect(directLink.urls).toEqual([`${SSH_BRIDGE_INTERNAL_SCHEME}${added.id}`]);
        expect(
          yield* relayPeerMcp.call({
            environmentId: box.environmentId,
            tool: "probe",
            arguments: {},
            limits: { runtimeMode: "full-access", interactionMode: "default" },
            success: Probe,
          }),
        ).toMatchObject({ caller: "T3 Code · Relay A" });

        // A dead cached ssh-bridge:// tunnel is invalidated on TransportError and re-dialed on retry.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const ephemeral = yield* serveApart(box);
            yield* sshManager.invalidateTunnel(added.id);
            overrideTunnelUrl = ephemeral.url;
            const seededUpstream = yield* sshManager.ensureBridgeUpstream(added.id, {
              requireBridgeEnabled: false,
            });
            expect(seededUpstream.httpBaseUrl).toBe(ephemeral.url);
          }),
        );
        // Ephemeral server is now closed, simulating an SSH tunnel dying while cached.
        const ensuresBeforeRecovery = tunnelEnsures;
        expect(
          yield* relayPeerMcp.call({
            environmentId: box.environmentId,
            tool: "probe",
            arguments: {},
            limits: { runtimeMode: "full-access", interactionMode: "default" },
            success: Probe,
          }),
        ).toMatchObject({ caller: "T3 Code · Relay A" });
        expect(tunnelEnsures).toBeGreaterThan(ensuresBeforeRecovery);
        const relayAdminSession = yield* relayAuthSvc.issueSession({
          scopes: [AuthAccessWriteScope],
        });
        expect(
          yield* relayClientPairing.request(
            { environmentId: box.environmentId },
            { sessionId: relayAdminSession.sessionId, scopes: [AuthAccessWriteScope] },
          ),
        ).toEqual({
          type: "unsupported",
          environmentId: box.environmentId,
          label: box.label,
          urls: [],
          reason: "refused",
        });

        // 3. Enable bridge sharing on A and link Server C -> A -> B over HTTP bridge + bridgeToken.
        yield* sshManager.setBridgeEnabled(added.id, true);
        const bridgeToken = yield* sshManager.createBridgePeerToken({
          bridgeId: added.id,
          label: "Server C",
        });
        const bridgeUrl = `${relayOrigin}${buildSshBridgePathPrefix(added.id)}`;
        const cLinkingCtx = yield* Layer.build(layerLinkingEnvironment(serverCDescriptor));
        const cAuthCtx = yield* Layer.build(
          layerEnvironmentAuth("t3-c-bridge-auth-", serverCDescriptor.environmentId),
        );
        const cAuth = Context.get(cAuthCtx, EnvironmentAuth.EnvironmentAuth);
        const cPairingCtx = yield* PeerClientPairing.layer.pipe(
          Layer.provide(Layer.succeedContext(cLinkingCtx)),
          Layer.provide(Layer.succeed(EnvironmentAuth.EnvironmentAuth, cAuth)),
          Layer.provide(FetchHttpClient.layer),
          Layer.build,
        );
        const cLinks = Context.get(cLinkingCtx, PeerLinks.PeerLinks);
        const cMcp = Context.get(cLinkingCtx, PeerMcpClient.PeerMcpClient);
        const cClientPairing = Context.get(cPairingCtx, PeerClientPairing.PeerClientPairing);

        // Bridge peer tokens are rejected unless primary and all alternate URLs match the same bridgeId.
        const rejectedNonBridge = yield* cLinks
          .link({
            url: relayOrigin,
            pairingCode: "unused",
            bridgeToken: bridgeToken.secret,
            access: "full-access",
          })
          .pipe(Effect.flip);
        expect(rejectedNonBridge.reason).toBe("pairing_rejected");

        const rejectedMixedAlternate = yield* cLinks
          .link({
            url: bridgeUrl,
            alternateUrls: [relayOrigin],
            pairingCode: "unused",
            bridgeToken: bridgeToken.secret,
            access: "full-access",
          })
          .pipe(Effect.flip);
        expect(rejectedMixedAlternate.reason).toBe("pairing_rejected");

        const rejectedMismatchedBridge = yield* cLinks
          .link({
            url: bridgeUrl,
            alternateUrls: [`${relayOrigin}/api/ssh-bridge/bridge_other`],
            pairingCode: "unused",
            bridgeToken: bridgeToken.secret,
            access: "full-access",
          })
          .pipe(Effect.flip);
        expect(rejectedMismatchedBridge.reason).toBe("pairing_rejected");

        const cPairing = yield* b.auth.issuePairingCredential({
          access: "full-access",
          purpose: "peer-link",
        });
        const cLinked = yield* cLinks.link({
          url: bridgeUrl,
          pairingCode: cPairing.credential,
          bridgeToken: bridgeToken.secret,
          access: "full-access",
        });
        expect(cLinked.environmentId).toBe(box.environmentId);
        expect(cLinked.urls).toEqual([bridgeUrl]);
        expect(cLinked.bridged).toBe(true);

        const cListed = yield* cLinks.list;
        expect(cListed).toHaveLength(1);
        expect(cListed[0]?.status).toBe("reachable");
        expect(cListed[0]?.bridged).toBe(true);

        expect(
          yield* cMcp.call({
            environmentId: box.environmentId,
            tool: "probe",
            arguments: {},
            limits: { runtimeMode: "full-access", interactionMode: "default" },
            success: Probe,
          }),
        ).toMatchObject({ caller: "T3 Code · Server C" });

        // PeerClientPairing refuses bridged C -> A -> B links cleanly.
        const cAdminSession = yield* cAuth.issueSession({ scopes: [AuthAccessWriteScope] });
        expect(
          yield* cClientPairing.request(
            { environmentId: box.environmentId },
            { sessionId: cAdminSession.sessionId, scopes: [AuthAccessWriteScope] },
          ),
        ).toEqual({
          type: "unsupported",
          environmentId: box.environmentId,
          label: box.label,
          urls: [],
          reason: "refused",
        });

        // Revoking the bridge peer token on A immediately blocks C's calls.
        expect(yield* sshManager.revokeBridgePeerToken(bridgeToken.token.id)).toBe(true);
        const afterRevoke = yield* cMcp
          .call({
            environmentId: box.environmentId,
            tool: "probe",
            arguments: {},
            limits: { runtimeMode: "full-access", interactionMode: "default" },
            success: Probe,
          })
          .pipe(Effect.flip);
        expect(afterRevoke.code).toBe("orchestration_error");
        expect(yield* cLinks.unlink(box.environmentId)).toMatchObject({ removed: true });

        // 4. Noise-only transitive hop pinning: Server C pins ONLY Relay A (never B),
        //    yet pairs and runs MCP tools on B through A's encrypted Noise peer channel.
        const noiseBridgeToken = yield* sshManager.createBridgePeerToken({
          bridgeId: added.id,
          label: "Noise Server C",
        });
        const noiseC = yield* makeA(serverCDescriptor).pipe(
          Effect.provideService(PeerTrust, { origin: serverCOrigin, peers: [relayPinned] }),
          Effect.provide(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_NOISE_ONLY: "true" } })),
          ),
        );
        const noisePairing = yield* b.auth.issuePairingCredential({
          access: "auto",
          purpose: "peer-link",
        });
        const noiseLinked = yield* noiseC.links.link({
          url: bridgeUrl,
          pairingCode: noisePairing.credential,
          bridgeToken: noiseBridgeToken.secret,
          access: "auto",
        });
        expect(noiseLinked.environmentId).toBe(box.environmentId);
        expect(noiseLinked.urls).toEqual([bridgeUrl]);
        expect(noiseLinked.bridged).toBe(true);
        expect(
          yield* noiseC.peer.call({
            environmentId: box.environmentId,
            tool: "probe",
            arguments: {},
            limits: { runtimeMode: "auto", interactionMode: "default" },
            success: Probe,
          }),
        ).toMatchObject({ caller: "T3 Code · Server C", modes: "auto/default" });
        expect(yield* noiseC.links.unlink(box.environmentId)).toEqual({
          removed: true,
          endedThere: true,
        });
      }),
    ),
);
