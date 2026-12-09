import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";

import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import * as RelayConfiguration from "../Config.ts";
import * as HeldHooks from "../hooks/HeldHooks.ts";
import { makePgliteRelayDb } from "../persistence/pgliteTestDb.ts";
import { relayEnvironmentLinks, relayManagedEndpointAllocations } from "../persistence/schema.ts";
import * as ManagedEndpointAllocations from "./ManagedEndpointAllocations.ts";
import * as ManagedEndpointProvider from "./ManagedEndpointProvider.ts";
import * as ManagedTunnelLimits from "./ManagedTunnelLimits.ts";

const config = RelayConfiguration.RelayConfiguration.of({
  relayIssuer: "https://relay.example.test",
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
  cloudMintPrivateKey: Redacted.make("cloud-private-key"),
  cloudMintPublicKey: "cloud-public-key",
  managedEndpointBaseDomain: "t3code.test",
  managedEndpointNamespace: "dev_julius",
});

interface TunnelCall {
  readonly operation:
    | "get"
    | "list"
    | "create"
    | "putConfiguration"
    | "getConfiguration"
    | "getToken"
    | "delete"
    | "disconnect";
  readonly input: unknown;
}

interface TunnelConfiguration {
  readonly ingress: ReadonlyArray<{
    readonly hostname?: string;
    readonly path?: string;
    readonly service: string;
  }>;
}

interface DnsCall {
  readonly operation: "listRecords" | "createRecord" | "updateRecord" | "deleteRecord";
  readonly input: unknown;
}

interface AllocationCall {
  readonly operation:
    | "get"
    | "reserve"
    | "recordTunnel"
    | "recordDns"
    | "markReady"
    | "claimRelease"
    | "claimDeprovision"
    | "removeClaimed";
  readonly input: unknown;
}

function allocationKey(input: { readonly userId: string; readonly environmentId: string }) {
  return `${input.userId}:${input.environmentId}`;
}

function makeTunnelClient(calls: TunnelCall[] = []) {
  return ManagedEndpointProvider.ManagedEndpointTunnelClient.of({
    get: (tunnelId) =>
      Effect.sync(() => {
        calls.push({ operation: "get", input: tunnelId });
        return {
          id: tunnelId,
          name: "managed-tunnel",
          status: "down",
          connsInactiveAt: "2026-06-01T00:00:00.000Z",
        };
      }),
    list: (request) =>
      Effect.sync(() => {
        calls.push({ operation: "list", input: request });
        return { result: [] };
      }),
    create: (request) =>
      Effect.sync(() => {
        calls.push({ operation: "create", input: request });
        return { id: "tunnel-id", name: request.name };
      }),
    putConfiguration: (tunnelId, tunnelConfig) =>
      Effect.sync(() => {
        calls.push({ operation: "putConfiguration", input: { tunnelId, tunnelConfig } });
      }),
    getConfiguration: (tunnelId) =>
      Effect.sync(() => {
        calls.push({ operation: "getConfiguration", input: tunnelId });
        return { ingress: [] };
      }),
    getToken: (tunnelId) =>
      Effect.sync(() => {
        calls.push({ operation: "getToken", input: tunnelId });
        return "connector-token";
      }),
    delete: (tunnelId) =>
      Effect.sync(() => {
        calls.push({ operation: "delete", input: tunnelId });
      }),
    disconnect: (tunnelId) =>
      Effect.sync(() => {
        calls.push({ operation: "disconnect", input: tunnelId });
      }),
  });
}

function makePersistentTunnelClient(
  calls: TunnelCall[] = [],
  configuration: { current: TunnelConfiguration | null } = { current: null },
) {
  let tunnel: { readonly id: string; readonly name: string } | null = null;
  return ManagedEndpointProvider.ManagedEndpointTunnelClient.of({
    get: (tunnelId) =>
      Effect.suspend(() => {
        calls.push({ operation: "get", input: tunnelId });
        return tunnel === null
          ? Effect.fail(
              new ManagedEndpointProvider.ManagedEndpointTunnelClientError({
                operation: "get",
                tunnelId,
                cause: { _tag: "NotFound" },
              }),
            )
          : Effect.succeed({
              ...tunnel,
              status: "down",
              connsInactiveAt: "2026-06-01T00:00:00.000Z",
            });
      }),
    list: (request) =>
      Effect.sync(() => {
        calls.push({ operation: "list", input: request });
        return { result: tunnel === null ? [] : [tunnel] };
      }),
    create: (request) =>
      Effect.sync(() => {
        calls.push({ operation: "create", input: request });
        tunnel = { id: "tunnel-id", name: request.name };
        return tunnel;
      }),
    putConfiguration: (tunnelId, tunnelConfig) =>
      Effect.sync(() => {
        calls.push({ operation: "putConfiguration", input: { tunnelId, tunnelConfig } });
        configuration.current = tunnelConfig;
      }),
    getConfiguration: (tunnelId: string) =>
      Effect.sync(() => {
        calls.push({ operation: "getConfiguration", input: tunnelId });
        return configuration.current ?? { ingress: [] };
      }),
    getToken: (tunnelId) =>
      Effect.sync(() => {
        calls.push({ operation: "getToken", input: tunnelId });
        return "connector-token";
      }),
    delete: (tunnelId) =>
      Effect.sync(() => {
        calls.push({ operation: "delete", input: tunnelId });
        tunnel = null;
      }),
    disconnect: (tunnelId) =>
      Effect.sync(() => {
        calls.push({ operation: "disconnect", input: tunnelId });
      }),
  });
}

