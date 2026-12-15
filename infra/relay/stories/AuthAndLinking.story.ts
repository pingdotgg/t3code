// oxlint-disable effecttsgo/node-builtin-import -- Deterministic UUIDs for JWT jti fields in story scenarios.
import * as NodeCrypto from "node:crypto";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import {
  RelayAccessTokenType,
  RelayDpopTokenExchangeGrantType,
  RelayJwtSubjectTokenType,
} from "@t3tools/contracts/relay";
import { hostKeyThumbprint } from "@t3tools/shared/hostRequest";
import { RELAY_HOST_REQUEST_TYP, RELAY_LINK_PROOF_TYP } from "@t3tools/shared/relayJwt";
import { eq } from "drizzle-orm";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import * as CloudflareApiPause from "../src/environments/CloudflareApiPause.ts";
import * as EnvironmentCredentials from "../src/environments/EnvironmentCredentials.ts";
import * as HostRequests from "../src/environments/HostRequests.ts";
import * as ManagedEndpointProvider from "../src/environments/ManagedEndpointProvider.ts";
import {
  relayEnvironmentCredentials,
  relayEnvironmentLinks,
  relayHostRequests,
} from "../src/persistence/schema.ts";
import {
  make,
  makeTestDpopKey,
  makeTestHost,
  TEST_RELAY_ISSUER,
  TEST_TUNNEL_DOMAIN,
  type TestHostIdentity,
} from "../testkit/RelayStory.ts";

const START_TIME = Date.parse("2026-07-01T12:00:00.000Z");

const encodeBody = (body: unknown) => JSON.stringify(body);
const tamperJwtEnvironmentId = (jwt: string, environmentId: string) => {
  const parts = jwt.split(".");
  const tamperedPayload = Buffer.from(
    JSON.stringify({
      ...(JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as Record<
        string,
        unknown
      >),
      environmentId,
    }),
  ).toString("base64url");
  return `${parts[0]}.${tamperedPayload}.${parts[2]}`;
};

const makeLinkProof = (input: {
  readonly host: TestHostIdentity;
  readonly challenge: string;
  readonly nowSeconds: number;
  readonly jti?: string;
  readonly environmentPublicKey?: string;
  readonly managedTunnelsEnabled?: boolean;
  readonly endpoint?: {
    readonly httpBaseUrl: string;
    readonly wsBaseUrl: string;
    readonly providerKind: "manual" | "cloudflare_tunnel" | "t3_relay";
  };
}) => {
  const managedTunnelsEnabled = input.managedTunnelsEnabled ?? true;
  return input.host.signJwt(
    {
      iss: `t3-env:${input.host.environmentId}`,
      sub: input.host.environmentId,
      aud: TEST_RELAY_ISSUER,
      jti: input.jti ?? NodeCrypto.randomUUID(),
      iat: input.nowSeconds,
      exp: input.nowSeconds + 300,
      challenge: input.challenge,
      descriptor: {
        environmentId: input.host.environmentId,
        label: "Story Host",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.0.0-story",
        capabilities: { repositoryIdentity: true },
      },
      environmentId: input.host.environmentId,
      environmentPublicKey: input.environmentPublicKey ?? input.host.publicKeyPem,
      endpoint: input.endpoint ?? {
        httpBaseUrl: managedTunnelsEnabled
          ? `https://${input.host.environmentId}.${TEST_TUNNEL_DOMAIN}`
          : "http://127.0.0.1:3773",
        wsBaseUrl: managedTunnelsEnabled
          ? `wss://${input.host.environmentId}.${TEST_TUNNEL_DOMAIN}`
          : "ws://127.0.0.1:3773",
        providerKind: managedTunnelsEnabled ? "cloudflare_tunnel" : "manual",
      },
      origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
      scopes: managedTunnelsEnabled
        ? ["agent_activity_notifications", "managed_tunnels"]
        : ["agent_activity_notifications"],
    },
    { typ: RELAY_LINK_PROOF_TYP },
  );
};

const makeHostCreateProof = (input: {
  readonly host: TestHostIdentity;
  readonly nowSeconds: number;
  readonly address?: string;
}) =>
  input.host.signJwt(
    {
      iss: `t3-env:${input.host.environmentId}`,
      sub: input.host.environmentId,
      aud: TEST_RELAY_ISSUER,
      jti: NodeCrypto.randomUUID(),
      iat: input.nowSeconds,
      exp: input.nowSeconds + 300,
      environmentId: input.host.environmentId,
      environmentPublicKey: input.host.publicKeyPem,
      action: "create",
      address: input.address ?? "Owner@Example.Test",
      managedTunnelsEnabled: true,
      reported: { hostName: "build-box", platform: "linux", arch: "x64", version: "1.0.0" },
    },
    { typ: RELAY_HOST_REQUEST_TYP },
  );

