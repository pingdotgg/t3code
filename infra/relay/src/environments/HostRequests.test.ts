// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's Crypto has no generateKeyPairSync or sign.
import * as NodeCrypto from "node:crypto";
import * as EffectNodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import { hostKeyThumbprint } from "@t3tools/shared/hostRequest";
import { RELAY_HOST_REQUEST_TYP, RELAY_LINK_PROOF_TYP } from "@t3tools/shared/relayJwt";
import * as DateTime from "effect/DateTime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import * as CloudMintSigner from "../auth/CloudMintSigner.ts";
import * as DpopProofs from "../auth/DpopProofs.ts";
import * as RelayTokens from "../auth/RelayTokens.ts";
import * as RelayConfiguration from "../Config.ts";
import * as EnvironmentLinker from "./EnvironmentLinker.ts";
import * as HostRequests from "./HostRequests.ts";

const keyPair = () =>
  NodeCrypto.generateKeyPairSync("ed25519", {
    privateKeyEncoding: { format: "pem", type: "pkcs8" },
    publicKeyEncoding: { format: "pem", type: "spki" },
  });
type Keys = ReturnType<typeof keyPair>;
const relayKeys = keyPair();
const hostKeys = keyPair();
const attackerKeys = keyPair();
const RELAY = "https://relay.example.test";
const ENV = "env-host-1";
const OWNER = "user_owner";
const STRANGER = "user_stranger";
const START = Date.parse("2026-12-01T12:00:00.000Z");
const THUMBPRINT = hostKeyThumbprint(hostKeys.publicKey)!;

const config = RelayConfiguration.RelayConfiguration.of({
  relayIssuer: RELAY,
  apns: {
    environment: "sandbox",
    teamId: "team-id",
    keyId: "key-id",
    privateKey: Redacted.make("private-key"),
    bundleId: "com.t3tools.t3code.dev",
  },
  apnsDeliveryJobSigningSecret: Redacted.make("job-secret"),
  clerkSecretKey: Redacted.make("clerk-secret"),
  clerkPublishableKey: "pk_test_test",
  clerkJwtAudience: "t3-code-relay",
  cloudMintPrivateKey: Redacted.make(relayKeys.privateKey),
  cloudMintPublicKey: relayKeys.publicKey,
  managedEndpointBaseDomain: undefined,
  managedEndpointNamespace: undefined,
});

