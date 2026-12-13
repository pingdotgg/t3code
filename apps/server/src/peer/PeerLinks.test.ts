// @effect-diagnostics-next-line nodeBuiltinImport:off - binds 127.0.0.1 at a port it is given, as another program on the machine would.
import * as NodeHttp from "node:http";

// @effect-diagnostics-next-line nodeBuiltinImport:off - The HTTPS test server needs certificate bytes.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - A peer with a certificate this machine does not trust.
import * as NodeHttps from "node:https";
import { NodeHttpServer } from "@effect/platform-node";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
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
  HttpClient,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  linkTo,
  retryProbesAtOnce,
  servePeer,
  type ServedPeer,
} from "./PeerLinks.testkit.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";

import { layerReaderDatabase, traceSqlRouting } from "../persistence/testkit/SqliteRouting.ts";

/** What B's probe saw: the calling client and the modes it may start work with. */
const Probe = Schema.Struct({ caller: Schema.String, modes: Schema.String });

const ProbeToolkit = Toolkit.make(
  Tool.make("probe", {
    description: "Reports the calling client and the modes it may start work with.",
    success: Probe,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [
      McpInvocationContext.McpInvocationContext,
      ThreadManagement.ThreadManagementService,
    ],
  }),
  Tool.make("refuse", {
    description: "Always refuses.",
    success: Probe,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [
      McpInvocationContext.McpInvocationContext,
      ThreadManagement.ThreadManagementService,
    ],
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
      secrets: Context.get(context, ServerSecretStore.ServerSecretStore),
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

it.effect(
  "renews only inside the expiry window and swaps the stored secret without changing the grant",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* serveB(box);
        const a = yield* makeA(laptop);
        const pairing = yield* b.auth.issuePairingCredential();
        const original = yield* a.links.link({
          url: b.url,
          pairingCode: pairing.credential,
          access: "auto",
        });
        const [before] = yield* a.sql<{
          secret_name: string;
        }>`SELECT secret_name FROM peer_environment_links`;
        const token = yield* a.links.resolve(box.environmentId);
        const count = (yield* linkedSessions(b)).length;
        yield* TestClock.adjust(Duration.days(9));
        yield* a.links.renew(box.environmentId);
        expect(yield* a.links.get(box.environmentId)).toEqual(Option.some(original));
        expect((yield* linkedSessions(b)).length).toBe(count);
        yield* TestClock.adjust(Duration.days(1));
        yield* a.settings.updateSettings({ linkedEnvironmentsEnabled: false });
        yield* a.links.renew(box.environmentId);
        expect(yield* a.links.get(box.environmentId)).toEqual(Option.some(original));
        yield* a.settings.updateSettings({ linkedEnvironmentsEnabled: true });
        yield* b.settings.updateSettings({ linkedEnvironmentsEnabled: false });
        yield* a.links.renew(box.environmentId);
        expect(yield* a.links.get(box.environmentId)).toEqual(Option.some(original));
        yield* b.settings.updateSettings({ linkedEnvironmentsEnabled: true });
        yield* a.links.renew(box.environmentId);
        const renewed = Option.getOrThrow(yield* a.links.get(box.environmentId));
        expect(renewed).toEqual({
          ...original,
          expiresAt: DateTime.add(original.expiresAt, { days: 10 }),
        });
        const [after] = yield* a.sql<{
          secret_name: string;
        }>`SELECT secret_name FROM peer_environment_links`;
        expect(after!.secret_name).not.toBe(before!.secret_name);
        expect(yield* a.secrets.get(before!.secret_name)).toEqual(Option.none());
        expect(Option.isSome(yield* a.secrets.get(after!.secret_name))).toBe(true);
        expect((yield* a.links.resolve(box.environmentId)).token).not.toBe(token.token);
        expect(yield* probe(a)).toEqual({ caller: "T3.CodeShip · Laptop", modes: "auto/default" });
        yield* TestClock.adjust(Duration.days(20));
        const currentSession = (yield* linkedSessions(b))[0]!;
        yield* b.auth.revokeSession(currentSession.sessionId);
        const beforeRevoked = yield* a.links.get(box.environmentId);
        yield* a.links.renew(box.environmentId);
        expect(yield* a.links.get(box.environmentId)).toEqual(beforeRevoked);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("keeps older peers linked and explains how to enable automatic renewal", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      const original = yield* a.links.link({
        url: b.url,
        pairingCode: pairing.credential,
        access: "auto",
      });
      const [before] = yield* a.sql<{
        secret_name: string;
      }>`SELECT secret_name FROM peer_environment_links`;
      yield* TestClock.adjust(Duration.days(21));
      yield* Ref.set(b.renewalError, "unsupported_grant_type");
      yield* a.links.renew(box.environmentId);
      const after = Option.getOrThrow(yield* a.links.get(box.environmentId));
      expect(after).toEqual({
        ...original,
        lastError: "Update Box so this link can renew itself.",
      });
      expect(yield* a.sql`SELECT secret_name FROM peer_environment_links`).toEqual([before]);
      expect(Option.isSome(yield* a.secrets.get(before!.secret_name))).toBe(true);
      yield* Ref.set(b.renewalError, undefined);
      yield* a.links.renew(box.environmentId);
      expect(Option.getOrThrow(yield* a.links.get(box.environmentId)).lastError).toBeNull();
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** A secret store that reports each secret it removes, as a renewal does with the token it replaced. */
const secretsReportingRemovals = (removed: Queue.Queue<string>) =>
  Layer.effect(
    ServerSecretStore.ServerSecretStore,
    Effect.gen(function* () {
      const store = yield* ServerSecretStore.ServerSecretStore;
      return ServerSecretStore.ServerSecretStore.of({
        ...store,
        remove: (name) => store.remove(name).pipe(Effect.tap(() => Queue.offer(removed, name))),
      });
    }),
  ).pipe(Layer.provide(ServerSecretStore.layer));

it.effect("the scoped worker renews at startup and on its hourly tick", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const removed = yield* Queue.unbounded<string>();
      const b = yield* serveB(box);
      const a = yield* makeA(laptop, secretsReportingRemovals(removed));
      const pairing = yield* b.auth.issuePairingCredential();
      const original = yield* a.links.link({
        url: b.url,
        pairingCode: pairing.credential,
        access: "auto",
      });
      yield* TestClock.adjust(Duration.days(20));
      yield* a.links.start;
      yield* Queue.take(removed);
      const renewed = Option.getOrThrow(yield* a.links.get(box.environmentId));
      expect(renewed.expiresAt).toEqual(DateTime.add(original.expiresAt, { days: 20 }));
      // Make the local expiry stale again. The hourly exchange must restore the peer's
      // deadline, which moves at most once per day even when a fresh bearer is requested.
      yield* a.sql`UPDATE peer_environment_links SET expires_at = ${DateTime.formatIso(original.expiresAt)}`;
      yield* TestClock.adjust(Duration.hours(1));
      yield* Queue.take(removed);
      expect(Option.getOrThrow(yield* a.links.get(box.environmentId)).expiresAt).toEqual(
        renewed.expiresAt,
      );
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "a peer that answers for three minutes once in 34 days keeps its link without a pairing code",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const removed = yield* Queue.unbounded<string>();
        const b = yield* serveB(box);
        const a = yield* makeA(laptop, secretsReportingRemovals(removed));
        yield* linkTo(a.links, b);
        const reachable = (urls: ReadonlyArray<string>) =>
          a.sql`UPDATE peer_environment_links SET urls_json = ${JSON.stringify(urls)}`;
        // No hourly check runs while it is up: only its answer can renew the link.
        yield* reachable(["http://127.0.0.1:1"]);
        yield* TestClock.adjust(Duration.days(18));
        expect((yield* a.links.list.pipe(retryProbesAtOnce)).map((link) => link.status)).toEqual([
          "unreachable",
        ]);

        yield* TestClock.adjust(Duration.days(1));
        yield* reachable([b.url]);
        expect((yield* a.links.list).map((link) => link.status)).toEqual(["reachable"]);
        yield* Queue.take(removed);
        yield* TestClock.adjust(Duration.minutes(3));
        yield* reachable(["http://127.0.0.1:1"]);

        yield* TestClock.adjust(Duration.days(15));
        yield* reachable([b.url]);
        expect(yield* probe(a)).toEqual({ caller: "T3.CodeShip · Laptop", modes: "auto/default" });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "renewal leaves unreachable and wrong-identity peers unchanged and never sends their token",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* serveB(box);
        const a = yield* makeA(laptop);
        const pairing = yield* b.auth.issuePairingCredential();
        const original = yield* a.links.link({
          url: b.url,
          pairingCode: pairing.credential,
          access: "read-only",
        });
        yield* TestClock.adjust(Duration.days(21));
        yield* Ref.set(b.bearers, []);
        yield* Ref.set(b.descriptor, laptop);
        yield* a.links.renew(box.environmentId).pipe(Effect.ignore);
        expect(yield* a.links.get(box.environmentId)).toEqual(Option.some(original));
        expect(yield* Ref.get(b.bearers)).toEqual([]);
        yield* a.sql`UPDATE peer_environment_links SET urls_json = ${JSON.stringify(["http://127.0.0.1:1"])}`;
        const unreachable = yield* a.links.get(box.environmentId);
        yield* a.links.renew(box.environmentId).pipe(Effect.ignore, retryProbesAtOnce);
        expect(yield* a.links.get(box.environmentId)).toEqual(unreachable);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "discards replacement secrets after a failed update or concurrent unlink, and renews once at a time",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const written = yield* Queue.unbounded<string>();
        const pause = yield* Ref.make(false);
        const resume = yield* Deferred.make<void>();
        const observingSecrets = Layer.effect(
          ServerSecretStore.ServerSecretStore,
          Effect.gen(function* () {
            const store = yield* ServerSecretStore.ServerSecretStore;
            return ServerSecretStore.ServerSecretStore.of({
              ...store,
              set: (name, value) =>
                store.set(name, value).pipe(
                  Effect.andThen(
                    Effect.gen(function* () {
                      yield* Queue.offer(written, name);
                      if (yield* Ref.get(pause)) yield* Deferred.await(resume);
                    }),
                  ),
                ),
            });
          }),
        ).pipe(Layer.provide(ServerSecretStore.layer));
        const b = yield* serveB(box);
        const a = yield* makeA(laptop, observingSecrets);
        const pairing = yield* b.auth.issuePairingCredential();
        const original = yield* a.links.link({
          url: b.url,
          pairingCode: pairing.credential,
          access: "auto",
        });
        const originalSecret = yield* Queue.take(written);
        yield* TestClock.adjust(Duration.days(21));
        yield* a.sql`CREATE TRIGGER refuse_renewal BEFORE UPDATE ON peer_environment_links BEGIN SELECT RAISE(FAIL, 'test storage failure'); END`;
        expect((yield* a.links.renew(box.environmentId).pipe(Effect.flip)).reason).toBe("storage");
        expect(yield* a.links.get(box.environmentId)).toEqual(Option.some(original));
        expect(Option.isSome(yield* a.secrets.get(originalSecret))).toBe(true);
        expect(yield* a.secrets.get(yield* Queue.take(written))).toEqual(Option.none());
        yield* a.sql`DROP TRIGGER refuse_renewal`;
        yield* Effect.all([a.links.renew(box.environmentId), a.links.renew(box.environmentId)], {
          concurrency: "unbounded",
          discard: true,
        });
        yield* Queue.take(written);
        expect(yield* Queue.size(written)).toBe(0);
        yield* TestClock.adjust(Duration.days(11));
        yield* Ref.set(pause, true);
        const renewing = yield* a.links.renew(box.environmentId).pipe(Effect.forkChild);
        const replacement = yield* Queue.take(written);
        yield* a.links.unlink(box.environmentId);
        yield* Deferred.succeed(resume, undefined);
        yield* Fiber.join(renewing);
        expect(yield* a.links.get(box.environmentId)).toEqual(Option.none());
        expect(yield* a.secrets.get(replacement)).toEqual(Option.none());
        expect(yield* a.secrets.get(originalSecret)).toEqual(Option.none());
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** Another environment on a socket of its own, answering as `descriptor`. */
const serveApart = (descriptor: ExecutionEnvironmentDescriptor) =>
  Layer.build(Layer.fresh(NodeHttpServer.layerTest)).pipe(
    Effect.flatMap((server) => serveB(descriptor).pipe(Effect.provideContext(server))),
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
        "T3.CodeShip · Laptop",
      ]);
      expect(
        (yield* a.links.list).map(({ environmentId, status }) => [environmentId, status]),
      ).toEqual([[box.environmentId, "reachable"]]);

      // The caller's limits narrow the link's access; they never widen it.
      expect(
        yield* probe(a, { runtimeMode: "approval-required", interactionMode: "plan" }),
      ).toEqual({ caller: "T3.CodeShip · Laptop", modes: "approval-required/plan" });
      expect(yield* probe(a)).toEqual({ caller: "T3.CodeShip · Laptop", modes: "auto/default" });

      // A linked environment calling in asks for its own link back to renew.
      expect(new Set(yield* Ref.get(b.contacts))).toEqual(new Set([laptop.environmentId]));

      // A refusal keeps the peer's reason.
      const notFound = yield* probe(a, undefined, "refuse").pipe(Effect.flip);
      expect(notFound).toMatchObject({ code: "thread_not_found", message: "No such thread." });

      const initial = yield* a.links.resolve(box.environmentId);
      yield* TestClock.adjust(Duration.days(21));
      yield* a.links.renew(box.environmentId);
      const renewed = yield* a.links.resolve(box.environmentId);
      expect(renewed.token).not.toBe(initial.token);
      expect(yield* linkedSessions(b)).toHaveLength(1);
      // Unlinking ends the session on B too, instead of leaving a live credential behind.
      expect(yield* a.links.unlink(box.environmentId)).toEqual({ removed: true, endedThere: true });
      expect(yield* linkedSessions(b)).toEqual([]);
      for (const { token } of [initial, renewed]) {
        const request = HttpServerRequest.fromWeb(
          new Request(b.url, { headers: { authorization: `Bearer ${token}` } }),
        );
        expect(yield* b.auth.authenticateMcpClient(request).pipe(Effect.flip)).toMatchObject({
          _tag: "ServerAuthInvalidCredentialError",
        });
      }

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
        expect(yield* probe(a)).toEqual({ caller: "T3.CodeShip · Laptop", modes: "auto/default" });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a link whose row cannot be stored keeps none of its token", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const held = yield* Ref.make<ReadonlySet<string>>(new Set());
      const noted = Layer.effect(
        ServerSecretStore.ServerSecretStore,
        Effect.map(ServerSecretStore.make, (store) =>
          ServerSecretStore.ServerSecretStore.of({
            ...store,
            set: (name, value) =>
              store
                .set(name, value)
                .pipe(Effect.andThen(Ref.update(held, (names) => new Set([...names, name])))),
            remove: (name) =>
              store
                .remove(name)
                .pipe(
                  Effect.andThen(
                    Ref.update(held, (names) => new Set([...names].filter((at) => at !== name))),
                  ),
                ),
          }),
        ),
      );
      const a = yield* makeA(laptop, noted);
      yield* a.sql`
        CREATE TRIGGER refuse_link BEFORE INSERT ON peer_environment_links
        BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END
      `;
      const pairing = yield* b.auth.issuePairingCredential();
      const failed = yield* a.links
        .link({ url: b.url, pairingCode: pairing.credential, access: "auto" })
        .pipe(Effect.flip);
      expect(failed.reason).toBe("storage");
      expect(yield* Ref.get(held)).toEqual(new Set());
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("two links racing to one peer leave the stored access matching the token", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const a = yield* makeA(laptop);
      const [first, second] = yield* Effect.all(
        [b.auth.issuePairingCredential(), b.auth.issuePairingCredential()],
        { concurrency: 2 },
      );
      yield* Effect.all(
        [
          a.links.link({ url: b.url, pairingCode: first.credential, access: "read-only" }),
          a.links.link({ url: b.url, pairingCode: second.credential, access: "full-access" }),
        ],
        { concurrency: 2 },
      );
      const [stored] = yield* a.links.list;
      // The token sent is the one issued with the access the row records.
      const { modes } = yield* probe(a);
      expect(modes).toBe(
        stored!.access === "read-only" ? "approval-required/default" : "full-access/default",
      );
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

it.effect.each([
  { version: packageJson.version, advice: "returned an invalid sign-in response", status: 201 },
  { version: "0.0.1", advice: "Update T3.CodeShip on Box", status: 201 },
  { version: packageJson.version, advice: "stopped answering while linking", status: 503 },
])("explains an invalid sign-in reply (peer $version, HTTP $status)", (row) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { version, advice, status } = row;
      const peer = { ...descriptorOf("environment-sign-in", "Box"), serverVersion: version };
      const front = yield* serveRaw((request) =>
        Effect.succeed(
          HttpServerResponse.text(
            request.url.startsWith("/.well-known/t3/environment") ? JSON.stringify(peer) : "{}",
            {
              status: request.url.startsWith("/.well-known/t3/environment") ? 200 : status,
              contentType: "application/json",
            },
          ),
        ),
      );
      const a = yield* makeA(laptop);
      const pairing = yield* (yield* serveB(box)).auth.issuePairingCredential();
      const failure = yield* a.links
        .link({ url: front, pairingCode: pairing.credential, access: "auto" })
        .pipe(Effect.flip);
      expect(failure).toMatchObject({
        reason: status === 201 ? "incompatible" : "unreachable",
        message: expect.stringContaining(advice),
        ...(status === 503 ? { cause: { _tag: "HttpClientError" } } : {}),
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("never sends a link's token to an address that stops answering as that peer", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const unavailable = yield* Ref.make(false);
      const b = yield* servePeer(
        box,
        Layer.merge(
          McpHttpServer.toolkitRegistration(ProbeToolkit, probeHandlers),
          HttpRouter.middleware(
            (httpEffect) =>
              Effect.gen(function* () {
                const request = yield* HttpServerRequest.HttpServerRequest;
                return request.url.startsWith("/.well-known/t3/environment") &&
                  (yield* Ref.get(unavailable))
                  ? HttpServerResponse.empty({ status: 503 })
                  : yield* httpEffect;
              }),
            { global: true },
          ),
        ),
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const a = yield* makeA(laptop);
          const pairing = yield* b.auth.issuePairingCredential();
          yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });
          yield* probe(a);
          expect((yield* Ref.get(b.bearers)).length).toBeGreaterThan(0);

          // The address now answers as another environment, as a reused LAN address would.
          yield* Ref.set(b.descriptor, descriptorOf("environment-impostor", "Impostor"));
          yield* Ref.set(b.bearers, []);
          const failed = yield* probe(a).pipe(Effect.flip);
          expect(failed.message).toBe(
            `Box did not answer: ${b.url} answered as another environment, Impostor.`,
          );
          expect(yield* Ref.get(b.bearers)).toEqual([]);
          expect((yield* a.links.list).map((link) => link.status)).toEqual(["unreachable"]);

          // An address that answers an error instead keeps that failure as the cause.
          yield* Ref.set(b.descriptor, box);
          yield* Ref.set(unavailable, true);
          const refused = yield* a.links
            .resolve(box.environmentId)
            .pipe(Effect.flip, retryProbesAtOnce);
          const notT3 = `${b.url} answered, but did not return a valid T3.CodeShip environment descriptor.`;
          expect(refused.message).toBe(`Box did not answer: ${notT3}`);
          expect(refused.cause).toMatchObject([{ reason: "not_a_t3_environment", message: notT3 }]);
        }),
      );
      // The peer is still listening when the client closes. Even its cleanup must verify identity.
      expect(yield* Ref.get(b.bearers)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/**
 * Another program on this machine opening 127.0.0.1 at `port`, as one that reserved a
 * free port and opens it later does; nothing when the address is already taken.
 */
const listenElsewhere = (port: number) =>
  Effect.acquireRelease(
    Effect.callback<Option.Option<NodeHttp.Server>>((resume) => {
      const server = NodeHttp.createServer((_, response) => response.writeHead(404).end());
      server.once("error", (error: NodeJS.ErrnoException) =>
        resume(error.code === "EADDRINUSE" ? Effect.succeedNone : Effect.die(error)),
      );
      server.listen(port, "127.0.0.1", () => resume(Effect.succeedSome(server)));
    }),
    Option.match({
      onNone: () => Effect.void,
      onSome: (server) =>
        Effect.callback<void>((resume) => {
          server.close(() => resume(Effect.void));
        }),
    }),
  );

it.effect("links reach the peer while another program opens 127.0.0.1 at its port", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      yield* listenElsewhere(Number(new URL(b.url).port));
      const a = yield* makeA(laptop);

      const linked = yield* linkTo(a.links, b);
      expect(linked.environmentId).toBe(box.environmentId);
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
      yield* TestClock.adjust(Duration.seconds(3));
      expect((yield* Fiber.join(first)).url).toBe(elsewhere);

      // The clock no longer moves: a resolve that probes the sleeping address first never returns.
      expect((yield* a.links.resolve(box.environmentId)).url).toBe(elsewhere);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("cancelling a descriptor probe aborts its request and leaves later resolves fresh", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const hold = yield* Ref.make(false);
      const requests = yield* Ref.make(0);
      const entered = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      const holdDescriptor = HttpRouter.middleware(
        (httpEffect) =>
          Effect.gen(function* () {
            const request = yield* HttpServerRequest.HttpServerRequest;
            if (request.url.startsWith("/.well-known/t3/environment")) {
              yield* Ref.update(requests, (count) => count + 1);
              if (yield* Ref.get(hold)) {
                return yield* Deferred.succeed(entered, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.onInterrupt(() =>
                    Deferred.succeed(interrupted, undefined).pipe(Effect.asVoid),
                  ),
                  Effect.interruptible,
                );
              }
            }
            return yield* httpEffect;
          }),
        { global: true },
      );
      const b = yield* servePeer(
        box,
        Layer.merge(McpHttpServer.toolkitRegistration(ProbeToolkit, probeHandlers), holdDescriptor),
      );
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });
      yield* Ref.set(b.bearers, []);
      yield* Ref.set(requests, 0);
      yield* Ref.set(hold, true);

      const resolving = yield* a.links.resolve(box.environmentId).pipe(Effect.forkScoped);
      yield* Deferred.await(entered);
      yield* Fiber.interrupt(resolving);
      yield* Deferred.await(interrupted);

      yield* Ref.set(hold, false);
      expect((yield* a.links.resolve(box.environmentId)).url).toBe(b.url);
      expect(yield* Ref.get(requests)).toBe(2);
      expect(yield* Ref.get(b.bearers)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.live("one dropped descriptor request does not list a live peer as unreachable", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const dropNext = yield* Ref.make(false);
      const dropOnce = HttpRouter.middleware(
        (httpEffect) =>
          Effect.gen(function* () {
            const request = yield* HttpServerRequest.HttpServerRequest;
            if (
              request.url.startsWith("/.well-known/t3/environment") &&
              (yield* Ref.getAndSet(dropNext, false))
            ) {
              return HttpServerResponse.empty({ status: 503 });
            }
            return yield* httpEffect;
          }),
        { global: true },
      );
      const b = yield* servePeer(
        box,
        Layer.merge(McpHttpServer.toolkitRegistration(ProbeToolkit, probeHandlers), dropOnce),
      );
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });

      yield* Ref.set(dropNext, true);
      expect((yield* a.links.list).map((link) => link.status)).toEqual(["reachable"]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("reads one stored link without asking the peer", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });
      yield* Ref.set(b.probes, 0);

      const stored = yield* a.links.get(box.environmentId);
      expect(Option.map(stored, (link) => link.label)).toEqual(Option.some("Box"));
      expect(Option.isNone(yield* a.links.get(laptop.environmentId))).toBe(true);
      expect(yield* a.links.names).toEqual([{ environmentId: box.environmentId, label: "Box" }]);
      expect(yield* Ref.get(b.probes)).toBe(0);

      // An older answer that lands after a newer one never moves the expiry back.
      const expiresAt = Option.getOrThrow(stored).expiresAt;
      const later = DateTime.add(expiresAt, { days: 20 });
      yield* a.links.recordExpiry(box.environmentId, later);
      yield* a.links.recordExpiry(box.environmentId, DateTime.add(expiresAt, { days: 10 }));
      expect(
        Option.map(yield* a.links.get(box.environmentId), (link) =>
          DateTime.formatIso(link.expiresAt),
        ),
      ).toEqual(Option.some(DateTime.formatIso(later)));
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a linked peer that is renamed shows its new name", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });

      yield* Ref.set(b.descriptor, descriptorOf(box.environmentId, "Box Mini"));
      expect((yield* a.links.resolve(box.environmentId)).link.label).toBe("Box Mini");
      const stored = yield* a.links.get(box.environmentId);
      expect(Option.map(stored, (link) => link.label)).toEqual(Option.some("Box Mini"));

      yield* Ref.set(b.descriptor, {
        ...descriptorOf(box.environmentId, "Box Studio"),
        bootId: "new-boot",
      });
      expect(yield* a.links.list).toMatchObject([{ label: "Box Studio", bootId: "new-boot" }]);
      const storedAfterList = yield* a.links.get(box.environmentId);
      expect(Option.map(storedAfterList, (link) => link.label)).toEqual(Option.some("Box Studio"));
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "a link forgotten while it resolves says it is not linked, not that it lost its credential",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* serveB(box);
        const beforeGet = yield* Ref.make<Effect.Effect<void>>(Effect.void);
        const racing = Layer.effect(
          ServerSecretStore.ServerSecretStore,
          Effect.map(ServerSecretStore.make, (store) =>
            ServerSecretStore.ServerSecretStore.of({
              ...store,
              get: (name) =>
                Ref.getAndSet(beforeGet, Effect.void).pipe(
                  Effect.flatten,
                  Effect.andThen(store.get(name)),
                ),
            }),
          ),
        );
        const a = yield* makeA(laptop, racing);
        const pairing = yield* b.auth.issuePairingCredential();
        yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });

        yield* Ref.set(beforeGet, Effect.orDie(Effect.asVoid(a.links.unlink(box.environmentId))));
        const forgotten = yield* probe(a).pipe(Effect.flip);
        expect(forgotten.message).toContain("not linked to");
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("lists a link the peer rejected as rejected and relinks it from a new pairing code", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const a = yield* makeA(laptop);
      yield* a.links.link({
        url: b.url,
        pairingCode: (yield* b.auth.issuePairingCredential()).credential,
        access: "auto",
      });
      yield* probe(a);
      expect((yield* a.links.list).map((link) => link.status)).toEqual(["reachable"]);

      const [session] = yield* linkedSessions(b);
      yield* b.auth.revokeSession(session!.sessionId);
      yield* probe(a).pipe(Effect.flip);
      expect((yield* a.links.list).map((link) => link.status)).toEqual(["rejected"]);
      expect((yield* a.links.resolve(box.environmentId).pipe(Effect.flip)).message).toContain(
        "no longer accepts",
      );

      // The stored row would otherwise answer "already linked" and refuse the new code.
      const relinked = yield* a.links.linkUnlessLinked({
        url: b.url,
        pairingCode: (yield* b.auth.issuePairingCredential()).credential,
        access: "auto",
      });
      expect(relinked.alreadyLinked).toBe(false);
      expect((yield* a.links.list).map((link) => link.status)).toEqual(["reachable"]);
      yield* probe(a);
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
      const expiredLink = yield* a.links.get(box.environmentId);
      yield* a.links.renew(box.environmentId);
      expect(yield* a.links.get(box.environmentId)).toEqual(expiredLink);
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
  "linking an address with nothing listening says so, unlike one that is not T3.CodeShip",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const closed = yield* Effect.scoped(
          serveRaw(() => Effect.succeed(HttpServerResponse.empty({ status: 404 }))),
        );
        const notT3 = yield* serveRaw(() =>
          Effect.succeed(
            HttpServerResponse.text("<h1>Not Found</h1>", {
              status: 404,
              contentType: "text/html",
            }),
          ),
        );
        const a = yield* makeA(laptop);
        const linking = (url: string) =>
          a.links.link({ url, pairingCode: "unused", access: "auto" }).pipe(Effect.flip);
        expect((yield* linking(closed)).message).toBe(`${closed} did not answer (ECONNREFUSED).`);
        expect((yield* linking(notT3)).message).toBe(
          `${notT3} answered, but did not return a valid T3.CodeShip environment descriptor.`,
        );
        expect(yield* a.links.list).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** An https listener whose certificate this machine does not trust. */
const serveUntrusted = Layer.build(
  Layer.fresh(
    NodeHttpServer.layerServer(
      () =>
        NodeHttps.createServer({
          key: NodeFS.readFileSync(new URL("./fixtures/localhost-key.pem", import.meta.url)),
          cert: NodeFS.readFileSync(new URL("./fixtures/localhost-cert.pem", import.meta.url)),
        }),
      { port: 0, host: "127.0.0.1" },
    ),
  ),
).pipe(
  Effect.map((server) => {
    const address = Context.get(server, HttpServer.HttpServer).address;
    if (address._tag === "UnixPathAddress") throw new Error("expected a TCP address");
    return `https://127.0.0.1:${address.port}`;
  }),
);

it.effect("names an untrusted certificate instead of calling the peer something else", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const untrusted = yield* serveUntrusted;
      const a = yield* makeA(laptop);
      const failed = yield* a.links
        .link({ url: untrusted, pairingCode: "unused", access: "auto" })
        .pipe(Effect.flip);
      expect(failed.reason).toBe("unreachable");
      expect(failed.message).toContain("certificate this machine rejected");
      expect(failed.message).toContain("DEPTH_ZERO_SELF_SIGNED_CERT");
      expect(yield* a.links.list).toEqual([]);

      // A stored link tries its next address past an untrusted one.
      const b = yield* serveB(box);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });
      yield* a.sql`
        UPDATE peer_environment_links
        SET urls_json = ${JSON.stringify([untrusted, b.url])}
        WHERE environment_id = ${box.environmentId}
      `;
      expect((yield* a.links.resolve(box.environmentId)).url).toBe(b.url);
      expect((yield* a.links.list).map((link) => link.status)).toEqual(["reachable"]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it("reads Node's TLS verification code from anywhere in a cause chain", () => {
  for (const code of [
    "DEPTH_ZERO_SELF_SIGNED_CERT",
    "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
    "CERT_HAS_EXPIRED",
    "ERR_TLS_CERT_ALTNAME_INVALID",
    "HOSTNAME_MISMATCH",
    "INVALID_CA",
    "INVALID_PURPOSE",
    "PATH_LENGTH_EXCEEDED",
  ]) {
    expect(PeerLinks.certificateErrorCode({ code })).toBe(code);
  }
  const wrapped = { message: "fetch failed", cause: { cause: { code: "INVALID_CA" } } };
  expect(PeerLinks.certificateErrorCode(wrapped)).toBe("INVALID_CA");
  expect(PeerLinks.certificateErrorCode({ cause: { code: "ECONNREFUSED" } })).toBeUndefined();
  expect(PeerLinks.certificateErrorCode(new Error("timed out"))).toBeUndefined();
});

it.effect("linking a picked machine that answers nowhere names it and links nothing", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const impostor = yield* serveApart(descriptorOf("environment-impostor", "Impostor"));
      const missing = yield* serveRaw(() =>
        Effect.succeed(HttpServerResponse.empty({ status: 404 })),
      );
      const a = yield* makeA(laptop);
      const failed = yield* a.links
        .link({
          url: impostor.url,
          alternateUrls: [missing, "http://192.168.1.20:3773"],
          pairingCode: "unused",
          access: "auto",
          expectedEnvironmentId: box.environmentId,
          expectedLabel: "Box",
        })
        .pipe(Effect.flip, retryProbesAtOnce);
      expect(failed.reason).toBe("unreachable");
      expect(failed.answeredAs).toBe("Impostor");
      expect(failed.message).toBe(
        `This environment could not reach Box: ${new URL(impostor.url).origin} answered as another environment, Impostor. ${missing} answered, but did not return a valid T3.CodeShip environment descriptor. http://192.168.1.20:3773 is plain http, which would send the link's credentials unencrypted. Use its https address, or its Tailscale address.`,
      );
      expect(failed.cause).toMatchObject([
        { reason: "unreachable", message: expect.stringContaining("Impostor") },
        { reason: "not_a_t3_environment" },
        { reason: "unreachable", message: expect.stringContaining("plain http") },
      ]);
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