const makeHostActionProof = (input: {
  readonly host: TestHostIdentity;
  readonly nowSeconds: number;
  readonly requestId: string;
  readonly action: "poll" | "cancel";
  readonly signer?: TestHostIdentity;
}) =>
  (input.signer ?? input.host).signJwt(
    {
      iss: `t3-env:${input.host.environmentId}`,
      sub: input.host.environmentId,
      aud: TEST_RELAY_ISSUER,
      jti: NodeCrypto.randomUUID(),
      iat: input.nowSeconds,
      exp: input.nowSeconds + 300,
      environmentId: input.host.environmentId,
      environmentPublicKey: input.host.publicKeyPem,
      action: input.action,
      requestId: input.requestId,
    },
    { typ: RELAY_HOST_REQUEST_TYP },
  );

describe("Auth and environment linking stories", () => {
  it.effect(
    "authenticates via Clerk session JWT or OAuth fallback and returns Retry-After during a Cloudflare pause",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START_TIME);
        const story = yield* make();
        const user = story.clerk.addUser("user_auth");

        const missing = yield* story.json("/v1/environments");
        expect(missing.status).toBe(401);

        const bad = yield* story.json("/v1/environments", {
          headers: { authorization: "Bearer not-a-token" },
        });
        expect(bad.status).toBe(401);

        const viaSession = yield* story.json("/v1/environments", {
          headers: { authorization: `Bearer ${user.sessionToken}` },
        });
        expect(viaSession.status).toBe(200);
        expect(viaSession.body).toEqual({ environments: [] });

        const viaOAuth = yield* story.json("/v1/environments", {
          headers: { authorization: `Bearer ${user.oauthToken}` },
        });
        expect(viaOAuth.status).toBe(200);
        expect(viaOAuth.body).toEqual({ environments: [] });

        // During an active Cloudflare rate-limit pause, link creation returns 503 with Retry-After.
        yield* story.run(
          Effect.flatMap(CloudflareApiPause.CloudflareApiPause, (pause) =>
            pause.pauseUntil(START_TIME + 45_000),
          ),
        );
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
        expect(challengeRes.status).toBe(200);
        const host = makeTestHost(EnvironmentId.make("env-paused"));
        const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1_000);
        const proof = yield* makeLinkProof({
          host,
          challenge: (challengeRes.body as { readonly challenge: string }).challenge,
          nowSeconds,
        });
        const pausedLink = yield* story.json("/v1/client/environment-links", {
          method: "POST",
          headers: {
            authorization: `Bearer ${user.sessionToken}`,
            "content-type": "application/json",
          },
          body: encodeBody({
            proof,
            notificationsEnabled: true,
            liveActivitiesEnabled: true,
            managedTunnelsEnabled: true,
          }),
        });
        expect(pausedLink.status).toBe(503);
        expect(pausedLink.headers.get("retry-after")).toBe("45");
      }).pipe(Effect.scoped),
  );

  it.effect(
    "links managed and publish-only hosts, rejects tampered/replayed/swapped proofs, and revokes before teardown on unlink",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START_TIME);
        const story = yield* make();
        const owner = story.clerk.addUser("user_owner");
        const coworker = story.clerk.addUser("user_coworker");

        // 1. Managed link succeeds, creates tunnel + DNS, and appears in /v1/environments.
        const host = makeTestHost(EnvironmentId.make("env-managed-1"));
        const initialLinked = yield* story.linkEnvironment(owner, host, { label: "Mac Studio" });
        expect(initialLinked.endpointRuntime?.tunnelId).toBeDefined();
        expect(story.cloudflare.tunnels.size).toBe(1);
        expect(story.cloudflare.dnsRecords.size).toBe(1);

        // Linking the same proven host key under another account switches ownership and revokes the prior owner's link.
        yield* story.linkEnvironment(coworker, host, { label: "Mac Studio" });
        const afterSwitch = yield* Effect.promise(() =>
          story.db
            .select()
            .from(relayEnvironmentLinks)
            .where(eq(relayEnvironmentLinks.environmentId, host.environmentId)),
        );
        expect(afterSwitch.find((row) => row.userId === owner.userId)?.revokedAt).not.toBeNull();
        expect(afterSwitch.find((row) => row.userId === coworker.userId)?.revokedAt).toBeNull();

        // Switch back to owner, and give coworker their own distinct host to verify unlink isolation.
        const linked = yield* story.linkEnvironment(owner, host, { label: "Mac Studio" });
        const coworkerHost = makeTestHost(EnvironmentId.make("env-coworker-1"));
        yield* story.linkEnvironment(coworker, coworkerHost, { label: "Coworker Box" });

        // 2. Publish-only link accepts a non-secure nominal endpoint and allocates no tunnel.
        const publishHost = makeTestHost(EnvironmentId.make("env-publish-only"));
        const publishLinked = yield* story.linkEnvironment(owner, publishHost, {
          managedTunnelsEnabled: false,
          endpoint: {
            httpBaseUrl: "http://127.0.0.1:3773",
            wsBaseUrl: "ws://127.0.0.1:3773",
            providerKind: "manual",
          },
        });
        expect(publishLinked.endpointRuntime).toBeNull();
        expect(publishLinked.endpoint.providerKind).toBe("manual");

        const list = yield* story.json("/v1/environments", {
          headers: { authorization: `Bearer ${owner.sessionToken}` },
        });
        expect(list.status).toBe(200);
        expect(
          (
            list.body as {
              readonly environments: ReadonlyArray<{ readonly environmentId: string }>;
            }
          ).environments
            .map((env) => env.environmentId)
            .toSorted(),
        ).toEqual(["env-managed-1", "env-publish-only"]);

        // 3. Tampered proof is rejected before any DB mutation.
        const challengeRes = yield* story.json("/v1/client/environment-link-challenges", {
          method: "POST",
          headers: {
            authorization: `Bearer ${owner.sessionToken}`,
            "content-type": "application/json",
          },
          body: encodeBody({
            notificationsEnabled: true,
            liveActivitiesEnabled: true,
            managedTunnelsEnabled: false,
          }),
        });
        const challenge = (challengeRes.body as { readonly challenge: string }).challenge;
        const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1_000);
        const freshHost = makeTestHost(EnvironmentId.make("env-tampered"));
        const validProof = yield* makeLinkProof({
          host: freshHost,
          challenge,
          nowSeconds,
          managedTunnelsEnabled: false,
        });
        const tamperedRes = yield* story.json("/v1/client/environment-links", {
          method: "POST",
          headers: {
            authorization: `Bearer ${owner.sessionToken}`,
            "content-type": "application/json",
          },
          body: encodeBody({
            proof: tamperJwtEnvironmentId(validProof, "env-evil"),
            notificationsEnabled: true,
            liveActivitiesEnabled: true,
            managedTunnelsEnabled: false,
          }),
        });
        expect(tamperedRes.status).toBe(400);

        // 4. Replayed proof jti is rejected even with a fresh challenge.
        const fixedJti = NodeCrypto.randomUUID();
        const replayProof1 = yield* makeLinkProof({
          host: freshHost,
          challenge,
          nowSeconds,
          jti: fixedJti,
          managedTunnelsEnabled: false,
        });
        const firstUse = yield* story.json("/v1/client/environment-links", {
          method: "POST",
          headers: {
            authorization: `Bearer ${owner.sessionToken}`,
            "content-type": "application/json",
          },
          body: encodeBody({
            proof: replayProof1,
            notificationsEnabled: true,
            liveActivitiesEnabled: true,
            managedTunnelsEnabled: false,
          }),
        });
        expect(firstUse.status).toBe(200);

        const challenge2Res = yield* story.json("/v1/client/environment-link-challenges", {
          method: "POST",
          headers: {
            authorization: `Bearer ${owner.sessionToken}`,
            "content-type": "application/json",
          },
          body: encodeBody({
            notificationsEnabled: true,
            liveActivitiesEnabled: true,
            managedTunnelsEnabled: false,
          }),
        });
        const replayProof2 = yield* makeLinkProof({
          host: freshHost,
          challenge: (challenge2Res.body as { readonly challenge: string }).challenge,
          nowSeconds,
          jti: fixedJti,
          managedTunnelsEnabled: false,
        });
        const secondUse = yield* story.json("/v1/client/environment-links", {
          method: "POST",
          headers: {
            authorization: `Bearer ${owner.sessionToken}`,
            "content-type": "application/json",
          },
          body: encodeBody({
            proof: replayProof2,
            notificationsEnabled: true,
            liveActivitiesEnabled: true,
            managedTunnelsEnabled: false,
          }),
        });
        expect(secondUse.status).toBe(400);
        expect(secondUse.body).toMatchObject({ reason: "replayed_nonce" });

        // 5. Refuses to move an active link to a different Ed25519 key.
        const impostor = makeTestHost(host.environmentId);
        const challenge3Res = yield* story.json("/v1/client/environment-link-challenges", {
          method: "POST",
          headers: {
            authorization: `Bearer ${owner.sessionToken}`,
            "content-type": "application/json",
          },
          body: encodeBody({
            notificationsEnabled: true,
            liveActivitiesEnabled: true,
            managedTunnelsEnabled: true,
          }),
        });
        const impostorProof = yield* makeLinkProof({
          host: impostor,
          challenge: (challenge3Res.body as { readonly challenge: string }).challenge,
          nowSeconds,
        });
        const keySwapRes = yield* story.json("/v1/client/environment-links", {
          method: "POST",
          headers: {
            authorization: `Bearer ${owner.sessionToken}`,
            "content-type": "application/json",
          },
          body: encodeBody({
            proof: impostorProof,
            notificationsEnabled: true,
            liveActivitiesEnabled: true,
            managedTunnelsEnabled: true,
          }),
        });
        expect(keySwapRes.status).toBe(400);
        expect(keySwapRes.body).toMatchObject({ reason: "environment_key_mismatch" });

        // 6. Unlink revokes DB link + credential and clears held hook inbox even if Cloudflare teardown fails,
        //    and leaves the coworker's link to the same environment untouched.
        story.cloudflare.onTunnelOp = (op, target) =>
          op === "tunnel.delete"
            ? Effect.fail(
                new ManagedEndpointProvider.ManagedEndpointTunnelClientError({
                  operation: "delete",
                  tunnelId: target ?? "unknown",
                  cause: new Error("cloudflare temporary failure"),
                }),
              )
            : undefined;
        const failedTeardownUnlink = yield* story.json(
          `/v1/client/environment-links/${host.environmentId}`,
          {
            method: "DELETE",
            headers: { authorization: `Bearer ${owner.sessionToken}` },
          },
        );
        expect(failedTeardownUnlink.status).toBe(500);
        expect(story.hookInbox.clearedEndpoints.length).toBe(1);

        // DB link and credential for owner are already revoked; coworker's link remains active.
        const ownerLinks = yield* Effect.promise(() =>
          story.db
            .select()
            .from(relayEnvironmentLinks)
            .where(eq(relayEnvironmentLinks.environmentId, host.environmentId)),
        );
        const ownerRow = ownerLinks.find((row) => row.userId === owner.userId);
        expect(ownerRow?.revokedAt).not.toBeNull();
        const coworkerLinks = yield* Effect.promise(() =>
          story.db
            .select()
            .from(relayEnvironmentLinks)
            .where(eq(relayEnvironmentLinks.environmentId, coworkerHost.environmentId)),
        );
        expect(coworkerLinks[0]?.revokedAt).toBeNull();

        EnvironmentCredentials.__resetCredentialCachesForTest();
        const ownerAuth = yield* story.run(
          Effect.flatMap(EnvironmentCredentials.EnvironmentCredentials, (creds) =>
            creds.authenticate(linked.environmentCredential),
          ),
        );
        expect(Option.isNone(ownerAuth)).toBe(true);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "enforces DPoP token exchange, access-token hash binding, clock windows, and replay protection",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START_TIME);
        const story = yield* make();
        const user = story.clerk.addUser("user_dpop");
        const host = makeTestHost(EnvironmentId.make("env-dpop"));
        yield* story.linkEnvironment(user, host);
        const dpopKey = makeTestDpopKey();

        // Exchange token with an explicit DPoP proof, then replay that exact proof.
        const tokenUrl = `${TEST_RELAY_ISSUER}/v1/client/dpop-token`;
        const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1_000);
        const exchangeProof = dpopKey.signProof({
          method: "POST",
          url: tokenUrl,
          iat: nowSeconds,
          jti: "exchange-jti-1",
        });
        const form = new URLSearchParams({
          grant_type: RelayDpopTokenExchangeGrantType,
          subject_token: user.sessionToken,
          subject_token_type: RelayJwtSubjectTokenType,
          requested_token_type: RelayAccessTokenType,
          resource: TEST_RELAY_ISSUER,
          scope: "environment:connect environment:status",
          client_id: "t3-mobile",
        });
        const exchanged = yield* story.json("/v1/client/dpop-token", {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            dpop: exchangeProof,
          },
          body: form.toString(),
        });
        expect(exchanged.status).toBe(200);
        const { access_token: accessToken } = exchanged.body as { readonly access_token: string };

        const replayedExchange = yield* story.json("/v1/client/dpop-token", {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            dpop: exchangeProof,
          },
          body: form.toString(),
        });
        expect(replayedExchange.status).toBe(401);

        // Missing ath is rejected on a resource request.
        const statusPath = `/v1/environments/${host.environmentId}/status`;
        const statusUrl = `${TEST_RELAY_ISSUER}${statusPath}`;
        const missingAthProof = dpopKey.signProof({
          method: "POST",
          url: statusUrl,
          iat: nowSeconds,
        });
        const missingAth = yield* story.json(statusPath, {
          method: "POST",
          headers: {
            authorization: `DPoP ${accessToken}`,
            dpop: missingAthProof,
          },
        });
        expect(missingAth.status).toBe(401);

        // Stale proof outside the ±300s clock window is rejected.
        const staleProof = dpopKey.signProof({
          method: "POST",
          url: statusUrl,
          iat: nowSeconds - 301,
          accessToken,
        });
        const stale = yield* story.json(statusPath, {
          method: "POST",
          headers: {
            authorization: `DPoP ${accessToken}`,
            dpop: staleProof,
          },
        });
        expect(stale.status).toBe(401);

        // Future-skewed proof (+250s within ±300s tolerance) is accepted once and its replay stays
        // rejected past the original 300s window until the future proof's own window closes.
        const futureProof = dpopKey.signProof({
          method: "POST",
          url: statusUrl,
          iat: nowSeconds + 250,
          jti: "future-jti-1",
          accessToken,
        });
        const firstStatus = yield* story.json(statusPath, {
          method: "POST",
          headers: {
            authorization: `DPoP ${accessToken}`,
            dpop: futureProof,
          },
        });
        expect(firstStatus.status).toBe(200);
        expect(firstStatus.body).toMatchObject({ status: "online" });

        // Advance past the initial window (+310s) but still inside futureProof's window (iat + 300s = +550s).
        yield* TestClock.adjust("310 seconds");
        yield* story.runCron();
        const replayedFuture = yield* story.json(statusPath, {
          method: "POST",
          headers: {
            authorization: `DPoP ${accessToken}`,
            dpop: futureProof,
          },
        });
        expect(replayedFuture.status).toBe(401);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "caches environment credential acceptances for 30s and rejections for minutes, and prunes old revoked credentials",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START_TIME);
        const story = yield* make();
        const user = story.clerk.addUser("user_creds");
        const host = makeTestHost(EnvironmentId.make("env-creds"));
        const linked = yield* story.linkEnvironment(user, host, { managedTunnelsEnabled: false });

        const authenticate = () =>
          story.run(
            Effect.flatMap(EnvironmentCredentials.EnvironmentCredentials, (creds) =>
              creds.authenticate(linked.environmentCredential),
            ),
          );

        // First call populates the 30s positive cache.
        expect(Option.isSome(yield* authenticate())).toBe(true);

        // Revoke directly in DB without calling revokeForUser (simulates another worker isolate revoking it).
        yield* Effect.promise(() =>
          story.db
            .update(relayEnvironmentCredentials)
            .set({ revokedAt: DateTime.formatIso(DateTime.makeUnsafe(START_TIME)) })
            .where(eq(relayEnvironmentCredentials.environmentId, host.environmentId)),
        );
        // Still cached as valid within 30s.
        expect(Option.isSome(yield* authenticate())).toBe(true);

        // After 31s, re-queries DB and caches the rejection for minutes.
        yield* TestClock.adjust("31 seconds");
        expect(Option.isNone(yield* authenticate())).toBe(true);

        // Restore in DB; negative cache still rejects after 5 minutes.
        yield* Effect.promise(() =>
          story.db
            .update(relayEnvironmentCredentials)
            .set({ revokedAt: null })
            .where(eq(relayEnvironmentCredentials.environmentId, host.environmentId)),
        );
        yield* TestClock.adjust("5 minutes");
        expect(Option.isNone(yield* authenticate())).toBe(true);

        // Seed an old (>30d) and a recent (29d) revoked credential, then verify cron pruning.
        const nowMs = yield* Clock.currentTimeMillis;
        const daysAgo = (days: number) =>
          DateTime.formatIso(DateTime.makeUnsafe(nowMs - days * 86_400_000));
        yield* Effect.promise(() =>
          story.db.insert(relayEnvironmentCredentials).values([
            {
              credentialId: "cred-old-revoked",
              environmentId: "env-old",
              environmentPublicKey: host.publicKeyPem,
              credentialHash: "hash-old-revoked",
              revokedAt: daysAgo(31),
              createdAt: daysAgo(90),
              updatedAt: daysAgo(31),
            },
            {
              credentialId: "cred-recent-revoked",
              environmentId: "env-recent",
              environmentPublicKey: host.publicKeyPem,
              credentialHash: "hash-recent-revoked",
              revokedAt: daysAgo(29),
              createdAt: daysAgo(90),
              updatedAt: daysAgo(29),
            },
          ]),
        );

        yield* story.runCron();
        const remaining = yield* Effect.promise(() =>
          story.db.select().from(relayEnvironmentCredentials),
        );
        const ids = remaining.map((row) => row.credentialId);
        expect(ids).not.toContain("cred-old-revoked");
        expect(ids).toContain("cred-recent-revoked");
      }).pipe(Effect.scoped),
  );

  it.effect(
    "drives headless host enrollment end-to-end across approval, key guards, retries, races, caps, and rate limits",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START_TIME);
        const story = yield* make();
        const owner = story.clerk.addUser("user_host_owner", { email: "owner@example.test" });
        const stranger = story.clerk.addUser("user_stranger", { email: "stranger@example.test" });
        const host = makeTestHost(EnvironmentId.make("env-headless-1"));
        const attacker = makeTestHost(host.environmentId);
        const thumbprint = hostKeyThumbprint(host.publicKeyPem)!;
        const attackerThumbprint = hostKeyThumbprint(attacker.publicKeyPem)!;

        // 1. IP rate limit rejects before touching HostRequests and returns Retry-After.
        const seenIpKeys: Array<string> = [];
        story.rateLimits.allowHostRequestCreate = (key) => {
          seenIpKeys.push(key);
          return false;
        };
        const ipLimited = yield* story.json("/v1/host-requests", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "cf-connecting-ip": "203.0.113.10",
          },
          body: encodeBody({ proof: "unverified-proof" }),
        });
        expect(ipLimited.status).toBe(429);
        expect(ipLimited.headers.get("retry-after")).toBe(
          String(HostRequests.HOST_REQUEST_CREATE_RATE_LIMIT.periodSeconds),
        );
        expect(seenIpKeys).toEqual(["203.0.113.10"]);
        story.rateLimits.allowHostRequestCreate = () => true;

        // 2. Create a host request; non-owners cannot list, approve, or reject it.
        const nowSeconds = () =>
          Effect.map(Clock.currentTimeMillis, (ms) => Math.floor(ms / 1_000));
        const createRes = yield* story.json("/v1/host-requests", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: encodeBody({
            proof: yield* makeHostCreateProof({ host, nowSeconds: yield* nowSeconds() }),
          }),
        });
        expect(createRes.status).toBe(200);
        const created = createRes.body as {
          readonly requestId: string;
          readonly status: string;
          readonly challenge: string | null;
        };
        expect(created).toMatchObject({ status: "pending", challenge: null });

        const strangerList = yield* story.json("/v1/client/host-requests", {
          headers: { authorization: `Bearer ${stranger.sessionToken}` },
        });
        expect(strangerList.status).toBe(200);
        expect(strangerList.body).toEqual({ requests: [] });

        const strangerApprove = yield* story.json(
          `/v1/client/host-requests/${created.requestId}/approve`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${stranger.sessionToken}`,
              "content-type": "application/json",
            },
            body: encodeBody({ hostKeyThumbprint: thumbprint }),
          },
        );
        expect(strangerApprove.status).toBe(404);

        const strangerReject = yield* story.json(
          `/v1/client/host-requests/${created.requestId}/reject`,
          {
            method: "POST",
            headers: { authorization: `Bearer ${stranger.sessionToken}` },
          },
        );
        expect(strangerReject.status).toBe(404);

        // 3. Delayed approval at day 6 + key substitution & poll replay guards don't burn approval.
        yield* TestClock.adjust("6 days");
        const ownerList = yield* story.json("/v1/client/host-requests", {
          headers: { authorization: `Bearer ${owner.sessionToken}` },
        });
        expect(ownerList.status).toBe(200);
        expect(ownerList.body).toMatchObject({
          requests: [{ requestId: created.requestId, hostKeyThumbprint: thumbprint }],
        });

        const wrongThumbprint = yield* story.json(
          `/v1/client/host-requests/${created.requestId}/approve`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${owner.sessionToken}`,
              "content-type": "application/json",
            },
            body: encodeBody({ hostKeyThumbprint: attackerThumbprint }),
          },
        );
        expect(wrongThumbprint.status).toBe(400);

        const forgedPoll = yield* story.json(`/v1/host-requests/${created.requestId}/poll`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: encodeBody({
            proof: yield* makeHostActionProof({
              host,
              signer: attacker,
              requestId: created.requestId,
              action: "poll",
              nowSeconds: yield* nowSeconds(),
            }),
          }),
        });
        expect(forgedPoll.status).toBe(400);

        const validPollProof = yield* makeHostActionProof({
          host,
          requestId: created.requestId,
          action: "poll",
          nowSeconds: yield* nowSeconds(),
        });
        expect(
          (yield* story.json(`/v1/host-requests/${created.requestId}/poll`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: encodeBody({ proof: validPollProof }),
          })).status,
        ).toBe(200);
        // Replaying the exact poll proof fails.
        expect(
          (yield* story.json(`/v1/host-requests/${created.requestId}/poll`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: encodeBody({ proof: validPollProof }),
          })).status,
        ).toBe(400);

        const approved = yield* story.json(
          `/v1/client/host-requests/${created.requestId}/approve`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${owner.sessionToken}`,
              "content-type": "application/json",
            },
            body: encodeBody({ hostKeyThumbprint: thumbprint }),
          },
        );
        expect(approved.status).toBe(200);

        // Approval gets its own fresh 7-day lifetime, so polling 2 days later (day 8) still yields a challenge.
        yield* TestClock.adjust("2 days");
        const polled = yield* story.json(`/v1/host-requests/${created.requestId}/poll`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: encodeBody({
            proof: yield* makeHostActionProof({
              host,
              requestId: created.requestId,
              action: "poll",
              nowSeconds: yield* nowSeconds(),
            }),
          }),
        });
        expect(polled.status).toBe(200);
        const challenge = (polled.body as { readonly challenge: string | null }).challenge;
        expect(challenge).not.toBeNull();

        // Key-swapped link and bad challenge are rejected without burning the approval.
        const swappedLink = yield* story.json(`/v1/host-requests/${created.requestId}/link`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: encodeBody({
            proof: yield* makeLinkProof({
              host: attacker,
              challenge: challenge!,
              nowSeconds: yield* nowSeconds(),
            }),
          }),
        });
        expect(swappedLink.status).toBe(400);
        const badChallenge = yield* story.json(`/v1/host-requests/${created.requestId}/link`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: encodeBody({
            proof: yield* makeLinkProof({
              host,
              challenge: "not-a-valid-challenge",
              nowSeconds: yield* nowSeconds(),
            }),
          }),
        });
        expect(badChallenge.status).toBe(400);

        // Real link completes once; polling afterward returns status=linked, challenge=null, and relink returns 409.
        const linkedRes = yield* story.json(`/v1/host-requests/${created.requestId}/link`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: encodeBody({
            proof: yield* makeLinkProof({
              host,
              challenge: challenge!,
              nowSeconds: yield* nowSeconds(),
            }),
          }),
        });
        expect(linkedRes.status).toBe(200);
        expect(linkedRes.body).toMatchObject({ cloudUserId: owner.userId });

        const afterPoll = yield* story.json(`/v1/host-requests/${created.requestId}/poll`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: encodeBody({
            proof: yield* makeHostActionProof({
              host,
              requestId: created.requestId,
              action: "poll",
              nowSeconds: yield* nowSeconds(),
            }),
          }),
        });
        expect(afterPoll.status).toBe(200);
        expect(afterPoll.body).toMatchObject({ status: "linked", challenge: null });

        const relinkRes = yield* story.json(`/v1/host-requests/${created.requestId}/link`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: encodeBody({
            proof: yield* makeLinkProof({
              host,
              challenge: challenge!,
              nowSeconds: yield* nowSeconds(),
            }),
          }),
        });
        expect(relinkRes.status).toBe(409);

        // 4. Failed link after approval spends the approval so a new request is required.
        const failHost = makeTestHost(EnvironmentId.make("env-headless-fail"));
        const failCreated = (yield* story.json("/v1/host-requests", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: encodeBody({
            proof: yield* makeHostCreateProof({ host: failHost, nowSeconds: yield* nowSeconds() }),
          }),
        })).body as { readonly requestId: string };
        yield* story.json(`/v1/client/host-requests/${failCreated.requestId}/approve`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${owner.sessionToken}`,
            "content-type": "application/json",
          },
          body: encodeBody({ hostKeyThumbprint: hostKeyThumbprint(failHost.publicKeyPem)! }),
        });
        const failChallenge = (
          (yield* story.json(`/v1/host-requests/${failCreated.requestId}/poll`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: encodeBody({
              proof: yield* makeHostActionProof({
                host: failHost,
                requestId: failCreated.requestId,
                action: "poll",
                nowSeconds: yield* nowSeconds(),
              }),
            }),
          })).body as { readonly challenge: string }
        ).challenge;
        // Force managed tunnel provisioning to fail on link.
        story.cloudflare.onTunnelOp = (op, target) =>
          op === "tunnel.create"
            ? Effect.fail(
                new ManagedEndpointProvider.ManagedEndpointTunnelClientError({
                  operation: "create",
                  tunnelId: target ?? "new",
                  cause: new Error("cf outage"),
                }),
              )
            : undefined;
        const failedLink = yield* story.json(`/v1/host-requests/${failCreated.requestId}/link`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: encodeBody({
            proof: yield* makeLinkProof({
              host: failHost,
              challenge: failChallenge,
              nowSeconds: yield* nowSeconds(),
            }),
          }),
        });
        expect(failedLink.status).toBe(503);
        story.cloudflare.onTunnelOp = undefined;
        // The approval is spent; retrying returns 409 conflict.
        const retryAfterFail = yield* story.json(
          `/v1/host-requests/${failCreated.requestId}/link`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: encodeBody({
              proof: yield* makeLinkProof({
                host: failHost,
                challenge: failChallenge,
                nowSeconds: yield* nowSeconds(),
              }),
            }),
          },
        );
        expect(retryAfterFail.status).toBe(409);

        // 5. Cancel, concurrent approve race + reject, and expiry are terminal.
        const cancelHost = makeTestHost(EnvironmentId.make("env-cancel"));
        const cancelled = (yield* story.json("/v1/host-requests", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: encodeBody({
            proof: yield* makeHostCreateProof({
              host: cancelHost,
              nowSeconds: yield* nowSeconds(),
            }),
          }),
        })).body as { readonly requestId: string };
        const cancelRes = yield* story.json(`/v1/host-requests/${cancelled.requestId}/cancel`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: encodeBody({
            proof: yield* makeHostActionProof({
              host: cancelHost,
              requestId: cancelled.requestId,
              action: "cancel",
              nowSeconds: yield* nowSeconds(),
            }),
          }),
        });
        expect(cancelRes.body).toMatchObject({ status: "cancelled" });
        const lateApprove = yield* story.json(
          `/v1/client/host-requests/${cancelled.requestId}/approve`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${owner.sessionToken}`,
              "content-type": "application/json",
            },
            body: encodeBody({ hostKeyThumbprint: hostKeyThumbprint(cancelHost.publicKeyPem)! }),
          },
        );
        expect(lateApprove.status).toBe(409);

        const raceHost = makeTestHost(EnvironmentId.make("env-race"));
        const raceReq = (yield* story.json("/v1/host-requests", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: encodeBody({
            proof: yield* makeHostCreateProof({ host: raceHost, nowSeconds: yield* nowSeconds() }),
          }),
        })).body as { readonly requestId: string };
        const raceApprove = () =>
          story.json(`/v1/client/host-requests/${raceReq.requestId}/approve`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${owner.sessionToken}`,
              "content-type": "application/json",
            },
            body: encodeBody({ hostKeyThumbprint: hostKeyThumbprint(raceHost.publicKeyPem)! }),
          });
        const raceResults = yield* Effect.all([raceApprove(), raceApprove()], {
          concurrency: "unbounded",
        });
        expect(raceResults.filter((r) => r.status === 200)).toHaveLength(1);
        expect(raceResults.filter((r) => r.status === 409)).toHaveLength(1);

        yield* story.json(`/v1/client/host-requests/${raceReq.requestId}/reject`, {
          method: "POST",
          headers: { authorization: `Bearer ${owner.sessionToken}` },
        });
        const afterReject = yield* story.json(`/v1/host-requests/${raceReq.requestId}/poll`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: encodeBody({
            proof: yield* makeHostActionProof({
              host: raceHost,
              requestId: raceReq.requestId,
              action: "poll",
              nowSeconds: yield* nowSeconds(),
            }),
          }),
        });
        expect(afterReject.body).toMatchObject({ status: "rejected", challenge: null });

        // 6. Identical retries reuse requestId; changed address replaces & cancels prior; >10 pending caps without cancelling existing.
        const retryHost = makeTestHost(EnvironmentId.make("env-retry"));
        const first = (yield* story.json("/v1/host-requests", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: encodeBody({
            proof: yield* makeHostCreateProof({
              host: retryHost,
              nowSeconds: yield* nowSeconds(),
              address: "cap@example.test",
            }),
          }),
        })).body as { readonly requestId: string };
        const retry = (yield* story.json("/v1/host-requests", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: encodeBody({
            proof: yield* makeHostCreateProof({
              host: retryHost,
              nowSeconds: yield* nowSeconds(),
              address: "cap@example.test",
            }),
          }),
        })).body as { readonly requestId: string };
        expect(retry.requestId).toBe(first.requestId);

        const changed = (yield* story.json("/v1/host-requests", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: encodeBody({
            proof: yield* makeHostCreateProof({
              host: retryHost,
              nowSeconds: yield* nowSeconds(),
              address: "other@example.test",
            }),
          }),
        })).body as { readonly requestId: string };
        expect(changed.requestId).not.toBe(first.requestId);

        for (let idx = 0; idx < 10; idx++) {
          const extraHost = makeTestHost(EnvironmentId.make(`env-cap-${idx}`));
          const res = yield* story.json("/v1/host-requests", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: encodeBody({
              proof: yield* makeHostCreateProof({
                host: extraHost,
                nowSeconds: yield* nowSeconds(),
                address: "cap@example.test",
              }),
            }),
          });
          expect(res.status).toBe(200);
        }
        const capped = yield* story.json("/v1/host-requests", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: encodeBody({
            proof: yield* makeHostCreateProof({
              host: retryHost,
              nowSeconds: yield* nowSeconds(),
              address: "cap@example.test",
            }),
          }),
        });
        expect(capped.status).toBe(429);

        // Refused replacement leaves retryHost's existing request on other@example.test pending.
        const rows = yield* Effect.promise(() =>
          story.db
            .select()
            .from(relayHostRequests)
            .where(eq(relayHostRequests.requestId, changed.requestId)),
        );
        expect(rows[0]?.status).toBe("pending");

        // Expiry after 8 days hides the request and refuses approval.
        yield* TestClock.adjust("8 days");
        const expiredApprove = yield* story.json(
          `/v1/client/host-requests/${changed.requestId}/approve`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${owner.sessionToken}`,
              "content-type": "application/json",
            },
            body: encodeBody({ hostKeyThumbprint: hostKeyThumbprint(retryHost.publicKeyPem)! }),
          },
        );
        expect(expiredApprove.status).toBe(404);
      }).pipe(Effect.scoped),
  );
});
