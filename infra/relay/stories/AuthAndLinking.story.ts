import { describe, expect, it } from "@effect/vitest";
import type { RelayEnvironmentLinkProofPayload } from "@t3tools/contracts/relay";
import { hostKeyThumbprint } from "@t3tools/shared/hostRequest";
import { decodeRelayJwt } from "@t3tools/shared/relayJwt";
import { eq, sql } from "drizzle-orm";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as DpopProofs from "../src/auth/DpopProofs.ts";
import * as EnvironmentCredentials from "../src/environments/EnvironmentCredentials.ts";
import * as EnvironmentLinks from "../src/environments/EnvironmentLinks.ts";
import * as HostRequests from "../src/environments/HostRequests.ts";
import preflight from "../src/preflight.ts";
import * as RelaySchema from "../src/persistence/schema.ts";
import * as PGliteRelayDb from "../testkit/PGliteRelayDb.ts";
import * as Crypto from "../testkit/story/Crypto.ts";
import * as Story from "../testkit/story/Story.ts";

describe("Spec: Auth, Linking, DPoP, and Headless Host Enrollment", () => {
  const story = Story.make({ name: "auth-and-linking" });

  it.effect("answers browser preflights at the edge with the API's CORS policy", () =>
    story(
      Story.expect("only the POST reaches the API", ({ ctx }) =>
        Effect.gen(function* () {
          const url = `${Crypto.TEST_RELAY_ISSUER}/v1/environments/box/connect`;
          const init = {
            method: "OPTIONS",
            headers: {
              origin: "https://app.example.com",
              "access-control-request-method": "POST",
              "access-control-request-headers": "authorization,content-type,dpop",
            },
          };
          const api = yield* ctx.fetch(url, init);
          const post = new Request(url, { method: "POST", body: "{}" });
          const denied = new Response(null, { status: 401 });
          const env = {
            API: {
              fetch(request: Request) {
                expect(request).toBe(post);
                return Promise.resolve(denied);
              },
            },
          };
          const edge = yield* Effect.promise(() => preflight.fetch(new Request(url, init), env));
          expect(edge.status).toBe(204);
          expect(edge.body).toBeNull();
          const cors = (headers: Headers) =>
            Array.from(headers.entries()).filter(([name]) => name.startsWith("access-control-"));
          expect(cors(edge.headers)).toEqual(cors(api.headers));
          expect(yield* Effect.promise(() => preflight.fetch(post, env))).toBe(denied);
        }),
      ),
    ),
  );

  it.effect(
    "authenticates via session JWT or OAuth fallback and surfaces Cloudflare pauses with Retry-After",
    () => {
      const alice = Story.User.ref("user_auth");
      const pausedHost = Story.Host.ref("env-paused");
      return story(
        Story.User.listEnvironments(alice, { auth: "none" }),
        Story.status(401),

        Story.User.listEnvironments(alice, { auth: "invalid" }),
        Story.status(401),

        Story.User.listEnvironments(alice, { auth: "session" }),
        Story.ok({ environments: [] }),

        Story.User.listEnvironments(alice, { auth: "oauth" }),
        Story.ok({ environments: [] }),

        Story.Cloudflare.pauseFor("45 seconds"),
        Story.User.startLink(alice),
        Story.ok(),
        Story.User.completeLink(alice, pausedHost),
        Story.status(503),
        Story.header("retry-after", "45"),
      );
    },
  );

  it.effect(
    "links managed and publish-only hosts, transfers ownership on re-link, and guards proofs",
    () => {
      const owner = Story.User.ref("user_owner");
      const coworker = Story.User.ref("user_coworker");
      const box = Story.Host.ref("env-managed-1", { label: "Mac Studio" });
      const coworkerBox = Story.Host.ref("env-coworker-1", { label: "Coworker Box" });
      const publishOnly = Story.Host.ref("env-publish-only");
      const fresh = Story.Host.ref("env-tampered");
      const impostor = Story.Host.impostorOf(box);
      const replayJti = Crypto.randomJti();

      return story(
        // Managed link provisions tunnel + DNS.
        Story.User.link(owner, box),
        Story.expect("tunnel + DNS allocated", ({ ctx }) => {
          expect(ctx.cloudflare.tunnels.size).toBe(1);
          expect(ctx.cloudflare.dnsRecords.size).toBe(1);
        }),

        // Re-linking the same proven host key under coworker revokes owner's link.
        Story.User.link(coworker, box),
        Story.expect("ownership switched to coworker", ({ ctx }) =>
          Effect.promise(() =>
            ctx.db
              .select()
              .from(RelaySchema.relayEnvironmentLinks)
              .where(eq(RelaySchema.relayEnvironmentLinks.environmentId, box.id)),
          ).pipe(
            Effect.map((rows) => {
              expect(rows.find((r) => r.userId === owner.userId)?.revokedAt).not.toBeNull();
              expect(rows.find((r) => r.userId === coworker.userId)?.revokedAt).toBeNull();
            }),
          ),
        ),

        // Restore owner and link a publish-only host (no tunnel allocated).
        Story.User.link(owner, box),
        Story.User.link(coworker, coworkerBox),
        Story.User.link(owner, publishOnly, {
          managedTunnelsEnabled: false,
          endpoint: {
            httpBaseUrl: "http://127.0.0.1:3773",
            wsBaseUrl: "ws://127.0.0.1:3773",
            providerKind: "manual",
          },
        }),
        Story.response("publish-only link has no tunnel runtime", (res) => {
          expect(res.body).toMatchObject({
            endpointRuntime: null,
            endpoint: { providerKind: "manual" },
          });
        }),
        Story.User.listEnvironments(owner),
        Story.response("owner sees both linked hosts", (res) => {
          const ids = (
            res.body as { readonly environments: ReadonlyArray<{ readonly environmentId: string }> }
          ).environments
            .map((e) => e.environmentId)
            .toSorted();
          expect(ids).toEqual([box.id, publishOnly.id]);
        }),

        // Tampered environmentId is rejected.
        Story.User.startLink(owner, { managedTunnelsEnabled: false }),
        Story.ok(),
        Story.User.completeLink(owner, fresh, {
          managedTunnelsEnabled: false,
          tamperEnvironmentId: "env-evil",
        }),
        Story.status(400),

        // Replayed proof jti is rejected even against a fresh challenge.
        Story.User.completeLink(owner, fresh, { managedTunnelsEnabled: false, jti: replayJti }),
        Story.ok(),
        Story.User.startLink(owner, { managedTunnelsEnabled: false }),
        Story.ok(),
        Story.User.completeLink(owner, fresh, { managedTunnelsEnabled: false, jti: replayJti }),
        Story.status(400, { reason: "replayed_nonce" }),

        // Active link refuses a swapped Ed25519 host key.
        Story.User.startLink(owner),
        Story.ok(),
        Story.User.completeLink(owner, impostor),
        Story.status(400, { reason: "environment_key_mismatch" }),

        // Unlink revokes DB link + credential and clears held hook inbox even if Cloudflare delete fails,
        // without touching coworker's link.
        Story.Cloudflare.failTunnelOp("tunnel.delete"),
        Story.User.unlink(owner, box),
        Story.status(500),
        Story.expect("owner revoked, hook inbox cleared, coworker intact", (state) =>
          Effect.gen(function* () {
            expect(state.ctx.hookInbox.clearedEndpoints).toHaveLength(1);
            const ownerRows = yield* Effect.promise(() =>
              state.ctx.db
                .select()
                .from(RelaySchema.relayEnvironmentLinks)
                .where(eq(RelaySchema.relayEnvironmentLinks.environmentId, box.id)),
            );
            expect(ownerRows.find((r) => r.userId === owner.userId)?.revokedAt).not.toBeNull();
            const coworkerRows = yield* Effect.promise(() =>
              state.ctx.db
                .select()
                .from(RelaySchema.relayEnvironmentLinks)
                .where(eq(RelaySchema.relayEnvironmentLinks.environmentId, coworkerBox.id)),
            );
            expect(coworkerRows[0]?.revokedAt).toBeNull();

            EnvironmentCredentials.__resetCredentialCachesForTest();
            const cred = state.getLinkedHost(box).environmentCredential;
            const auth = yield* state.ctx
              .run(
                Effect.flatMap(EnvironmentCredentials.EnvironmentCredentials, (creds) =>
                  creds.authenticate(cred),
                ),
              )
              .pipe(Effect.orDie);
            expect(Option.isNone(auth)).toBe(true);
          }),
        ),
      );
    },
  );

  it.effect(
    "a removal ends the link the user saw, and only an explicit link brings it back",
    () => {
      const owner = Story.User.ref("user_removal");
      const box = Story.Host.ref("env-removal");
      let seen = "";
      const seeLink = [
        Story.User.listEnvironments(owner),
        Story.response("the user sees the link", (res) => {
          seen = (
            res.body as { readonly environments: ReadonlyArray<{ readonly linkedAt: string }> }
          ).environments[0]!.linkedAt;
        }),
      ];
      const listed = (count: number) => [
        Story.User.listEnvironments(owner),
        Story.response(`the account lists ${count}`, (res) => {
          expect(
            (res.body as { readonly environments: ReadonlyArray<unknown> }).environments,
          ).toHaveLength(count);
        }),
      ];
      const renew = [
        Story.User.startLink(owner),
        Story.ok(),
        Story.User.completeLink(owner, box, { renewOnly: true }),
      ];
      return story(
        Story.User.link(owner, box),
        ...seeLink,
        // A restart renews the link, so what the user saw still names it.
        Story.advance("1 minute"),
        ...renew,
        Story.ok(),
        // An online host holds its tunnel open, which must not fail the removal.
        Story.Cloudflare.setConnections(box, 1),
        Story.User.unlink(owner, box, { linkedAt: () => seen }),
        Story.ok({ ok: true }),
        Story.expect("no tunnel left", ({ ctx }) => {
          expect([...ctx.cloudflare.tunnels.values()].filter((t) => t.deletedAt === null)).toEqual(
            [],
          );
        }),

        ...renew,
        Story.status(400, { reason: "link_removed" }),
        ...listed(0),

        // Linked again while another device still shows the old link.
        Story.User.link(owner, box),
        Story.User.unlink(owner, box, { linkedAt: () => seen }),
        Story.ok({ ok: false }),
        ...listed(1),
        // A restart that read the old link before it was removed saves nothing over the new one.
        Story.do("a late renewal of the old link is refused", ({ ctx, lastLinkProof }) =>
          ctx
            .run(
              Effect.gen(function* () {
                const links = yield* EnvironmentLinks.EnvironmentLinks;
                const claims: unknown = yield* decodeRelayJwt(lastLinkProof!);
                const proof = claims as RelayEnvironmentLinkProofPayload;
                const saved = yield* links.upsert({
                  userId: owner.userId,
                  request: {
                    proof: lastLinkProof!,
                    notificationsEnabled: true,
                    liveActivitiesEnabled: true,
                    managedTunnelsEnabled: false,
                  },
                  proof,
                  endpoint: proof.endpoint,
                  renews: seen,
                });
                expect(saved).toBe(false);
              }),
            )
            .pipe(Effect.orDie),
        ),
        // An older client names no link.
        Story.User.unlink(owner, box),
        Story.ok({ ok: true }),
        ...listed(0),
      );
    },
  );

  it.effect(
    "enforces DPoP token exchange, access-token hash binding, clock windows, and replay protection",
    () => {
      const alice = Story.User.ref("user_dpop");
      const box = Story.Host.ref("env-dpop");
      const dpop = Story.Dpop.ref("mobile");

      return story(
        Story.User.link(alice, box),
        Story.User.exchangeDpop(alice, {
          dpop,
          scope: "environment:connect environment:status",
          jti: "exchange-jti-1",
        }),
        Story.ok(),

        // Replaying the exact exchange proof fails.
        Story.User.exchangeDpop(alice, {
          dpop,
          scope: "environment:connect environment:status",
          replayLast: true,
        }),
        Story.status(401),

        // Missing ath or stale proof outside ±300s is rejected.
        Story.User.checkStatus(alice, box, { dpop, missingAth: true }),
        Story.status(401),
        Story.User.checkStatus(alice, box, { dpop, iatOffsetSeconds: -301 }),
        Story.status(401),

        // An ID too long to record is a bad proof, not a server error.
        Story.User.checkStatus(alice, box, { dpop, jti: "x".repeat(256) }),
        Story.status(401),

        // Future-skewed proof (+250s within ±300s tolerance) succeeds once and stays rejected
        // past +300s until its own window closes.
        Story.User.checkStatus(alice, box, { dpop, iatOffsetSeconds: 250, jti: "future-jti-1" }),
        Story.ok({ status: "online" }),

        Story.advance("310 seconds"),
        Story.cron(),
        Story.User.checkStatus(alice, box, { dpop, replayLast: true }),
        Story.status(401),
      );
    },
  );

  it.effect("accepts a link challenge once, for as long as it could be accepted", () => {
    const alice = Story.User.ref("user_challenge");
    const box = Story.Host.ref("env-challenge");
    /** `unused` was issued with the used challenge, so it shows the relay would still accept it. */
    const useTwice = (hostClockOffsetSeconds: number) => {
      let used: string | undefined;
      let unused: string | undefined;
      return [
        Story.User.startLink(alice),
        Story.ok(),
        Story.do("keep an unused challenge", (state) =>
          Effect.sync(() => {
            unused = state.lastChallenge;
          }),
        ),
        Story.User.startLink(alice),
        Story.ok(),
        Story.User.completeLink(alice, box, { hostClockOffsetSeconds }),
        Story.ok(),
        Story.advance("355 seconds"),
        Story.cron(),
        Story.User.completeLink(alice, box),
        Story.status(400, { reason: "challenge_invalid" }),
        Story.do("switch to the unused challenge", (state) =>
          Effect.sync(() => {
            used = state.lastChallenge;
            state.lastChallenge = unused;
            expect(unused).not.toBe(used);
          }),
        ),
        Story.User.completeLink(alice, box),
        Story.ok(),
      ];
    };
    return story(
      ...useTwice(0),
      // A slow host clock signs a first proof that expires three minutes before the challenge.
      ...useTwice(-180),
    );
  });

  it.effect(
    "keeps used proofs through every version's cleanup until no request can reuse them",
    () => {
      const start = Story.DEFAULT_START_TIME;
      const proof = (jti: string) => ({
        thumbprint: "thumbprint",
        jti,
        iat: 0,
        expiresAt: DateTime.makeUnsafe(start + 1_000),
      });
      const consume = (input: ReturnType<typeof proof>, expected: boolean) =>
        Story.do(`record ${input.jti}, expecting ${expected}`, ({ ctx }) =>
          ctx
            .run(Effect.flatMap(DpopProofs.DpopProofReplay, (proofs) => proofs.consume(input)))
            .pipe(Effect.map((recorded) => expect(recorded).toBe(expected))),
        );
      const recorded = (jtis: ReadonlyArray<string>) =>
        Story.expect(`recorded proofs are ${jtis.join(", ") || "gone"}`, ({ ctx }) =>
          Effect.promise(() => ctx.db.select().from(RelaySchema.relayDpopProofs)).pipe(
            Effect.map((rows) => expect(rows.map((row) => row.jti).toSorted()).toEqual(jtis)),
          ),
        );
      return story(
        consume(proof("this version"), true),
        consume(proof("this version"), false),
        Story.do("record one like the previous version, without the margin", ({ ctx }) =>
          Effect.promise(() =>
            ctx.db.insert(RelaySchema.relayDpopProofs).values({
              ...proof("previous version"),
              expiresAt: DateTime.formatIso(proof("").expiresAt),
              createdAt: DateTime.formatIso(DateTime.makeUnsafe(start)),
            }),
          ),
        ),
        // Both have expired, and a request can take up to 9 seconds.
        Story.advance("9 seconds"),
        Story.cron(),
        recorded(["previous version", "this version"]),

        Story.do("clean up like the previous version", ({ ctx }) =>
          Effect.promise(() =>
            ctx.db
              .delete(RelaySchema.relayDpopProofs)
              .where(sql`${RelaySchema.relayDpopProofs.expiresAt} < '2026-07-01T12:00:09.000Z'`),
          ),
        ),
        recorded(["this version"]),
        consume(proof("this version"), false),

        Story.advance("2 minutes"),
        Story.cron(),
        recorded([]),
      );
    },
  );

  it.effect(
    "caches environment credential acceptances for 30s and rejections for minutes, and prunes old revoked credentials",
    () => {
      const alice = Story.User.ref("user_creds");
      const box = Story.Host.ref("env-creds");

      const authIs = (expected: boolean) =>
        Story.expect(`credential authenticates = ${String(expected)}`, (state) =>
          Effect.gen(function* () {
            const cred = state.getLinkedHost(box).environmentCredential;
            const result = yield* state.ctx
              .run(
                Effect.flatMap(EnvironmentCredentials.EnvironmentCredentials, (creds) =>
                  creds.authenticate(cred),
                ),
              )
              .pipe(Effect.orDie);
            expect(Option.isSome(result)).toBe(expected);
          }),
        );

      return story(
        Story.User.link(alice, box, { managedTunnelsEnabled: false }),
        authIs(true),

        // Revoking directly in DB still hits the 30s positive cache.
        Story.do("revoke credential directly in DB", ({ ctx }) =>
          Effect.promise(() =>
            ctx.db
              .update(RelaySchema.relayEnvironmentCredentials)
              .set({ revokedAt: DateTime.formatIso(DateTime.makeUnsafe(Story.DEFAULT_START_TIME)) })
              .where(eq(RelaySchema.relayEnvironmentCredentials.environmentId, box.id)),
          ),
        ),
        authIs(true),

        // After 31s, re-queries DB and caches the rejection for minutes.
        Story.advance("31 seconds"),
        authIs(false),

        Story.do("restore credential in DB", ({ ctx }) =>
          Effect.promise(() =>
            ctx.db
              .update(RelaySchema.relayEnvironmentCredentials)
              .set({ revokedAt: null })
              .where(eq(RelaySchema.relayEnvironmentCredentials.environmentId, box.id)),
          ),
        ),
        Story.advance("5 minutes"),
        authIs(false),

        // Cron prunes revoked credentials older than 30 days while keeping 29-day ones.
        Story.do("seed 31d and 29d revoked credentials", (state) =>
          Effect.gen(function* () {
            const nowMs = yield* Clock.currentTimeMillis;
            const daysAgo = (days: number) =>
              DateTime.formatIso(DateTime.makeUnsafe(nowMs - days * 86_400_000));
            const pubKey = state.ensureHost(box).publicKeyPem;
            yield* Effect.promise(() =>
              state.ctx.db.insert(RelaySchema.relayEnvironmentCredentials).values([
                {
                  credentialId: "cred-old-revoked",
                  environmentId: "env-old",
                  environmentPublicKey: pubKey,
                  credentialHash: "hash-old-revoked",
                  revokedAt: daysAgo(31),
                  createdAt: daysAgo(90),
                  updatedAt: daysAgo(31),
                },
                {
                  credentialId: "cred-recent-revoked",
                  environmentId: "env-recent",
                  environmentPublicKey: pubKey,
                  credentialHash: "hash-recent-revoked",
                  revokedAt: daysAgo(29),
                  createdAt: daysAgo(90),
                  updatedAt: daysAgo(29),
                },
              ]),
            );
          }),
        ),
        Story.cron(),
        Story.expect("only 31d revoked credential pruned", ({ ctx }) =>
          Effect.promise(() => ctx.db.select().from(RelaySchema.relayEnvironmentCredentials)).pipe(
            Effect.map((rows) => {
              const ids = rows.map((r) => r.credentialId);
              expect(ids).not.toContain("cred-old-revoked");
              expect(ids).toContain("cred-recent-revoked");
            }),
          ),
        ),
      );
    },
  );

  it.effect(
    "drives headless host enrollment across approval, key guards, poll replay, and post-approval lifetimes",
    () => {
      const owner = Story.User.ref("user_host_owner", { email: "owner@example.test" });
      const stranger = Story.User.ref("user_stranger", { email: "stranger@example.test" });
      const box = Story.Host.ref("env-headless-1");
      const attacker = Story.Host.impostorOf(box);
      const seenIps: Array<string> = [];

      return story(
        Story.User.exists(owner),
        Story.User.exists(stranger),

        // IP rate limit rejects before verifying proof and returns Retry-After.
        Story.External.setRateLimit("allowHostRequestCreate", (key) => {
          seenIps.push(key);
          return false;
        }),
        Story.Host.requestEnrollment(box, { ip: "203.0.113.10", rawProof: "unverified-proof" }),
        Story.status(429),
        Story.header(
          "retry-after",
          String(HostRequests.HOST_REQUEST_CREATE_RATE_LIMIT.periodSeconds),
        ),
        Story.expect("rate limiter saw caller IP", () => {
          expect(seenIps).toEqual(["203.0.113.10"]);
        }),
        Story.External.setRateLimit("allowHostRequestCreate", () => true),

        // Create enrollment request; strangers cannot list, approve, or reject it.
        Story.Host.requestEnrollment(box),
        Story.ok({ status: "pending", challenge: null }),
        Story.User.listHostRequests(stranger),
        Story.ok({ requests: [] }),
        Story.User.approveHostRequest(stranger, box),
        Story.status(404),
        Story.User.rejectHostRequest(stranger, box),
        Story.status(404),

        // Delayed approval at day 6 + wrong thumbprint, forged poll, and replayed poll guards.
        Story.advance("6 days"),
        Story.User.listHostRequests(owner),
        Story.ok(),
        Story.User.approveHostRequest(owner, box, { thumbprintFrom: attacker }),
        Story.status(400),
        Story.Host.pollEnrollment(box, { signer: attacker }),
        Story.status(400),
        Story.Host.pollEnrollment(box),
        Story.ok(),
        Story.Host.pollEnrollment(box, { replayLast: true }),
        Story.status(400),

        // Approval grants a fresh 7-day lifetime, so polling on day 8 still yields a challenge.
        Story.User.approveHostRequest(owner, box),
        Story.ok(),
        Story.advance("2 days"),
        Story.Host.pollEnrollment(box),
        Story.response("polling yields non-null challenge", (res) => {
          expect(res.status).toBe(200);
          expect((res.body as { readonly challenge: string | null }).challenge).not.toBeNull();
        }),

        // Key-swapped link and bad challenge fail without burning the approval.
        Story.Host.linkEnrollment(box, { signer: attacker }),
        Story.status(400),
        Story.Host.linkEnrollment(box, { challenge: "not-a-valid-challenge" }),
        Story.status(400),

        // Valid link completes once; subsequent poll reports linked and relink returns 409.
        Story.Host.linkEnrollment(box),
        Story.ok({ cloudUserId: owner.userId }),
        Story.Host.pollEnrollment(box),
        Story.ok({ status: "linked", challenge: null }),
        Story.Host.linkEnrollment(box),
        Story.status(409),
      );
    },
  );

  it.effect(
    "enforces headless enrollment terminal states, concurrent approve races, retries, and pending caps",
    () => {
      const owner = Story.User.ref("user_enroll_edges", { email: "owner@example.test" });
      const failBox = Story.Host.ref("env-headless-fail");
      const cancelBox = Story.Host.ref("env-cancel");
      const raceBox = Story.Host.ref("env-race");
      const retryBox = Story.Host.ref("env-retry");
      const capHosts = Array.from({ length: 4 }, (_, idx) => Story.Host.ref(`env-cap-${idx}`));
      let firstRetryId = "";
      let changedRetryId = "";

      return story(
        Story.User.exists(owner),

        // Failed link after approval spends the approval (retry returns 409).
        Story.Host.requestEnrollment(failBox),
        Story.ok(),
        Story.User.approveHostRequest(owner, failBox),
        Story.ok(),
        Story.Host.pollEnrollment(failBox),
        Story.ok(),
        Story.Cloudflare.failTunnelOp("tunnel.create"),
        Story.Host.linkEnrollment(failBox),
        Story.status(503),
        Story.Cloudflare.clearFailures(),
        Story.Host.linkEnrollment(failBox),
        Story.status(409),

        // Cancel is terminal; late approve fails with 409.
        Story.Host.requestEnrollment(cancelBox),
        Story.ok(),
        Story.Host.cancelEnrollment(cancelBox),
        Story.ok({ status: "cancelled" }),
        Story.User.approveHostRequest(owner, cancelBox),
        Story.status(409),

        // Concurrent approvals allow only one winner; reject transitions to rejected.
        Story.Host.requestEnrollment(raceBox),
        Story.ok(),
        Story.User.approveHostRequestConcurrently(owner, raceBox, 2),
        Story.expect("exactly one 200 and one 409", (state) => {
          expect(state.lastConcurrentStatuses).toEqual([200, 409]);
        }),
        Story.User.rejectHostRequest(owner, raceBox),
        Story.ok(),
        Story.Host.pollEnrollment(raceBox),
        Story.ok({ status: "rejected", challenge: null }),

        // Identical retries reuse requestId; changing address creates a new request.
        Story.Host.requestEnrollment(retryBox, { address: "cap@example.test" }),
        Story.response("capture initial requestId", (res) => {
          expect(res.status).toBe(200);
          firstRetryId = (res.body as { readonly requestId: string }).requestId;
        }),
        Story.Host.requestEnrollment(retryBox, { address: "cap@example.test" }),
        Story.response("retry reuses requestId", (res) => {
          expect(res.status).toBe(200);
          expect((res.body as { readonly requestId: string }).requestId).toBe(firstRetryId);
        }),
        Story.Host.requestEnrollment(retryBox, { address: "other@example.test" }),
        Story.response("changed address gets new requestId", (res) => {
          expect(res.status).toBe(200);
          changedRetryId = (res.body as { readonly requestId: string }).requestId;
          expect(changedRetryId).not.toBe(firstRetryId);
        }),

        // The replaced request counts too. A retry is free, and a refused replacement
        // must leave the request for the other address intact.
        ...capHosts.flatMap((host) => [
          Story.Host.requestEnrollment(host, { address: "cap@example.test" }),
          Story.ok(),
        ]),
        Story.Host.requestEnrollment(capHosts[0]!, { address: "cap@example.test" }),
        Story.ok(),
        Story.Host.requestEnrollment(retryBox, { address: "cap@example.test" }),
        Story.status(429),
        Story.expect("existing request on other@example.test remains pending", ({ ctx }) =>
          Effect.promise(() =>
            ctx.db
              .select()
              .from(RelaySchema.relayHostRequests)
              .where(eq(RelaySchema.relayHostRequests.requestId, changedRetryId)),
          ).pipe(
            Effect.map((rows) => {
              expect(rows[0]?.status).toBe("pending");
            }),
          ),
        ),

        // Expiry after 8 days hides the request and refuses approval.
        Story.advance("8 days"),
        Story.User.approveHostRequest(owner, retryBox),
        Story.status(404),
      );
    },
  );

  it.effect("bounds rejections and cancellations per recipient and network for 24 hours", () => {
    const owner = Story.User.ref("user_budget", { email: "owner@example.test" });
    const box = Story.Host.ref("env-budget");
    const ip = "203.0.113.70";
    return Story.make({ name: "host-request-budget", recordSpans: true })(
      Story.User.exists(owner),
      ...Array.from({ length: 5 }, (_, i) => [
        Story.Host.requestEnrollment(box, { ip }),
        Story.ok(),
        i % 2 === 0 ? Story.User.rejectHostRequest(owner, box) : Story.Host.cancelEnrollment(box),
        Story.ok(),
      ]).flat(),
      Story.Host.requestEnrollment(box, { ip: "::ffff:203.0.113.70" }),
      Story.status(429),
      Story.Host.requestEnrollment(box, { ip, address: "other@example.test" }),
      Story.ok(),
      Story.expect("network digests are recipient-specific and the IP stays private", ({ ctx }) =>
        Effect.gen(function* () {
          const rows = yield* Effect.promise(() =>
            ctx.db.select().from(RelaySchema.relayHostRequests),
          );
          expect(new Set(rows.map((row) => row.networkDigest)).size).toBe(2);
          const spans = ctx.spans.map((span) => [span.name, ...span.attributes]);
          expect(spans.length).toBeGreaterThan(0);
          const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
          expect(yield* encode({ rows, spans })).not.toContain(ip);
        }),
      ),
      Story.advance("24 hours"),
      Story.Host.requestEnrollment(box, { ip }),
      Story.ok(),
    );
  });

  it.effect(
    "displaces the oldest request in the largest network, preferring the sender on ties",
    () => {
      const hosts = Array.from({ length: 10 }, (_, i) => Story.Host.ref(`env-full-${i}`));
      const small = Story.Host.ref("env-small");
      const owner = Story.Host.ref("env-owner");
      return story(
        Story.Host.requestEnrollment(small, { ip: "192.0.2.1" }),
        Story.ok(),
        ...hosts.flatMap((host, i) => [
          Story.advance("1 second"),
          Story.Host.requestEnrollment(host, { ip: i < 5 ? `2001:db8::${i}` : "192.0.2.2" }),
          Story.ok(),
        ]),
        // The incoming fifth request displaced its own oldest, not the other five.
        Story.Host.pollEnrollment(hosts[5]!),
        Story.ok({ status: "expired", challenge: null }),
        Story.Host.pollEnrollment(hosts[0]!),
        Story.ok({ status: "pending" }),
        Story.Host.requestEnrollment(Story.Host.ref("env-over"), { ip: "2001:db8::ffff" }),
        Story.status(429),
        Story.Host.requestEnrollment(owner, { ip: "192.0.2.3" }),
        Story.ok({ status: "pending" }),
        Story.Host.pollEnrollment(hosts[0]!),
        Story.ok({ status: "expired" }),
        Story.Host.pollEnrollment(small),
        Story.ok({ status: "pending" }),
      );
    },
  );

  it.effect("shares list lookups but rechecks verified addresses before decisions", () => {
    const owner = Story.User.ref("user_list", { email: "owner@example.test" });
    const box = Story.Host.ref("env-list");
    return story(
      Story.User.exists(owner),
      Story.User.listHostRequests(owner),
      Story.ok({ requests: [] }),
      Story.Host.requestEnrollment(box, { hostName: "机 / box:\u202e_1.example" }),
      Story.ok(),
      Story.User.listHostRequests(owner),
      Story.ok({ requests: [{ reported: { hostName: "机box_1.example" } }] }),
      Story.User.listHostRequests(owner),
      Story.ok({ requests: [{ reported: { hostName: "机box_1.example" } }] }),
      Story.expect("every poll shares one lookup, with or without a request", ({ ctx }) => {
        expect(ctx.identity.emailLookups).toEqual([owner.userId]);
        ctx.identity.users.set(owner.userId, { primaryEmail: null, verifiedEmails: [] });
      }),
      Story.User.approveHostRequest(owner, box),
      Story.status(404),
      Story.User.rejectHostRequest(owner, box),
      Story.status(404),

      // Account deletion clears the stored digests, but not Cloudflare's copy.
      Story.do("clear the stored digests", ({ ctx }) =>
        Effect.promise(() => ctx.db.delete(RelaySchema.relayHostRequestAddresses)),
      ),
      Story.User.listHostRequests(owner),
      Story.ok({ requests: [] }),
    );
  });

  it.effect(
    "keeps an approved request with its approver after the address changes accounts",
    () => {
      const email = "shared@example.test";
      const approver = Story.User.ref("user_approver", { email });
      const next = Story.User.ref("user_next", { email: "next@example.test" });
      const box = Story.Host.ref("env-transferred");
      return story(
        Story.User.exists(approver),
        Story.User.exists(next),
        Story.Host.requestEnrollment(box, { address: email }),
        Story.ok(),
        Story.User.listHostRequests(approver),
        Story.ok({ requests: [{ status: "pending" }] }),
        Story.User.approveHostRequest(approver, box),
        Story.ok(),
        Story.User.listHostRequests(approver),
        Story.ok({ requests: [{ status: "approved" }] }),

        Story.do("move the address to the other account", ({ ctx }) =>
          Effect.sync(() => {
            ctx.identity.users.set(approver.userId, { primaryEmail: null, verifiedEmails: [] });
            ctx.identity.users.set(next.userId, { primaryEmail: email, verifiedEmails: [email] });
          }),
        ),
        // Every copy of the approver's old address has expired.
        Story.advance("11 minutes"),
        Story.User.listHostRequests(next),
        Story.ok({ requests: [] }),
        Story.User.approveHostRequest(next, box),
        Story.status(404),
        Story.User.rejectHostRequest(next, box),
        Story.status(404),

        Story.User.listHostRequests(approver),
        Story.ok({ requests: [{ status: "approved" }] }),
        Story.User.rejectHostRequest(approver, box),
        Story.ok({ status: "rejected" }),
        Story.Host.pollEnrollment(box),
        Story.ok({ status: "rejected", challenge: null }),
      );
    },
  );

  it.effect("lets one of two accounts decide a request without telling the other who did", () => {
    const email = "shared@example.test";
    const first = Story.User.ref("user_first", { email });
    const second = Story.User.ref("user_second", { email });
    const approvedBox = Story.Host.ref("env-raced-approve");
    const rejectedBox = Story.Host.ref("env-raced-reject");
    /** Both read the request before either decides; decisions land in the order given. */
    const race = (box: Story.HostRef, order: ReadonlyArray<"approve" | "reject">) =>
      Story.do("both accounts decide at once", (state) =>
        state.ctx.run(
          Effect.gen(function* () {
            const requests = yield* HostRequests.HostRequests;
            const { requestId } = state.getEnrollment(box);
            const thumbprint = hostKeyThumbprint(state.ensureHost(box).publicKeyPem)!;
            const decide = {
              approve: requests.approve({
                userId: first.userId,
                requestId,
                hostKeyThumbprint: thumbprint,
              }),
              reject: requests.reject({ userId: second.userId, requestId }),
            };
            const [winner, loser] = yield* Effect.forEach(
              order,
              (decision) => Effect.result(decide[decision]),
              { concurrency: "unbounded" },
            );
            expect(winner).toMatchObject({ _tag: "Success" });
            expect(loser).toMatchObject({
              failure:
                order[0] === "approve"
                  ? { _tag: "HostRequestNotFound" }
                  : { _tag: "HostRequestConflict", status: "rejected" },
            });
          }),
        ),
      );
    return story(
      Story.User.exists(first),
      Story.User.exists(second),
      Story.Host.requestEnrollment(approvedBox, { address: email }),
      Story.ok(),
      race(approvedBox, ["approve", "reject"]),
      Story.Host.pollEnrollment(approvedBox),
      Story.ok({ status: "approved" }),

      Story.Host.requestEnrollment(rejectedBox, { address: email }),
      Story.ok(),
      race(rejectedBox, ["reject", "approve"]),
      Story.Host.pollEnrollment(rejectedBox),
      Story.ok({ status: "rejected", challenge: null }),
    );
  });

  it.effect("lists a request once when it is approved while the list is being read", () => {
    const owner = Story.User.ref("user_listing", { email: "owner@example.test" });
    return story(
      Story.User.exists(owner),
      Story.Host.requestEnrollment(Story.Host.ref("env-listing"), {
        address: "owner@example.test",
      }),
      Story.ok(),
      Story.do("approve it right after the waiting requests are read", ({ ctx }) =>
        Effect.sync(() => {
          const query = ctx.pg.query.bind(ctx.pg);
          ctx.pg.query = async (text, ...rest) => {
            const result = await query<never>(text, ...rest);
            if (text.startsWith('select "request_id"') && text.includes('"address_digest" in')) {
              ctx.pg.query = query;
              await query(
                `update relay_host_requests set status = 'approved', approver_user_id = $1
                  where environment_id = 'env-listing'`,
                [owner.userId],
              );
            }
            return result;
          };
        }),
      ),
      // Above the limit the isolate can't tell who has a request, so the list makes both reads.
      Story.do("add 2,001 other live requests", ({ ctx }) =>
        Effect.promise(() =>
          ctx.db.execute(sql`
            insert into relay_host_requests (request_id, environment_id, environment_public_key,
              host_key_thumbprint, address_digest, managed_tunnels_enabled, reported_json, status,
              created_at, last_seen_at, expires_at)
            select 'hr_other_' || i, 'env-other-' || i, 'key', 'thumb', 'digest_' || i,
              true, '{}', 'pending', '2026', '2026', '2099' from generate_series(1, 2001) i`),
        ),
      ),
      Story.User.listHostRequests(owner),
      Story.ok({ requests: [{ status: "approved" }] }),
    );
  });

  it.effect("finds a request among more than the shared list remembers", () => {
    const owner = Story.User.ref("user_flooded", { email: "owner@example.test" });
    const other = Story.User.ref("user_other", { email: "other@example.test" });
    const box = Story.Host.ref("env-flooded");
    return story(
      Story.User.exists(owner),
      Story.User.exists(other),
      Story.do("file 2,001 requests for other addresses", ({ ctx }) =>
        Effect.promise(() =>
          ctx.db.execute(sql`insert into relay_host_requests
            (request_id, environment_id, environment_public_key, host_key_thumbprint, address_digest,
             managed_tunnels_enabled, reported_json, status, created_at, last_seen_at, expires_at)
            select 'flood-' || i, 'env-' || i, 'key', 'thumbprint-' || i, 'digest-' || i,
              true, '{}', 'pending', '2026', '2026', '2099' from generate_series(1, 2001) i`),
        ),
      ),
      Story.Host.requestEnrollment(box, { hostName: "box" }),
      Story.ok(),
      Story.User.listHostRequests(owner),
      Story.ok({ requests: [{ reported: { hostName: "box" } }] }),
      Story.User.listHostRequests(other),
      Story.ok({ requests: [] }),
      Story.User.approveHostRequest(owner, box),
      Story.ok(),
      Story.User.listHostRequests(owner),
      Story.ok({ requests: [{ status: "approved" }] }),
    );
  });

  describe("remembering which addresses have requests", () => {
    const address = "owner@example.test";
    const waiting = HostRequests.hostRequestAddressDigest(address);
    const listActive = Effect.fnUntraced(
      function* (digest: string) {
        const store = yield* HostRequests.HostRequestStore;
        const now = DateTime.formatIso(yield* DateTime.now);
        const rows = yield* store.listActive({ userId: "user", addressDigests: [digest], now });
        return rows.length;
      },
      Effect.orElseSucceed(() => "failed" as const),
    );
    /** Counts the shared reads, and lets a story fail or hold them. */
    const interceptRefreshes = (
      ctx: Story.StoryState["ctx"],
      before: (refresh: number) => Promise<unknown>,
    ) => {
      const query = ctx.pg.query.bind(ctx.pg);
      const seen = { refreshes: 0 };
      ctx.pg.query = async (text, ...rest) => {
        if (text.startsWith('select "address_digest", "approver_user_id"')) {
          seen.refreshes += 1;
          await before(seen.refreshes);
        }
        return query(text, ...rest);
      };
      return seen;
    };

    it.effect("lets one cold poll refresh without failing the others", () =>
      story(
        Story.Host.requestEnrollment(Story.Host.ref("env-cold-polls"), { address }),
        Story.ok(),
        Story.do("poll at once, with the first refresh failing", ({ ctx }) =>
          Effect.gen(function* () {
            const seen = interceptRefreshes(ctx, async (refresh) => {
              if (refresh === 1) throw new Error("connection lost");
            });
            const pollAtOnce = ctx.run(
              Effect.forEach([waiting, waiting, "someone else", waiting], listActive, {
                concurrency: "unbounded",
              }),
            );
            expect(yield* pollAtOnce).toEqual(["failed", 1, 0, 1]);
            expect(seen.refreshes).toBe(1);
            expect(yield* pollAtOnce).toEqual([1, 1, 0, 1]);
            expect(seen.refreshes).toBe(2);
          }),
        ),
      ),
    );

    it.effect(
      "never runs two refreshes at once, however slow one is or how many requests come",
      () => {
        const box = Story.Host.ref("env-slow-refresh");
        const signal = () => {
          let fire!: () => void;
          const fired = new Promise<void>((resolve) => {
            fire = resolve;
          });
          return { fire, fired };
        };
        let seen = { refreshes: 0 };
        let hold:
          | { started: ReturnType<typeof signal>; finish: ReturnType<typeof signal> }
          | undefined;
        let slowPoll: Fiber.Fiber<number | "failed"> | undefined;
        let finishSlowPoll = () => {};

        const startSlowPoll = Story.do("start a poll whose refresh hangs", ({ ctx }) =>
          Effect.gen(function* () {
            const { started, finish } = (hold = { started: signal(), finish: signal() });
            finishSlowPoll = finish.fire;
            slowPoll = yield* ctx
              .run(listActive(waiting))
              .pipe(PGliteRelayDb.onSeparateConnection, Effect.forkDetach);
            yield* Effect.promise(() => started.fired);
          }),
        );
        const pollExpecting = (refreshes: number) =>
          Story.do(`poll, expecting ${refreshes} refreshes so far`, ({ ctx }) =>
            Effect.gen(function* () {
              expect(yield* ctx.run(listActive(waiting))).toBe(1);
              expect(seen.refreshes).toBe(refreshes);
            }),
          );
        const requestAgainWhileSlow = [
          Story.Host.requestEnrollment(box, { address }),
          Story.ok(),
          pollExpecting(1),
          Story.advance("3 seconds"),
          pollExpecting(1),
        ];
        return story(
          Story.Host.requestEnrollment(box, { address }),
          Story.ok(),
          Story.do("watch refreshes", ({ ctx }) =>
            Effect.sync(() => {
              seen = interceptRefreshes(ctx, async () => {
                const held = hold;
                hold = undefined;
                held?.started.fire();
                await held?.finish.fired;
              });
            }),
          ),
          startSlowPoll,
          ...requestAgainWhileSlow,
          ...requestAgainWhileSlow,
          ...requestAgainWhileSlow,

          // It may have missed those requests, so the next poll reads again, though the shortest
          // lifetime of 10 seconds is not up. That result is kept.
          Story.do("let it finish", () =>
            Effect.gen(function* () {
              finishSlowPoll();
              expect(yield* Fiber.join(slowPoll!)).toBe(1);
            }),
          ),
          pollExpecting(2),
          pollExpecting(2),

          Story.advance("15 seconds"),
          startSlowPoll,
          pollExpecting(3),
          Story.do("cancel it", () => Fiber.interrupt(slowPoll!)),
          pollExpecting(4),

          // A stopped Worker request never releases, so its turn runs out.
          Story.advance("15 seconds"),
          startSlowPoll,
          pollExpecting(5),
          Story.advance("15 seconds"),
          pollExpecting(6),
          Story.do("end the stopped poll", () => Fiber.interrupt(slowPoll!)),
        );
      },
    );
  });
});
