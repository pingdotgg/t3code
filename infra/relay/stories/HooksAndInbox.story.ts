import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import { RelayHookDeliveryProofPayload } from "@t3tools/contracts/relay";
import { RELAY_HOOK_DELIVERY_TYP, verifyRelayJwt } from "@t3tools/shared/relayJwt";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import { managedEndpointTunnelNamePrefix } from "../src/deploymentConfig.ts";
import * as HookForwarder from "../src/hooks/HookForwarder.ts";
import * as RelayRuntime from "../src/runtime.ts";
import {
  make,
  makeTestHost,
  TEST_NAMESPACE,
  TEST_RELAY_ISSUER,
  type RecordedExternalRequest,
} from "../testkit/RelayStory.ts";

const START_TIME = Date.parse("2026-07-01T12:00:00.000Z");

const encodeBody = (body: unknown) => JSON.stringify(body);

const endpointKeyFromTunnelName = (tunnelName: string): string => {
  const prefix = managedEndpointTunnelNamePrefix(TEST_NAMESPACE);
  if (!tunnelName.startsWith(prefix)) {
    throw new Error(`Unexpected tunnel name '${tunnelName}'`);
  }
  return tunnelName.slice(prefix.length);
};

describe("Webhook forwarding and offline hook inbox stories", () => {
  it.effect(
    "forwards exact bytes, signed delivery proofs, filtered headers, upstream errors, size caps, rate limits, and redacts tokens from spans",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START_TIME);
        const spans: Array<Tracer.NativeSpan> = [];
        const tracer = Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            spans.push(span);
            return span;
          },
        });
        const story = yield* make().pipe(Effect.provideService(Tracer.Tracer, tracer));
        const user = story.clerk.addUser("user_hooks");
        const host = makeTestHost(EnvironmentId.make("env-hooks-1"));
        const linked = yield* story.linkEnvironment(user, host);
        const hostname = new URL(linked.endpoint.httpBaseUrl).hostname;
        const endpointKey = endpointKeyFromTunnelName(linked.endpointRuntime!.tunnelName!);

        const received: Array<RecordedExternalRequest> = [];
        story.http.registerHost(hostname, host, {
          onHook: (req) => {
            received.push(req);
            return new Response('{"accepted":true}', {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          },
        });

        const seenRateKeys: Array<string> = [];
        story.rateLimits.allowHook = (key) => {
          seenRateKeys.push(key);
          return true;
        };

        // 1. Exact binary bytes, query string, encoded token, filtered headers, and signed delivery JWT replacing forged headers.
        spans.length = 0;
        const binaryBody = new Uint8Array([0, 255, 10, 13, 0x7b, 0x22, 0xc3, 0x28]);
        const secretToken = "tok%2Fen-super-secret";
        const res = yield* story.fetch(
          `/v1/hooks/${endpointKey}/hook-1/${secretToken}?a=1&b=two%20words`,
          {
            method: "POST",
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
          },
        );
        expect(res.status).toBe(200);
        expect(received).toHaveLength(1);
        const sent = received[0]!;
        expect(sent.method).toBe("POST");
        expect(sent.url).toBe(
          `https://${hostname}/api/hooks/hook-1/${secretToken}?a=1&b=two%20words`,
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
        const deliveryClaims = yield* verifyRelayJwt(RelayHookDeliveryProofPayload, {
          publicKey: story.config.cloudMintPublicKey,
          token: sent.headers["x-t3-relay-delivery"]!,
          typ: RELAY_HOOK_DELIVERY_TYP,
          issuer: TEST_RELAY_ISSUER,
          audience: `t3-env:${host.environmentId}`,
        }).pipe(Effect.provide(RelayRuntime.layerWebcrypto));
        expect(deliveryClaims).toMatchObject({
          environmentId: host.environmentId,
          hookId: "hook-1",
          deliveryId: sent.headers["x-t3-relay-delivery-id"],
          receivedAt: sent.headers["x-t3-relay-received-at"],
        });

        // Token never appears anywhere in recorded spans, including alternate router spellings.
        const assertNoSecretInSpans = () => {
          for (const span of spans) {
            expect(span.name).not.toContain("super-secret");
            for (const value of span.attributes.values()) {
              expect(String(value)).not.toContain("super-secret");
            }
          }
        };
        assertNoSecretInSpans();
        const serverSpan = spans.find((span) => span.kind === "server");
        expect(serverSpan?.attributes.get("url.path")).toBe(
          `/v1/hooks/${endpointKey}/hook-1/redacted`,
        );
        for (const altPath of [
          `/V1/Hooks/${endpointKey}/hook-1/super-secret`,
          `//v1/hooks/${endpointKey}/hook-1/super-secret`,
          `/v1/%68ooks/${endpointKey}/hook-1/super-secret`,
          `/v1/hooks/${endpointKey}/hook-1/super-secret;x=1`,
        ]) {
          spans.length = 0;
          yield* story.fetch(altPath, { method: "POST", body: "{}" });
          assertNoSecretInSpans();
        }

        // 2. Wrong token gets its own hashed rate-limit bucket; rate-limited hook returns 429 without calling upstream.
        seenRateKeys.length = 0;
        yield* story.fetch(`/v1/hooks/${endpointKey}/hook-1/real-token`, {
          method: "POST",
          body: "{}",
        });
        yield* story.fetch(`/v1/hooks/${endpointKey}/hook-1/guessed-token`, {
          method: "POST",
          body: "{}",
        });
        expect(new Set(seenRateKeys).size).toBe(2);
        expect(seenRateKeys[0]).toMatch(/^[0-9a-f]{64}$/);

        story.rateLimits.allowHook = () => false;
        const rateLimited = yield* story.fetch(`/v1/hooks/${endpointKey}/hook-1/real`, {
          method: "POST",
          body: "{}",
        });
        expect(rateLimited.status).toBe(429);
        story.rateLimits.allowHook = () => true;

        // 3. Upstream status, body, and content-type pass through with sandbox CSP, nosniff, and stripped set-cookie.
        story.http.registerHost(hostname, host, {
          onHook: () =>
            new Response('{"error":"bad_signature"}', {
              status: 401,
              headers: { "content-type": "application/json", "set-cookie": "x=1" },
            }),
        });
        const upstreamErr = yield* story.fetch(`/v1/hooks/${endpointKey}/hook-1/tok`, {
          method: "GET",
        });
        expect(upstreamErr.status).toBe(401);
        expect(upstreamErr.headers.get("content-type")).toBe("application/json");
        expect(upstreamErr.headers.get("set-cookie")).toBeNull();
        expect(upstreamErr.headers.get("access-control-allow-origin")).toBeNull();
        expect(upstreamErr.headers.get("x-content-type-options")).toBe("nosniff");
        expect(upstreamErr.headers.get("content-security-policy")).toBe(
          "sandbox; default-src 'none'",
        );
        expect(yield* Effect.promise(() => upstreamErr.text())).toBe('{"error":"bad_signature"}');

        // 4. Rejects bodies > 1 MiB both by content-length and when streamed.
        const byLength = yield* story.fetch(`/v1/hooks/${endpointKey}/hook-1/tok`, {
          method: "POST",
          headers: { "content-length": String(HookForwarder.RELAY_HOOK_MAX_BODY_BYTES + 1) },
          body: "x",
        });
        expect(byLength.status).toBe(413);

        const oversized = new Uint8Array(HookForwarder.RELAY_HOOK_MAX_BODY_BYTES + 1);
        const streamed = yield* story.json(`/v1/hooks/${endpointKey}/hook-1/tok`, {
          method: "POST",
          body: oversized,
        });
        expect(streamed.status).toBe(413);
        expect(streamed.body).toEqual({ error: "payload_too_large" });

        // 5. Unknown endpoint key returns 404 without forwarding.
        const unknown = yield* story.fetch("/v1/hooks/deadbeefdeadbeef/hook-1/tok", {
          method: "POST",
          body: "{}",
        });
        expect(unknown.status).toBe(404);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "holds offline webhooks in real SQLite HookInboxStore only after opt-in, replays on wake, and isolates opt-out clearing",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START_TIME);
        const story = yield* make();
        const user = story.clerk.addUser("user_held_hooks");
        const hostA = makeTestHost(EnvironmentId.make("env-hold-a"));
        const hostB = makeTestHost(EnvironmentId.make("env-hold-b"));
        const linkedA = yield* story.linkEnvironment(user, hostA);
        const linkedB = yield* story.linkEnvironment(user, hostB);
        const hostnameA = new URL(linkedA.endpoint.httpBaseUrl).hostname;
        const hostnameB = new URL(linkedB.endpoint.httpBaseUrl).hostname;
        const keyA = endpointKeyFromTunnelName(linkedA.endpointRuntime!.tunnelName!);
        const keyB = endpointKeyFromTunnelName(linkedB.endpointRuntime!.tunnelName!);

        let hostAStatus = 530;
        const deliveredA: Array<RecordedExternalRequest> = [];
        story.http.registerHost(hostnameA, hostA, {
          onHook: (req) => {
            if (hostAStatus !== 200) {
              return new Response("", { status: hostAStatus });
            }
            deliveredA.push(req);
            return new Response('{"ok":true}', { status: 200 });
          },
        });
        story.http.registerHost(hostnameB, hostB, {
          onHook: () => new Response("", { status: 530 }),
        });

        // 1. Without opt-in, an unreachable host stays a plain proxy (returns 503, nothing held).
        const plainRes = yield* story.fetch(`/v1/hooks/${keyA}/hook-1/tok`, {
          method: "POST",
          body: "{}",
        });
        expect(plainRes.status).toBe(503);
        expect(story.hookInbox.stores.has(keyA)).toBe(false);

        // 2. Opt both hosts in via POST /v1/environments/:id/link-preferences.
        for (const [host, linked] of [
          [hostA, linkedA],
          [hostB, linkedB],
        ] as const) {
          const prefRes = yield* story.json(
            `/v1/environments/${host.environmentId}/link-preferences`,
            {
              method: "POST",
              headers: {
                authorization: `Bearer ${linked.environmentCredential}`,
                "content-type": "application/json",
              },
              body: encodeBody({ holdWebhooksWhileOffline: true }),
            },
          );
          expect(prefRes.status).toBe(200);
          expect(prefRes.body).toEqual({ holdWebhooksWhileOffline: true });
        }

        // 3. All cloudflared offline statuses (502, 503, 504, 530) hold the request and answer 202.
        for (const status of [502, 503, 504, 530]) {
          hostAStatus = status;
          const heldRes = yield* story.fetch(`/v1/hooks/${keyA}/hook-1/tok%2Fen?seq=${status}`, {
            method: "POST",
            headers: {
              "x-sig": `sig-${status}`,
              "x-t3-relay-delivery-id": "forged-delivery-id",
            },
            body: new Uint8Array([status & 0xff, 42]),
          });
          expect(heldRes.status).toBe(202);
        }
        // Hold one on hostB too so we can prove opt-out isolation.
        expect(
          (yield* story.fetch(`/v1/hooks/${keyB}/hook-b/tok`, { method: "POST", body: "b" }))
            .status,
        ).toBe(202);

        // 4. HostA comes back online, wakes its inbox, and draining delivers all 4 held webhooks FIFO with fresh delivery headers.
        hostAStatus = 200;
        const wakeRes = yield* story.json(`/v1/environments/${hostA.environmentId}/hooks/wake`, {
          method: "POST",
          headers: { authorization: `Bearer ${linkedA.environmentCredential}` },
        });
        expect(wakeRes.status).toBe(200);
        expect(wakeRes.body).toEqual({ pending: true });

        yield* story.drainHookInbox(keyA);
        expect(deliveredA).toHaveLength(4);
        expect(deliveredA.map((req) => new URL(req.url).search)).toEqual([
          "?seq=502",
          "?seq=503",
          "?seq=504",
          "?seq=530",
        ]);
        expect(deliveredA[0]?.headers["x-sig"]).toBe("sig-502");
        expect(deliveredA[0]?.headers["x-t3-relay-delivery-id"]).not.toBe("forged-delivery-id");
        expect(Array.from(deliveredA[0]!.bodyBytes)).toEqual([502 & 0xff, 42]);

        // 5. Opting hostA back out clears ONLY keyA, leaving keyB untouched.
        story.hookInbox.clearedEndpoints.length = 0;
        const optOutRes = yield* story.json(
          `/v1/environments/${hostA.environmentId}/link-preferences`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${linkedA.environmentCredential}`,
              "content-type": "application/json",
            },
            body: encodeBody({ holdWebhooksWhileOffline: false }),
          },
        );
        expect(optOutRes.status).toBe(200);
        expect(story.hookInbox.clearedEndpoints).toEqual([keyA]);
      }).pipe(Effect.scoped),
  );
});
