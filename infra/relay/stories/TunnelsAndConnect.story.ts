// oxlint-disable effecttsgo/node-builtin-import -- Deterministic UUIDs and HMAC checks for story tests.
import * as NodeCrypto from "node:crypto";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import { RELAY_LINK_PROOF_TYP, RELAY_MANAGED_TUNNEL_RECOVERY_TYP } from "@t3tools/shared/relayJwt";
import { and, eq } from "drizzle-orm";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";

import * as ManagedEndpointProvider from "../src/environments/ManagedEndpointProvider.ts";
import * as ManagedEndpointReaper from "../src/environments/ManagedEndpointReaper.ts";
import {
  relayEnvironmentLinks,
  relayManagedEndpointAllocations,
  relayManagedTunnelLimits,
} from "../src/persistence/schema.ts";
import {
  make,
  makeTestDpopKey,
  makeTestHost,
  TEST_NAMESPACE,
  TEST_RELAY_ISSUER,
  TEST_T3CHAT_SECRET,
  TEST_TUNNEL_DOMAIN,
  type RelayStory,
  type TestHostIdentity,
} from "../testkit/RelayStory.ts";

const START_TIME = Date.parse("2026-08-25T12:00:00.000Z");

const encodeBody = (body: unknown) => JSON.stringify(body);
const decodeBase64UrlJson = (value: string): unknown =>
  JSON.parse(Buffer.from(value, "base64url").toString("utf8"));

const makeRecoveryProof = (input: {
  readonly host: TestHostIdentity;
  readonly cloudUserId: string;
  readonly nowSeconds: number;
  readonly action: "register" | "recover";
  readonly tunnelId?: string;
  readonly origin: { readonly localHttpHost: string; readonly localHttpPort: number };
}) =>
  input.host.signJwt(
    {
      iss: `t3-env:${input.host.environmentId}`,
      aud: TEST_RELAY_ISSUER,
      sub: input.host.environmentId,
      jti: NodeCrypto.randomUUID(),
      iat: input.nowSeconds,
      exp: input.nowSeconds + 60,
      action: input.action,
      environmentId: input.host.environmentId,
      cloudUserId: input.cloudUserId,
      ...(input.action === "register" ? { tunnelId: input.tunnelId } : {}),
      origin: input.origin,
    },
    { typ: RELAY_MANAGED_TUNNEL_RECOVERY_TYP },
  );

