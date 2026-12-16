import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import * as RelayConfiguration from "../Config.ts";
import { managedEndpointTunnelNamePrefix } from "../deploymentConfig.ts";
import * as ManagedEndpointAllocations from "./ManagedEndpointAllocations.ts";
import * as ManagedEndpointProvider from "./ManagedEndpointProvider.ts";
import * as ManagedEndpointReaper from "./ManagedEndpointReaper.ts";

const prefix = managedEndpointTunnelNamePrefix("prod");
const downTunnels = Array.from({ length: 10 }, (_, index) => ({
  id: `tunnel-${index}`,
  name: `${prefix}${index.toString(16).padStart(16, "0")}`,
  status: "down",
  createdAt: "2026-01-01T00:00:00.000Z",
  connsInactiveAt: "2026-01-01T00:00:00.000Z",
}));

const config = {
  relayIssuer: "https://relay.test",
  apns: {
    environment: "sandbox",
    teamId: "team",
    keyId: "key",
    bundleId: "app",
    privateKey: Redacted.make("unused"),
  },
  fcmServiceAccount: Redacted.make("unused"),
  clerkSecretKey: Redacted.make("unused"),
  clerkPublishableKey: "unused",
  clerkJwtAudience: "unused",
  apnsDeliveryJobSigningSecret: Redacted.make("unused"),
  cloudMintPrivateKey: Redacted.make("unused"),
  cloudMintPublicKey: "unused",
  managedEndpointBaseDomain: "t3coderelay.test",
  managedEndpointNamespace: "prod",
  managedEndpointCleanupMode: "enabled",
  legacyManagedEndpointCleanupMode: "off",
} satisfies RelayConfiguration.RelayConfiguration["Service"];

function layerTest(released: Array<string>) {
  const tunnels = {
    // Cloudflare's filtered list over a large backlog takes about this long per page.
    list: (request: ManagedEndpointProvider.ManagedEndpointTunnelListRequest) =>
      Effect.sleep("15 seconds").pipe(
        Effect.as({
          result: request.status === "down" ? downTunnels : [],
          resultInfo: { totalCount: 1_000 },
        }),
      ),
  } as unknown as ManagedEndpointProvider.ManagedEndpointTunnelClient["Service"];
  const allocations = {
    listByTunnelNames: (names: ReadonlyArray<string>) =>
      Effect.succeed(
        downTunnels
          .filter((tunnel) => names.includes(tunnel.name))
          .map((tunnel) => ({
            userId: "user",
            environmentId: `env-${tunnel.id}`,
            hostname: `${tunnel.id}.t3coderelay.test`,
            tunnelId: tunnel.id,
            tunnelName: tunnel.name,
            dnsRecordId: "dns",
            readyAt: "2026-01-01T00:00:00.000Z",
            origin: null,
            updatedAt: "2026-01-01T00:00:00.000Z",
            generation: 1,
            tunnelReleasedAt: null,
            recoveryEnabled: true,
          })),
      ),
  } as unknown as ManagedEndpointAllocations.ManagedEndpointAllocations["Service"];
  const provider = {
    release: (input: { readonly expectedTunnelId?: string }) =>
      Effect.sync(() => {
        released.push(input.expectedTunnelId ?? "");
        return true;
      }),
  } as unknown as ManagedEndpointProvider.ManagedEndpointProvider["Service"];
  return ManagedEndpointReaper.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(RelayConfiguration.RelayConfiguration, config),
        Layer.succeed(ManagedEndpointProvider.ManagedEndpointTunnelClient, tunnels),
        Layer.succeed(ManagedEndpointAllocations.ManagedEndpointAllocations, allocations),
        Layer.succeed(ManagedEndpointProvider.ManagedEndpointProvider, provider),
      ),
    ),
  );
}

describe("managed endpoint reaper", () => {
  it.effect("deletes expired tunnels when each list page is slow", () => {
    const released: Array<string> = [];
    return Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-06-01T00:00:00.000Z"));
      const reaper = yield* ManagedEndpointReaper.ManagedEndpointReaper;
      const fiber = yield* Effect.forkChild(reaper.sweep);
      for (let step = 0; step < 10; step += 1) {
        yield* TestClock.adjust("15 seconds");
      }
      const result = yield* Fiber.join(fiber);

      expect(result.listRequests).toBe(10);
      expect(result.deleted).toBe(downTunnels.length);
      expect(released.toSorted()).toEqual(downTunnels.map((tunnel) => tunnel.id).toSorted());
    }).pipe(Effect.provide(layerTest(released)));
  });
});
