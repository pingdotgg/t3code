import { describe, expect, it } from "@effect/vitest";
import { and, eq, lt } from "drizzle-orm";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Queue from "effect/Queue";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";

import * as DpopProofs from "../src/auth/DpopProofs.ts";
import * as CloudflareApiPause from "../src/environments/CloudflareApiPause.ts";
import * as ManagedEndpointProvider from "../src/environments/ManagedEndpointProvider.ts";
import * as ManagedEndpointReaper from "../src/environments/ManagedEndpointReaper.ts";
import * as ManagedEndpointReleaseQueue from "../src/environments/ManagedEndpointReleaseQueue.ts";
import * as RelaySchema from "../src/persistence/schema.ts";
import * as PGliteRelayDb from "../testkit/PGliteRelayDb.ts";
import type * as Boundaries from "../testkit/story/Boundaries.ts";
import * as Crypto from "../testkit/story/Crypto.ts";
import * as Story from "../testkit/story/Story.ts";

const TUNNEL_START = "2026-08-25T12:00:00.000Z";

describe("Spec: Managed Tunnels, Connect, Limits, T3 Chat, and Reaper", () => {
  const story = Story.make({ name: "tunnels-and-connect", startTime: TUNNEL_START });

  it.effect(
    "checks health and mints one-time credentials with mutual Ed25519 verification and rejects tampering or manual endpoints",
    () => {
      const alice = Story.User.ref("user_connect");
      const box = Story.Host.ref("env-connect-1", { label: "Connect Box" });
      const wrongHost = Story.Host.impostorOf(box);
      const manual = Story.Host.ref("env-manual-1");
      const dpop = Story.Dpop.ref("connect-mobile");
      const failedJti = Crypto.randomJti();
      const setRevokedAt = (label: string, revokedAt: string | null) =>
        Story.do(label, ({ ctx }) =>
          Effect.promise(() =>
            ctx.db
              .update(RelaySchema.relayEnvironmentLinks)
              .set({ revokedAt })
              .where(eq(RelaySchema.relayEnvironmentLinks.environmentId, box.id)),
          ),
        );

      return story(
        Story.User.link(alice, box),
        Story.User.checkStatus(alice, box, { dpop }),
        Story.ok({ environmentId: box.id, status: "online" }),

        Story.User.connect(alice, box, { dpop }),
        Story.response("returns signed bootstrap credential and endpoint", (res, state) => {
          expect(res.status).toBe(200);
          expect(res.body).toMatchObject({
            environmentId: box.id,
            endpoint: state.getLinkedHost(box).endpoint,
          });
          expect(typeof (res.body as { readonly credential: string }).credential).toBe("string");
        }),

        // A used proof is refused before the relay contacts the host, which would answer 502 here.
        Story.Host.respondWith(box, { offline: true }),
        Story.User.connect(alice, box, { dpop, replayLast: true }),
        Story.status(401),
        // The limiter allows one connect per proof at a time, before any database or host work.
        Story.External.setRateLimit("allowConnectProof", () => false),
        Story.User.connect(alice, box, { dpop }),
        Story.status(401),
        Story.External.setRateLimit("allowConnectProof", () => true),
        // A proof the relay could not record is refused before the host is contacted too.
        Story.User.connect(alice, box, { dpop, jti: "x".repeat(256) }),
        Story.status(401),
        // A failed connect leaves its proof unspent; it then works once.
        Story.User.connect(alice, box, { dpop, jti: failedJti }),
        Story.status(502),
        Story.expect("no replay row was written for the failed connect", ({ ctx }) =>
          Effect.promise(() =>
            ctx.db
              .select()
              .from(RelaySchema.relayDpopProofs)
              .where(eq(RelaySchema.relayDpopProofs.jti, failedJti)),
          ).pipe(Effect.map((rows) => expect(rows).toEqual([]))),
        ),
        Story.Host.respondWith(box, {}),
        Story.User.connect(alice, box, { dpop, jti: failedJti }),
        Story.ok(),
        Story.User.connect(alice, box, { dpop, jti: failedJti }),
        Story.status(401),

        // A revoked link authorizes nothing, even while its tunnel allocation still exists.
        setRevokedAt("revoke the link only", TUNNEL_START),
        Story.User.checkStatus(alice, box, { dpop }),
        Story.status(403),
        Story.User.connect(alice, box, { dpop }),
        Story.status(403),
        setRevokedAt("restore the link", null),

        // Unsigned descriptor mutation in health response is rejected.
        Story.Host.respondWith(box, {
          overrideHealthResponse: {
            environmentId: box.id,
            status: "online",
            checkedAt: TUNNEL_START,
            descriptor: {
              environmentId: box.id,
              label: "Mutated Label",
              platform: { os: "linux", arch: "x64" },
              serverVersion: "0.0.0-story",
              capabilities: { repositoryIdentity: true },
            },
            proof: "not-matching-descriptor",
          },
        }),
        Story.User.checkStatus(alice, box, { dpop }),
        Story.status(502),

        // Mint response signed by a different host key is rejected.
        Story.Host.respondWith(box, { signWithHost: wrongHost }),
        Story.User.connect(alice, box, { dpop }),
        Story.status(502),

        // Manual (non-managed) endpoint is rejected before calling the host.
        Story.User.link(alice, manual, {
          managedTunnelsEnabled: false,
          endpoint: {
            httpBaseUrl: "http://127.0.0.1:3773",
            wsBaseUrl: "ws://127.0.0.1:3773",
            providerKind: "manual",
          },
          registerResponder: false,
        }),
        Story.User.checkStatus(alice, manual, { dpop }),
        Story.status(403),

        // A tunnel released with markReleased reports offlineReason: "tunnel_released".
        Story.Host.respondWith(box, { offline: true }),
        Story.do("mark tunnel released via ManagedEndpointProvider", ({ ctx }) =>
          ctx
            .run(
              Effect.flatMap(ManagedEndpointProvider.ManagedEndpointProvider, (provider) =>
                provider.release({
                  userId: alice.userId,
                  environmentId: box.id,
                  markReleased: true,
                }),
              ),
            )
            .pipe(
              Effect.map((released) => {
                expect(released).toBe(true);
              }),
            ),
        ),
        Story.User.checkStatus(alice, box, { dpop }),
        Story.ok({ status: "offline", offlineReason: "tunnel_released" }),

        // Stale/mismatched managed endpoint URL is rejected before calling the host.
        Story.do("mutate link endpoint to stale URL", ({ ctx }) =>
          Effect.promise(() =>
            ctx.db
              .update(RelaySchema.relayEnvironmentLinks)
              .set({ endpointHttpBaseUrl: "https://stale.example.test" })
              .where(
                and(
                  eq(RelaySchema.relayEnvironmentLinks.userId, alice.userId),
                  eq(RelaySchema.relayEnvironmentLinks.environmentId, box.id),
                ),
              ),
          ),
        ),
        Story.User.connect(alice, box, { dpop }),
        Story.status(403),
      );
    },
  );

  it.effect("gives one proof one credential while two versions of the relay are running", () => {
    const alice = Story.User.ref("user_two_versions");
    const box = Story.Host.ref("env-two-versions");
    const dpop = Story.Dpop.ref("two-versions");
    const signal = () => {
      let fire!: () => void;
      const fired = new Promise<void>((resolve) => {
        fire = resolve;
      });
      return { fire, fired };
    };
    type Ctx = Story.StoryState["ctx"];

    /**
     * The second connect finds the proof unused, and the first finishes while the machine answers
     * it. The proof then expires and `cleanUp` runs before the second connect's write lands.
     */
    const connectTwice = (
      label: string,
      versions: {
        readonly afterFirst: (ctx: Ctx) => Effect.Effect<unknown>;
        readonly cleanUp: (ctx: Ctx) => Effect.Effect<unknown>;
      },
    ) =>
      Story.do(label, (state) =>
        Effect.gen(function* () {
          const { ctx } = state;
          const { hostname } = state.getLinkedHost(box);
          const connect = (proof: { iatOffsetSeconds?: number; replayLast?: boolean }) =>
            state.dpopHttp(alice, dpop, "POST", `/v1/environments/${box.id}/connect`, {
              ...proof,
              body: { clientProofKeyThumbprint: state.ensureDpop(dpop).key.thumbprint },
            });
          const statuses: Array<number> = [];
          const answer = ctx.http.hostResponders.get(hostname)!;
          ctx.http.hostResponders.set(hostname, (recorded, request) =>
            Effect.gen(function* () {
              ctx.http.hostResponders.set(hostname, answer);
              statuses.push((yield* connect({ replayLast: true })).status);
              yield* versions.afterFirst(ctx);
              return yield* answer(recorded, request);
            }),
          );
          const query = ctx.pg.query.bind(ctx.pg);
          const writing = signal();
          const resume = signal();
          let writes = 0;
          ctx.pg.query = async (text, ...rest) => {
            if (text.startsWith('insert into "relay_dpop_proofs"')) {
              writes += 1;
              if (writes === 2) {
                writing.fire();
                await resume.fired;
              }
            }
            return query(text, ...rest);
          };
          // The proof has two seconds left.
          const second = yield* Effect.forkChild(connect({ iatOffsetSeconds: -299 }));
          yield* Effect.promise(() => writing.fired);
          yield* TestClock.adjust("8 seconds");
          yield* versions.cleanUp(ctx);
          resume.fire();
          statuses.push((yield* Fiber.join(second)).status);
          ctx.pg.query = query;
          expect(statuses).toEqual([200, 401]);
        }),
      );
    const proofs = RelaySchema.relayDpopProofs;
    return story(
      Story.User.link(alice, box),
      Story.User.connect(alice, box, { dpop }),
      Story.ok(),
      connectTwice("the previous version recorded the first use", {
        // It stored the expiry without a margin.
        afterFirst: (ctx) =>
          Effect.flatMap(DateTime.now, (now) =>
            Effect.promise(() =>
              ctx.db
                .update(proofs)
                .set({ expiresAt: DateTime.formatIso(DateTime.add(now, { seconds: 2 })) }),
            ),
          ),
        cleanUp: (ctx) =>
          ctx
            .run(Effect.flatMap(DpopProofs.DpopProofReplay, (replay) => replay.pruneExpired))
            .pipe(PGliteRelayDb.onSeparateConnection, Effect.orDie),
      }),
      connectTwice("the previous version cleans up", {
        afterFirst: () => Effect.void,
        cleanUp: (ctx) =>
          Effect.flatMap(DateTime.now, (now) =>
            Effect.promise(() =>
              ctx.db.delete(proofs).where(lt(proofs.expiresAt, DateTime.formatIso(now))),
            ),
          ),
      }),
    );
  });

  it.effect(
    "provisions with checkpointed retries, enforces loopback origins, releases without deleting DNS, and recovers or force-disconnects",
    () => {
      const owner = Story.User.ref("user_tunnel_lifecycle");
      const other = Story.User.ref("user_tunnel_other");
      const box = Story.Host.ref("env-lifecycle-1");
      let initialTunnelId = "";
      let initialBaseUrl = "";
      let callsBeforeSecondRecover = 0;
      let freshConnectorToken = "";

      return story(
        Story.User.exists(owner),
        Story.User.exists(other),

        // Non-loopback origin is rejected before calling Cloudflare.
        Story.User.startLink(owner),
        Story.ok(),
        Story.User.completeLink(owner, box, {
          origin: { localHttpHost: "192.168.1.50", localHttpPort: 3773 },
        }),
        Story.status(400),
        Story.expect("no Cloudflare calls on non-loopback origin", ({ ctx }) => {
          expect(ctx.cloudflare.calls).toEqual([]);
        }),

        // Checkpointed retry: tunnel.putConfiguration fails once; retry reuses the checkpointed tunnel.
        Story.Cloudflare.failTunnelOp("tunnel.putConfiguration", { once: true }),
        Story.do("first provision fails after creating tunnel", ({ ctx }) =>
          Effect.result(
            ctx.run(
              Effect.flatMap(ManagedEndpointProvider.ManagedEndpointProvider, (provider) =>
                provider.provision({
                  userId: owner.userId,
                  environmentId: box.id,
                  origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
                }),
              ),
            ),
          ).pipe(
            Effect.map((result) => {
              expect(Result.isFailure(result)).toBe(true);
              expect(ctx.cloudflare.tunnels.size).toBe(1);
            }),
          ),
        ),
        Story.do("retry reuses checkpointed tunnel", ({ ctx }) =>
          ctx
            .run(
              Effect.flatMap(ManagedEndpointProvider.ManagedEndpointProvider, (provider) =>
                provider.provision({
                  userId: owner.userId,
                  environmentId: box.id,
                  origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
                }),
              ),
            )
            .pipe(
              Effect.map((provisioned) => {
                expect(ctx.cloudflare.tunnels.size).toBe(1);
                expect(ctx.cloudflare.dnsRecords.size).toBe(1);
                expect(provisioned.runtime.tunnelId).toBe("tun-0001");
              }),
            ),
        ),

        // Full HTTP link safely replaces leftover unlinked allocation.
        Story.User.link(owner, box, {
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        }),
        Story.do("record initial tunnel and URL", (state) => {
          initialTunnelId = state.getLinkedHost(box).tunnelId!;
          initialBaseUrl = state.getLinkedHost(box).endpoint.httpBaseUrl;
          expect(state.ctx.cloudflare.dnsRecords.size).toBe(1);
        }),

        // Recovery registration rejects mismatched origin or wrong owner, and updates ingress on valid port change.
        Story.Host.registerRecovery(box, {
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 5432 },
          proofOrigin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        }),
        Story.status(401),
        Story.Host.registerRecovery(box, { cloudUser: other }),
        Story.status(401),
        Story.Host.registerRecovery(box, {
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 4884 },
        }),
        Story.ok({ status: "ready" }),
        Story.expect("Cloudflare ingress updated to port 4884", ({ ctx }) => {
          expect(ctx.cloudflare.tunnels.get(initialTunnelId)?.ingress[0]?.service).toBe(
            "http://127.0.0.1:4884",
          );
        }),

        // Active connector (1022) blocks gentle release; once dropped, release deletes tunnel but keeps DNS.
        Story.Cloudflare.setConnections(box, 1),
        Story.User.releaseTunnel(owner, box),
        Story.ok({ ok: false }),
        Story.expect("tunnel still alive while connected", ({ ctx }) => {
          expect(ctx.cloudflare.tunnels.get(initialTunnelId)?.deletedAt).toBeNull();
        }),

        Story.Cloudflare.setConnections(box, 0),
        Story.User.releaseTunnel(owner, box),
        Story.ok({ ok: true }),
        Story.expect("tunnel deleted while DNS preserved", ({ ctx }) => {
          expect(ctx.cloudflare.tunnels.get(initialTunnelId)?.deletedAt).not.toBeNull();
          expect(ctx.cloudflare.dnsRecords.size).toBe(1);
        }),

        // Registering recovery on a released tunnel returns recovery_required; recovering mints a fresh tunnel on the same DNS hostname.
        Story.Host.registerRecovery(box, {
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 4884 },
        }),
        Story.ok({ status: "recovery_required" }),
        Story.Host.recoverTunnel(box, {
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 4884 },
        }),
        Story.response("fresh tunnel reuses original DNS hostname", (res) => {
          expect(res.status).toBe(200);
          const body = res.body as {
            readonly endpoint: { readonly httpBaseUrl: string };
            readonly endpointRuntime: {
              readonly tunnelId: string;
              readonly connectorToken: string;
            };
          };
          expect(body.endpoint.httpBaseUrl).toBe(initialBaseUrl);
          expect(body.endpointRuntime.tunnelId).not.toBe(initialTunnelId);
          freshConnectorToken = body.endpointRuntime.connectorToken;
        }),

        // Second recovery for the same origin reuses the ready tunnel with reads only.
        Story.do("snapshot Cloudflare call count", ({ ctx }) => {
          callsBeforeSecondRecover = ctx.cloudflare.calls.length;
        }),
        Story.Host.recoverTunnel(box, {
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 4884 },
        }),
        Story.response("idempotent recovery returns the cached connector token", (res) => {
          expect(res.status).toBe(200);
          const body = res.body as {
            readonly endpointRuntime: { readonly connectorToken: string };
          };
          expect(body.endpointRuntime.connectorToken).toBe(freshConnectorToken);
        }),
        Story.expect("no tunnel mutations or token fetch on idempotent recovery", ({ ctx }) => {
          const ops = ctx.cloudflare.calls.slice(callsBeforeSecondRecover).map((c) => c.op);
          expect(ops).not.toContain("tunnel.create");
          expect(ops).not.toContain("tunnel.putConfiguration");
          expect(ops).not.toContain("tunnel.getToken");
        }),

        // Once the host reports a lost DNS record, recovery restores it on the same connected tunnel.
        Story.Cloudflare.setConnections(box, 1),
        Story.do("lose the DNS record outside the relay", ({ ctx }) => {
          ctx.cloudflare.dnsRecords.clear();
        }),
        Story.Host.recoverTunnel(box, {
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 4884 },
          dnsMissing: true,
        }),
        Story.response("same connector token", (res) => {
          expect(res.status).toBe(200);
          expect(res.body).toMatchObject({
            endpoint: { httpBaseUrl: initialBaseUrl },
            endpointRuntime: { connectorToken: freshConnectorToken },
          });
        }),
        Story.expect("DNS record points at the same tunnel again", (state) => {
          expect(Array.from(state.ctx.cloudflare.dnsRecords.values())).toMatchObject([
            {
              name: new URL(initialBaseUrl).hostname,
              content: `${state.getLinkedHost(box).tunnelId}.cfargotunnel.com`,
            },
          ]);
        }),

        // Forced deprovision disconnects active connectors and removes both tunnel and DNS.
        Story.Cloudflare.setConnections(box, 2),
        Story.do("force deprovision active tunnel", (state) =>
          Effect.gen(function* () {
            const activeTunnelId = state.getLinkedHost(box).tunnelId!;
            const target = yield* state.ctx.run(
              Effect.flatMap(ManagedEndpointProvider.ManagedEndpointProvider, (provider) =>
                provider.prepareDeprovision({ userId: owner.userId, environmentId: box.id }),
              ),
            );
            expect(target).not.toBeNull();
            yield* state.ctx.run(
              Effect.flatMap(ManagedEndpointProvider.ManagedEndpointProvider, (provider) =>
                provider.deprovision({
                  userId: owner.userId,
                  environmentId: box.id,
                  target: target!,
                  forceDisconnect: true,
                }),
              ),
            );
            expect(state.ctx.cloudflare.tunnels.get(activeTunnelId)?.deletedAt).not.toBeNull();
            expect(state.ctx.cloudflare.dnsRecords.size).toBe(0);
          }),
        ),
      );
    },
  );

  it.effect("adopts the DNS record a cut-off attempt created, and lists records only then", () => {
    const owner = Story.User.ref("user_dns_cut_off");
    const box = Story.Host.ref("env-dns-cut-off");
    const dnsStory = Story.make({
      name: "dns-cut-off",
      startTime: TUNNEL_START,
      recordSpans: true,
    });
    const listings = (ctx: Story.StoryState["ctx"]) =>
      ctx.cloudflare.calls.filter((call) => call.op === "dns.list").length;
    /** Cloudflare creates the record, but the relay's deadline passes before it answers. */
    const cutOffDuringCreate = (recordId: string, request: Story.StoryStep) =>
      Story.do(`Cloudflare creates ${recordId} too late`, (state) =>
        Effect.gen(function* () {
          const { cloudflare } = state.ctx;
          const created = yield* Deferred.make<void>();
          cloudflare.onDnsOp = (op, hostname) => {
            if (op !== "dns.create") return undefined;
            cloudflare.onDnsOp = undefined;
            const tunnel = Array.from(cloudflare.tunnels.values()).findLast(
              ({ deletedAt }) => deletedAt === null,
            )!;
            cloudflare.dnsRecords.set(recordId, {
              id: recordId,
              name: hostname!,
              content: `${tunnel.id}.cfargotunnel.com`,
              proxied: true,
            });
            return Deferred.succeed(created, undefined).pipe(Effect.andThen(Effect.never));
          };
          const response = yield* Effect.forkChild(request.run(state));
          yield* Deferred.await(created);
          yield* TestClock.adjust("9 seconds");
          yield* Fiber.join(response);
          expect(state.lastResponse?.status).toBe(504);
        }),
      );
    const adoptedAfter = (recordId: string, refusal: string) =>
      Story.expect(`${recordId} was adopted after "${refusal}"`, (state) => {
        const { cloudflare, spans } = state.ctx;
        expect(Array.from(cloudflare.dnsRecords.values())).toMatchObject([
          {
            id: recordId,
            content: `${state.getLinkedHost(box).tunnelId}.cfargotunnel.com`,
          },
        ]);
        const refusals = spans.flatMap((span) => {
          const text = span.attributes.get("relay.managed_endpoint.dns_create_refusal");
          return text === undefined
            ? []
            : [[text, span.attributes.get("relay.managed_endpoint.dns_record_found")]];
        });
        expect(refusals.at(-1)).toEqual([refusal, true]);
      });
    return dnsStory(
      Story.User.link(owner, box),
      Story.User.unlink(owner, box),
      Story.expect("a normal link lists nothing", ({ ctx }) => expect(listings(ctx)).toBe(0)),

      // The next link gets a new tunnel, so the leftover record points at the wrong one.
      Story.User.startLink(owner),
      Story.ok(),
      cutOffDuringCreate("dns-old-tunnel", Story.User.completeLink(owner, box)),
      Story.User.link(owner, box),
      adoptedAfter("dns-old-tunnel", "BadRequest"),

      // Recovery keeps the tunnel, so the leftover record is identical.
      Story.do("lose the DNS record outside the relay", ({ ctx }) => {
        ctx.cloudflare.dnsRecords.clear();
      }),
      cutOffDuringCreate("dns-same-tunnel", Story.Host.recoverTunnel(box, { dnsMissing: true })),
      Story.Host.recoverTunnel(box, { dnsMissing: true }),
      Story.status(200),
      adoptedAfter("dns-same-tunnel", "DnsRecordAlreadyExists"),
    );
  });

  it.effect("fails a link with Cloudflare's own error when it cannot create the DNS record", () => {
    const owner = Story.User.ref("user_dns_failure");
    const box = Story.Host.ref("env-dns-failure");
    const failsWith = (tag: string, expected: { readonly listings: number }) =>
      Story.do(`create fails with ${tag}`, ({ ctx }) =>
        Effect.gen(function* () {
          const cause = { _tag: tag, message: "no" };
          const listed = yield* Queue.unbounded<void>();
          ctx.cloudflare.calls.length = 0;
          ctx.cloudflare.onDnsOp = (op) =>
            op === "dns.create"
              ? Effect.fail(
                  new ManagedEndpointProvider.ManagedEndpointDnsClientError({
                    operation: "create-record",
                    cause,
                  }),
                )
              : Effect.asVoid(Queue.offer(listed, undefined));
          const provision = yield* Effect.forkChild(
            Effect.flip(
              ctx.run(
                Effect.flatMap(ManagedEndpointProvider.ManagedEndpointProvider, (provider) =>
                  provider.provision({
                    userId: owner.userId,
                    environmentId: box.id,
                    origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
                  }),
                ),
              ),
            ),
          );
          for (let listing = 1; listing < expected.listings; listing++) {
            yield* Queue.take(listed);
            yield* TestClock.adjust("200 millis");
          }
          expect(yield* Fiber.join(provision)).toMatchObject({
            stage: "ensure-dns-record",
            cause: { operation: "create-record", cause },
          });
          expect(ctx.cloudflare.calls.filter((call) => call.op === "dns.list")).toHaveLength(
            expected.listings,
          );
        }),
      );
    return story(
      Story.User.exists(owner),
      // A refusal lists as often as before, in case the record it met is not listed yet.
      failsWith("BadRequest", { listings: 5 }),
      ...[
        "Unauthorized",
        "Forbidden",
        "TooManyRequests",
        "InternalServerError",
        "TimeoutError",
      ].map((tag) => failsWith(tag, { listings: 0 })),
    );
  });

  it.effect(
    "links past the tunnel limit, signs in without a tunnel, and moves a tunnel between machines",
    () => {
      const alice = Story.User.ref("user_routes");
      const direct = { directAccessEnabled: true };
      const machine = (name: string) => Story.Host.ref(`env-routes-${name}`);
      const [first, second, third] = [machine("one"), machine("two"), machine("three")];
      const [fourth, fifth] = [machine("four"), machine("five")];
      const bob = Story.User.ref("user_routes_other");
      const impostor = Story.Host.impostorOf(second);
      const oldHost = Story.Host.ref("env-routes-old");
      const activityOnly = Story.Host.ref("env-routes-activity");
      const tailnet = { kind: "tailnet", httpBaseUrl: "http://100.64.0.4:3773/" };
      const savedRoutes = Effect.fnUntraced(function* (
        ctx: Boundaries.RelayTestContext,
        host: Story.HostRef,
      ) {
        const { routes, routesUpdatedAt } = RelaySchema.relayEnvironmentLinks;
        return yield* Effect.promise(() =>
          ctx.db
            .select({ routes, routesUpdatedAt })
            .from(RelaySchema.relayEnvironmentLinks)
            .where(eq(RelaySchema.relayEnvironmentLinks.environmentId, host.id)),
        );
      });
      const listed = (environmentId: string, fields: Record<string, unknown>) =>
        Story.response(`${environmentId} is listed as ${JSON.stringify(fields)}`, (res) => {
          const { environments } = res.body as {
            readonly environments: ReadonlyArray<{ readonly environmentId: string }>;
          };
          expect(environments.find((row) => row.environmentId === environmentId)).toMatchObject(
            fields,
          );
        });

      const turnOffThirdAt = (
        op: string,
        outcome: Effect.Effect<void, ManagedEndpointProvider.ManagedEndpointTunnelClientError>,
      ) =>
        Story.do(`turn the tunnel of ${third.id} off during ${op}`, ({ ctx }) => {
          ctx.cloudflare.onTunnelOp = (called) =>
            called === op
              ? Effect.promise(() =>
                  ctx.db
                    .update(RelaySchema.relayEnvironmentLinks)
                    .set({ endpointProviderKind: "manual", managedTunnelsEnabled: false })
                    .where(eq(RelaySchema.relayEnvironmentLinks.environmentId, third.id)),
                ).pipe(Effect.andThen(outcome))
              : undefined;
        });
      const dnsRecords = (count: number) =>
        Story.expect(`${count} DNS records`, ({ ctx }) => {
          expect(ctx.cloudflare.dnsRecords.size).toBe(count);
        });

      return story(
        Story.User.link(alice, first, direct),
        Story.User.link(alice, second, direct),
        Story.User.link(alice, third, direct),
        Story.User.link(alice, fifth, direct),
        Story.ok({ tunnelLimitReached: 3 }),
        Story.User.link(alice, fourth, direct),
        Story.ok({
          endpointRuntime: null,
          endpoint: { providerKind: "manual" },
          directAccess: true,
          tunnelLimitReached: 3,
        }),

        // Clients that can only use a tunnel never see the fourth machine.
        Story.User.listEnvironments(alice),
        Story.response("the old list has only the tunnels", (res) => {
          expect(
            (res.body as { readonly environments: ReadonlyArray<unknown> }).environments,
          ).toHaveLength(3);
        }),
        Story.Host.publishRoutes(fourth, [tailnet]),
        Story.ok({ ok: true }),
        Story.expect("the report is dated", ({ ctx }) =>
          savedRoutes(ctx, fourth).pipe(
            Effect.map((rows) =>
              expect(rows).toEqual([{ routes: [tailnet], routesUpdatedAt: expect.any(String) }]),
            ),
          ),
        ),
        Story.User.listEnvironments(alice, { version: 2 }),
        listed(fourth.id, { directAccess: true, tunnelActive: false, routes: [tailnet] }),
        listed(first.id, { directAccess: true, tunnelActive: true, routes: [] }),

        // The relay vouches only for an answer the linked host signed.
        Story.User.connectDirectly(alice, fourth),
        Story.ok({ ok: true }),
        Story.User.connectDirectly(alice, fourth, { answeredBy: first }),
        Story.status(502),

        // One machine's tunnel makes room for another, and keeps working until that one is up.
        Story.Host.setTunnel(fourth, true),
        Story.status(403, { maxTunnels: 3 }),
        Story.Cloudflare.setConnections(first, 2),
        Story.User.handOverTunnel(alice, first, fourth),
        Story.ok(),
        // Only the machine the owner chose can take the tunnel over, and only once its own is on.
        Story.Host.completeHandover(second),
        Story.status(401),
        Story.Host.setTunnel(fifth, true, { handover: true }),
        Story.status(401),
        Story.Host.completeHandover(fourth),
        Story.status(401),
        Story.Host.setTunnel(fourth, true, { handover: true }),
        Story.ok({ endpoint: { providerKind: "cloudflare_tunnel" } }),
        Story.User.listEnvironments(alice, { version: 2 }),
        listed(first.id, { tunnelActive: true }),
        // Never giving it up buys one tunnel, not one per machine.
        Story.User.handOverTunnel(alice, second, fifth),
        Story.Host.setTunnel(fifth, true, { handover: true }),
        Story.status(403, { maxTunnels: 3 }),
        // Nobody but the machine itself is needed to finish, so the phone that asked can be gone.
        // The machine keeps trying for 9 minutes when the relay does not answer.
        Story.User.handOverTunnel(alice, first, fourth),
        Story.advance("9 minutes"),
        Story.Host.completeHandover(fourth),
        Story.ok({ ok: true }),
        // Once redeemed, it says nothing about a tunnel the owner turns on again.
        Story.User.turnOffTunnel(alice, second),
        Story.Host.setTunnel(first, true),
        Story.Host.completeHandover(fourth),
        Story.User.listEnvironments(alice, { version: 2 }),
        listed(first.id, { tunnelActive: true }),
        Story.User.turnOffTunnel(alice, fourth),
        Story.Host.setTunnel(second, true),
        Story.ok(),
        Story.Host.setTunnel(fourth, true, { handover: true }),
        Story.status(403, { maxTunnels: 3 }),
        Story.User.turnOffTunnel(alice, first),
        Story.Host.setTunnel(fourth, true),
        Story.ok(),
        Story.User.listEnvironments(alice, { version: 2 }),
        listed(fourth.id, { tunnelActive: true, routes: [] }),
        listed(first.id, { tunnelActive: false, endpoint: { providerKind: "manual" } }),

        // The first host learns its tunnel is off, which must not read as a revoked link.
        Story.Host.registerRecovery(first),
        Story.ok({ status: "tunnel_off" }),
        // Its lost DNS record is on purpose, so asking for it back must not republish it.
        Story.Host.recoverTunnel(first, { dnsMissing: true }),
        Story.ok({ endpointRuntime: null }),
        dnsRecords(3),
        Story.User.connectDirectly(alice, first),
        Story.ok({ ok: true }),

        // Turned off while its DNS record is being restored: the record must not come back, whether
        // the restore then works or fails halfway, and the machine must not think it was removed.
        Story.Cloudflare.setConnections(third, 2),
        turnOffThirdAt("tunnel.getToken", Effect.void),
        Story.Host.recoverTunnel(third, { dnsMissing: true }),
        Story.ok({ endpointRuntime: null }),
        dnsRecords(2),
        Story.Cloudflare.clearFailures(),
        Story.Host.setTunnel(third, true),
        dnsRecords(3),
        turnOffThirdAt(
          "tunnel.getToken",
          new ManagedEndpointProvider.ManagedEndpointTunnelClientError({
            operation: "get-token",
            cause: new Error("injected getToken failure"),
          }),
        ),
        Story.Host.recoverTunnel(third, { dnsMissing: true }),
        Story.status(500),
        dnsRecords(2),
        Story.Cloudflare.clearFailures(),

        // Another account can use the same machine ID, but not to reach this account's machine.
        Story.User.link(bob, impostor, direct),
        Story.Host.setTunnel(impostor, false, { cloudUser: alice }),
        Story.status(401),
        Story.User.listEnvironments(alice, { version: 2 }),
        listed(second.id, { tunnelActive: true }),

        // Unlinking forgets the machine's private addresses, and its DNS record stays gone.
        Story.User.unlink(alice, fourth),
        Story.ok(),
        Story.Host.recoverTunnel(fourth, { dnsMissing: true }),
        Story.status(401),
        dnsRecords(2),
        Story.expect("no routes kept for a revoked link", ({ ctx }) =>
          savedRoutes(ctx, fourth).pipe(
            Effect.map((rows) => expect(rows).toEqual([{ routes: null, routesUpdatedAt: null }])),
          ),
        ),

        // A host too old to work without its tunnel keeps it.
        Story.User.link(alice, oldHost),
        Story.User.turnOffTunnel(alice, oldHost),
        Story.ok({ ok: false }),
        Story.User.handOverTunnel(alice, oldHost, first),
        Story.ok({ ok: false }),
        Story.Host.registerRecovery(oldHost),
        Story.ok({ status: "ready" }),
        // Once updated, it can say so by turning its tunnel off itself.
        Story.Host.setTunnel(oldHost, false),
        Story.ok({ endpointRuntime: null }),
        Story.User.connectDirectly(alice, oldHost),
        Story.ok({ ok: true }),

        // Publishing agent activity never lets devices in.
        Story.User.link(alice, activityOnly, { managedTunnelsEnabled: false }),
        Story.Host.publishRoutes(activityOnly, [tailnet]),
        Story.ok({ ok: false }),
        Story.User.connectDirectly(alice, activityOnly),
        Story.status(403, { reason: "endpoint_provider_not_managed" }),
        Story.Host.setTunnel(activityOnly, true),
        Story.status(401),
      );
    },
  );

  it.effect(
    "enforces managed tunnel limits under concurrency, raises caps via T3 Chat plans, and honors manual DB overrides",
    () => {
      const alice = Story.User.ref("user_limits", { email: "limits@example.test" });
      const concurrentHosts = Array.from({ length: 5 }, (_, idx) =>
        Story.Host.ref(`env-cap-${idx + 1}`),
      );
      const fourth = Story.Host.ref("env-cap-pro-4");
      const fifth = Story.Host.ref("env-cap-override-5");

      return story(
        Story.User.exists(alice),

        // Concurrent provisioning of 5 environments enforces default cap of 3.
        Story.do("race 5 concurrent provisions", ({ ctx }) =>
          Effect.forEach(
            concurrentHosts,
            (host) =>
              Effect.result(
                ctx.run(
                  Effect.flatMap(ManagedEndpointProvider.ManagedEndpointProvider, (provider) =>
                    provider.provision({
                      userId: alice.userId,
                      environmentId: host.id,
                      origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
                    }),
                  ),
                ),
              ),
            { concurrency: "unbounded" },
          ).pipe(
            Effect.map((results) => {
              expect(results.filter(Result.isSuccess)).toHaveLength(3);
              const failures = results.filter(Result.isFailure);
              expect(failures).toHaveLength(2);
              for (const failure of failures) {
                expect(failure.failure._tag).toBe("ManagedTunnelLimitExceeded");
              }
              expect(ctx.cloudflare.tunnels.size).toBe(3);
            }),
          ),
        ),

        // T3 Chat link URL signs HMAC-SHA256 verifiable with raw Web Crypto.
        Story.User.createT3ChatLinkUrl(alice),
        Story.response("HMAC-signed T3 Chat link URL", (res) =>
          Effect.gen(function* () {
            expect(res.status).toBe(200);
            const url = new URL((res.body as { readonly url: string }).url);
            expect(`${url.origin}${url.pathname}`).toBe("https://t3.chat/link/t3code");
            const [payloadB64 = "", sigB64 = ""] = (url.searchParams.get("token") ?? "").split(".");
            expect(
              yield* Crypto.verifyHmacSha256Base64Url(
                Crypto.TEST_T3CHAT_SECRET,
                payloadB64,
                sigB64,
              ),
            ).toBe(true);
            expect(Crypto.decodeBase64UrlJson(payloadB64)).toMatchObject({
              v: 1,
              sub: alice.userId,
              email: "limits@example.test",
            });
          }),
        ),

        // Linking T3 Chat pro plan raises the cap so a 4th environment provisions cleanly.
        Story.External.setT3ChatLink(alice, { email: "limits@t3.chat", plan: "pro" }),
        Story.User.getT3ChatLink(alice),
        Story.ok({ available: true, link: { email: "limits@t3.chat", plan: "pro" } }),
        Story.User.link(alice, fourth),
        Story.expect("4th tunnel allocated under pro plan", ({ ctx }) => {
          expect(ctx.cloudflare.tunnels.size).toBe(4);
        }),

        // Manual DB override acts as the exact cap, overriding the higher T3 Chat plan.
        Story.do("insert manual DB limit override of 4", ({ ctx }) =>
          Effect.gen(function* () {
            const nowIso = DateTime.formatIso(yield* DateTime.now);
            yield* Effect.promise(() =>
              ctx.db.insert(RelaySchema.relayManagedTunnelLimits).values({
                userId: alice.userId,
                maxTunnels: 4,
                createdAt: nowIso,
                updatedAt: nowIso,
              }),
            );
          }),
        ),
        Story.expect("5th provision hits ManagedTunnelLimitExceeded", ({ ctx }) =>
          Effect.result(
            ctx.run(
              Effect.flatMap(ManagedEndpointProvider.ManagedEndpointProvider, (provider) =>
                provider.provision({
                  userId: alice.userId,
                  environmentId: fifth.id,
                  origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
                }),
              ),
            ),
          ).pipe(
            Effect.map((result) => {
              expect(Result.isFailure(result)).toBe(true);
              if (Result.isFailure(result)) {
                expect(result.failure._tag).toBe("ManagedTunnelLimitExceeded");
              }
            }),
          ),
        ),

        // Unlinking T3 Chat forwards to T3 Chat with the shared secret.
        Story.User.unlinkT3Chat(alice),
        Story.ok(),
        Story.expect("T3 Chat unlink forwarded", ({ ctx }) => {
          expect(ctx.http.t3ChatUnlinks).toEqual([alice.userId]);
        }),
      );
    },
  );

  it.effect(
    "reaps expired recoverable tunnels while skipping recent, other-stage, and legacy tunnels",
    () =>
      story(
        Story.Cloudflare.seedManagedTunnel({
          id: "tun-expired-down",
          suffix: "0000000000000001",
          status: "down",
          timestamp: "2026-08-25T10:00:00.000Z",
          recoveryEnabled: true,
        }),
        Story.Cloudflare.seedManagedTunnel({
          id: "tun-expired-inactive",
          suffix: "0000000000000002",
          status: "inactive",
          timestamp: "2026-08-25T10:00:00.000Z",
          recoveryEnabled: true,
        }),
        Story.Cloudflare.seedManagedTunnel({
          id: "tun-recent",
          suffix: "0000000000000003",
          status: "down",
          timestamp: "2026-08-25T11:58:00.000Z",
          recoveryEnabled: true,
        }),
        Story.Cloudflare.seedManagedTunnel({
          id: "tun-other-stage",
          suffix: "0000000000000004",
          status: "down",
          timestamp: "2026-08-25T10:00:00.000Z",
          recoveryEnabled: true,
          nameOverride: "t3coderelay-managedendpoint-other-0000000000000004",
        }),
        Story.Cloudflare.seedManagedTunnel({
          id: "tun-legacy-skipped",
          suffix: "0000000000000005",
          status: "down",
          timestamp: "2026-07-01T10:00:00.000Z",
          recoveryEnabled: false,
        }),
        Story.reap({ deleted: 2, skippedLegacy: 1, failed: 0 }),
        Story.expect("only expired recoverable tunnels deleted", ({ ctx }) => {
          expect(ctx.cloudflare.tunnels.get("tun-expired-down")?.deletedAt).not.toBeNull();
          expect(ctx.cloudflare.tunnels.get("tun-expired-inactive")?.deletedAt).not.toBeNull();
          expect(ctx.cloudflare.tunnels.get("tun-recent")?.deletedAt).toBeNull();
          expect(ctx.cloudflare.tunnels.get("tun-other-stage")?.deletedAt).toBeNull();
          expect(ctx.cloudflare.tunnels.get("tun-legacy-skipped")?.deletedAt).toBeNull();
        }),
      ),
  );

  it.effect(
    "deletes legacy tunnels past grace period when legacy cleanup is enabled and marks them released",
    () => {
      const legacyStory = Story.make({
        name: "reaper-legacy",
        startTime: TUNNEL_START,
        config: { legacyManagedEndpointCleanupMode: "enabled" },
      });
      return legacyStory(
        Story.Cloudflare.seedManagedTunnel({
          id: "legacy-recent",
          suffix: "1111111111111111",
          status: "down",
          timestamp: "2026-08-24T12:00:00.000Z",
          recoveryEnabled: false,
        }),
        Story.Cloudflare.seedManagedTunnel({
          id: "legacy-old",
          suffix: "2222222222222222",
          status: "down",
          timestamp: "2026-07-16T12:00:00.000Z",
          recoveryEnabled: false,
        }),
        Story.reap({ wouldDeleteLegacy: 1, deletedLegacy: 1, deleted: 1 }),
        Story.expect("old legacy deleted + marked released, recent untouched", ({ ctx }) =>
          Effect.promise(() =>
            ctx.db
              .select()
              .from(RelaySchema.relayManagedEndpointAllocations)
              .where(
                eq(RelaySchema.relayManagedEndpointAllocations.environmentId, "env-legacy-old"),
              ),
          ).pipe(
            Effect.map((rows) => {
              expect(ctx.cloudflare.tunnels.get("legacy-old")?.deletedAt).not.toBeNull();
              expect(ctx.cloudflare.tunnels.get("legacy-recent")?.deletedAt).toBeNull();
              expect(rows[0]?.tunnelReleasedAt).not.toBeNull();
            }),
          ),
        ),
      );
    },
  );

  it.effect("reports reaper candidates without deleting in dry-run mode", () => {
    const dryStory = Story.make({
      name: "reaper-dry-run",
      startTime: TUNNEL_START,
      config: { managedEndpointCleanupMode: "dry-run" },
    });
    return dryStory(
      Story.Cloudflare.seedManagedTunnel({
        id: "dry-expired",
        suffix: "3333333333333333",
        status: "down",
        timestamp: "2026-08-25T10:00:00.000Z",
        recoveryEnabled: true,
      }),
      Story.reap({ mode: "dry-run", scanned: 1, enqueued: 0, deleted: 0, wouldDelete: 1 }),
      Story.expect("tunnel untouched in dry-run", ({ ctx }) => {
        expect(ctx.cloudflare.tunnels.get("dry-expired")?.deletedAt).toBeNull();
      }),
    );
  });

  it.effect("drops queued tunnel releases once cleanup is turned off", () =>
    story(
      Story.Cloudflare.seedManagedTunnel({
        id: "queued-expired",
        suffix: "5555555555555555",
        status: "down",
        timestamp: "2026-08-25T10:00:00.000Z",
        recoveryEnabled: true,
      }),
      Story.do("sweep queues the expired tunnel", ({ ctx }) =>
        ctx
          .run(
            Effect.flatMap(ManagedEndpointReaper.ManagedEndpointReaper, (reaper) => reaper.sweep),
          )
          .pipe(Effect.map((result) => expect(result.enqueued).toBe(1))),
      ),
      Story.do("an incident turns cleanup off", ({ ctx }) => {
        Object.assign(ctx.config, { managedEndpointCleanupMode: "off" });
      }),
      Story.do("the consumer drops the queued job", ({ ctx }) =>
        ctx.drainTunnelReleaseQueue().pipe(
          Effect.map((result) => {
            expect(result).toMatchObject({ disabled: 1, deleted: 0, retried: 0 });
            expect(ctx.cloudflare.tunnels.get("queued-expired")?.deletedAt).toBeNull();
          }),
        ),
      ),
    ),
  );

  it.effect(
    "backs off queued tunnel releases on a Cloudflare 429 instead of trying every job",
    () =>
      story(
        Story.Cloudflare.seedManagedTunnels(
          Array.from({ length: 12 }, (_, idx) => ({
            id: `rl-${idx + 1}`,
            suffix: `44444444444444${String(idx + 1).padStart(2, "0")}`,
            status: "down",
            timestamp: "2026-08-25T10:00:00.000Z",
            recoveryEnabled: true,
          })),
        ),
        Story.Cloudflare.failTunnelOp("tunnel.delete", {
          cause: { _tag: "TooManyRequests", status: 429 },
        }),
        Story.reap({ enqueued: 12, deleted: 0, rateLimited: true, retried: 12 }),
        Story.expect("stopped before trying all 12, and kept every job queued", (state) => {
          expect(state.lastSweep!.failed).toBeGreaterThanOrEqual(1);
          expect(state.lastSweep!.failed).toBeLessThan(12);
          expect(state.ctx.queues.tunnelReleaseJobs).toHaveLength(12);
        }),
      ),
  );

  it.effect("holds tunnel releases after a rate limit until hosts have had time to return", () =>
    story(
      Story.Cloudflare.seedManagedTunnels(
        Array.from({ length: 12 }, (_, idx) => ({
          id: `quiet-${idx + 1}`,
          suffix: `55555555555555${String(idx + 1).padStart(2, "0")}`,
          status: "down",
          timestamp: "2026-08-25T10:00:00.000Z",
          recoveryEnabled: true,
        })),
      ),
      Story.Cloudflare.pauseFor("2 minutes"),
      Story.advance("11 minutes"),
      Story.reap({ enqueued: 12, deleted: 0, deferred: 12, retried: 0 }),
      Story.advance("2 minutes"),
      // This pause ends at once, so only the quiet period can stop the rest of the batch.
      Story.do("another isolate is rate limited partway through the batch", ({ ctx }) => {
        ctx.cloudflare.onTunnelOp = (op) =>
          op === "tunnel.delete"
            ? Effect.gen(function* () {
                const pause = yield* CloudflareApiPause.CloudflareApiPause;
                yield* pause.pauseUntil(yield* Clock.currentTimeMillis);
              }).pipe(ctx.run, Effect.orDie)
            : undefined;
      }),
      Story.reap({ enqueued: 12, failed: 0, retried: 0 }),
      Story.expect("held the deletions that had not started", (state) => {
        const { deferred, deleted } = state.lastSweep!;
        expect(deleted).toBeGreaterThanOrEqual(1);
        expect(deferred).toBeGreaterThanOrEqual(1);
        expect(deleted + deferred).toBe(12);
      }),
      Story.Cloudflare.clearFailures(),
      Story.advance("11 minutes"),
      Story.reap({ deferred: 0, failed: 0 }),
      Story.expect("deleted every tunnel in the end", ({ ctx }) => {
        for (let idx = 1; idx <= 12; idx++) {
          expect(ctx.cloudflare.tunnels.get(`quiet-${idx}`)?.deletedAt).not.toBeNull();
        }
      }),
    ),
  );

  it.effect(
    "marks a deleted legacy tunnel released on its last retry, even in a quiet period",
    () => {
      const legacyStory = Story.make({
        name: "reaper-legacy-retry",
        startTime: TUNNEL_START,
        config: { legacyManagedEndpointCleanupMode: "enabled" },
      });
      const releasedAt = (ctx: Boundaries.RelayTestContext) =>
        Effect.promise(() =>
          ctx.db
            .select()
            .from(RelaySchema.relayManagedEndpointAllocations)
            .where(eq(RelaySchema.relayManagedEndpointAllocations.environmentId, "env-legacy-old")),
        ).pipe(Effect.map((rows) => rows[0]!.tunnelReleasedAt));
      return legacyStory(
        Story.Cloudflare.seedManagedTunnel({
          id: "legacy-old",
          suffix: "2222222222222222",
          status: "down",
          timestamp: "2026-07-16T12:00:00.000Z",
          recoveryEnabled: false,
        }),
        Story.do("commits that record the release start failing", ({ ctx }) =>
          Effect.promise(() =>
            ctx.pg.exec(`
            create function fail_commit() returns trigger language plpgsql as
              $$ begin raise exception 'injected commit failure'; end $$;
            create constraint trigger fail_commit after update on relay_managed_endpoint_allocations
              deferrable initially deferred for each row
              when (new.tunnel_released_at is not null) execute function fail_commit();
          `),
          ),
        ),
        Story.Cloudflare.pauseFor("2 minutes"),
        Story.advance("3 minutes"),
        Story.reap({ deletedLegacy: 0, deferred: 0, failed: 1, retried: 1 }),
        Story.do("every retry but the last fails too", ({ ctx }) =>
          Effect.gen(function* () {
            for (let retry = 1; retry < ManagedEndpointReleaseQueue.RELEASE_MAX_RETRIES; retry++) {
              expect(yield* ctx.drainTunnelReleaseQueue()).toMatchObject({ failed: 1, retried: 1 });
            }
            expect(ctx.cloudflare.tunnels.get("legacy-old")?.deletedAt).not.toBeNull();
            expect(yield* releasedAt(ctx)).toBeNull();
          }),
        ),
        Story.do("the database recovers for the last one", ({ ctx }) =>
          Effect.gen(function* () {
            yield* Effect.promise(() =>
              ctx.pg.exec("drop trigger fail_commit on relay_managed_endpoint_allocations"),
            );
            expect(yield* ctx.drainTunnelReleaseQueue()).toMatchObject({ skipped: 1, retried: 0 });
            expect(yield* releasedAt(ctx)).not.toBeNull();
          }),
        ),
      );
    },
  );

  it.effect("queues what it listed when Cloudflare is too slow to list every page", () => {
    const limit = ManagedEndpointReaper.MANAGED_ENDPOINT_SWEEP_ATTEMPT_LIMIT;
    // Prod once listed 10 pages one at a time at 10-17 s each and deleted nothing while 120k down
    // tunnels piled up. Pages now list 4 at a time, and three rounds of 20 s calls would outlast
    // the 55 s sweep timeout, so listing stops starting pages after 25 s and queues what it has.
    return story(
      Story.Cloudflare.seedManagedTunnels(
        (["down", "inactive"] as const).flatMap((status) =>
          Array.from({ length: 500 }, (_, idx) => ({
            id: `${status}-slow-${idx}`,
            suffix: `${status === "down" ? "e" : "f"}${idx.toString(16).padStart(15, "0")}`,
            status,
            timestamp: "2026-08-25T10:00:00.000Z",
            recoveryEnabled: true,
          })),
        ),
      ),
      Story.Cloudflare.slowTunnelOp("tunnel.list", "20 seconds"),
      Story.reap(
        { listRequests: 6, truncated: true, enqueued: limit, deleted: limit },
        { within: "55 seconds" },
      ),
    );
  });

  it.effect("rotates reaper attempt budgets across down and inactive statuses over sweeps", () => {
    const limit = ManagedEndpointReaper.MANAGED_ENDPOINT_SWEEP_ATTEMPT_LIMIT;
    return story(
      Story.Cloudflare.seedManagedTunnels(
        (["down", "inactive"] as const).flatMap((status) =>
          Array.from({ length: limit }, (_, idx) => ({
            id: `${status}-${idx}`,
            suffix: `${status === "down" ? "a" : "b"}${idx.toString(16).padStart(15, "0")}`,
            status,
            timestamp: "2026-08-25T10:00:00.000Z",
            recoveryEnabled: true,
          })),
        ),
      ),
      Story.reap({ deleted: limit }),
      Story.expect("first sweep drains one status bucket", ({ ctx }) => {
        const deleted = Array.from(ctx.cloudflare.tunnels.values()).filter(
          (t) => t.deletedAt !== null,
        );
        const firstStatus = deleted[0]!.id.split("-")[0];
        expect(deleted.every((t) => t.id.startsWith(`${firstStatus}-`))).toBe(true);
      }),
      Story.advance("5 minutes"),
      Story.reap({ deleted: limit }),
      Story.expect("second sweep drains the remaining status bucket", ({ ctx }) => {
        const deleted = Array.from(ctx.cloudflare.tunnels.values()).filter(
          (t) => t.deletedAt !== null,
        );
        expect(deleted).toHaveLength(limit * 2);
      }),
    );
  });
});