describe("Managed tunnels, connect, limits, T3 Chat, and reaper stories", () => {
  it.effect(
    "checks health and mints one-time credentials with mutual Ed25519 verification and rejects tampering or manual endpoints",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START_TIME);
        const story = yield* make();
        const user = story.clerk.addUser("user_connect");
        const dpopKey = makeTestDpopKey();
        const token = yield* story.exchangeDpopToken(user, dpopKey);

        // 1. Linked managed host responds to status and connect.
        const host = makeTestHost(EnvironmentId.make("env-connect-1"));
        const linked = yield* story.linkEnvironment(user, host, { label: "Connect Box" });
        const hostname = new URL(linked.endpoint.httpBaseUrl).hostname;

        const statusOk = yield* story.dpopJson(
          dpopKey,
          token.access_token,
          `/v1/environments/${host.environmentId}/status`,
          { method: "POST" },
        );
        expect(statusOk.status).toBe(200);
        expect(statusOk.body).toMatchObject({
          environmentId: host.environmentId,
          status: "online",
        });

        const connectOk = yield* story.dpopJson(
          dpopKey,
          token.access_token,
          `/v1/environments/${host.environmentId}/connect`,
          {
            method: "POST",
            body: encodeBody({ clientProofKeyThumbprint: dpopKey.thumbprint }),
          },
        );
        expect(connectOk.status).toBe(200);
        expect(connectOk.body).toMatchObject({
          environmentId: host.environmentId,
          endpoint: linked.endpoint,
        });
        expect(typeof (connectOk.body as { readonly credential: string }).credential).toBe(
          "string",
        );

        // 2. Unsigned top-level descriptor mutation in health response is rejected.
        story.http.registerHost(hostname, host, {
          overrideHealthResponse: {
            environmentId: host.environmentId,
            status: "online",
            checkedAt: DateTime.formatIso(yield* DateTime.now),
            descriptor: {
              environmentId: host.environmentId,
              label: "Mutated Label",
              platform: { os: "linux", arch: "x64" },
              serverVersion: "0.0.0-story",
              capabilities: { repositoryIdentity: true },
            },
            proof: "not-matching-descriptor",
          },
        });
        const tamperedHealth = yield* story.dpopJson(
          dpopKey,
          token.access_token,
          `/v1/environments/${host.environmentId}/status`,
          { method: "POST" },
        );
        expect(tamperedHealth.status).toBe(502);

        // 3. Mint response signed by a different host key is rejected.
        const wrongHost = makeTestHost(host.environmentId);
        story.http.registerHost(hostname, host, { signWithHost: wrongHost });
        const wrongKeyMint = yield* story.dpopJson(
          dpopKey,
          token.access_token,
          `/v1/environments/${host.environmentId}/connect`,
          {
            method: "POST",
            body: encodeBody({ clientProofKeyThumbprint: dpopKey.thumbprint }),
          },
        );
        expect(wrongKeyMint.status).toBe(502);

        // 4. Manual (non-managed) endpoint is rejected before calling the host.
        const manualHost = makeTestHost(EnvironmentId.make("env-manual-1"));
        yield* story.linkEnvironment(user, manualHost, {
          managedTunnelsEnabled: false,
          endpoint: {
            httpBaseUrl: "http://127.0.0.1:3773",
            wsBaseUrl: "ws://127.0.0.1:3773",
            providerKind: "manual",
          },
          registerResponder: false,
        });
        const manualStatus = yield* story.dpopJson(
          dpopKey,
          token.access_token,
          `/v1/environments/${manualHost.environmentId}/status`,
          { method: "POST" },
        );
        expect(manualStatus.status).toBe(403);

        // 5. A tunnel released with markReleased (e.g. by the reaper) reports offlineReason: "tunnel_released".
        story.http.hostResponders.delete(hostname);
        const markedReleased = yield* story.run(
          Effect.flatMap(ManagedEndpointProvider.ManagedEndpointProvider, (provider) =>
            provider.release({
              userId: user.userId,
              environmentId: host.environmentId,
              markReleased: true,
            }),
          ),
        );
        expect(markedReleased).toBe(true);

        const releasedStatus = yield* story.dpopJson(
          dpopKey,
          token.access_token,
          `/v1/environments/${host.environmentId}/status`,
          { method: "POST" },
        );
        expect(releasedStatus.status).toBe(200);
        expect(releasedStatus.body).toMatchObject({
          status: "offline",
          offlineReason: "tunnel_released",
        });

        // 6. Stale/mismatched managed endpoint is rejected before calling the host.
        yield* Effect.promise(() =>
          story.db
            .update(relayEnvironmentLinks)
            .set({ endpointHttpBaseUrl: "https://stale.example.test" })
            .where(
              and(
                eq(relayEnvironmentLinks.userId, user.userId),
                eq(relayEnvironmentLinks.environmentId, host.environmentId),
              ),
            ),
        );
        const staleConnect = yield* story.dpopJson(
          dpopKey,
          token.access_token,
          `/v1/environments/${host.environmentId}/connect`,
          {
            method: "POST",
            body: encodeBody({ clientProofKeyThumbprint: dpopKey.thumbprint }),
          },
        );
        expect(staleConnect.status).toBe(403);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "provisions with checkpointed retries, enforces loopback origins, releases without deleting DNS, and handles recovery + force disconnect",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START_TIME);
        const story = yield* make();
        const user = story.clerk.addUser("user_tunnel_lifecycle");
        const otherUser = story.clerk.addUser("user_tunnel_other");
        const host = makeTestHost(EnvironmentId.make("env-lifecycle-1"));

        // 1. Non-loopback origin is rejected before calling Cloudflare.
        const challengeRes = yield* story.json("/v1/client/environment-link-challenges", {
          method: "POST",
          headers: {
            authorization: `Bearer ${user.sessionToken}`,
            "content-type": "application/json",
          },
          body: encodeBody({
            notificationsEnabled: true,
            liveActivitiesEnabled: true,
            managedTunnelsEnabled: true,
          }),
        });
        const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1_000);
        const badOriginProof = yield* host.signJwt(
          {
            iss: `t3-env:${host.environmentId}`,
            sub: host.environmentId,
            aud: TEST_RELAY_ISSUER,
            jti: NodeCrypto.randomUUID(),
            iat: nowSeconds,
            exp: nowSeconds + 300,
            challenge: (challengeRes.body as { readonly challenge: string }).challenge,
            descriptor: {
              environmentId: host.environmentId,
              label: "Bad Origin",
              platform: { os: "linux", arch: "x64" },
              serverVersion: "0.0.0-story",
              capabilities: { repositoryIdentity: true },
            },
            environmentId: host.environmentId,
            environmentPublicKey: host.publicKeyPem,
            endpoint: {
              httpBaseUrl: `https://${host.environmentId}.${TEST_TUNNEL_DOMAIN}`,
              wsBaseUrl: `wss://${host.environmentId}.${TEST_TUNNEL_DOMAIN}`,
              providerKind: "cloudflare_tunnel",
            },
            origin: { localHttpHost: "192.168.1.50", localHttpPort: 3773 },
            scopes: ["agent_activity_notifications", "managed_tunnels"],
          },
          { typ: RELAY_LINK_PROOF_TYP },
        );
        const badOriginRes = yield* story.json("/v1/client/environment-links", {
          method: "POST",
          headers: {
            authorization: `Bearer ${user.sessionToken}`,
            "content-type": "application/json",
          },
          body: encodeBody({
            proof: badOriginProof,
            notificationsEnabled: true,
            liveActivitiesEnabled: true,
            managedTunnelsEnabled: true,
          }),
        });
        expect(badOriginRes.status).toBe(400);
        expect(story.cloudflare.calls).toEqual([]);

        // 2. Checkpointed retry: tunnel.putConfiguration fails once after tunnel.create; retry reuses the checkpointed tunnel.
        let failFirstPutConfig = true;
        story.cloudflare.onTunnelOp = (op, target) => {
          if (op === "tunnel.putConfiguration" && failFirstPutConfig) {
            failFirstPutConfig = false;
            return Effect.fail(
              new ManagedEndpointProvider.ManagedEndpointTunnelClientError({
                operation: "put-configuration",
                ...(target === undefined ? {} : { tunnelId: target }),
                cause: new Error("transient put-configuration error"),
              }),
            );
          }
          return undefined;
        };
        const firstAttempt = yield* Effect.result(
          story.run(
            Effect.flatMap(ManagedEndpointProvider.ManagedEndpointProvider, (provider) =>
              provider.provision({
                userId: user.userId,
                environmentId: host.environmentId,
                origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
              }),
            ),
          ),
        );
        expect(Result.isFailure(firstAttempt)).toBe(true);
        expect(story.cloudflare.tunnels.size).toBe(1);

        story.cloudflare.onTunnelOp = undefined;
        // Retrying provider.provision directly reuses the checkpointed tunnel instead of creating a duplicate.
        const secondProvision = yield* story.run(
          Effect.flatMap(ManagedEndpointProvider.ManagedEndpointProvider, (provider) =>
            provider.provision({
              userId: user.userId,
              environmentId: host.environmentId,
              origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
            }),
          ),
        );
        expect(story.cloudflare.tunnels.size).toBe(1);
        expect(story.cloudflare.dnsRecords.size).toBe(1);
        expect(secondProvision.runtime.tunnelId).toBe("tun-0001");

        // Now complete a full HTTP link (which safely replaces any leftover unlinked allocation).
        const linked = yield* story.linkEnvironment(user, host, {
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        });
        expect(story.cloudflare.dnsRecords.size).toBe(1);
        const initialTunnelId = linked.endpointRuntime!.tunnelId!;

        // 3. Recovery registration: rejects mismatched origin or wrong owner, accepts valid registration,
        //    and updates Cloudflare ingress once when the registered port changes.
        const registerPath = `/v1/environments/${host.environmentId}/tunnel/recovery`;
        const badOriginReg = yield* story.json(registerPath, {
          method: "POST",
          headers: {
            authorization: `Bearer ${linked.environmentCredential}`,
            "content-type": "application/json",
          },
          body: encodeBody({
            cloudUserId: user.userId,
            tunnelId: initialTunnelId,
            origin: { localHttpHost: "127.0.0.1", localHttpPort: 5432 },
            proof: yield* makeRecoveryProof({
              host,
              cloudUserId: user.userId,
              nowSeconds,
              action: "register",
              tunnelId: initialTunnelId,
              origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
            }),
          }),
        });
        expect(badOriginReg.status).toBe(401);

        const wrongOwnerReg = yield* story.json(registerPath, {
          method: "POST",
          headers: {
            authorization: `Bearer ${linked.environmentCredential}`,
            "content-type": "application/json",
          },
          body: encodeBody({
            cloudUserId: otherUser.userId,
            tunnelId: initialTunnelId,
            origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
            proof: yield* makeRecoveryProof({
              host,
              cloudUserId: otherUser.userId,
              nowSeconds,
              action: "register",
              tunnelId: initialTunnelId,
              origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
            }),
          }),
        });
        expect(wrongOwnerReg.status).toBe(401);

        const goodReg = yield* story.json(registerPath, {
          method: "POST",
          headers: {
            authorization: `Bearer ${linked.environmentCredential}`,
            "content-type": "application/json",
          },
          body: encodeBody({
            cloudUserId: user.userId,
            tunnelId: initialTunnelId,
            origin: { localHttpHost: "127.0.0.1", localHttpPort: 4884 },
            proof: yield* makeRecoveryProof({
              host,
              cloudUserId: user.userId,
              nowSeconds,
              action: "register",
              tunnelId: initialTunnelId,
              origin: { localHttpHost: "127.0.0.1", localHttpPort: 4884 },
            }),
          }),
        });
        expect(goodReg.status).toBe(200);
        expect(goodReg.body).toEqual({ status: "ready" });
        expect(story.cloudflare.tunnels.get(initialTunnelId)?.ingress[0]?.service).toBe(
          "http://127.0.0.1:4884",
        );

        // 4. Active connector (1022) blocks gentle release, keeping tunnel alive.
        story.cloudflare.tunnels.get(initialTunnelId)!.connections = 1;
        const blockedRelease = yield* story.json(
          `/v1/client/environment-links/${host.environmentId}/tunnel`,
          {
            method: "DELETE",
            headers: { authorization: `Bearer ${user.sessionToken}` },
          },
        );
        expect(blockedRelease.status).toBe(200);
        expect(blockedRelease.body).toEqual({ ok: false });
        expect(story.cloudflare.tunnels.get(initialTunnelId)?.deletedAt).toBeNull();

        // Once connectors drop, release deletes the tunnel while keeping the allocation & DNS record.
        story.cloudflare.tunnels.get(initialTunnelId)!.connections = 0;
        const released = yield* story.json(
          `/v1/client/environment-links/${host.environmentId}/tunnel`,
          {
            method: "DELETE",
            headers: { authorization: `Bearer ${user.sessionToken}` },
          },
        );
        expect(released.status).toBe(200);
        expect(released.body).toEqual({ ok: true });
        expect(story.cloudflare.tunnels.get(initialTunnelId)?.deletedAt).not.toBeNull();
        expect(story.cloudflare.dnsRecords.size).toBe(1);

        // Registering recovery on a released/deleted tunnel returns recovery_required.
        const staleReg = yield* story.json(registerPath, {
          method: "POST",
          headers: {
            authorization: `Bearer ${linked.environmentCredential}`,
            "content-type": "application/json",
          },
          body: encodeBody({
            cloudUserId: user.userId,
            tunnelId: initialTunnelId,
            origin: { localHttpHost: "127.0.0.1", localHttpPort: 4884 },
            proof: yield* makeRecoveryProof({
              host,
              cloudUserId: user.userId,
              nowSeconds,
              action: "register",
              tunnelId: initialTunnelId,
              origin: { localHttpHost: "127.0.0.1", localHttpPort: 4884 },
            }),
          }),
        });
        expect(staleReg.status).toBe(200);
        expect(staleReg.body).toEqual({ status: "recovery_required" });

        // 5. Recovering provisions a fresh tunnel on the same DNS hostname, and a second recovery
        //    for the same origin reuses that ready tunnel with reads only.
        const recoverPath = `/v1/environments/${host.environmentId}/tunnel`;
        const recovered = yield* story.json(recoverPath, {
          method: "POST",
          headers: {
            authorization: `Bearer ${linked.environmentCredential}`,
            "content-type": "application/json",
          },
          body: encodeBody({
            cloudUserId: user.userId,
            origin: { localHttpHost: "127.0.0.1", localHttpPort: 4884 },
            proof: yield* makeRecoveryProof({
              host,
              cloudUserId: user.userId,
              nowSeconds,
              action: "recover",
              origin: { localHttpHost: "127.0.0.1", localHttpPort: 4884 },
            }),
          }),
        });
        expect(recovered.status).toBe(200);
        const recoveredBody = recovered.body as {
          readonly endpoint: { readonly httpBaseUrl: string };
          readonly endpointRuntime: { readonly tunnelId: string };
        };
        expect(recoveredBody.endpoint.httpBaseUrl).toBe(linked.endpoint.httpBaseUrl);
        expect(recoveredBody.endpointRuntime.tunnelId).not.toBe(initialTunnelId);

        const callsBeforeSecondRecover = story.cloudflare.calls.length;
        const recoveredAgain = yield* story.json(recoverPath, {
          method: "POST",
          headers: {
            authorization: `Bearer ${linked.environmentCredential}`,
            "content-type": "application/json",
          },
          body: encodeBody({
            cloudUserId: user.userId,
            origin: { localHttpHost: "127.0.0.1", localHttpPort: 4884 },
            proof: yield* makeRecoveryProof({
              host,
              cloudUserId: user.userId,
              nowSeconds,
              action: "recover",
              origin: { localHttpHost: "127.0.0.1", localHttpPort: 4884 },
            }),
          }),
        });
        expect(recoveredAgain.status).toBe(200);
        const secondRecoverOps = story.cloudflare.calls
          .slice(callsBeforeSecondRecover)
          .map((call) => call.op);
        expect(secondRecoverOps).not.toContain("tunnel.create");
        expect(secondRecoverOps).not.toContain("tunnel.putConfiguration");

        // 6. Forced deprovision (used on account deletion / forced teardown) disconnects active connectors.
        const activeTunnelId = recoveredBody.endpointRuntime.tunnelId;
        story.cloudflare.tunnels.get(activeTunnelId)!.connections = 2;
        const target = yield* story.run(
          Effect.flatMap(ManagedEndpointProvider.ManagedEndpointProvider, (provider) =>
            provider.prepareDeprovision({
              userId: user.userId,
              environmentId: host.environmentId,
            }),
          ),
        );
        expect(target).not.toBeNull();
        yield* story.run(
          Effect.flatMap(ManagedEndpointProvider.ManagedEndpointProvider, (provider) =>
            provider.deprovision({
              userId: user.userId,
              environmentId: host.environmentId,
              target: target!,
              forceDisconnect: true,
            }),
          ),
        );
        expect(story.cloudflare.tunnels.get(activeTunnelId)?.deletedAt).not.toBeNull();
        expect(story.cloudflare.dnsRecords.size).toBe(0);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "enforces managed tunnel limits under concurrency, raises caps via T3 Chat plans, and honors manual DB overrides",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START_TIME);
        const story = yield* make();
        const user = story.clerk.addUser("user_limits", { email: "limits@example.test" });

        // 1. Concurrent provisioning of 5 environments respects the default limit of 3.
        const hosts = Array.from({ length: 5 }, (_, idx) =>
          makeTestHost(EnvironmentId.make(`env-cap-${idx + 1}`)),
        );
        const concurrentResults = yield* Effect.forEach(
          hosts,
          (host) =>
            Effect.result(
              story.run(
                Effect.flatMap(ManagedEndpointProvider.ManagedEndpointProvider, (provider) =>
                  provider.provision({
                    userId: user.userId,
                    environmentId: host.environmentId,
                    origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
                  }),
                ),
              ),
            ),
          { concurrency: "unbounded" },
        );
        expect(concurrentResults.filter(Result.isSuccess)).toHaveLength(3);
        const failures = concurrentResults.filter(Result.isFailure);
        expect(failures).toHaveLength(2);
        for (const failure of failures) {
          expect(failure.failure._tag).toBe("ManagedTunnelLimitExceeded");
        }
        expect(story.cloudflare.tunnels.size).toBe(3);

        // 2. T3 Chat link URL signs HMAC-SHA256 verifiable with raw Web Crypto, and getLink/unlink round-trip.
        const createUrlRes = yield* story.json("/v1/client/t3chat-link-requests", {
          method: "POST",
          headers: { authorization: `Bearer ${user.sessionToken}` },
        });
        expect(createUrlRes.status).toBe(200);
        const linkUrl = new URL((createUrlRes.body as { readonly url: string }).url);
        expect(`${linkUrl.origin}${linkUrl.pathname}`).toBe("https://t3.chat/link/t3code");
        const [payloadB64 = "", sigB64 = ""] = (linkUrl.searchParams.get("token") ?? "").split(".");
        const verifiedHmac = yield* Effect.promise(async () => {
          const encoder = new TextEncoder();
          const key = await crypto.subtle.importKey(
            "raw",
            encoder.encode(TEST_T3CHAT_SECRET),
            { name: "HMAC", hash: "SHA-256" },
            false,
            ["verify"],
          );
          return crypto.subtle.verify(
            "HMAC",
            key,
            Buffer.from(sigB64, "base64url"),
            encoder.encode(payloadB64),
          );
        });
        expect(verifiedHmac).toBe(true);
        expect(decodeBase64UrlJson(payloadB64)).toMatchObject({
          v: 1,
          sub: user.userId,
          email: "limits@example.test",
        });

        story.http.t3ChatLinks.set(user.userId, { email: "limits@t3.chat", plan: "pro" });
        const getLinkRes = yield* story.json("/v1/client/t3chat-link", {
          headers: { authorization: `Bearer ${user.sessionToken}` },
        });
        expect(getLinkRes.status).toBe(200);
        expect(getLinkRes.body).toEqual({
          available: true,
          link: { email: "limits@t3.chat", plan: "pro" },
        });

        // 3. Linked T3 Chat pro plan raises the cap so a 4th environment provisions cleanly.
        const fourthHost = makeTestHost(EnvironmentId.make("env-cap-pro-4"));
        const fourthLinked = yield* story.linkEnvironment(user, fourthHost);
        expect(fourthLinked.endpointRuntime?.tunnelId).toBeDefined();
        expect(story.cloudflare.tunnels.size).toBe(4);

        // 4. Manual DB override acts as the exact cap, overriding the higher T3 Chat plan.
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        yield* Effect.promise(() =>
          story.db.insert(relayManagedTunnelLimits).values({
            userId: user.userId,
            maxTunnels: 4,
            createdAt: nowIso,
            updatedAt: nowIso,
          }),
        );
        const fifthHost = makeTestHost(EnvironmentId.make("env-cap-override-5"));
        const fifthAttempt = yield* Effect.result(
          story.run(
            Effect.flatMap(ManagedEndpointProvider.ManagedEndpointProvider, (provider) =>
              provider.provision({
                userId: user.userId,
                environmentId: fifthHost.environmentId,
                origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
              }),
            ),
          ),
        );
        expect(Result.isFailure(fifthAttempt)).toBe(true);
        if (Result.isFailure(fifthAttempt)) {
          expect(fifthAttempt.failure._tag).toBe("ManagedTunnelLimitExceeded");
        }

        // Unlinking T3 Chat forwards to T3 Chat with the shared secret.
        const unlinkRes = yield* story.json("/v1/client/t3chat-link", {
          method: "DELETE",
          headers: { authorization: `Bearer ${user.sessionToken}` },
        });
        expect(unlinkRes.status).toBe(200);
        expect(story.http.t3ChatUnlinks).toEqual([user.userId]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "reaps expired recoverable tunnels, respects legacy grace periods, stops on Cloudflare 429, paginates safely, and rotates status budgets",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START_TIME);
        const prefix = `t3coderelay-managedendpoint-${TEST_NAMESPACE}-`;
        const seedManagedTunnel = Effect.fn("seedManagedTunnel")(function* (
          story: RelayStory,
          spec: {
            readonly id: string;
            readonly suffix: string;
            readonly status: string;
            readonly timestamp: string | null;
            readonly recoveryEnabled: boolean;
            readonly nameOverride?: string;
            readonly userId?: string;
          },
        ) {
          const name = spec.nameOverride ?? `${prefix}${spec.suffix}`;
          const hostname = `${TEST_NAMESPACE}-${spec.suffix}.${TEST_TUNNEL_DOMAIN}`;
          story.cloudflare.tunnels.set(spec.id, {
            id: spec.id,
            name,
            status: spec.status,
            createdAt: spec.timestamp ?? "2026-08-25T11:55:00.000Z",
            connsInactiveAt: spec.status === "down" ? spec.timestamp : null,
            deletedAt: null,
            connections: 0,
            token: `token-${spec.id}`,
            ingress: [],
          });
          const nowIso = DateTime.formatIso(yield* DateTime.now);
          const userId = spec.userId ?? "user_reaper";
          const environmentId = `env-${spec.id}`;
          const pubKey = `pub-${spec.id}`;
          yield* Effect.promise(() =>
            story.db.insert(relayEnvironmentLinks).values({
              userId,
              environmentId,
              environmentPublicKey: pubKey,
              environmentLabel: `Reaper ${spec.id}`,
              endpointHttpBaseUrl: `https://${hostname}`,
              endpointWsBaseUrl: `wss://${hostname}`,
              endpointProviderKind: "cloudflare_tunnel",
              notificationsEnabled: true,
              liveActivitiesEnabled: true,
              managedTunnelsEnabled: true,
              holdWebhooksWhileOffline: false,
              revokedAt: null,
              createdAt: nowIso,
              updatedAt: nowIso,
            }),
          );
          yield* Effect.promise(() =>
            story.db.insert(relayManagedEndpointAllocations).values({
              userId,
              environmentId,
              hostname,
              tunnelId: spec.id,
              tunnelName: name,
              dnsRecordId: `dns-${spec.id}`,
              readyAt: nowIso,
              origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
              recoveryEnabledAt: spec.recoveryEnabled ? nowIso : null,
              recoveryEnvironmentPublicKey: spec.recoveryEnabled ? pubKey : null,
              tunnelReleasedAt: null,
              createdAt: nowIso,
              updatedAt: nowIso,
            }),
          );
        });

        // 1. Standard sweep: deletes expired down/inactive recoverable tunnels, skips recent/other-stage/legacy/invalid.
        const story = yield* make();
        yield* seedManagedTunnel(story, {
          id: "tun-expired-down",
          suffix: "0000000000000001",
          status: "down",
          timestamp: "2026-08-25T10:00:00.000Z",
          recoveryEnabled: true,
        });
        yield* seedManagedTunnel(story, {
          id: "tun-expired-inactive",
          suffix: "0000000000000002",
          status: "inactive",
          timestamp: "2026-08-25T10:00:00.000Z",
          recoveryEnabled: true,
        });
        yield* seedManagedTunnel(story, {
          id: "tun-recent",
          suffix: "0000000000000003",
          status: "down",
          timestamp: "2026-08-25T11:58:00.000Z",
          recoveryEnabled: true,
        });
        yield* seedManagedTunnel(story, {
          id: "tun-other-stage",
          suffix: "0000000000000004",
          status: "down",
          timestamp: "2026-08-25T10:00:00.000Z",
          recoveryEnabled: true,
          nameOverride: "t3coderelay-managedendpoint-other-0000000000000004",
        });
        yield* seedManagedTunnel(story, {
          id: "tun-legacy-skipped",
          suffix: "0000000000000005",
          status: "down",
          timestamp: "2026-07-01T10:00:00.000Z",
          recoveryEnabled: false,
        });

        const sweepResult = yield* story.run(
          Effect.flatMap(ManagedEndpointReaper.ManagedEndpointReaper, (reaper) => reaper.sweep),
        );
        expect(sweepResult).toMatchObject({
          deleted: 2,
          skippedLegacy: 1,
          failed: 0,
        });
        expect(story.cloudflare.tunnels.get("tun-expired-down")?.deletedAt).not.toBeNull();
        expect(story.cloudflare.tunnels.get("tun-expired-inactive")?.deletedAt).not.toBeNull();
        expect(story.cloudflare.tunnels.get("tun-recent")?.deletedAt).toBeNull();
        expect(story.cloudflare.tunnels.get("tun-other-stage")?.deletedAt).toBeNull();
        expect(story.cloudflare.tunnels.get("tun-legacy-skipped")?.deletedAt).toBeNull();

        // 2. Legacy cleanup enabled deletes only legacy tunnels past the grace period and marks them released.
        const legacyStory = yield* make({
          config: { legacyManagedEndpointCleanupMode: "enabled" },
        });
        yield* seedManagedTunnel(legacyStory, {
          id: "legacy-recent",
          suffix: "1111111111111111",
          status: "down",
          timestamp: "2026-08-20T12:00:00.000Z",
          recoveryEnabled: false,
        });
        yield* seedManagedTunnel(legacyStory, {
          id: "legacy-old",
          suffix: "2222222222222222",
          status: "down",
          timestamp: "2026-07-16T12:00:00.000Z",
          recoveryEnabled: false,
        });
        const legacyResult = yield* legacyStory.run(
          Effect.flatMap(ManagedEndpointReaper.ManagedEndpointReaper, (reaper) => reaper.sweep),
        );
        expect(legacyResult).toMatchObject({
          wouldDeleteLegacy: 1,
          deletedLegacy: 1,
          deleted: 1,
        });
        expect(legacyStory.cloudflare.tunnels.get("legacy-old")?.deletedAt).not.toBeNull();
        expect(legacyStory.cloudflare.tunnels.get("legacy-recent")?.deletedAt).toBeNull();
        const legacyRow = yield* Effect.promise(() =>
          legacyStory.db
            .select()
            .from(relayManagedEndpointAllocations)
            .where(eq(relayManagedEndpointAllocations.environmentId, "env-legacy-old")),
        );
        expect(legacyRow[0]?.tunnelReleasedAt).not.toBeNull();

        // 3. Dry-run reports candidates without mutating tunnels.
        const dryStory = yield* make({ config: { managedEndpointCleanupMode: "dry-run" } });
        yield* seedManagedTunnel(dryStory, {
          id: "dry-expired",
          suffix: "3333333333333333",
          status: "down",
          timestamp: "2026-08-25T10:00:00.000Z",
          recoveryEnabled: true,
        });
        const dryResult = yield* dryStory.run(
          Effect.flatMap(ManagedEndpointReaper.ManagedEndpointReaper, (reaper) => reaper.sweep),
        );
        expect(dryResult).toMatchObject({
          mode: "dry-run",
          scanned: 1,
          attempted: 0,
          deleted: 0,
          wouldDelete: 1,
        });
        expect(dryStory.cloudflare.tunnels.get("dry-expired")?.deletedAt).toBeNull();

        // 4. Rate limit (429) truncates the sweep and prevents subsequent waves from running.
        const rateLimitStory = yield* make();
        for (let idx = 1; idx <= 12; idx++) {
          yield* seedManagedTunnel(rateLimitStory, {
            id: `rl-${idx}`,
            suffix: `44444444444444${String(idx).padStart(2, "0")}`,
            status: "down",
            timestamp: "2026-08-25T10:00:00.000Z",
            recoveryEnabled: true,
          });
        }
        rateLimitStory.cloudflare.onTunnelOp = (op, target) =>
          op === "tunnel.delete"
            ? Effect.fail(
                new ManagedEndpointProvider.ManagedEndpointTunnelClientError({
                  operation: "delete",
                  ...(target === undefined ? {} : { tunnelId: target }),
                  cause: { _tag: "TooManyRequests", status: 429 },
                }),
              )
            : undefined;
        const rlResult = yield* rateLimitStory.run(
          Effect.flatMap(ManagedEndpointReaper.ManagedEndpointReaper, (reaper) => reaper.sweep),
        );
        expect(rlResult.truncated).toBe(true);
        expect(rlResult.deleted).toBe(0);
        expect(rlResult.failed).toBeGreaterThanOrEqual(1);
        expect(rlResult.attempted).toBeLessThan(12);

        // 5. Attempt budget rotates across down and inactive statuses over consecutive sweeps.
        const budgetStory = yield* make();
        const limit = ManagedEndpointReaper.MANAGED_ENDPOINT_SWEEP_ATTEMPT_LIMIT;
        for (const status of ["down", "inactive"] as const) {
          for (let idx = 0; idx < limit; idx++) {
            yield* seedManagedTunnel(budgetStory, {
              id: `${status}-${idx}`,
              suffix: `${status === "down" ? "a" : "b"}${idx.toString(16).padStart(15, "0")}`,
              status,
              timestamp: "2026-08-25T10:00:00.000Z",
              recoveryEnabled: true,
            });
          }
        }
        const firstSweep = yield* budgetStory.run(
          Effect.flatMap(ManagedEndpointReaper.ManagedEndpointReaper, (reaper) => reaper.sweep),
        );
        expect(firstSweep.deleted).toBe(limit);
        const deletedAfterFirst = Array.from(budgetStory.cloudflare.tunnels.values()).filter(
          (t) => t.deletedAt !== null,
        );
        const firstStatus = deletedAfterFirst[0]!.id.split("-")[0];
        expect(deletedAfterFirst.every((t) => t.id.startsWith(`${firstStatus}-`))).toBe(true);

        yield* TestClock.setTime(START_TIME + 5 * 60 * 1_000);
        const secondSweep = yield* budgetStory.run(
          Effect.flatMap(ManagedEndpointReaper.ManagedEndpointReaper, (reaper) => reaper.sweep),
        );
        expect(secondSweep.deleted).toBe(limit);
        const allDeleted = Array.from(budgetStory.cloudflare.tunnels.values()).filter(
          (t) => t.deletedAt !== null,
        );
        expect(allDeleted).toHaveLength(limit * 2);
      }).pipe(Effect.scoped),
  );
});
