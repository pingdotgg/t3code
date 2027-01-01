import { describe, expect, it } from "@effect/vitest";
import {
  RELAY_CLOUD_MINT_KEYS_PATH,
  RelayHookDeliveryProofPayload,
} from "@t3tools/contracts/relay";
import {
  readRelayJwtKeyId,
  RELAY_HOOK_DELIVERY_HEADER,
  RELAY_HOOK_DELIVERY_TYP,
  relayMintKeyFromPem,
  verifyRelayJwt,
} from "@t3tools/shared/relayJwt";
import * as Effect from "effect/Effect";

import * as HookForwarder from "../src/hooks/HookForwarder.ts";
import * as RelayRuntime from "../src/runtime.ts";
import * as Crypto from "../testkit/story/Crypto.ts";
import * as Story from "../testkit/story/Story.ts";

describe("Spec: Webhook Forwarding and Offline Hook Inbox", () => {
  it.effect(
    "forwards exact bytes, signed delivery proofs, filtered headers, upstream errors, size caps, rate limits, and redacts tokens from spans",
    () => {
      const story = Story.make({ name: "hooks-forwarding", recordSpans: true });
      const alice = Story.User.ref("user_hooks");
      const box = Story.Host.ref("env-hooks-1");
      const binaryBody = new Uint8Array([0, 255, 10, 13, 0x7b, 0x22, 0xc3, 0x28]);
      const secretToken = "tok%2Fen-super-secret";
      const seenRateKeys: Array<string> = [];

      const assertNoSecretInSpans = Story.expect("spans never contain hook secret", ({ ctx }) => {
        for (const span of ctx.spans) {
          expect(span.name).not.toContain("super-secret");
          for (const value of span.attributes.values()) {
            expect(String(value)).not.toContain("super-secret");
          }
        }
      });

      return story(
        Story.User.link(alice, box),
        Story.Host.respondWith(box, {
          onHook: () =>
            new Response('{"accepted":true}', {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
        }),
        Story.External.setRateLimit("allowHook", (key) => {
          seenRateKeys.push(key);
          return true;
        }),

        // 1. Exact binary bytes, query string, encoded token, filtered headers, and signed delivery JWT.
        Story.External.clearRecorded("spans"),
        Story.Hook.send(box, {
          hookId: "hook-1",
          token: secretToken,
          query: "a=1&b=two%20words",
          headers: {
            "content-type": "application/octet-stream",
            authorization: "Bearer sender-secret",
            "x-hub-signature-256": "sha256=abc",
            "x-t3-relay-delivery": "forged-jwt",
            "x-t3-relay-delivery-id": "forged-id",
            cookie: "session=1",
            "cf-connecting-ip": "1.2.3.4",
            "x-forwarded-for": "1.2.3.4",
            "x-real-ip": "1.2.3.4",
            "proxy-authorization": "Basic x",
            connection: "keep-alive",
          },
          body: binaryBody,
        }),
        Story.ok(),
        Story.expect("forwarded bytes, filtered headers, and valid delivery proof", (state) =>
          Effect.gen(function* () {
            const linked = state.getLinkedHost(box);
            const received = state.ctx.http.hostHookRequests.get(linked.hostname) ?? [];
            expect(received).toHaveLength(1);
            const sent = received[0]!;
            expect(sent.method).toBe("POST");
            expect(sent.url).toBe(
              `https://${linked.hostname}/api/hooks/hook-1/${secretToken}?a=1&b=two%20words`,
            );
            expect(Array.from(sent.bodyBytes)).toEqual(Array.from(binaryBody));
            expect(sent.headers.authorization).toBe("Bearer sender-secret");
            expect(sent.headers["x-hub-signature-256"]).toBe("sha256=abc");
            expect(sent.headers["content-type"]).toBe("application/octet-stream");
            for (const dropped of [
              "cookie",
              "cf-connecting-ip",
              "x-forwarded-for",
              "x-real-ip",
              "proxy-authorization",
              "connection",
              "host",
            ]) {
              expect(sent.headers[dropped]).toBeUndefined();
            }
            expect(sent.headers["x-t3-relay-delivery-id"]).not.toBe("forged-id");
            const claims = yield* verifyRelayJwt(RelayHookDeliveryProofPayload, {
              publicKey: state.ctx.config.cloudMintPublicKey,
              token: sent.headers["x-t3-relay-delivery"]!,
              typ: RELAY_HOOK_DELIVERY_TYP,
              issuer: Crypto.TEST_RELAY_ISSUER,
              audience: `t3-env:${box.id}`,
            }).pipe(Effect.provide(RelayRuntime.layerWebcrypto));
            expect(claims).toMatchObject({
              environmentId: box.id,
              hookId: "hook-1",
              deliveryId: sent.headers["x-t3-relay-delivery-id"],
              receivedAt: sent.headers["x-t3-relay-received-at"],
            });
            // Environments pick their verification key by this id once the relay rotates.
            const mintKey = yield* relayMintKeyFromPem(state.ctx.config.cloudMintPublicKey).pipe(
              Effect.provide(RelayRuntime.layerWebcrypto),
            );
            expect(yield* readRelayJwtKeyId(sent.headers["x-t3-relay-delivery"]!)).toBe(
              mintKey.kid,
            );
            const serverSpan = state.ctx.spans.find((s) => s.kind === "server");
            expect(serverSpan?.attributes.get("url.path")).toBe(
              `/v1/hooks/${linked.endpointKey}/hook-1/redacted`,
            );
          }),
        ),
        assertNoSecretInSpans,

        // Environments look up unknown key ids here; before any rotation there is nothing to follow.
        Story.do("list cloud mint key manifests", (state) =>
          state.http("GET", RELAY_CLOUD_MINT_KEYS_PATH),
        ),
        Story.status(200, { manifests: [] }),

        // An environment reports only for itself; "not yet" is the answer until the relay rotates.
        ...[box.id, "someone-else"].flatMap((id) => [
          Story.do(`report mint key readiness as ${id}`, (state) => {
            const linked = state.getLinkedHost(box);
            return state.http("POST", `/v1/environments/${id}/mint-key-readiness`, {
              headers: {
                authorization: `Bearer ${linked.environmentCredential}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({ generation: 1, keys: ["old", "new"] }),
            });
          }),
          id === "someone-else" ? Story.status(401) : Story.status(200, { manifests: [] }),
        ]),

        // Alternate router spellings also redact tokens from spans.
        ...[
          "/V1/Hooks/:key/hook-1/super-secret",
          "//v1/hooks/:key/hook-1/super-secret",
          "/v1/%68ooks/:key/hook-1/super-secret",
          "/v1/hooks/:key/hook-1/super-secret;x=1",
        ].flatMap((pathOverride) => [
          Story.External.clearRecorded("spans"),
          Story.Hook.send(box, { pathOverride, body: "{}" }),
          assertNoSecretInSpans,
        ]),

        // 2. Distinct tokens get hashed rate-limit buckets; rate-limited hook returns 429.
        Story.do("reset seen rate keys", () => {
          seenRateKeys.length = 0;
        }),
        Story.Hook.send(box, { token: "real-token", body: "{}" }),
        Story.Hook.send(box, { token: "guessed-token", body: "{}" }),
        Story.expect("two distinct sha256 rate keys", () => {
          expect(new Set(seenRateKeys).size).toBe(2);
          expect(seenRateKeys[0]).toMatch(/^[0-9a-f]{64}$/);
        }),
        Story.External.setRateLimit("allowHook", () => false),
        Story.Hook.send(box, { token: "real", body: "{}" }),
        Story.status(429),
        Story.External.setRateLimit("allowHook", () => true),

        // 3. Upstream errors pass through with sandbox CSP, nosniff, and stripped set-cookie.
        Story.Host.respondWith(box, {
          onHook: () =>
            new Response('{"error":"bad_signature"}', {
              status: 401,
              headers: { "content-type": "application/json", "set-cookie": "x=1" },
            }),
        }),
        Story.Hook.send(box, { method: "GET" }),
        Story.status(401, { error: "bad_signature" }),
        Story.header("content-type", "application/json"),
        Story.header("set-cookie", null),
        Story.header("access-control-allow-origin", null),
        Story.header("x-content-type-options", "nosniff"),
        Story.header("content-security-policy", "sandbox; default-src 'none'"),

        // 4. Rejects bodies > 1 MiB by content-length or when streamed; unknown key returns 404.
        Story.Hook.send(box, {
          headers: { "content-length": String(HookForwarder.RELAY_HOOK_MAX_BODY_BYTES + 1) },
          body: "x",
        }),
        Story.status(413),
        Story.Hook.send(box, { body: new Uint8Array(HookForwarder.RELAY_HOOK_MAX_BODY_BYTES + 1) }),
        Story.status(413, { error: "payload_too_large" }),
        Story.Hook.send(null, { endpointKeyOverride: "deadbeefdeadbeef", body: "{}" }),
        Story.status(404),
      );
    },
  );

  it.effect(
    "holds offline webhooks in real SQLite HookInboxStore only after opt-in, replays FIFO on wake, and isolates opt-out clearing",
    () => {
      const story = Story.make({ name: "hooks-offline-inbox" });
      const alice = Story.User.ref("user_held_hooks");
      const boxA = Story.Host.ref("env-hold-a");
      const boxB = Story.Host.ref("env-hold-b");
      let boxAStatus = 530;
      let heldProof: string | undefined;
      const claimsOf = (token: string | undefined) =>
        JSON.parse(Buffer.from(token?.split(".")[1] ?? "", "base64url").toString()) as {
          readonly deliveryId: string;
          readonly iat: number;
          readonly exp: number;
        };

      return story(
        Story.User.link(alice, boxA),
        Story.User.link(alice, boxB),
        Story.Host.respondWith(boxA, {
          onHook: () =>
            boxAStatus === 200
              ? new Response('{"ok":true}', { status: 200 })
              : new Response("", { status: boxAStatus }),
        }),
        Story.Host.respondWith(boxB, { onHook: () => new Response("", { status: 530 }) }),

        // Without opt-in, offline host acts as plain proxy (503, nothing held).
        Story.Hook.send(boxA, { body: "{}" }),
        Story.status(503),
        Story.expect("no inbox created before opt-in", (state) => {
          expect(state.ctx.hookInbox.stores.has(state.getLinkedHost(boxA).endpointKey!)).toBe(
            false,
          );
        }),

        // A planned restart holds without opting in, and only until its announced end.
        Story.do("boxA announces a planned restart", (state) =>
          state.http("POST", `/v1/environments/${boxA.id}/hooks/hold-for-restart`, {
            headers: {
              authorization: `Bearer ${state.getLinkedHost(boxA).environmentCredential}`,
              "content-type": "application/json",
            },
            body: '{"seconds":600}',
          }),
        ),
        Story.ok({ ok: true }),
        Story.Hook.send(boxA, { query: "seq=restart", body: "{}" }),
        Story.status(202),
        Story.Hook.send(boxB, { body: "{}" }),
        Story.status(503),
        Story.advance("10 minutes"),
        Story.Hook.send(boxA, { body: "{}" }),
        Story.status(503),
        Story.Host.setPreferences(boxA, { holdWebhooksWhileOffline: false }),
        Story.ok(),

        // Opt both hosts in to holding webhooks while offline.
        Story.Host.setPreferences(boxA, { holdWebhooksWhileOffline: true }),
        Story.ok({ holdWebhooksWhileOffline: true }),
        Story.Host.setPreferences(boxB, { holdWebhooksWhileOffline: true }),
        Story.ok({ holdWebhooksWhileOffline: true }),

        // All cloudflared offline statuses (502, 503, 504, 530) hold and answer 202.
        ...[502, 503, 504, 530].flatMap((offlineStatus) => [
          Story.do(`set boxA offline with ${offlineStatus}`, () => {
            boxAStatus = offlineStatus;
          }),
          Story.Hook.send(boxA, {
            token: "tok%2Fen",
            query: `seq=${offlineStatus}`,
            headers: {
              "x-sig": `sig-${offlineStatus}`,
              "x-t3-relay-delivery-id": "forged-delivery-id",
            },
            body: new Uint8Array([offlineStatus & 0xff, 42]),
          }),
          Story.status(202),
        ]),
        Story.Hook.send(boxB, { hookId: "hook-b", body: "b" }),
        Story.status(202),

        // Time passes, so a proof signed again at delivery differs from the held one.
        Story.advance("1 second"),
        // BoxA comes online, wakes its inbox, and draining delivers all 4 held webhooks FIFO.
        Story.do("bring boxA online and clear earlier failed attempts", (state) => {
          const attempts = state.ctx.http.hostHookRequests.get(state.getLinkedHost(boxA).hostname);
          heldProof = attempts?.find((req) => new URL(req.url).search === "?seq=502")?.headers[
            RELAY_HOOK_DELIVERY_HEADER
          ];
          boxAStatus = 200;
          state.ctx.http.hostHookRequests.set(state.getLinkedHost(boxA).hostname, []);
        }),
        Story.Host.wakeHooks(boxA),
        Story.ok({ pending: true }),
        Story.Hook.drainInbox(boxA),
        Story.expect("4 held webhooks delivered FIFO with fresh delivery headers", (state) => {
          const delivered =
            state.ctx.http.hostHookRequests.get(state.getLinkedHost(boxA).hostname) ?? [];
          expect(delivered).toHaveLength(4);
          expect(delivered.map((req) => new URL(req.url).search)).toEqual([
            "?seq=502",
            "?seq=503",
            "?seq=504",
            "?seq=530",
          ]);
          expect(delivered[0]?.headers["x-sig"]).toBe("sig-502");
          expect(delivered[0]?.headers["x-t3-relay-delivery-id"]).not.toBe("forged-delivery-id");
          expect(Array.from(delivered[0]!.bodyBytes)).toEqual([502 & 0xff, 42]);
          // The inbox signs the held request again with the current key.
          const sentProof = delivered[0]?.headers[RELAY_HOOK_DELIVERY_HEADER];
          expect(heldProof).toBeDefined();
          expect(sentProof).not.toBe(heldProof);
          const sent = claimsOf(sentProof);
          expect(sent.deliveryId).toBe(claimsOf(heldProof).deliveryId);
          // A short expiry would drop the delivery id on hosts whose clock runs fast.
          expect(sent.exp - sent.iat).toBe(25 * 60 * 60);
        }),

        // Opting boxA back out clears only boxA's inbox, leaving boxB untouched.
        Story.External.clearRecorded("hookInboxCleared"),
        Story.Host.setPreferences(boxA, { holdWebhooksWhileOffline: false }),
        Story.ok(),
        Story.expect("only boxA inbox cleared", (state) => {
          expect(state.ctx.hookInbox.clearedEndpoints).toEqual([
            state.getLinkedHost(boxA).endpointKey!,
          ]);
        }),
      );
    },
  );
});
