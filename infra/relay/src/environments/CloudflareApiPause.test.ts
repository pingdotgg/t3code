import type * as Cloudflare from "@alchemy.run/cloudflare";
import { describe, expect, it } from "@effect/vitest";
import type * as Alchemy from "alchemy";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as PGliteRelayDb from "../../testkit/PGliteRelayDb.ts";
import * as RelaySchema from "../persistence/schema.ts";
import * as RelayRuntime from "../runtime.ts";
import * as CloudflareApiPause from "./CloudflareApiPause.ts";
import * as ManagedEndpointProvider from "./ManagedEndpointProvider.ts";
import type * as ManagedTunnelBinding from "./ManagedTunnelBinding.ts";

const START_TIME = Date.parse("2026-08-01T12:00:00.000Z");

const fakeAlchemyContext = {} as Alchemy.BaseRuntimeContext;

describe("CloudflareApiPause and layerCloudflareClients gate", () => {
  it.effect(
    "records Cloudflare 429 pauses across isolates, short-circuits without hitting Cloudflare, caps Retry-After, and resumes after expiry",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START_TIME);
        const pglite = yield* PGliteRelayDb.makePgliteRelayDb;
        const baseLayer = Layer.mergeAll(
          pglite.layer,
          RelayRuntime.layerWebcrypto,
          CloudflareApiPause.layer.pipe(Layer.provide(pglite.layer)),
        );

        let cloudflareHits = 0;
        let failRateLimited = true;
        const rawTunnelClient = {
          get: (tunnelId: string) =>
            Effect.suspend(() => {
              cloudflareHits += 1;
              if (failRateLimited) {
                return Effect.fail({
                  _tag: "TooManyRequests",
                  status: 429,
                  retryAfter: Duration.seconds(45),
                });
              }
              return Effect.succeed({
                id: tunnelId,
                name: "t3coderelay-managedendpoint-dev-1234",
                status: "healthy",
                createdAt: "2026-08-01T00:00:00.000Z",
                connsInactiveAt: null,
                deletedAt: null,
              });
            }),
        } as unknown as ManagedTunnelBinding.ManagedTunnelClient;
        const rawDnsClient = {} as Cloudflare.DNS.ReadWriteDnsClient;

        const isolateA = ManagedEndpointProvider.layerCloudflareClients(
          rawTunnelClient,
          rawDnsClient,
          fakeAlchemyContext,
        ).pipe(Layer.provide(baseLayer));
        const isolateB = ManagedEndpointProvider.layerCloudflareClients(
          rawTunnelClient,
          rawDnsClient,
          fakeAlchemyContext,
        ).pipe(Layer.provide(baseLayer));

        // 1. A 429 fails immediately without retrying and persists the shared pause to Postgres.
        const firstErr = yield* Effect.flatMap(
          ManagedEndpointProvider.ManagedEndpointTunnelClient,
          (client) => client.get("tun-1"),
        ).pipe(Effect.flip, Effect.provide(isolateA));
        expect(firstErr._tag).toBe("ManagedEndpointTunnelClientError");
        expect(cloudflareHits).toBe(1);

        const pauseRows = yield* Effect.promise(() =>
          pglite.db.select().from(RelaySchema.relayUpstreamApiPauses),
        );
        expect(pauseRows).toEqual([{ api: "cloudflare", pausedUntilMs: START_TIME + 45_000 }]);

        // 2. Subsequent call on isolate A short-circuits without hitting Cloudflare.
        failRateLimited = false;
        const pausedA = yield* Effect.flatMap(
          ManagedEndpointProvider.ManagedEndpointTunnelClient,
          (client) => client.get("tun-1"),
        ).pipe(Effect.flip, Effect.provide(isolateA));
        expect(ManagedEndpointProvider.cloudflareRetryAfterMillis(pausedA)).toBe(45_000);
        expect(cloudflareHits).toBe(1);

        // 3. A brand-new isolate B reads the shared pause from Postgres and also short-circuits.
        const pausedB = yield* Effect.flatMap(
          ManagedEndpointProvider.ManagedEndpointTunnelClient,
          (client) => client.get("tun-1"),
        ).pipe(Effect.flip, Effect.provide(isolateB));
        expect(ManagedEndpointProvider.cloudflareRetryAfterMillis(pausedB)).toBe(45_000);
        expect(cloudflareHits).toBe(1);

        // 4. After 46 seconds, calls flow through to Cloudflare again.
        yield* TestClock.adjust("46 seconds");
        const recovered = yield* Effect.flatMap(
          ManagedEndpointProvider.ManagedEndpointTunnelClient,
          (client) => client.get("tun-1"),
        ).pipe(Effect.provide(isolateB));
        expect(recovered.id).toBe("tun-1");
        expect(cloudflareHits).toBe(2);
      }).pipe(Effect.scoped),
  );
});
