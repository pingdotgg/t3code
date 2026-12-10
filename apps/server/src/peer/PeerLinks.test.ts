import { NodeHttpServer } from "@effect/platform-node";
import { type ExecutionEnvironmentDescriptor, OrchestratorMcpFailure } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import type * as SshTunnel from "@t3tools/ssh/tunnel";
import { SshReadinessError } from "@t3tools/ssh/errors";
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
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { Tool, Toolkit } from "effect/ai";
import {
  FetchHttpClient,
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
  layerLinkingEnvironment,
  servePeer,
  type ServedPeer,
} from "./PeerLinks.testkit.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import { layerReaderDatabase, traceSqlRouting } from "../persistence/testkit/SqliteRouting.ts";
import * as PeerNameLookup from "./PeerNameLookup.ts";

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
  ssh?: SshTunnel.SshEnvironmentManager["Service"],
) =>
  layerLinkingEnvironment(descriptor, secrets, undefined, undefined, ssh).pipe(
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

it.effect("reports SSH setup failures without misidentifying the peer", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const a = yield* makeA(laptop, undefined, {
        ensureEnvironment: () =>
          Effect.fail(new SshReadinessError({ message: "refused", cause: null })),
        finishTunnelClaim: () => Effect.void,
        disconnectEnvironment: () => Effect.void,
        markTunnelsUnverified: Effect.void,
        closeAllTunnels: Effect.void,
      });
      const error = yield* a.links
        .link({
          url: "ssh://user@box.local",
          pairingCode: "unused",
          access: "read-only",
        })
        .pipe(Effect.flip);
      expect(error.reason).toBe("unreachable");
      expect(error.message).toContain("Remote Login");
      expect(error.message).toContain("Local Network");
    }),
  ),
);