function makeDnsClient(
  calls: DnsCall[] = [],
  records: ReadonlyArray<{ readonly id: string }> = [],
) {
  let currentRecords = [...records];
  return ManagedEndpointProvider.ManagedEndpointDnsClient.of({
    listRecords: (hostname) =>
      Effect.sync(() => {
        calls.push({ operation: "listRecords", input: hostname });
        return currentRecords;
      }),
    createRecord: (request) =>
      Effect.sync(() => {
        calls.push({ operation: "createRecord", input: request });
        const record = { id: "created-record-id" };
        currentRecords = [record];
        return record;
      }),
    updateRecord: (dnsRecordId, request) =>
      Effect.gen(function* () {
        calls.push({ operation: "updateRecord", input: { dnsRecordId, request } });
        if (!currentRecords.some((record) => record.id === dnsRecordId)) {
          return yield* new ManagedEndpointProvider.ManagedEndpointDnsClientError({
            operation: "update-record",
            hostname: request.name,
            dnsRecordId,
            cause: { _tag: "NotFound", dnsRecordId },
          });
        }
      }),
    deleteRecord: (dnsRecordId) =>
      Effect.sync(() => {
        calls.push({ operation: "deleteRecord", input: dnsRecordId });
        currentRecords = currentRecords.filter((record) => record.id !== dnsRecordId);
      }),
  });
}

function makeAllocations(calls: AllocationCall[] = []) {
  const allocations = new Map<string, ManagedEndpointAllocations.ManagedEndpointAllocation>();
  const recoveryEnabled = new Set<string>();
  let generation = 0;
  const mutate = (
    key: string,
    change: (
      allocation: ManagedEndpointAllocations.ManagedEndpointAllocation,
    ) => ManagedEndpointAllocations.ManagedEndpointAllocation,
  ) => {
    const allocation = allocations.get(key);
    if (allocation !== undefined) {
      allocations.set(key, {
        ...change(allocation),
        generation: allocation.generation + 1,
        updatedAt: `generation-${++generation}`,
      });
    }
  };
  return ManagedEndpointAllocations.ManagedEndpointAllocations.of({
    getByTunnelName: () => Effect.die("unused getByTunnelName"),
    get: (input) =>
      Effect.sync(() => {
        calls.push({ operation: "get", input });
        return allocations.get(allocationKey(input)) ?? null;
      }),
    reserve: (input) =>
      Effect.sync(() => {
        calls.push({ operation: "reserve", input });
        const allocation = allocations.get(allocationKey(input)) ?? {
          ...input,
          tunnelId: null,
          dnsRecordId: null,
          readyAt: null,
          origin: null,
          updatedAt: `generation-${++generation}`,
          generation: 0,
          tunnelReleasedAt: null,
          allocationId: "00000000-0000-4000-8000-0000000000b1",
        };
        allocations.set(allocationKey(input), allocation);
        return allocation;
      }),
    recordTunnel: (input) =>
      Effect.sync(() => {
        calls.push({ operation: "recordTunnel", input });
        const current = allocations.get(allocationKey(input));
        if (current?.generation !== input.generation) {
          return null;
        }
        mutate(allocationKey(input), (allocation) => ({
          ...allocation,
          tunnelId: input.tunnelId,
          tunnelReleasedAt: null,
          allocationId: "00000000-0000-4000-8000-0000000000b1",
          readyAt: allocation.tunnelId === input.tunnelId ? allocation.readyAt : null,
        }));
        return allocations.get(allocationKey(input))?.generation ?? null;
      }),
    recordDns: (input) =>
      Effect.sync(() => {
        calls.push({ operation: "recordDns", input });
        const current = allocations.get(allocationKey(input));
        if (current?.generation !== input.generation || current.tunnelId !== input.tunnelId) {
          return null;
        }
        mutate(allocationKey(input), (allocation) => ({
          ...allocation,
          dnsRecordId: input.dnsRecordId,
        }));
        return allocations.get(allocationKey(input))?.generation ?? null;
      }),
    markReady: (input) =>
      Effect.sync(() => {
        calls.push({ operation: "markReady", input });
        const current = allocations.get(allocationKey(input));
        if (current?.generation !== input.generation || current.tunnelId !== input.tunnelId) {
          return false;
        }
        mutate(allocationKey(input), (allocation) => ({
          ...allocation,
          readyAt: "2026-06-02T00:00:00.000Z",
          origin: input.origin,
        }));
        return true;
      }),
    enableRecovery: (input) =>
      Effect.sync(() => {
        const allocation = allocations.get(allocationKey(input));
        if (allocation?.tunnelId !== input.tunnelId) {
          return false;
        }
        recoveryEnabled.add(allocationKey(input));
        return true;
      }),
    listByTunnelNames: (tunnelNames) =>
      Effect.sync(() =>
        [...allocations.values()]
          .filter((allocation) => tunnelNames.includes(allocation.tunnelName))
          .map((allocation) => ({
            ...allocation,
            recoveryEnabled: recoveryEnabled.has(allocationKey(allocation)),
          })),
      ),
    claimRelease: (input) =>
      Effect.sync(() => {
        calls.push({ operation: "claimRelease", input });
        const allocation = allocations.get(allocationKey(input));
        if (
          allocation === undefined ||
          allocation.tunnelId !== input.tunnelId ||
          allocation.generation !== input.generation
        ) {
          return null;
        }
        mutate(allocationKey(input), (current) => ({
          ...current,
          ...(input.markReleased === true ? { tunnelReleasedAt: "2026-06-02T00:00:00.000Z" } : {}),
        }));
        return allocations.get(allocationKey(input))?.generation ?? null;
      }),
    withClaimedTunnel: (input, effect) =>
      Effect.suspend(() => {
        const current = allocations.get(allocationKey(input));
        return current?.tunnelId === input.tunnelId && current.generation === input.generation
          ? effect.pipe(
              Effect.asSome,
              Effect.onError(() =>
                Effect.sync(() => {
                  allocations.set(allocationKey(input), current);
                }),
              ),
            )
          : Effect.succeedNone;
      }),
    claimDeprovision: (input) =>
      Effect.sync(() => {
        calls.push({ operation: "claimDeprovision", input });
        const allocation = allocations.get(allocationKey(input));
        if (allocation === undefined || allocation.generation !== input.generation) {
          return null;
        }
        mutate(allocationKey(input), (current) => current);
        return allocations.get(allocationKey(input))?.generation ?? null;
      }),
    removeClaimed: (input) =>
      Effect.sync(() => {
        calls.push({ operation: "removeClaimed", input });
        const allocation = allocations.get(allocationKey(input));
        if (allocation === undefined || allocation.generation !== input.generation) {
          return false;
        }
        allocations.delete(allocationKey(input));
        return true;
      }),
  });
}