function sign(payload: object, typ: string, privateKey: string): string {
  const header = Buffer.from(JSON.stringify({ alg: "EdDSA", typ })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const input = `${header}.${body}`;
  return `${input}.${NodeCrypto.sign(null, Buffer.from(input), privateKey).toString("base64url")}`;
}

const signed = (keys: Keys, typ: string, extra: object) =>
  Effect.map(DateTime.now, (now) => {
    const iat = Math.floor(now.epochMilliseconds / 1_000);
    const base = {
      iss: `t3-env:${ENV}`,
      aud: RELAY,
      sub: ENV,
      jti: NodeCrypto.randomUUID(),
      iat,
      exp: iat + 300,
      environmentId: ENV,
      environmentPublicKey: keys.publicKey,
    };
    return sign({ ...base, ...extra }, typ, keys.privateKey);
  });

const createProof = (options: { readonly keys?: Keys; readonly address?: string } = {}) =>
  signed(options.keys ?? hostKeys, RELAY_HOST_REQUEST_TYP, {
    action: "create",
    address: options.address ?? "Theo@Example.com",
    managedTunnelsEnabled: true,
    reported: { hostName: "build-box", platform: "linux", arch: "x64", version: "1.0.0" },
  });

const actionProof = (requestId: string, action: "poll" | "cancel", keys = hostKeys) =>
  signed(keys, RELAY_HOST_REQUEST_TYP, { action, requestId });

const linkProof = (challenge: string, keys = hostKeys) =>
  signed(keys, RELAY_LINK_PROOF_TYP, {
    challenge,
    descriptor: {
      environmentId: ENV,
      label: "build-box",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "1.0.0",
      capabilities: { repositoryIdentity: true },
    },
    endpoint: {
      httpBaseUrl: "http://127.0.0.1:3773",
      wsBaseUrl: "ws://127.0.0.1:3773",
      providerKind: "cloudflare_tunnel",
    },
    origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
    scopes: ["agent_activity_notifications", "managed_tunnels"],
  });

const isActive = (row: HostRequests.HostRequestRow) =>
  row.status === "pending" || row.status === "approved";

/** In-memory store with the same conditional-update semantics as the SQL one. */
function makeHarness() {
  const rows = new Map<string, HostRequests.HostRequestRow>();
  const spentJtis = new Set<string>();
  const linkCalls: Array<string> = [];
  let failLink = false;

  const store = HostRequests.HostRequestStore.of({
    create: ({ row, now, maxPendingPerAddress }) =>
      Effect.sync(() => {
        const sameKey = (r: HostRequests.HostRequestRow) =>
          r.environmentId === row.environmentId && r.hostKeyThumbprint === row.hostKeyThumbprint;
        for (const r of rows.values()) {
          if (sameKey(r) && isActive(r) && r.expiresAt <= now) {
            rows.set(r.requestId, { ...r, status: "expired" });
          }
        }
        const current = [...rows.values()].find((r) => sameKey(r) && isActive(r));
        if (
          current?.addressDigest === row.addressDigest &&
          current.managedTunnelsEnabled === row.managedTunnelsEnabled
        ) {
          const reused = { ...current, lastSeenAt: now };
          rows.set(reused.requestId, reused);
          return { _tag: "reused" as const, row: reused };
        }
        const pending = [...rows.values()].filter(
          (r) =>
            r.addressDigest === row.addressDigest &&
            r.status === "pending" &&
            r.expiresAt > now &&
            !sameKey(r),
        ).length;
        if (pending >= maxPendingPerAddress) return { _tag: "rate_limited" as const };
        if (current) rows.set(current.requestId, { ...current, status: "cancelled" });
        rows.set(row.requestId, row);
        return { _tag: "created" as const, row };
      }),
    get: (id) => Effect.sync(() => rows.get(id) ?? null),
    listActive: (digests, now) =>
      Effect.sync(() =>
        [...rows.values()].filter(
          (r) => digests.includes(r.addressDigest) && isActive(r) && r.expiresAt > now,
        ),
      ),
    transition: (input) =>
      Effect.sync(() => {
        const row = rows.get(input.requestId);
        const match = input.match ?? {};
        if (
          !row ||
          !input.from.includes(row.status) ||
          row.expiresAt <= input.now ||
          Object.entries(match).some(([key, value]) => row[key as keyof typeof match] !== value)
        ) {
          return null;
        }
        const next = { ...row, ...input.set, status: input.to };
        rows.set(row.requestId, next);
        return next;
      }),
    touch: () => Effect.void,
    deleteExpiredBefore: () => Effect.succeed(0),
  });

  const tokensLayer = RelayTokens.layer.pipe(Layer.provide(CloudMintSigner.layer));

  // The real linker checks the challenge against the user it links for. This fake does the same.
  const linkerLayer = Layer.effect(
    EnvironmentLinker.EnvironmentLinker,
    Effect.gen(function* () {
      const tokens = yield* RelayTokens.RelayTokens;
      return EnvironmentLinker.EnvironmentLinker.of({
        link: (input) =>
          Effect.gen(function* () {
            const payload = JSON.parse(
              Buffer.from(input.request.proof.split(".")[1]!, "base64url").toString(),
            ) as { challenge: string };
            const challenge = yield* tokens.verifyLinkChallenge({
              token: payload.challenge,
              userId: input.userId,
              request: input.request,
            });
            expect(challenge).not.toBeNull();
            linkCalls.push(input.userId);
            if (failLink) {
              return yield* new EnvironmentLinker.EnvironmentLinkProofInvalid({
                userId: input.userId,
                environmentId: ENV,
                reason: "replayed_nonce",
                stage: "consume_proof_nonce",
              });
            }
            return {
              environmentId: ENV as never,
              endpoint: {
                httpBaseUrl: "https://managed.example.test/",
                wsBaseUrl: "wss://managed.example.test/",
                providerKind: "cloudflare_tunnel" as const,
              },
              endpointRuntime: null,
              environmentCredential: "t3env_secret",
            };
          }),
      });
    }),
  );

  const layer = HostRequests.layer.pipe(
    Layer.provide(linkerLayer),
    Layer.provideMerge(tokensLayer),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(HostRequests.HostRequestStore, store),
        Layer.succeed(HostRequests.AccountAddresses, {
          verifiedDigests: (userId) =>
            Effect.succeed(
              userId === OWNER ? [HostRequests.hostRequestAddressDigest("theo@example.com")] : [],
            ),
          verifiedAddress: () => Effect.die("unused"),
        }),
        Layer.succeed(DpopProofs.DpopProofReplay, {
          verifyAndConsume: () => Effect.die("unused"),
          consume: (input) =>
            Effect.sync(() => {
              const key = `${input.thumbprint}:${input.jti}`;
              if (spentJtis.has(key)) return false;
              spentJtis.add(key);
              return true;
            }),
          pruneExpired: Effect.void,
        }),
      ),
    ),
    Layer.provideMerge(RelayConfiguration.layer(config)),
    Layer.provideMerge(EffectNodeCrypto.layerSignature),
    Layer.provideMerge(SecureRandom.layerWebCrypto),
  );

  return {
    rows,
    linkCalls,
    setFailLink: (value: boolean) => {
      failLink = value;
    },
    layer,
  };
}