it.effect("allows SSH bootstrap to finish before starting the descriptor deadline", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const started = yield* Deferred.make<void>();
      const ready = yield* Deferred.make<void>();
      const a = yield* makeA(laptop, undefined, {
        ensureEnvironment: (target) =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(ready)),
            Effect.as({
              target,
              httpBaseUrl: b.url,
              wsBaseUrl: b.url.replace("http:", "ws:"),
              pairingToken: null,
              remotePort: 3773,
            }),
          ),
        finishTunnelClaim: () => Effect.void,
        disconnectEnvironment: () => Effect.void,
        markTunnelsUnverified: Effect.void,
        closeAllTunnels: Effect.void,
      });
      const pairing = yield* b.auth.issuePairingCredential();
      const linking = yield* Effect.forkChild(
        a.links.link({
          url: "ssh://user@box.local",
          pairingCode: pairing.credential,
          access: "read-only",
        }),
      );
      yield* Deferred.await(started);
      yield* TestClock.adjust(Duration.seconds(11));
      yield* Deferred.succeed(ready, undefined);
      expect(yield* Fiber.join(linking)).toMatchObject({
        environmentId: box.environmentId,
        label: box.label,
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "keeps SSH routes durable, enforces agent limits, and refuses a different peer after reconnect",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* serveB(box);
        const disconnected: string[] = [];
        const a = yield* makeA(laptop, undefined, {
          ensureEnvironment: (target) =>
            Effect.succeed({
              target,
              httpBaseUrl: b.url,
              wsBaseUrl: b.url.replace("http:", "ws:"),
              pairingToken: null,
              remotePort: 3773,
            }),
          finishTunnelClaim: () => Effect.void,
          disconnectEnvironment: (target) =>
            Effect.sync(() => {
              disconnected.push(target.hostname);
            }),
          markTunnelsUnverified: Effect.void,
          closeAllTunnels: Effect.void,
        });
        const pairing = yield* b.auth.issuePairingCredential();
        const linked = yield* a.links.link({
          url: "ssh://user@box.local:2222",
          pairingCode: pairing.credential,
          access: "read-only",
        });
        expect(linked.urls).toEqual(["ssh://user@box.local:2222"]);
        expect((yield* a.links.resolve(box.environmentId)).url).toBe(b.url);
        expect((yield* probe(a)).modes).toBe("approval-required/default");
        const [session] = yield* linkedSessions(b);
        yield* b.auth.revokeSession(session!.sessionId);
        expect((yield* probe(a).pipe(Effect.flip)).code).toBe("capability_denied");
        yield* a.links.link({
          url: "ssh://user@box.local:2222",
          pairingCode: (yield* b.auth.issuePairingCredential()).credential,
          access: "full-access",
        });
        expect((yield* probe(a)).modes).toBe("full-access/default");
        expect(yield* a.links.unlink(box.environmentId)).toEqual({
          removed: true,
          endedThere: true,
        });
        expect(yield* linkedSessions(b)).toEqual([]);
        expect(disconnected).toEqual(["box.local"]);
        yield* a.links.link({
          url: "ssh://user@box.local:2222",
          pairingCode: (yield* b.auth.issuePairingCredential()).credential,
          access: "full-access",
        });
        yield* Ref.set(b.descriptor, descriptorOf("different-environment", "Different"));
        const before = yield* Ref.get(b.bearers);
        expect((yield* a.links.resolve(box.environmentId).pipe(Effect.flip)).reason).toBe(
          "unreachable",
        );
        expect(yield* Ref.get(b.bearers)).toEqual(before);
        expect(yield* a.links.unlink(box.environmentId)).toEqual({
          removed: true,
          endedThere: false,
        });
        expect(yield* Ref.get(b.bearers)).toEqual(before);
        expect(disconnected).toEqual(["box.local", "box.local"]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("rejects SSH passwords, paths, and arguments before opening a connection", () =>
  Effect.scoped(
    Effect.gen(function* () {
      let opened = false;
      const a = yield* makeA(laptop, undefined, {
        ensureEnvironment: () =>
          Effect.sync(() => {
            opened = true;
            throw new Error("must not connect");
          }),
        finishTunnelClaim: () => Effect.void,
        disconnectEnvironment: () => Effect.void,
        markTunnelsUnverified: Effect.void,
        closeAllTunnels: Effect.void,
      });
      for (const url of [
        "ssh://user:secret@box",
        "ssh://box/path",
        "ssh://box?command=id",
        "ssh://-option",
        "ssh://user%20name@box",
        "ssh://user@$(id).corp.example",
        "ssh://user@box;id",
        "ssh://user@box`id`",
      ]) {
        expect(
          (yield* a.links
            .link({ url, pairingCode: "unused", access: "full-access" })
            .pipe(Effect.flip)).reason,
        ).toBe("unreachable");
      }
      expect(opened).toBe(false);
      expect(yield* a.links.list).toEqual([]);
    }),
  ),
);

/** Another environment on a socket of its own, answering as `descriptor`. */
const serveApart = (descriptor: ExecutionEnvironmentDescriptor) =>
  Layer.build(Layer.fresh(NodeHttpServer.layerTest)).pipe(
    Effect.flatMap((server) => serveB(descriptor).pipe(Effect.provideContext(server))),
  );

it.effect.each(["address", "machine"] as const)(
  "signs in through the verified SSH endpoint when linking by %s",
  (selection) =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* serveB(box);
        const other = yield* serveApart(descriptorOf("environment-other", "Other"));
        let connections = 0;
        const a = yield* makeA(laptop, undefined, {
          ensureEnvironment: (target) =>
            Effect.sync(() => {
              connections += 1;
              const url = connections === 1 ? b.url : other.url;
              return {
                target,
                httpBaseUrl: url,
                wsBaseUrl: url.replace("http:", "ws:"),
                pairingToken: null,
                remotePort: 3773,
              };
            }),
          finishTunnelClaim: () => Effect.void,
          disconnectEnvironment: () => Effect.void,
          markTunnelsUnverified: Effect.void,
          closeAllTunnels: Effect.void,
        });
        const pairing = yield* b.auth.issuePairingCredential();
        const linked = yield* a.links.link({
          url: "ssh://user@box.local",
          pairingCode: pairing.credential,
          access: "read-only",
          ...(selection === "machine" ? { expectedEnvironmentId: box.environmentId } : {}),
        });
        expect(linked.environmentId).toBe(box.environmentId);
        expect(linked.urls).toEqual(["ssh://user@box.local"]);
        expect(yield* linkedSessions(b)).toHaveLength(1);
        expect(yield* linkedSessions(other)).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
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

it.effect(
  "each machine's Linked environments beta gates links, and a link waits while it is off",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* serveB(box);
        const a = yield* makeA(laptop);
        const pairing = yield* b.auth.issuePairingCredential();
        const link = a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });

        yield* a.settings.updateSettings({ linkedEnvironmentsEnabled: false });
        expect(yield* link.pipe(Effect.flip)).toMatchObject({
          reason: "disabled",
          message: PeerLinks.LINKED_ENVIRONMENTS_OFF,
        });
        expect(yield* Ref.get(b.bearers)).toEqual([]);

        yield* a.settings.updateSettings({ linkedEnvironmentsEnabled: true });
        yield* b.settings.updateSettings({ linkedEnvironmentsEnabled: false });
        const refusedThere = yield* link.pipe(Effect.flip);
        expect(refusedThere.reason).toBe("pairing_rejected");
        expect(refusedThere.message).toContain("Linked environments is off on that machine");
        expect(yield* linkedSessions(b)).toEqual([]);

        yield* b.settings.updateSettings({ linkedEnvironmentsEnabled: true });
        yield* link;
        yield* b.settings.updateSettings({ linkedEnvironmentsEnabled: false });
        // Not final, so a task already running there picks up again once it is back on.
        const waiting = yield* probe(a).pipe(Effect.flip);
        expect(waiting.code).toBe("orchestration_error");
        expect(waiting.message).toContain("has Linked environments turned off");
        yield* b.settings.updateSettings({ linkedEnvironmentsEnabled: true });
        expect(yield* probe(a)).toEqual({ caller: "T3 Code · Laptop", modes: "auto/default" });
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
      const first = yield* a.links.resolve(box.environmentId).pipe(Effect.forkScoped);
      yield* Queue.take(b.unanswered);
      expect((yield* Fiber.join(first)).url).toBe(elsewhere);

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

it.effect("linking a picked machine that answers nowhere names it and links nothing", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const impostor = yield* serveApart(descriptorOf("environment-impostor", "Impostor"));
      const a = yield* makeA(laptop);
      const failed = yield* a.links
        .link({
          url: impostor.url,
          alternateUrls: ["http://192.168.1.20:3773"],
          pairingCode: "unused",
          access: "auto",
          expectedEnvironmentId: box.environmentId,
          expectedLabel: "Box",
        })
        .pipe(Effect.flip);
      expect(failed.reason).toBe("unreachable");
      expect(failed.answeredAs).toBe("Impostor");
      expect(failed.message).toBe(
        `This environment could not reach Box: ${new URL(impostor.url).origin} answered as another environment, Impostor. http://192.168.1.20:3773 is plain http, which would send the link's credentials unencrypted. Use its https or Tailscale address, or ssh://user@host for an encrypted LAN connection.`,
      );
      expect(yield* a.links.list).toEqual([]);
      expect(yield* linkedSessions(impostor)).toEqual([]);

      // Every address refused: the message says why.
      const refused = yield* a.links
        .link({
          url: "http://192.168.1.20:3773",
          pairingCode: "unused",
          access: "auto",
          expectedEnvironmentId: box.environmentId,
          expectedLabel: "Box",
        })
        .pipe(Effect.flip);
      expect(refused.message).toContain("could not reach Box");
      expect(refused.message).toContain("plain http");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