function makeTunnelLimits(
  calls: Array<{ readonly userId: string; readonly environmentId: string }> = [],
  result: ManagedTunnelLimits.ManagedTunnelLimitExceeded | null = null,
) {
  return ManagedTunnelLimits.ManagedTunnelLimits.of({
    withCapacity: (input, reserve) =>
      Effect.gen(function* () {
        calls.push(input);
        if (result !== null) {
          return yield* result;
        }
        return yield* reserve;
      }),
    getOverride: () => Effect.die("unused"),
  });
}

function layerProvider(
  tunnelClient = makeTunnelClient(),
  dnsClient = makeDnsClient(),
  allocations = makeAllocations(),
  tunnelLimits = makeTunnelLimits(),
) {
  return ManagedEndpointProvider.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provide(RelayConfiguration.layer(config)),
    Layer.provide(ManagedEndpointProvider.layerTunnelClient(tunnelClient)),
    Layer.provide(ManagedEndpointProvider.layerDnsClient(dnsClient)),
    Layer.provide(
      Layer.succeed(ManagedEndpointAllocations.ManagedEndpointAllocations, allocations),
    ),
    Layer.provide(Layer.succeed(ManagedTunnelLimits.ManagedTunnelLimits, tunnelLimits)),
  );
}

const MANAGED_ENDPOINT_HASHES: Record<string, string> = {
  "user_ABC:env_ABC": "d101ac68108a423e",
  "user_ABC:env_shared": "d7e6356aaf8863aa",
  "user_DEF:env_shared": "a2fc84ac1b8c1c35",
};

function expectedManagedEndpointHash(environmentId: string, userId: string): string {
  const hash = MANAGED_ENDPOINT_HASHES[`${userId}:${environmentId}`];
  if (hash === undefined) throw new Error(`No pinned hash for ${userId}:${environmentId}`);
  return hash;
}

function expectedManagedHostname(environmentId: string, userId = "user_ABC"): string {
  return `dev-julius-${expectedManagedEndpointHash(environmentId, userId)}.t3code.test`;
}

function expectedManagedTunnelName(environmentId: string, userId = "user_ABC"): string {
  return `t3coderelay-managedendpoint-dev-julius-${expectedManagedEndpointHash(environmentId, userId)}`;
}

