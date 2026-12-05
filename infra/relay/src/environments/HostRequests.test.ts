// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's Crypto has no generateKeyPairSync or sign.
import * as NodeCrypto from "node:crypto";
import * as EffectNodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import { hostInviteDigest, hostKeyThumbprint } from "@t3tools/shared/hostRequest";
import { decodeRelayJwt, RELAY_HOST_REQUEST_TYP } from "@t3tools/shared/relayJwt";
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
import * as EnvironmentLinks from "./EnvironmentLinks.ts";
import * as HostRequests from "./HostRequests.ts";

const keyPair = () =>
  NodeCrypto.generateKeyPairSync("ed25519", {
    privateKeyEncoding: { format: "pem", type: "pkcs8" },
    publicKeyEncoding: { format: "pem", type: "spki" },
  });
const relayKeys = keyPair();
const hostKeys = keyPair();
const attackerKeys = keyPair();
const RELAY = "https://relay.example.test";
const ENV = "env-host-1";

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

const claims = (keys: { publicKey: string }, environmentId = ENV) =>
  Effect.map(DateTime.now, (now) => {
    const iat = Math.floor(now.epochMilliseconds / 1_000);
    return {
      iss: `t3-env:${environmentId}`,
      aud: RELAY,
      sub: environmentId,
      jti: NodeCrypto.randomUUID(),
      iat,
      exp: iat + 300,
      environmentId,
      environmentPublicKey: keys.publicKey,
    };
  });

const createProof = (
  options: {
    readonly keys?: { publicKey: string; privateKey: string };
    readonly address?: string;
    readonly invite?: string | null;
  } = {},
) =>
  Effect.gen(function* () {
    const keys = options.keys ?? hostKeys;
    return sign(
      {
        ...(yield* claims(keys)),
        action: "create",
        address: options.address ?? "Theo@Example.com",
        inviteDigest: options.invite ? hostInviteDigest(options.invite) : null,
        managedTunnelsEnabled: true,
        reported: { hostName: "build-box", platform: "linux", arch: "x64", version: "1.0.0" },
      },
      RELAY_HOST_REQUEST_TYP,
      keys.privateKey,
    );
  });

const actionProof = (
  requestId: string,
  action: "poll" | "cancel",
  keys: { publicKey: string; privateKey: string } = hostKeys,
) =>
  Effect.map(claims(keys), (base) =>
    sign({ ...base, action, requestId }, RELAY_HOST_REQUEST_TYP, keys.privateKey),
  );

const linkProof = (challenge: string, keys = hostKeys) =>
  Effect.map(claims(keys), (base) =>
    sign(
      {
        ...base,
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
      },
      "t3-env-link+jwt",
      keys.privateKey,
    ),
  );

const OWNER = "user_owner";
const STRANGER = "user_stranger";

