import { describe, expect, it } from "@effect/vitest";
import { and, eq } from "drizzle-orm";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import { managedEndpointTunnelNamePrefix } from "../src/deploymentConfig.ts";
import * as ManagedEndpointAllocations from "../src/environments/ManagedEndpointAllocations.ts";
import * as ManagedEndpointProvider from "../src/environments/ManagedEndpointProvider.ts";
import * as ManagedEndpointReaper from "../src/environments/ManagedEndpointReaper.ts";
import * as RelaySchema from "../src/persistence/schema.ts";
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

  it.effect("unlinks an awake environment whose connector still holds its tunnel", () => {
    const owner = Story.User.ref("user_unlink_awake");
    const box = Story.Host.ref("env-unlink-awake");
    let tunnelId = "";

    return story(
      Story.User.link(owner, box),
      Story.do("record the live tunnel", (state) => {
        tunnelId = state.getLinkedHost(box).tunnelId!;
      }),
      // The revoked host's connector would otherwise block the tunnel delete.
      Story.Cloudflare.setConnections(box, 1),
      Story.User.unlink(owner, box),
      Story.ok(),
      Story.expect("tunnel and DNS record deleted", ({ ctx }) => {
        expect(ctx.cloudflare.tunnels.get(tunnelId)?.deletedAt).not.toBeNull();
        expect(ctx.cloudflare.dnsRecords.size).toBe(0);
      }),
    );
  });

  it.effect(
    "provisions with checkpointed retries, enforces loopback origins, releases tunnel and DNS slots, and recovers or force-disconnects",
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

        // Active connector (1022) blocks gentle release; once dropped, release frees the tunnel and
        // its DNS record, so an idle host holds no Cloudflare slot. The allocation keeps the hostname.
        Story.Cloudflare.setConnections(box, 1),
        Story.User.releaseTunnel(owner, box),
        Story.ok({ ok: false }),
        Story.expect("tunnel still alive while connected", ({ ctx }) => {
          expect(ctx.cloudflare.tunnels.get(initialTunnelId)?.deletedAt).toBeNull();
        }),

        Story.Cloudflare.setConnections(box, 0),
        Story.User.releaseTunnel(owner, box),
        Story.ok({ ok: true }),
        Story.expect("tunnel and DNS record deleted", ({ ctx }) => {
          expect(ctx.cloudflare.tunnels.get(initialTunnelId)?.deletedAt).not.toBeNull();
          expect(ctx.cloudflare.dnsRecords.size).toBe(0);
        }),

        // Registering recovery on a released tunnel returns recovery_required; recovering mints a fresh tunnel and DNS record on the same hostname.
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
        Story.expect("recovery recreates the DNS record", ({ ctx }) => {
          expect(ctx.cloudflare.dnsRecords.size).toBe(1);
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

describe("Spec: Freeing a Cloudflare slot when the zone or account is full", () => {
  const story = Story.make({ name: "cloudflare-capacity", startTime: TUNNEL_START });
  const ORIGIN = { localHttpHost: "127.0.0.1", localHttpPort: 3773 } as const;
  const PREFIX = managedEndpointTunnelNamePrefix(Crypto.TEST_NAMESPACE);

  interface Capacity {
    readonly dnsQuota?: number;
    readonly tunnelLimit?: number;
    /** Holds eviction scans until this many have started, so they all see the same tunnels. */
    readonly evictionScans?: number;
    /** Tunnel deletes fail as if the account were paused after a 429. */
    readonly pauseTunnelDeletes?: boolean;
    /** Record deletes that time out, by environment. */
    readonly failRecordDeletesFor?: ReadonlyArray<string>;
    /** Record deletes fail as if the account were paused after a 429. */
    readonly pauseRecordDeletes?: boolean;
  }

  /** What the capped fake Cloudflare saw: tunnels it deleted, refused records, and missed lookups. */
  interface Observed {
    readonly tunnelIds: Map<string, string>;
    readonly deletedTunnels: Array<string>;
    readonly missedLookups: Array<string>;
    quotaRefusals: number;
  }

  const userFor = (environmentId: string) => Story.User.ref(`user_${environmentId}`);
  const link = (environmentId: string) => ({
    userId: userFor(environmentId).userId,
    environmentId,
    origin: ORIGIN,
  });
  const provision = (state: Story.StoryState, environmentId: string, reuseReadyTunnel?: true) =>
    state.ctx.run(
      Effect.flatMap(ManagedEndpointProvider.ManagedEndpointProvider, (provider) =>
        provider.provision({
          ...link(environmentId),
          ...(reuseReadyTunnel ? { reuseReadyTunnel } : {}),
        }),
      ),
    );
  const allocation = (state: Story.StoryState, environmentId: string) =>
    state.ctx.run(
      Effect.flatMap(ManagedEndpointAllocations.ManagedEndpointAllocations, (allocations) =>
        allocations.get({ userId: userFor(environmentId).userId, environmentId }),
      ),
    );
  const pausedCause = () =>
    new ManagedEndpointProvider.CloudflareApiPaused({ retryAfterMillis: 30_000 });

  const capCloudflare = (observed: Observed, capacity: Capacity): Story.StoryStep =>
    Story.do("cap the Cloudflare zone and account", ({ ctx }) =>
      Effect.sync(() => {
        const cloudflare = ctx.cloudflare;
        const scansStarted = Deferred.makeUnsafe<void>();
        let scans = 0;
        const failingRecordNames = () =>
          new Set(
            (capacity.failRecordDeletesFor ?? []).flatMap((environmentId) => {
              const tunnelId = observed.tunnelIds.get(environmentId);
              const name =
                tunnelId === undefined
                  ? undefined
                  : cloudflare.tunnels.get(tunnelId)?.ingress[0]?.hostname;
              return name === undefined ? [] : [name];
            }),
          );
        cloudflare.onDnsOp = (op, target) => {
          if (
            op === "dns.create" &&
            capacity.dnsQuota !== undefined &&
            cloudflare.dnsRecords.size >= capacity.dnsQuota
          ) {
            observed.quotaRefusals += 1;
            return Effect.fail(
              new ManagedEndpointProvider.ManagedEndpointDnsClientError({
                operation: "create-record",
                ...(target === undefined ? {} : { hostname: target }),
                cause: {
                  _tag: "UnknownCloudflareError",
                  code: 81045,
                  message: "Record quota exceeded.",
                },
              }),
            );
          }
          if (op !== "dns.delete" || target === undefined) return undefined;
          if (capacity.pauseRecordDeletes === true) {
            return Effect.fail(
              new ManagedEndpointProvider.ManagedEndpointDnsClientError({
                operation: "delete-record",
                dnsRecordId: target,
                cause: pausedCause(),
              }),
            );
          }
          const record = cloudflare.dnsRecords.get(target);
          if (record !== undefined && failingRecordNames().has(record.name)) {
            return Effect.fail(
              new ManagedEndpointProvider.ManagedEndpointDnsClientError({
                operation: "delete-record",
                dnsRecordId: target,
                cause: { _tag: "TimeoutError" },
              }),
            );
          }
          return undefined;
        };
        cloudflare.onTunnelOp = (op, target) => {
          const live = (id: string | undefined) => {
            const tunnel = id === undefined ? undefined : cloudflare.tunnels.get(id);
            return tunnel !== undefined && tunnel.deletedAt === null ? tunnel : undefined;
          };
          switch (op) {
            case "tunnel.create": {
              const active = [...cloudflare.tunnels.values()].filter((t) => t.deletedAt === null);
              if (capacity.tunnelLimit === undefined || active.length < capacity.tunnelLimit) {
                return undefined;
              }
              return Effect.fail(
                new ManagedEndpointProvider.ManagedEndpointTunnelClientError({
                  operation: "create",
                  ...(target === undefined ? {} : { tunnelName: target }),
                  cause: {
                    _tag: "UnknownCloudflareError",
                    code: 1013,
                    message: "You have reached the maximum number of tunnels",
                  },
                }),
              );
            }
            case "tunnel.get":
              // A lookup of a tunnel that is already gone: an eviction chose a victim someone else freed.
              if (target !== undefined && live(target) === undefined)
                observed.missedLookups.push(target);
              return undefined;
            case "tunnel.delete":
              if (capacity.pauseTunnelDeletes === true) {
                return Effect.fail(
                  new ManagedEndpointProvider.ManagedEndpointTunnelClientError({
                    operation: "delete",
                    ...(target === undefined ? {} : { tunnelId: target }),
                    cause: pausedCause(),
                  }),
                );
              }
              if (target !== undefined && live(target)?.connections === 0) {
                observed.deletedTunnels.push(target);
              }
              return undefined;
            case "tunnel.list":
              // Eviction scans list by prefix; name lookups list by a full tunnel name.
              if (target !== PREFIX || capacity.evictionScans === undefined) return undefined;
              if (++scans >= capacity.evictionScans) Deferred.doneUnsafe(scansStarted, Effect.void);
              return Deferred.await(scansStarted);
            default:
              return undefined;
          }
        };
      }),
    );

  /** Links each environment, leaving it down since the given time, with recovery as listed. */
  const seed = (
    observed: Observed,
    endpoints: ReadonlyArray<{
      readonly environmentId: string;
      readonly downSince?: string;
      readonly recovery?: false;
    }>,
  ): ReadonlyArray<Story.StoryStep> =>
    endpoints.flatMap((endpoint) => {
      const host = Story.Host.ref(endpoint.environmentId);
      return [
        ...Story.User.link(userFor(endpoint.environmentId), host),
        ...(endpoint.recovery === false
          ? []
          : [Story.Host.registerRecovery(host), Story.ok({ status: "ready" })]),
        Story.do(`age ${endpoint.environmentId}`, (state) =>
          Effect.sync(() => {
            const tunnelId = state.getLinkedHost(host).tunnelId!;
            observed.tunnelIds.set(endpoint.environmentId, tunnelId);
            const tunnel = state.ctx.cloudflare.tunnels.get(tunnelId)!;
            tunnel.status = endpoint.downSince === undefined ? "healthy" : "down";
            tunnel.connsInactiveAt = endpoint.downSince ?? null;
          }),
        ),
      ];
    });

  const observe = (): Observed => ({
    tunnelIds: new Map(),
    deletedTunnels: [],
    missedLookups: [],
    quotaRefusals: 0,
  });
  const newUsers = (...environmentIds: ReadonlyArray<string>) =>
    environmentIds.map((environmentId) => Story.User.exists(userFor(environmentId)));

  it.effect("evicts the endpoint down longest when the zone is out of DNS records", () => {
    const observed = observe();
    return story(
      ...seed(observed, [
        { environmentId: "env_recent", downSince: "2026-08-25T09:00:00.000Z" },
        { environmentId: "env_oldest", downSince: "2026-08-10T00:00:00.000Z" },
        { environmentId: "env_up" },
      ]),
      ...newUsers("env_new"),
      capCloudflare(observed, { dnsQuota: 3 }),
      Story.do("link a new endpoint into the full zone", (state) =>
        Effect.gen(function* () {
          const result = yield* provision(state, "env_new");
          const evicted = observed.tunnelIds.get("env_oldest")!;
          expect(result.runtime.tunnelId).toBeDefined();
          expect(observed.deletedTunnels).toEqual([evicted]);
          expect(state.ctx.cloudflare.dnsRecords.size).toBe(3);
          // The link stays: the evicted host recreates both on its next wake.
          const victim = yield* allocation(state, "env_oldest");
          expect(victim?.tunnelId).toBe(evicted);
          const recovered = yield* provision(state, "env_oldest", true);
          expect(recovered.endpoint.httpBaseUrl).toBe(`https://${victim?.hostname}/`);
          expect(observed.deletedTunnels).toEqual([evicted, observed.tunnelIds.get("env_recent")]);
        }).pipe(Effect.orDie),
      ),
    );
  });

  it.effect("gives concurrent links different victims", () => {
    const observed = observe();
    return story(
      ...seed(observed, [
        { environmentId: "env_a", downSince: "2026-08-01T00:00:00.000Z" },
        { environmentId: "env_b", downSince: "2026-08-02T00:00:00.000Z" },
        { environmentId: "env_c", downSince: "2026-08-03T00:00:00.000Z" },
      ]),
      ...newUsers("env_new_1", "env_new_2"),
      capCloudflare(observed, { dnsQuota: 3, evictionScans: 2 }),
      Story.do("link two new endpoints at once", (state) =>
        Effect.gen(function* () {
          const results = yield* Effect.all(
            [provision(state, "env_new_1"), provision(state, "env_new_2")],
            { concurrency: "unbounded" },
          );
          expect(results.map((result) => result.runtime.tunnelId)).toHaveLength(2);
          expect(new Set(observed.deletedTunnels)).toEqual(
            new Set([observed.tunnelIds.get("env_a"), observed.tunnelIds.get("env_b")]),
          );
          expect(observed.deletedTunnels).toHaveLength(2);
          expect(observed.missedLookups).toEqual([]);
          expect(
            state.ctx.cloudflare.tunnels.get(observed.tunnelIds.get("env_c")!)?.deletedAt,
          ).toBeNull();
          expect(state.ctx.cloudflare.dnsRecords.size).toBe(3);
        }).pipe(Effect.orDie),
      ),
    );
  });

  it.effect("fails with a capacity reason when no endpoint can be evicted", () => {
    const observed = observe();
    return story(
      ...seed(observed, [
        { environmentId: "env_up" },
        // A host without recovery could never come back.
        { environmentId: "env_legacy", downSince: "2026-08-01T00:00:00.000Z", recovery: false },
        // Down for less than the grace period: probably restarting.
        { environmentId: "env_restarting", downSince: "2026-08-25T11:58:00.000Z" },
      ]),
      ...newUsers("env_new"),
      capCloudflare(observed, { dnsQuota: 3 }),
      Story.do("link a new endpoint into the full zone", (state) =>
        Effect.gen(function* () {
          const failure = yield* Effect.flip(provision(state, "env_new"));
          expect(failure).toMatchObject({
            _tag: "ManagedEndpointProvisioningFailed",
            stage: "ensure-dns-record",
            reason: "cloudflare-capacity-full",
          });
          expect(observed.deletedTunnels).toEqual([]);
          expect(state.ctx.cloudflare.dnsRecords.size).toBe(3);
        }),
      ),
    );
  });

  it.effect("evicts an idle endpoint when the account is out of tunnels", () => {
    const observed = observe();
    return story(
      ...seed(observed, [
        { environmentId: "env_up" },
        { environmentId: "env_idle", downSince: "2026-08-01T00:00:00.000Z" },
      ]),
      ...newUsers("env_new"),
      capCloudflare(observed, { dnsQuota: 100, tunnelLimit: 2 }),
      Story.do("link a new endpoint into the full account", (state) =>
        Effect.gen(function* () {
          yield* provision(state, "env_new");
          expect(observed.deletedTunnels).toEqual([observed.tunnelIds.get("env_idle")]);
          expect(
            [...state.ctx.cloudflare.tunnels.values()].filter((t) => t.deletedAt === null),
          ).toHaveLength(2);
        }).pipe(Effect.orDie),
      ),
    );
  });

  it.effect("takes one victim per scan when a DNS delete fails", () => {
    const observed = observe();
    return story(
      ...seed(observed, [
        { environmentId: "env_first", downSince: "2026-08-01T00:00:00.000Z" },
        { environmentId: "env_next", downSince: "2026-08-02T00:00:00.000Z" },
        { environmentId: "env_up" },
      ]),
      ...newUsers("env_new"),
      capCloudflare(observed, { dnsQuota: 3, failRecordDeletesFor: ["env_first"] }),
      Story.do("link a new endpoint into the full zone", (state) =>
        Effect.gen(function* () {
          yield* provision(state, "env_new");
          // The timed-out delete may have worked, so the link retried before taking another victim.
          expect(observed.quotaRefusals).toBe(2);
          expect(observed.deletedTunnels).toEqual([
            observed.tunnelIds.get("env_first"),
            observed.tunnelIds.get("env_next"),
          ]);
        }).pipe(Effect.orDie),
      ),
    );
  });

  it.effect("keeps a paused DNS delete as the cause", () => {
    const observed = observe();
    return story(
      ...seed(observed, [
        { environmentId: "env_a", downSince: "2026-08-01T00:00:00.000Z" },
        { environmentId: "env_b", downSince: "2026-08-02T00:00:00.000Z" },
      ]),
      ...newUsers("env_new"),
      capCloudflare(observed, { dnsQuota: 2, pauseRecordDeletes: true }),
      Story.do("link a new endpoint into the full zone", (state) =>
        Effect.gen(function* () {
          const failure = yield* Effect.flip(provision(state, "env_new"));
          expect(ManagedEndpointProvider.cloudflareRetryAfterMillis(failure)).toBe(30_000);
          expect(observed.deletedTunnels).toEqual([observed.tunnelIds.get("env_a")]);
        }),
      ),
    );
  });

  it.effect("takes the next victim when the first one's record was already gone", () => {
    const observed = observe();
    return story(
      ...seed(observed, [
        { environmentId: "env_first", downSince: "2026-08-01T00:00:00.000Z" },
        { environmentId: "env_next", downSince: "2026-08-02T00:00:00.000Z" },
        { environmentId: "env_up" },
      ]),
      ...newUsers("env_new"),
      capCloudflare(observed, { dnsQuota: 3 }),
      // Something else took the record and a different endpoint filled the slot.
      Story.do("swap the first victim's record for another one", ({ ctx }) =>
        Effect.sync(() => {
          const hostname = ctx.cloudflare.tunnels.get(observed.tunnelIds.get("env_first")!)
            ?.ingress[0]?.hostname;
          for (const [id, record] of ctx.cloudflare.dnsRecords) {
            if (record.name === hostname) ctx.cloudflare.dnsRecords.delete(id);
          }
          ctx.cloudflare.dnsRecords.set("dns-other", {
            id: "dns-other",
            name: "other.tunnels.example.test",
            content: "other.cfargotunnel.com",
            proxied: true,
          });
        }),
      ),
      Story.do("link a new endpoint into the full zone", (state) =>
        Effect.gen(function* () {
          yield* provision(state, "env_new");
          expect(observed.deletedTunnels).toEqual([
            observed.tunnelIds.get("env_first"),
            observed.tunnelIds.get("env_next"),
          ]);
          // Freeing the first victim's tunnel alone did not count, so one scan took the next one too.
          expect(observed.quotaRefusals).toBe(1);
        }).pipe(Effect.orDie),
      ),
    );
  });

  it.effect("stops evicting during a Cloudflare pause and keeps the pause as the cause", () => {
    const observed = observe();
    let generationBefore: number | undefined;
    return story(
      ...seed(observed, [
        { environmentId: "env_a", downSince: "2026-08-01T00:00:00.000Z" },
        { environmentId: "env_b", downSince: "2026-08-02T00:00:00.000Z" },
      ]),
      ...newUsers("env_new"),
      capCloudflare(observed, { dnsQuota: 2, pauseTunnelDeletes: true }),
      Story.do("link a new endpoint into the full zone", (state) =>
        Effect.gen(function* () {
          generationBefore = (yield* allocation(state, "env_b"))?.generation;
          const failure = yield* Effect.flip(provision(state, "env_new"));
          expect(ManagedEndpointProvider.cloudflareRetryAfterMillis(failure)).toBe(30_000);
          // The second candidate was never claimed.
          expect((yield* allocation(state, "env_b"))?.generation).toBe(generationBefore);
        }).pipe(Effect.orDie),
      ),
    );
  });

  it.effect("a sweep frees the DNS record of a tunnel that is already gone", () => {
    const observed = observe();
    return story(
      ...seed(observed, [{ environmentId: "env_gone", downSince: "2026-08-01T00:00:00.000Z" }]),
      Story.do("release the endpoint after its tunnel vanished", (state) =>
        Effect.gen(function* () {
          const tunnelId = observed.tunnelIds.get("env_gone")!;
          state.ctx.cloudflare.tunnels.delete(tunnelId);
          const released = yield* state.ctx.run(
            Effect.flatMap(ManagedEndpointProvider.ManagedEndpointProvider, (provider) =>
              provider.release({
                ...link("env_gone"),
                expectedTunnelId: tunnelId,
                expectedInactiveBefore: TUNNEL_START,
                expectedStatus: "down",
              }),
            ),
          );
          expect(released).toBe(true);
          expect(state.ctx.cloudflare.dnsRecords.size).toBe(0);
        }).pipe(Effect.orDie),
      ),
    );
  });
});