describe("ManagedEndpointProvider", () => {
  it.effect("tears down only the allocation a target names, and never under an active link", () =>
    Effect.gen(function* () {
      const { db, layer } = yield* makePgliteRelayDb;
      const allocations = yield* Effect.service(
        ManagedEndpointAllocations.ManagedEndpointAllocations,
      ).pipe(Effect.provide(ManagedEndpointAllocations.layer.pipe(Layer.provide(layer))));
      const tunnelCalls: Array<TunnelCall> = [];
      const provider = yield* Effect.service(ManagedEndpointProvider.ManagedEndpointProvider).pipe(
        Effect.provide(layerProvider(makeTunnelClient(tunnelCalls), makeDnsClient(), allocations)),
      );
      const key = { userId: "user_ABC", environmentId: "env_ABC" };
      const reserve = (tunnelId: string) =>
        Effect.promise(() =>
          db.insert(relayManagedEndpointAllocations).values({
            ...key,
            hostname: `${tunnelId}.example.test`,
            tunnelId,
            tunnelName: tunnelId,
            generation: 3,
            createdAt: "2026-06-01T00:00:00.000Z",
            updatedAt: "2026-06-01T00:00:00.000Z",
          }),
        );
      const current = Effect.flatMap(allocations.get(key), Effect.fromNullishOr);
      const deprovision = (target: ManagedEndpointProvider.ManagedEndpointDeprovisionTarget) =>
        provider.deprovision({ ...key, target, forceDisconnect: true, requireNoActiveLink: true });

      yield* reserve("removed-tunnel");
      const stale = yield* current;
      yield* Effect.promise(() => db.delete(relayManagedEndpointAllocations));
      // Reserved again at the same generation: only the allocation id differs.
      yield* reserve("current-tunnel");
      const fresh = yield* current;
      expect(fresh.generation).toBe(stale.generation);
      expect(yield* deprovision(stale)).toBe(false);
      expect(yield* deprovision({ ...fresh, generation: fresh.generation - 1 })).toBe(false);

      yield* Effect.promise(() =>
        db.insert(relayEnvironmentLinks).values({
          ...key,
          environmentPublicKey: "key",
          endpointHttpBaseUrl: "https://current-tunnel.example.test/",
          endpointWsBaseUrl: "wss://current-tunnel.example.test/ws",
          endpointProviderKind: "cloudflare_tunnel",
          createdAt: "2026-06-01T00:00:00.000Z",
          updatedAt: "2026-06-01T00:00:00.000Z",
        }),
      );
      expect(yield* deprovision(fresh)).toBe(false);
      expect(tunnelCalls).toEqual([]);
      expect(yield* current).toEqual(fresh);

      yield* Effect.promise(() =>
        db.update(relayEnvironmentLinks).set({ revokedAt: "2026-06-01T00:01:00.000Z" }),
      );
      expect(yield* deprovision(fresh)).toBe(true);
      expect(tunnelCalls).toEqual([{ operation: "delete", input: "current-tunnel" }]);
      expect(yield* allocations.get(key)).toBeNull();
    }).pipe(Effect.scoped),
  );

  it.effect("provisions a Cloudflare tunnel endpoint and connector token", () => {
    const tunnelCalls: TunnelCall[] = [];
    const dnsCalls: DnsCall[] = [];
    const allocationCalls: AllocationCall[] = [];

    return Effect.gen(function* () {
      const hostname = expectedManagedHostname("env_ABC");
      const provider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
      const result = yield* provider.provision({
        userId: "user_ABC",
        environmentId: "env_ABC",
        origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
      });

      expect(result).toEqual({
        endpoint: {
          httpBaseUrl: `https://${hostname}/`,
          wsBaseUrl: `wss://${hostname}/ws`,
          providerKind: "cloudflare_tunnel",
        },
        runtime: {
          providerKind: "cloudflare_tunnel",
          connectorToken: "connector-token",
          tunnelId: "tunnel-id",
          tunnelName: expectedManagedTunnelName("env_ABC"),
        },
      });
      // Removal and re-link find this environment's held-webhook inbox without an allocation.
      const derived = yield* ManagedEndpointProvider.managedEndpointTunnelNameFor({
        namespace: "dev_julius",
        userId: "user_ABC",
        environmentId: "env_ABC",
      });
      expect(HeldHooks.endpointKeyForTunnelName("dev_julius", derived.tunnelName)).toBe(
        HeldHooks.endpointKeyForTunnelName("dev_julius", expectedManagedTunnelName("env_ABC")),
      );
      expect(dnsCalls).toEqual([
        { operation: "listRecords", input: hostname },
        {
          operation: "createRecord",
          input: {
            type: "CNAME",
            name: hostname,
            content: "tunnel-id.cfargotunnel.com",
            ttl: 1,
            proxied: true,
          },
        },
      ]);
      expect(tunnelCalls.map((call) => call.operation)).toEqual([
        "list",
        "create",
        "putConfiguration",
        "getToken",
      ]);
      expect(tunnelCalls[2]?.input).toMatchObject({
        tunnelConfig: {
          ingress: [
            {
              hostname,
              service: "http://127.0.0.1:3773",
            },
            { service: "http_status:404" },
          ],
        },
      });
      expect(tunnelCalls[0]?.input).toEqual({
        name: expectedManagedTunnelName("env_ABC"),
        isDeleted: false,
      });
      expect(allocationCalls.map((call) => call.operation)).toEqual([
        "reserve",
        "recordTunnel",
        "recordDns",
        "markReady",
      ]);
    }).pipe(
      Effect.provide(
        layerProvider(
          makeTunnelClient(tunnelCalls),
          makeDnsClient(dnsCalls),
          makeAllocations(allocationCalls),
        ),
      ),
    );
  });

  it.effect("refuses to provision past the managed tunnel limit without side effects", () => {
    const tunnelCalls: TunnelCall[] = [];
    const dnsCalls: DnsCall[] = [];
    const allocationCalls: AllocationCall[] = [];
    const exceeded = new ManagedTunnelLimits.ManagedTunnelLimitExceeded({
      userId: "user_ABC",
      environmentId: "env_ABC",
      maxTunnels: 10,
      activeTunnels: 10,
    });

    return Effect.gen(function* () {
      const provider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
      const error = yield* Effect.flip(
        provider.provision({
          userId: "user_ABC",
          environmentId: "env_ABC",
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        }),
      );

      expect(error).toBe(exceeded);
      expect(tunnelCalls).toEqual([]);
      expect(dnsCalls).toEqual([]);
      expect(allocationCalls).toEqual([]);
    }).pipe(
      Effect.provide(
        layerProvider(
          makeTunnelClient(tunnelCalls),
          makeDnsClient(dnsCalls),
          makeAllocations(allocationCalls),
          makeTunnelLimits([], exceeded),
        ),
      ),
    );
  });

  it.effect("rejects non-loopback managed endpoint origins before calling Cloudflare", () => {
    const dnsCalls: DnsCall[] = [];

    return Effect.gen(function* () {
      const provider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
      const result = yield* Effect.result(
        provider.provision({
          userId: "user_ABC",
          environmentId: "env_ABC",
          origin: { localHttpHost: "192.168.1.10", localHttpPort: 3773 },
        }),
      );

      expect(dnsCalls).toHaveLength(0);
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure).toMatchObject({
          _tag: "ManagedEndpointOriginNotAllowed",
          userId: "user_ABC",
          environmentId: "env_ABC",
          host: "192.168.1.10",
          port: 3773,
        });
      }
    }).pipe(Effect.provide(layerProvider(makeTunnelClient(), makeDnsClient(dnsCalls))));
  });

  it.effect("reuses checkpointed resources when provisioning is retried", () => {
    const tunnelCalls: TunnelCall[] = [];
    const dnsCalls: DnsCall[] = [];
    const allocationCalls: AllocationCall[] = [];
    const layer = layerProvider(
      makePersistentTunnelClient(tunnelCalls),
      makeDnsClient(dnsCalls),
      makeAllocations(allocationCalls),
    );

    return Effect.gen(function* () {
      const provider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
      const request = {
        userId: "user_ABC",
        environmentId: "env_ABC",
        origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
      } as const;
      yield* provider.provision(request);
      yield* provider.provision(request);

      expect(tunnelCalls.map((call) => call.operation)).toEqual([
        "list",
        "create",
        "putConfiguration",
        "getToken",
        "list",
        "putConfiguration",
        "getToken",
      ]);
      expect(dnsCalls.map((call) => call.operation)).toEqual([
        "listRecords",
        "createRecord",
        "updateRecord",
      ]);
      expect(allocationCalls.map((call) => call.operation)).toEqual([
        "reserve",
        "recordTunnel",
        "recordDns",
        "markReady",
        "reserve",
        "recordTunnel",
        "recordDns",
        "markReady",
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("recovers a ready tunnel for the same origin with only reads", () => {
    const tunnelCalls: TunnelCall[] = [];
    const dnsCalls: DnsCall[] = [];
    const allocationCalls: AllocationCall[] = [];
    const layer = layerProvider(
      makePersistentTunnelClient(tunnelCalls),
      makeDnsClient(dnsCalls),
      makeAllocations(allocationCalls),
    );

    return Effect.gen(function* () {
      const provider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
      const request = {
        userId: "user_ABC",
        environmentId: "env_ABC",
        origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
      } as const;
      const provisioned = yield* provider.provision(request);
      tunnelCalls.length = 0;
      dnsCalls.length = 0;
      allocationCalls.length = 0;

      const recovered = yield* provider.provision({ ...request, reuseReadyTunnel: true });

      expect(recovered).toEqual(provisioned);
      expect(tunnelCalls.map((call) => call.operation)).toEqual(["get", "getToken"]);
      expect(dnsCalls).toEqual([]);
      expect(allocationCalls.map((call) => call.operation)).toEqual(["reserve"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("fully provisions a recovery when the ready tunnel cannot be reused", () => {
    const tunnelCalls: TunnelCall[] = [];
    const tunnelClient = makePersistentTunnelClient(tunnelCalls);
    const layer = layerProvider(tunnelClient);

    return Effect.gen(function* () {
      const provider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
      const request = {
        userId: "user_ABC",
        environmentId: "env_ABC",
        origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        reuseReadyTunnel: true,
      } as const;
      yield* provider.provision(request);

      tunnelCalls.length = 0;
      yield* provider.provision({
        ...request,
        origin: { localHttpHost: "127.0.0.1", localHttpPort: 3774 },
      });
      expect(tunnelCalls.map((call) => call.operation)).toEqual([
        "list",
        "putConfiguration",
        "getToken",
      ]);

      yield* tunnelClient.delete("tunnel-id");
      tunnelCalls.length = 0;
      yield* provider.provision({
        ...request,
        origin: { localHttpHost: "127.0.0.1", localHttpPort: 3774 },
      });
      expect(tunnelCalls.map((call) => call.operation)).toEqual([
        "get",
        "list",
        "create",
        "putConfiguration",
        "getToken",
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "deprovisions checkpointed DNS and tunnel resources before removing the allocation",
    () => {
      const tunnelCalls: TunnelCall[] = [];
      const dnsCalls: DnsCall[] = [];
      const allocationCalls: AllocationCall[] = [];
      const layer = layerProvider(
        makePersistentTunnelClient(tunnelCalls),
        makeDnsClient(dnsCalls),
        makeAllocations(allocationCalls),
      );

      return Effect.gen(function* () {
        const provider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
        const key = { userId: "user_ABC", environmentId: "env_ABC" } as const;
        yield* provider.provision({
          ...key,
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        });
        yield* provider.deprovision(key);

        expect(dnsCalls.map((call) => call.operation)).toEqual([
          "listRecords",
          "createRecord",
          "deleteRecord",
        ]);
        expect(tunnelCalls.map((call) => call.operation)).toEqual([
          "list",
          "create",
          "putConfiguration",
          "getToken",
          "delete",
        ]);
        expect(allocationCalls.map((call) => call.operation)).toEqual([
          "reserve",
          "recordTunnel",
          "recordDns",
          "markReady",
          "get",
          "claimDeprovision",
          "removeClaimed",
        ]);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("does not deprovision an allocation superseded by a concurrent relink", () => {
    const tunnelCalls: TunnelCall[] = [];
    const dnsCalls: DnsCall[] = [];
    const allocationCalls: AllocationCall[] = [];
    const layer = layerProvider(
      makePersistentTunnelClient(tunnelCalls),
      makeDnsClient(dnsCalls),
      makeAllocations(allocationCalls),
    );

    return Effect.gen(function* () {
      const provider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
      const key = { userId: "user_ABC", environmentId: "env_ABC" } as const;
      const request = {
        ...key,
        origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
      } as const;
      yield* provider.provision(request);
      const unlinkTarget = yield* provider.prepareDeprovision(key);
      expect(unlinkTarget).not.toBeNull();
      if (unlinkTarget === null) {
        return;
      }

      yield* provider.provision(request);
      const tunnelCallCount = tunnelCalls.length;
      const dnsCallCount = dnsCalls.length;
      const allocationCallCount = allocationCalls.length;

      yield* provider.deprovision({ ...key, target: unlinkTarget });

      expect(tunnelCalls).toHaveLength(tunnelCallCount);
      expect(dnsCalls).toHaveLength(dnsCallCount);
      expect(allocationCalls.slice(allocationCallCount).map((call) => call.operation)).toEqual([
        "claimDeprovision",
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("releases the tunnel while keeping the allocation, DNS record, and hostname", () => {
    const tunnelCalls: TunnelCall[] = [];
    const dnsCalls: DnsCall[] = [];
    const allocationCalls: AllocationCall[] = [];
    const layer = layerProvider(
      makePersistentTunnelClient(tunnelCalls),
      makeDnsClient(dnsCalls),
      makeAllocations(allocationCalls),
    );

    return Effect.gen(function* () {
      const provider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
      const key = { userId: "user_ABC", environmentId: "env_ABC" } as const;
      const origin = { localHttpHost: "127.0.0.1", localHttpPort: 3773 } as const;
      const first = yield* provider.provision({ ...key, origin });
      const released = yield* provider.release(key);
      const second = yield* provider.provision({ ...key, origin });

      expect(released).toBe(true);
      expect(second.endpoint).toEqual(first.endpoint);
      expect(tunnelCalls.map((call) => call.operation)).toEqual([
        "list",
        "create",
        "putConfiguration",
        "getToken",
        "delete",
        "list",
        "create",
        "putConfiguration",
        "getToken",
      ]);
      expect(dnsCalls.map((call) => call.operation)).toEqual([
        "listRecords",
        "createRecord",
        "updateRecord",
      ]);
      const claims = allocationCalls.filter((call) => call.operation === "claimRelease");
      expect(claims.map((call) => (call.input as { markReleased?: boolean }).markReleased)).toEqual(
        [undefined, undefined],
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("marks the release on the claim that deletes the tunnel when asked", () => {
    const allocations = makeAllocations();
    const layer = layerProvider(makePersistentTunnelClient(), makeDnsClient(), allocations);

    return Effect.gen(function* () {
      const provider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
      const key = { userId: "user_ABC", environmentId: "env_ABC" } as const;
      yield* provider.provision({
        ...key,
        origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
      });
      expect(yield* provider.release({ ...key, markReleased: true })).toBe(true);
      expect((yield* allocations.get(key))?.tunnelReleasedAt).toBe("2026-06-02T00:00:00.000Z");
    }).pipe(Effect.provide(layer));
  });

  it.effect("keeps the tunnel alive when a concurrent provision outdates the release claim", () => {
    const tunnelCalls: TunnelCall[] = [];
    const allocations = makeAllocations();
    const outdated = ManagedEndpointAllocations.ManagedEndpointAllocations.of({
      ...allocations,
      claimRelease: () => Effect.succeed(null),
    });
    const layer = layerProvider(makePersistentTunnelClient(tunnelCalls), makeDnsClient(), outdated);

    return Effect.gen(function* () {
      const provider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
      const key = { userId: "user_ABC", environmentId: "env_ABC" } as const;
      yield* provider.provision({
        ...key,
        origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
      });
      const released = yield* provider.release(key);

      expect(released).toBe(false);
      expect(tunnelCalls.map((call) => call.operation)).toEqual([
        "list",
        "create",
        "putConfiguration",
        "getToken",
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("asks for recovery when the recorded tunnel was deleted", () => {
    const tunnelCalls: TunnelCall[] = [];
    const layer = layerProvider(makePersistentTunnelClient(tunnelCalls));

    return Effect.gen(function* () {
      const provider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
      const key = { userId: "user_ABC", environmentId: "env_ABC" } as const;
      const origin = { localHttpHost: "127.0.0.1", localHttpPort: 3773 } as const;
      const provisioned = yield* provider.provision({ ...key, origin });
      expect(yield* provider.release(key)).toBe(true);

      expect(
        yield* provider.reconcileOrigin({
          ...key,
          tunnelId: provisioned.runtime.tunnelId!,
          origin,
          endpoint: provisioned.endpoint,
        }),
      ).toBe("recovery_required");
    }).pipe(Effect.provide(layer));
  });

  it.effect("updates Cloudflare ingress once when the registered port changes", () => {
    const tunnelCalls: TunnelCall[] = [];
    const layer = layerProvider(makePersistentTunnelClient(tunnelCalls));

    return Effect.gen(function* () {
      const provider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
      const key = { userId: "user_ABC", environmentId: "env_ABC" } as const;
      const provisioned = yield* provider.provision({
        ...key,
        origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
      });
      tunnelCalls.length = 0;

      expect(
        yield* provider.reconcileOrigin({
          ...key,
          tunnelId: provisioned.runtime.tunnelId!,
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 4884 },
          endpoint: provisioned.endpoint,
        }),
      ).toBe("ready");
      expect(tunnelCalls).toEqual([
        { operation: "get", input: "tunnel-id" },
        {
          operation: "putConfiguration",
          input: {
            tunnelId: "tunnel-id",
            tunnelConfig: {
              ingress: [
                {
                  hostname: expectedManagedHostname("env_ABC"),
                  service: "http://127.0.0.1:4884",
                },
                { service: "http_status:404" },
              ],
            },
          },
        },
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("keeps a tunnel that reconnects before scheduled deletion", () => {
    const tunnelCalls: TunnelCall[] = [];
    const tunnelClient = ManagedEndpointProvider.ManagedEndpointTunnelClient.of({
      ...makePersistentTunnelClient(tunnelCalls),
      get: (tunnelId) =>
        Effect.succeed({
          id: tunnelId,
          name: expectedManagedTunnelName("env_ABC"),
          status: "healthy",
          connsInactiveAt: null,
        }),
    });
    const layer = layerProvider(tunnelClient, makeDnsClient(), makeAllocations());

    return Effect.gen(function* () {
      const provider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
      const key = { userId: "user_ABC", environmentId: "env_ABC" } as const;
      yield* provider.provision({
        ...key,
        origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
      });

      expect(
        yield* provider.release({
          ...key,
          expectedTunnelId: "tunnel-id",
          expectedStatus: "down",
          expectedInactiveBefore: "2026-06-01T00:05:00.000Z",
        }),
      ).toBe(false);
      expect(tunnelCalls.map((call) => call.operation)).not.toContain("delete");
    }).pipe(Effect.provide(layer));
  });

  it.effect("reports a tunnel with an attached connector as not released", () => {
    const persistent = makePersistentTunnelClient();
    const tunnelClient = ManagedEndpointProvider.ManagedEndpointTunnelClient.of({
      ...persistent,
      delete: (tunnelId) =>
        Effect.fail(
          new ManagedEndpointProvider.ManagedEndpointTunnelClientError({
            operation: "delete",
            tunnelId,
            cause: {
              _tag: "BadRequest",
              code: 1022,
              message:
                "This tunnel has active connections. Please stop all cloudflared replicas, or wait a few minutes for connections to close, then try again.",
            },
          }),
        ),
    });
    const allocations = makeAllocations();
    const layer = layerProvider(tunnelClient, makeDnsClient(), allocations);

    return Effect.gen(function* () {
      const provider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
      const key = { userId: "user_ABC", environmentId: "env_ABC" } as const;
      yield* provider.provision({
        ...key,
        origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
      });
      expect(yield* provider.release({ ...key, markReleased: true })).toBe(false);
      expect((yield* allocations.get(key))?.tunnelReleasedAt).toBeNull();
      expect((yield* persistent.get("tunnel-id")).id).toBe("tunnel-id");
    }).pipe(Effect.provide(layer));
  });

  it.effect("drops a live host's connectors only when deprovisioning is forced", () => {
    const tunnelCalls: TunnelCall[] = [];
    const persistent = makePersistentTunnelClient(tunnelCalls);
    let connected = true;
    const tunnelClient = ManagedEndpointProvider.ManagedEndpointTunnelClient.of({
      ...persistent,
      delete: (tunnelId) =>
        connected
          ? Effect.fail(
              new ManagedEndpointProvider.ManagedEndpointTunnelClientError({
                operation: "delete",
                tunnelId,
                cause: {
                  _tag: "BadRequest",
                  code: 1022,
                  message:
                    "This tunnel has active connections. Please stop all cloudflared replicas, or wait a few minutes for connections to close, then try again.",
                },
              }),
            )
          : persistent.delete(tunnelId),
      disconnect: (tunnelId) =>
        persistent.disconnect(tunnelId).pipe(
          Effect.andThen(
            Effect.sync(() => {
              connected = false;
            }),
          ),
        ),
    });
    const allocations = makeAllocations();
    const layer = layerProvider(tunnelClient, makeDnsClient(), allocations);

    return Effect.gen(function* () {
      const provider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
      const key = { userId: "user_ABC", environmentId: "env_ABC" } as const;
      yield* provider.provision({
        ...key,
        origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
      });

      const unforced = yield* Effect.flip(provider.deprovision(key));
      expect(unforced.stage).toBe("delete-tunnel");
      expect(tunnelCalls.some((call) => call.operation === "disconnect")).toBe(false);

      expect(yield* provider.deprovision({ ...key, forceDisconnect: true })).toBe(true);
      expect(
        tunnelCalls
          .filter((call) => call.operation === "disconnect" || call.operation === "delete")
          .map((call) => call.operation),
      ).toEqual(["disconnect", "delete"]);
      expect(yield* allocations.get(key)).toBeNull();
    }).pipe(Effect.provide(layer));
  });

  it.effect("keeps the allocation when tunnel cleanup fails so unlink can retry", () => {
    const allocationCalls: AllocationCall[] = [];
    const tunnelCalls: TunnelCall[] = [];
    let deleteAttempts = 0;
    const failure = new ManagedEndpointProvider.ManagedEndpointTunnelClientError({
      operation: "delete",
      tunnelId: "tunnel-id",
      cause: "Cloudflare tunnel deletion failed",
    });
    const tunnels = makePersistentTunnelClient(tunnelCalls);
    const tunnelClient = ManagedEndpointProvider.ManagedEndpointTunnelClient.of({
      ...tunnels,
      delete: (tunnelId) =>
        Effect.gen(function* () {
          tunnelCalls.push({ operation: "delete", input: tunnelId });
          deleteAttempts++;
          if (deleteAttempts === 1) {
            return yield* failure;
          }
        }),
    });
    const layer = layerProvider(tunnelClient, makeDnsClient(), makeAllocations(allocationCalls));

    return Effect.gen(function* () {
      const provider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
      const key = { userId: "user_ABC", environmentId: "env_ABC" } as const;
      yield* provider.provision({
        ...key,
        origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
      });
      const first = yield* Effect.result(provider.deprovision(key));
      expect(first._tag).toBe("Failure");
      if (first._tag === "Failure") {
        expect(first.failure).toMatchObject({
          _tag: "ManagedEndpointDeprovisioningFailed",
          stage: "delete-tunnel",
          userId: key.userId,
          environmentId: key.environmentId,
          tunnelId: "tunnel-id",
        });
        expect(first.failure.cause).toBe(failure);
      }
      yield* provider.deprovision(key);

      expect(allocationCalls.map((call) => call.operation)).toEqual([
        "reserve",
        "recordTunnel",
        "recordDns",
        "markReady",
        "get",
        "claimDeprovision",
        "get",
        "claimDeprovision",
        "removeClaimed",
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect.each(["NotFound"])(
    "treats deleted remote resources as deprovisioned (%s)",
    (dnsErrorTag) => {
      const allocationCalls: AllocationCall[] = [];
      const notFound = { _tag: "NotFound" } as const;
      const tunnelClient = ManagedEndpointProvider.ManagedEndpointTunnelClient.of({
        ...makeTunnelClient(),
        delete: () =>
          Effect.fail(
            new ManagedEndpointProvider.ManagedEndpointTunnelClientError({
              operation: "delete",
              tunnelId: "tunnel-id",
              cause: notFound,
            }),
          ),
      });
      const dnsClient = ManagedEndpointProvider.ManagedEndpointDnsClient.of({
        ...makeDnsClient(),
        deleteRecord: () =>
          Effect.fail(
            new ManagedEndpointProvider.ManagedEndpointDnsClientError({
              operation: "delete-record",
              dnsRecordId: "created-record-id",
              cause: { _tag: dnsErrorTag },
            }),
          ),
      });
      const layer = layerProvider(tunnelClient, dnsClient, makeAllocations(allocationCalls));

      return Effect.gen(function* () {
        const provider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
        const key = { userId: "user_ABC", environmentId: "env_ABC" } as const;
        yield* provider.provision({
          ...key,
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        });
        yield* provider.deprovision(key);

        expect(allocationCalls.map((call) => call.operation)).toContain("removeClaimed");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("scopes managed endpoint resources by user", () => {
    const tunnelCalls: TunnelCall[] = [];

    return Effect.gen(function* () {
      const provider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
      yield* provider.provision({
        userId: "user_ABC",
        environmentId: "env_shared",
        origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
      });
      yield* provider.provision({
        userId: "user_DEF",
        environmentId: "env_shared",
        origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
      });

      expect(
        tunnelCalls.filter((call) => call.operation === "list").map((call) => call.input),
      ).toEqual([
        { name: expectedManagedTunnelName("env_shared", "user_ABC"), isDeleted: false },
        { name: expectedManagedTunnelName("env_shared", "user_DEF"), isDeleted: false },
      ]);
    }).pipe(Effect.provide(layerProvider(makeTunnelClient(tunnelCalls))));
  });
});