const service = HostRequests.HostRequests;

const approveAndPoll = (requestId: string) =>
  Effect.gen(function* () {
    const requests = yield* service;
    yield* requests.approve({ userId: OWNER, requestId, hostKeyThumbprint: THUMBPRINT });
    return yield* requests.poll({
      requestId,
      proof: yield* actionProof(requestId, "poll"),
      observed: null,
    });
  });

describe("HostRequests", () => {
  it.effect("links once after a delayed approval, then never hands out another challenge", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      yield* TestClock.setTime(START);
      const requests = yield* service;
      const created = yield* requests.create({ proof: yield* createProof(), observed: null });
      expect(created).toMatchObject({ status: "pending", challenge: null });

      yield* TestClock.adjust("6 days");
      const listed = yield* requests.list(OWNER);
      expect(listed.map((r) => r.requestId)).toEqual([created.requestId]);
      expect(listed[0]!.hostKeyThumbprint).toBe(THUMBPRINT);

      const polled = yield* approveAndPoll(created.requestId);
      // The approval gets its own lifetime, so it outlives the original deadline.
      yield* TestClock.adjust("2 days");
      const fresh = yield* requests.poll({
        requestId: created.requestId,
        proof: yield* actionProof(created.requestId, "poll"),
        observed: null,
      });
      expect(polled.challenge).not.toBeNull();
      const linked = yield* requests.link({
        requestId: created.requestId,
        proof: yield* linkProof(fresh.challenge!),
      });
      expect(linked.cloudUserId).toBe(OWNER);
      expect(harness.linkCalls).toEqual([OWNER]);

      const after = yield* requests.poll({
        requestId: created.requestId,
        proof: yield* actionProof(created.requestId, "poll"),
        observed: null,
      });
      expect(after).toMatchObject({ status: "linked", challenge: null });
      const relink = yield* Effect.flip(
        requests.link({ requestId: created.requestId, proof: yield* linkProof(fresh.challenge!) }),
      );
      expect(relink).toMatchObject({ _tag: "HostRequestConflict", status: "linked" });
      expect(harness.linkCalls).toEqual([OWNER]);
      expect(yield* requests.list(OWNER)).toEqual([]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("spends the approval even when the link fails, so a new request is needed", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      yield* TestClock.setTime(START);
      const requests = yield* service;
      const created = yield* requests.create({ proof: yield* createProof(), observed: null });
      const polled = yield* approveAndPoll(created.requestId);
      harness.setFailLink(true);
      const failed = yield* Effect.flip(
        requests.link({ requestId: created.requestId, proof: yield* linkProof(polled.challenge!) }),
      );
      expect(failed._tag).toBe("EnvironmentLinkProofInvalid");
      expect(harness.rows.get(created.requestId)!.status).toBe("linked");

      harness.setFailLink(false);
      const retry = yield* Effect.flip(
        requests.link({ requestId: created.requestId, proof: yield* linkProof(polled.challenge!) }),
      );
      expect(retry).toMatchObject({ _tag: "HostRequestConflict", status: "linked" });

      const again = yield* requests.create({ proof: yield* createProof(), observed: null });
      expect(again).toMatchObject({ status: "pending" });
      expect(again.requestId).not.toBe(created.requestId);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("hides requests from accounts that do not own the address", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      yield* TestClock.setTime(START);
      const requests = yield* service;
      const created = yield* requests.create({ proof: yield* createProof(), observed: null });
      expect(yield* requests.list(STRANGER)).toEqual([]);
      for (const attempt of [
        requests.approve({
          userId: STRANGER,
          requestId: created.requestId,
          hostKeyThumbprint: THUMBPRINT,
        }),
        requests.reject({ userId: STRANGER, requestId: created.requestId }),
      ]) {
        expect((yield* Effect.flip(attempt))._tag).toBe("HostRequestNotFound");
      }
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("refuses key substitution and replay without burning the approval", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      yield* TestClock.setTime(START);
      const requests = yield* service;
      const created = yield* requests.create({ proof: yield* createProof(), observed: null });

      const wrongKey = yield* Effect.flip(
        requests.approve({
          userId: OWNER,
          requestId: created.requestId,
          hostKeyThumbprint: hostKeyThumbprint(attackerKeys.publicKey)!,
        }),
      );
      expect(wrongKey).toMatchObject({ _tag: "HostRequestInvalid", reason: "key_mismatch" });

      const forged = yield* Effect.flip(
        requests.poll({
          requestId: created.requestId,
          proof: yield* actionProof(created.requestId, "poll", attackerKeys),
          observed: null,
        }),
      );
      expect(forged).toMatchObject({ _tag: "HostRequestInvalid", reason: "invalid_proof" });
      const proof = yield* actionProof(created.requestId, "poll");
      yield* requests.poll({ requestId: created.requestId, proof, observed: null });
      const replayed = yield* Effect.flip(
        requests.poll({ requestId: created.requestId, proof, observed: null }),
      );
      expect(replayed).toMatchObject({ _tag: "HostRequestInvalid", reason: "invalid_proof" });

      const polled = yield* approveAndPoll(created.requestId);
      const swapped = yield* Effect.flip(
        requests.link({
          requestId: created.requestId,
          proof: yield* linkProof(polled.challenge!, attackerKeys),
        }),
      );
      expect(swapped).toMatchObject({ _tag: "HostRequestInvalid", reason: "key_mismatch" });
      const badChallenge = yield* Effect.flip(
        requests.link({ requestId: created.requestId, proof: yield* linkProof("not-a-challenge") }),
      );
      expect(badChallenge).toMatchObject({ _tag: "HostRequestInvalid", reason: "invalid_proof" });
      expect(harness.rows.get(created.requestId)!.status).toBe("approved");
      expect(harness.linkCalls).toEqual([]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("ends with cancel, reject or expiry, and none can be revived", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      yield* TestClock.setTime(START);
      const requests = yield* service;
      const cancelled = yield* requests.create({ proof: yield* createProof(), observed: null });
      const view = yield* requests.cancel({
        requestId: cancelled.requestId,
        proof: yield* actionProof(cancelled.requestId, "cancel"),
      });
      expect(view.status).toBe("cancelled");
      const late = yield* Effect.flip(
        requests.approve({
          userId: OWNER,
          requestId: cancelled.requestId,
          hostKeyThumbprint: THUMBPRINT,
        }),
      );
      expect(late).toMatchObject({ _tag: "HostRequestConflict", status: "cancelled" });

      // Two approvals race; one wins. A reject then takes the unclaimed approval back.
      const rejected = yield* requests.create({ proof: yield* createProof(), observed: null });
      const approve = Effect.result(
        requests.approve({
          userId: OWNER,
          requestId: rejected.requestId,
          hostKeyThumbprint: THUMBPRINT,
        }),
      );
      const results = yield* Effect.all([approve, approve], { concurrency: "unbounded" });
      expect(results.filter((result) => result._tag === "Success")).toHaveLength(1);
      yield* requests.reject({ userId: OWNER, requestId: rejected.requestId });
      const polled = yield* requests.poll({
        requestId: rejected.requestId,
        proof: yield* actionProof(rejected.requestId, "poll"),
        observed: null,
      });
      expect(polled).toMatchObject({ status: "rejected", challenge: null });

      const expiring = yield* requests.create({ proof: yield* createProof(), observed: null });
      yield* TestClock.adjust("8 days");
      expect(yield* requests.list(OWNER)).toEqual([]);
      const tooLate = yield* Effect.flip(
        requests.approve({
          userId: OWNER,
          requestId: expiring.requestId,
          hostKeyThumbprint: THUMBPRINT,
        }),
      );
      expect(tooLate).toMatchObject({ _tag: "HostRequestConflict", status: "expired" });
      expect(harness.linkCalls).toEqual([]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect(
    "reuses identical retries, replaces a changed request, and caps pending per address",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        yield* TestClock.setTime(START);
        const requests = yield* service;
        const first = yield* requests.create({ proof: yield* createProof(), observed: null });
        const retry = yield* requests.create({ proof: yield* createProof(), observed: null });
        expect(retry.requestId).toBe(first.requestId);

        const changed = yield* requests.create({
          proof: yield* createProof({ address: "other@example.com" }),
          observed: null,
        });
        expect(changed.requestId).not.toBe(first.requestId);
        expect(harness.rows.get(first.requestId)!.status).toBe("cancelled");

        for (let index = 0; index < 10; index += 1) {
          yield* requests.create({
            proof: yield* createProof({ keys: keyPair() }),
            observed: null,
          });
        }
        const limited = yield* Effect.flip(
          requests.create({ proof: yield* createProof(), observed: null }),
        );
        expect(limited._tag).toBe("HostRequestRateLimited");
        // A refused replacement leaves the host's existing request alone.
        expect(harness.rows.get(changed.requestId)!.status).toBe("pending");
      }).pipe(Effect.provide(harness.layer));
    },
  );
});