/** In-memory store with the same conditional-transition semantics as the SQL one. */
function makeHarness() {
  const rows = new Map<string, HostRequests.HostRequestRow>();
  const spent = new Set<string>();
  const activeLinks = new Map<string, string>();
  const linkCalls: Array<{ userId: string; challengeUserId: string | null }> = [];
  let onLink: (() => void) | undefined;
  let onTouch: (() => void) | undefined;
  let failActiveLinkLookup = false;

  const store = HostRequests.HostRequestStore.of({
    createOrReplace: ({ row, now, maxPendingPerAddress }) =>
      Effect.sync(() => {
        if (row.inviteDigest !== null) {
          const existingInvite = [...rows.values()].find(
            (r) => r.inviteDigest === row.inviteDigest,
          );
          if (existingInvite !== undefined) {
            return { _tag: "invite_conflict" as const, row: existingInvite };
          }
        }
        const activeForKey = [...rows.values()].filter(
          (r) =>
            r.environmentId === row.environmentId &&
            r.hostKeyThumbprint === row.hostKeyThumbprint &&
            (r.status === "pending" || r.status === "approved"),
        );
        const stillActive: Array<HostRequests.HostRequestRow> = [];
        for (const current of activeForKey) {
          if (current.expiresAt <= now) {
            rows.set(current.requestId, { ...current, status: "expired" });
          } else {
            stillActive.push(current);
          }
        }
        const matched = stillActive.find(
          (current) =>
            current.addressDigest === row.addressDigest &&
            current.inviteDigest === row.inviteDigest &&
            current.managedTunnelsEnabled === row.managedTunnelsEnabled,
        );
        if (matched !== undefined) {
          const updated = { ...matched, lastSeenAt: now };
          rows.set(matched.requestId, updated);
          return { _tag: "reused" as const, row: updated };
        }
        const stillActiveIds = new Set(stillActive.map((current) => current.requestId));
        const pendingCount = [...rows.values()].filter(
          (r) =>
            r.addressDigest === row.addressDigest &&
            r.status === "pending" &&
            r.expiresAt > now &&
            !stillActiveIds.has(r.requestId),
        ).length;
        if (pendingCount >= maxPendingPerAddress) {
          return { _tag: "rate_limited" as const };
        }
        for (const current of stillActive) {
          rows.set(current.requestId, { ...current, status: "superseded" });
        }
        rows.set(row.requestId, { ...row });
        return { _tag: "created" as const, row: { ...row } };
      }),
    get: (id) => Effect.sync(() => rows.get(id) ?? null),
    listForAddresses: (digests, _now) =>
      Effect.sync(() => [...rows.values()].filter((r) => digests.includes(r.addressDigest))),
    transition: (input) =>
      Effect.sync(() => {
        const row = rows.get(input.requestId);
        if (!row || !input.from.includes(row.status)) return null;
        if (input.expiresAtLte !== undefined && row.expiresAt > input.expiresAtLte) return null;
        const next = { ...row, ...input.set, status: input.to };
        rows.set(row.requestId, next);
        return next;
      }),
    touch: (input) =>
      Effect.sync(() => {
        const row = rows.get(input.requestId);
        if (row) rows.set(row.requestId, { ...row, lastSeenAt: input.lastSeenAt });
        onTouch?.();
      }),
    deleteExpiredBefore: () => Effect.succeed(0),
  });

  const layer = HostRequests.layer.pipe(
    Layer.provideMerge(RelayTokens.layer.pipe(Layer.provide(CloudMintSigner.layer))),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(HostRequests.HostRequestStore, store),
        Layer.succeed(HostRequests.AccountAddresses, {
          verifiedDigests: (userId) =>
            Effect.succeed(
              userId === OWNER ? [HostRequests.hostRequestAddressDigest("theo@example.com")] : [],
            ),
        }),
        RelayConfiguration.layer(config),
        Layer.succeed(DpopProofs.DpopProofReplay, {
          verifyAndConsume: () => Effect.die("unused"),
          consume: (input) =>
            Effect.sync(() => {
              // Matches relay_dpop_proofs.thumbprint varchar(128).
              expect(input.thumbprint.length).toBeLessThanOrEqual(128);
              const key = `${input.thumbprint}:${input.jti}`;
              if (spent.has(key)) return false;
              spent.add(key);
              return true;
            }),
          pruneExpired: Effect.void,
        }),
        Layer.mock(EnvironmentLinks.EnvironmentLinks, {
          getForUser: (input) =>
            failActiveLinkLookup
              ? Effect.fail(
                  new EnvironmentLinks.EnvironmentLinkLookupPersistenceError({
                    userId: input.userId,
                    environmentId: input.environmentId,
                    cause: new Error("db timeout"),
                  }),
                )
              : Effect.succeed(
                  activeLinks.get(`${input.userId}:${input.environmentId}`) === undefined
                    ? null
                    : ({
                        environmentPublicKey: activeLinks.get(
                          `${input.userId}:${input.environmentId}`,
                        )!,
                      } as EnvironmentLinks.RelayLinkedEnvironmentRecord),
                ),
          revokeForUser: (input) =>
            Effect.sync(() => activeLinks.delete(`${input.userId}:${input.environmentId}`)),
        }),
      ),
    ),
    Layer.provideMerge(EffectNodeCrypto.layerSignature),
    Layer.provideMerge(SecureRandom.layerWebCrypto),
  );

  // The real linker checks the challenge against the user it links for. This fake does the same.
  const linkerLayer = Layer.effect(
    EnvironmentLinker.EnvironmentLinker,
    Effect.gen(function* () {
      const tokens = yield* RelayTokens.RelayTokens;
      return EnvironmentLinker.EnvironmentLinker.of({
        link: (input) =>
          Effect.gen(function* () {
            const payload = (yield* decodeRelayJwt(input.request.proof).pipe(Effect.orDie)) as {
              challenge: string;
              environmentPublicKey: string;
            };
            const verified = yield* tokens.verifyLinkChallenge({
              token: payload.challenge,
              userId: input.userId,
              request: input.request,
            });
            onLink?.();
            if (input.beforeCommit !== undefined) {
              const allowed = yield* input.beforeCommit;
              if (!allowed) {
                return yield* new EnvironmentLinker.EnvironmentLinkCommitAborted({
                  userId: input.userId,
                  environmentId: ENV,
                });
              }
            }
            if (
              input.requireActiveKey === true &&
              activeLinks.get(`${input.userId}:${ENV}`) !== payload.environmentPublicKey
            ) {
              return yield* new EnvironmentLinker.EnvironmentLinkCommitAborted({
                userId: input.userId,
                environmentId: ENV,
              });
            }
            linkCalls.push({
              userId: input.userId,
              challengeUserId: verified ? input.userId : null,
            });
            activeLinks.set(`${input.userId}:${ENV}`, payload.environmentPublicKey);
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

  return {
    rows,
    activeLinks,
    linkCalls,
    setOnLink: (fn: (() => void) | undefined) => {
      onLink = fn;
    },
    setOnTouch: (fn: (() => void) | undefined) => {
      onTouch = fn;
    },
    setFailActiveLinkLookup: (value: boolean) => {
      failActiveLinkLookup = value;
    },
    layer: layer.pipe(
      Layer.provide(
        linkerLayer.pipe(
          Layer.provide(RelayTokens.layer.pipe(Layer.provide(CloudMintSigner.layer))),
          Layer.provide(RelayConfiguration.layer(config)),
          Layer.provide(EffectNodeCrypto.layerSignature),
        ),
      ),
    ),
  };
}

const START = Date.parse("2026-12-01T12:00:00.000Z");
const THUMBPRINT = hostKeyThumbprint(hostKeys.publicKey)!;

const service = HostRequests.HostRequests;

describe("HostRequests", () => {
  it.effect("links after a delayed approval, as the approving account only", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      yield* TestClock.setTime(START);
      const requests = yield* service;
      const created = yield* requests.create({ proof: yield* createProof(), observed: null });
      expect(created.status).toBe("pending");
      expect(created.challenge).toBeNull();

      // The host goes away for hours. Nothing about the request needs it.
      yield* TestClock.adjust("6 hours");
      const listed = yield* requests.list(OWNER);
      expect(listed.map((r) => r.requestId)).toEqual([created.requestId]);
      expect(listed[0]!.hostKeyThumbprint).toBe(THUMBPRINT);
      expect(hostKeyThumbprint(listed[0]!.environmentPublicKey)).toBe(THUMBPRINT);

      const approved = yield* requests.approve({
        userId: OWNER,
        requestId: created.requestId,
        hostKeyThumbprint: THUMBPRINT,
      });
      expect(approved.status).toBe("approved");

      const polled = yield* requests.poll({
        requestId: created.requestId,
        proof: yield* actionProof(created.requestId, "poll"),
        observed: null,
      });
      expect(polled.status).toBe("approved");
      const linked = yield* requests.link({
        requestId: created.requestId,
        proof: yield* linkProof(polled.challenge!),
      });
      expect(linked.cloudUserId).toBe(OWNER);
      expect(harness.linkCalls).toEqual([{ userId: OWNER, challengeUserId: OWNER }]);
      expect(harness.rows.get(created.requestId)!.status).toBe("linked");

      // A host that crashed before saving its credential can link again while the link is active.
      const again = yield* requests.poll({
        requestId: created.requestId,
        proof: yield* actionProof(created.requestId, "poll"),
        observed: null,
      });
      expect(again.status).toBe("linked");
      expect(again.challenge).not.toBeNull();

      // A transient active-link lookup error during recovery poll fails retryably instead of
      // claiming linked with no challenge.
      harness.setFailActiveLinkLookup(true);
      const transientPoll = yield* Effect.flip(
        requests.poll({
          requestId: created.requestId,
          proof: yield* actionProof(created.requestId, "poll"),
          observed: null,
        }),
      );
      harness.setFailActiveLinkLookup(false);
      expect(transientPoll._tag).toBe("HostRequestPersistenceError");

      // A recovery relink that races with Deregister aborts instead of resurrecting the link.
      harness.setOnLink(() => {
        harness.activeLinks.clear();
      });
      const racedRelink = yield* Effect.flip(
        requests.link({ requestId: created.requestId, proof: yield* linkProof(again.challenge!) }),
      );
      harness.setOnLink(undefined);
      expect(racedRelink).toMatchObject({ _tag: "HostRequestConflict", status: "linked" });
      expect(harness.activeLinks.size).toBe(0);

      // After an unlink, the consumed request cannot be revived.
      const revoked = yield* requests.poll({
        requestId: created.requestId,
        proof: yield* actionProof(created.requestId, "poll"),
        observed: null,
      });
      expect(revoked.challenge).toBeNull();
      const relink = yield* Effect.flip(
        requests.link({ requestId: created.requestId, proof: yield* linkProof(again.challenge!) }),
      );
      expect(relink._tag).toBe("HostRequestConflict");
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("hides requests from accounts that do not own the address", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      yield* TestClock.setTime(START);
      const requests = yield* service;
      const created = yield* requests.create({ proof: yield* createProof(), observed: null });
      expect(yield* requests.list(STRANGER)).toEqual([]);
      const get = yield* Effect.flip(
        requests.get({ userId: STRANGER, requestId: created.requestId }),
      );
      expect(get._tag).toBe("HostRequestNotFound");
      const approve = yield* Effect.flip(
        requests.approve({
          userId: STRANGER,
          requestId: created.requestId,
          hostKeyThumbprint: THUMBPRINT,
        }),
      );
      expect(approve._tag).toBe("HostRequestNotFound");
      const missing = yield* Effect.flip(
        requests.get({ userId: OWNER, requestId: "hr_doesnotexist0000" }),
      );
      expect(missing._tag).toBe("HostRequestNotFound");
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("refuses key substitution and proof replay", () => {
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

      const forgedPoll = yield* Effect.flip(
        requests.poll({
          requestId: created.requestId,
          proof: yield* actionProof(created.requestId, "poll", attackerKeys),
          observed: null,
        }),
      );
      expect(forgedPoll).toMatchObject({ _tag: "HostRequestInvalid", reason: "invalid_proof" });

      const proof = yield* actionProof(created.requestId, "poll");
      yield* requests.poll({ requestId: created.requestId, proof, observed: null });
      const replayed = yield* Effect.flip(
        requests.poll({ requestId: created.requestId, proof, observed: null }),
      );
      expect(replayed).toMatchObject({ _tag: "HostRequestInvalid", reason: "invalid_proof" });

      yield* requests.approve({
        userId: OWNER,
        requestId: created.requestId,
        hostKeyThumbprint: THUMBPRINT,
      });
      const polled = yield* requests.poll({
        requestId: created.requestId,
        proof: yield* actionProof(created.requestId, "poll"),
        observed: null,
      });
      const swapped = yield* Effect.flip(
        requests.link({
          requestId: created.requestId,
          proof: yield* linkProof(polled.challenge!, attackerKeys),
        }),
      );
      expect(swapped).toMatchObject({ _tag: "HostRequestInvalid", reason: "key_mismatch" });
      expect(harness.linkCalls).toEqual([]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("keeps retries idempotent and binds an invite to the first key", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      yield* TestClock.setTime(START);
      const requests = yield* service;
      const invite = "t3inv_" + "a".repeat(43);
      const first = yield* requests.create({
        proof: yield* createProof({ invite }),
        observed: null,
      });
      const retry = yield* requests.create({
        proof: yield* createProof({ invite }),
        observed: null,
      });
      expect(retry.requestId).toBe(first.requestId);
      const stolen = yield* Effect.flip(
        requests.create({
          proof: yield* createProof({ invite, keys: attackerKeys }),
          observed: null,
        }),
      );
      expect(stolen).toMatchObject({ _tag: "HostRequestInvalid", reason: "invite_used" });

      // A changed address replaces the old request rather than leaving two.
      const changed = yield* requests.create({
        proof: yield* createProof({ address: "other@example.com" }),
        observed: null,
      });
      expect(changed.requestId).not.toBe(first.requestId);
      expect(harness.rows.get(first.requestId)!.status).toBe("superseded");

      // Concurrent retries without an invite still reuse one active request.
      const [firstRetry, secondRetry] = yield* Effect.all(
        [
          requests.create({
            proof: yield* createProof({ address: "other@example.com" }),
            observed: null,
          }),
          requests.create({
            proof: yield* createProof({ address: "other@example.com" }),
            observed: null,
          }),
        ],
        { concurrency: "unbounded" },
      );
      expect(firstRetry.requestId).toBe(changed.requestId);
      expect(secondRetry.requestId).toBe(changed.requestId);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("ends with cancel and expiry, and neither can be revived", () => {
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

      const expiring = yield* requests.create({ proof: yield* createProof(), observed: null });
      expect(expiring.requestId).not.toBe(cancelled.requestId);
      yield* TestClock.adjust("8 days");
      const listed = yield* requests.list(OWNER);
      expect(listed.find((r) => r.requestId === expiring.requestId)!.status).toBe("expired");
      const tooLate = yield* Effect.flip(
        requests.approve({
          userId: OWNER,
          requestId: expiring.requestId,
          hostKeyThumbprint: THUMBPRINT,
        }),
      );
      expect(tooLate).toMatchObject({ _tag: "HostRequestConflict", status: "expired" });
      expect(harness.rows.get(expiring.requestId)!.status).toBe("expired");
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("lets exactly one of two concurrent approvals win, and a reject takes it back", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      yield* TestClock.setTime(START);
      const requests = yield* service;
      const created = yield* requests.create({ proof: yield* createProof(), observed: null });
      const approve = Effect.result(
        requests.approve({
          userId: OWNER,
          requestId: created.requestId,
          hostKeyThumbprint: THUMBPRINT,
        }),
      );
      const results = yield* Effect.all([approve, approve], { concurrency: "unbounded" });
      expect(results.filter((result) => result._tag === "Success")).toHaveLength(1);
      expect(results.find((result) => result._tag === "Failure")).toMatchObject({
        failure: { _tag: "HostRequestConflict", status: "approved" },
      });

      yield* requests.reject({ userId: OWNER, requestId: created.requestId });
      const polled = yield* requests.poll({
        requestId: created.requestId,
        proof: yield* actionProof(created.requestId, "poll"),
        observed: null,
      });
      expect(polled).toMatchObject({ status: "rejected", challenge: null });
      expect(harness.linkCalls).toEqual([]);

      // If approval is undone while linker.link is in flight, the link is revoked and no credential is returned.
      const racing = yield* requests.create({ proof: yield* createProof(), observed: null });
      yield* requests.approve({
        userId: OWNER,
        requestId: racing.requestId,
        hostKeyThumbprint: THUMBPRINT,
      });
      const racingPoll = yield* requests.poll({
        requestId: racing.requestId,
        proof: yield* actionProof(racing.requestId, "poll"),
        observed: null,
      });
      const racingProof = yield* linkProof(racingPoll.challenge!);
      harness.setOnLink(() => {
        const current = harness.rows.get(racing.requestId);
        if (current) harness.rows.set(racing.requestId, { ...current, status: "rejected" });
      });
      const raced = yield* Effect.flip(
        requests.link({ requestId: racing.requestId, proof: racingProof }),
      );
      harness.setOnLink(undefined);
      expect(raced).toMatchObject({ _tag: "HostRequestConflict", status: "rejected" });
      expect(harness.activeLinks.size).toBe(0);

      // A stale poll that read a request past its old deadline must not expire an approval
      // that concurrently extended `expiresAt`.
      const raceExpire = yield* requests.create({ proof: yield* createProof(), observed: null });
      const extendedExpiry = DateTime.formatIso(
        DateTime.add(DateTime.makeUnsafe(START), { days: 14 }),
      );
      yield* TestClock.adjust("7 days");
      yield* TestClock.adjust("1 second");
      harness.setOnTouch(() => {
        const current = harness.rows.get(raceExpire.requestId);
        if (current) {
          harness.rows.set(raceExpire.requestId, {
            ...current,
            status: "approved",
            approverUserId: OWNER,
            expiresAt: extendedExpiry,
          });
        }
      });
      const polledAfterRace = yield* requests.poll({
        requestId: raceExpire.requestId,
        proof: yield* actionProof(raceExpire.requestId, "poll"),
        observed: null,
      });
      harness.setOnTouch(undefined);
      expect(polledAfterRace.status).toBe("approved");
      expect(polledAfterRace.challenge).not.toBeNull();
      expect(harness.rows.get(raceExpire.requestId)!.status).toBe("approved");
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect(
    "limits unverified pending requests per address with one quota and without superseding existing rows",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        yield* TestClock.setTime(START);
        const requests = yield* service;
        const existingOther = yield* requests.create({
          proof: yield* createProof({ address: "other@example.com" }),
          observed: null,
        });
        for (let index = 0; index < 10; index += 1) {
          yield* requests.create({
            proof: yield* createProof({ keys: keyPair() }),
            observed: null,
          });
        }
        // Replacing onto a full address fails without superseding the host's existing active request.
        const limited = yield* Effect.flip(
          requests.create({ proof: yield* createProof(), observed: null }),
        );
        expect(limited._tag).toBe("HostRequestRateLimited");
        expect(harness.rows.get(existingOther.requestId)!.status).toBe("pending");

        // An arbitrary unverified inviteDigest shares the same recipient quota and cannot bypass it.
        const limitedInvite = yield* Effect.flip(
          requests.create({
            proof: yield* createProof({ invite: "t3inv_" + "b".repeat(43) }),
            observed: null,
          }),
        );
        expect(limitedInvite._tag).toBe("HostRequestRateLimited");
        expect(harness.rows.get(existingOther.requestId)!.status).toBe("pending");
      }).pipe(Effect.provide(harness.layer));
    },
  );
});
