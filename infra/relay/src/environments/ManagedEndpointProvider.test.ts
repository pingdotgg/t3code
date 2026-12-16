import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";

import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import * as RelayConfiguration from "../Config.ts";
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

  it.effect("releases the tunnel and DNS record but keeps the allocation and hostname", () => {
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
        "deleteRecord",
        "updateRecord",
        "listRecords",
        "createRecord",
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

const NOW = "2026-06-02T12:00:00.000Z";
const ORIGIN = { localHttpHost: "127.0.0.1", localHttpPort: 3773 } as const;

/** One Cloudflare account and zone: tunnels with a connection status, and a capped record count. */
function makeCloudflare(input: {
  readonly dnsQuota: number;
  readonly tunnelLimit?: number;
  /** Holds eviction scans until this many have started, so they all see the same tunnels. */
  readonly evictionScans?: number;
  /** Tunnel deletes fail as if the account were paused after a 429. */
  readonly rateLimitDeletes?: boolean;
  /** Record deletes that time out, by record id. */
  readonly failRecordDeletes?: ReadonlySet<string>;
  /** Record deletes fail as if the account were paused after a 429. */
  readonly rateLimitRecordDeletes?: boolean;
}) {
  const scansStarted = Deferred.makeUnsafe<void>();
  let scans = 0;
  const tunnels = new Map<string, ManagedEndpointProvider.ManagedEndpointTunnel & { id: string }>();
  const records = new Map<string, string>();
  const deletedTunnels: string[] = [];
  // Lookups of a tunnel that is already gone: an eviction that chose a victim someone else freed.
  const missedLookups: string[] = [];
  let quotaRefusals = 0;
  let created = 0;
  const cloudflareError = (code: number, message: string) => ({
    _tag: "UnknownCloudflareError",
    code,
    message,
  });
  const tunnelClient = ManagedEndpointProvider.ManagedEndpointTunnelClient.of({
    get: (tunnelId) =>
      Effect.suspend(() => {
        const tunnel = tunnels.get(tunnelId);
        if (tunnel === undefined) missedLookups.push(tunnelId);
        return tunnel === undefined
          ? Effect.fail(
              new ManagedEndpointProvider.ManagedEndpointTunnelClientError({
                operation: "get",
                tunnelId,
                cause: { _tag: "NotFound" },
              }),
            )
          : Effect.succeed(tunnel);
      }),
    list: (request) =>
      Effect.suspend(() => {
        const result = [...tunnels.values()].filter(
          (tunnel) =>
            (request.name === undefined || tunnel.name === request.name) &&
            (request.includePrefix === undefined ||
              tunnel.name?.startsWith(request.includePrefix)) &&
            (request.status === undefined || tunnel.status === request.status),
        );
        if (request.status !== "down" || input.evictionScans === undefined) {
          return Effect.succeed({ result });
        }
        if (++scans >= input.evictionScans) Deferred.doneUnsafe(scansStarted, Effect.void);
        return Deferred.await(scansStarted).pipe(Effect.as({ result }));
      }),
    create: (request) =>
      Effect.suspend(() => {
        if (input.tunnelLimit !== undefined && tunnels.size >= input.tunnelLimit) {
          return Effect.fail(
            new ManagedEndpointProvider.ManagedEndpointTunnelClientError({
              operation: "create",
              tunnelName: request.name,
              cause: cloudflareError(1013, "You have reached the maximum number of tunnels"),
            }),
          );
        }
        const tunnel = { id: `tunnel-${++created}`, name: request.name, status: "inactive" };
        tunnels.set(tunnel.id, tunnel);
        return Effect.succeed(tunnel);
      }),
    putConfiguration: () => Effect.void,
    getConfiguration: () => Effect.succeed({ ingress: [] }),
    getToken: (tunnelId) => Effect.succeed(`token-${tunnelId}`),
    delete: (tunnelId) =>
      Effect.suspend(() => {
        if (input.rateLimitDeletes === true) {
          return Effect.fail(
            new ManagedEndpointProvider.ManagedEndpointTunnelClientError({
              operation: "delete",
              tunnelId,
              cause: new ManagedEndpointProvider.CloudflareApiPaused({ retryAfterMillis: 30_000 }),
            }),
          );
        }
        if (tunnels.get(tunnelId)?.status === "healthy") {
          return Effect.fail(
            new ManagedEndpointProvider.ManagedEndpointTunnelClientError({
              operation: "delete",
              tunnelId,
              cause: { message: "Cannot delete tunnel because it has active connections" },
            }),
          );
        }
        tunnels.delete(tunnelId);
        deletedTunnels.push(tunnelId);
        return Effect.void;
      }),
    disconnect: () => Effect.void,
  });
  const dnsClient = ManagedEndpointProvider.ManagedEndpointDnsClient.of({
    listRecords: (hostname) =>
      Effect.sync(() =>
        [...records].filter(([, name]) => name === hostname).map(([id]) => ({ id })),
      ),
    createRecord: (request) =>
      Effect.yieldNow.pipe(
        Effect.flatMap(() => {
          if (records.size >= input.dnsQuota) {
            quotaRefusals += 1;
            return Effect.fail(
              new ManagedEndpointProvider.ManagedEndpointDnsClientError({
                operation: "create-record",
                hostname: request.name,
                cause: cloudflareError(81045, "Record quota exceeded."),
              }),
            );
          }
          const id = `record-${request.name}`;
          records.set(id, request.name);
          return Effect.succeed({ id });
        }),
      ),
    updateRecord: (dnsRecordId, request) =>
      records.has(dnsRecordId)
        ? Effect.void
        : Effect.fail(
            new ManagedEndpointProvider.ManagedEndpointDnsClientError({
              operation: "update-record",
              hostname: request.name,
              dnsRecordId,
              cause: { _tag: "NotFound" },
            }),
          ),
    deleteRecord: (dnsRecordId) =>
      input.rateLimitRecordDeletes === true
        ? Effect.fail(
            new ManagedEndpointProvider.ManagedEndpointDnsClientError({
              operation: "delete-record",
              dnsRecordId,
              cause: new ManagedEndpointProvider.CloudflareApiPaused({ retryAfterMillis: 30_000 }),
            }),
          )
        : input.failRecordDeletes?.has(dnsRecordId) === true
          ? Effect.fail(
              new ManagedEndpointProvider.ManagedEndpointDnsClientError({
                operation: "delete-record",
                dnsRecordId,
                cause: { _tag: "TimeoutError" },
              }),
            )
          : records.delete(dnsRecordId)
            ? Effect.void
            : Effect.fail(
                new ManagedEndpointProvider.ManagedEndpointDnsClientError({
                  operation: "delete-record",
                  dnsRecordId,
                  cause: { _tag: "NotFound" },
                }),
              ),
  });
  const setStatus = (tunnelId: string, status: "healthy" | "down", connsInactiveAt?: string) => {
    const tunnel = tunnels.get(tunnelId);
    if (tunnel !== undefined)
      tunnels.set(tunnelId, { ...tunnel, status, connsInactiveAt: connsInactiveAt ?? null });
  };
  return {
    tunnelClient,
    dnsClient,
    tunnels,
    records,
    deletedTunnels,
    missedLookups,
    setStatus,
    quotaRefusals: () => quotaRefusals,
  };
}

describe("ManagedEndpointProvider capacity eviction", () => {
  const link = (environmentId: string) => ({ userId: "user_ABC", environmentId, origin: ORIGIN });

  /** Links each environment, leaving it down since the given time, with recovery as listed. */
  const seed = Effect.fnUntraced(function* (
    cloudflare: ReturnType<typeof makeCloudflare>,
    allocations: ManagedEndpointAllocations.ManagedEndpointAllocations["Service"],
    endpoints: ReadonlyArray<{
      readonly environmentId: string;
      readonly downSince?: string;
      readonly recovery?: boolean;
    }>,
  ) {
    const provider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
    const tunnelIds = new Map<string, string>();
    for (const endpoint of endpoints) {
      const { runtime } = yield* provider.provision(link(endpoint.environmentId));
      const tunnelId = runtime.tunnelId!;
      tunnelIds.set(endpoint.environmentId, tunnelId);
      if (endpoint.recovery !== false) {
        yield* allocations.enableRecovery({
          userId: "user_ABC",
          environmentId: endpoint.environmentId,
          tunnelId,
          environmentPublicKey: "key",
          origin: ORIGIN,
        });
      }
      cloudflare.setStatus(
        tunnelId,
        endpoint.downSince === undefined ? "healthy" : "down",
        endpoint.downSince,
      );
    }
    return tunnelIds;
  });

  const layerFor = (
    cloudflare: ReturnType<typeof makeCloudflare>,
    allocations: ManagedEndpointAllocations.ManagedEndpointAllocations["Service"],
  ) => layerProvider(cloudflare.tunnelClient, cloudflare.dnsClient, allocations);

  it.effect("evicts the endpoint down longest when the zone is out of DNS records", () => {
    const cloudflare = makeCloudflare({ dnsQuota: 3 });
    const allocations = makeAllocations();
    return Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.makeUnsafe(NOW).epochMilliseconds);
      const provider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
      const seeded = yield* seed(cloudflare, allocations, [
        { environmentId: "env_recent", downSince: "2026-06-02T09:00:00.000Z" },
        { environmentId: "env_oldest", downSince: "2026-05-20T00:00:00.000Z" },
        { environmentId: "env_up" },
      ]);

      const result = yield* provider.provision(link("env_new"));

      const evicted = seeded.get("env_oldest")!;
      expect(result.runtime.tunnelId).toBeDefined();
      expect(cloudflare.deletedTunnels).toEqual([evicted]);
      expect(cloudflare.records.size).toBe(3);
      // The link stays: the evicted host recreates both on its next wake.
      const victim = yield* allocations.get({ userId: "user_ABC", environmentId: "env_oldest" });
      expect(victim?.tunnelId).toBe(evicted);
      const recovered = yield* provider.provision({
        ...link("env_oldest"),
        reuseReadyTunnel: true,
      });
      expect(recovered.endpoint.httpBaseUrl).toBe(`https://${victim?.hostname}/`);
      expect(cloudflare.deletedTunnels).toEqual([evicted, seeded.get("env_recent")]);
    }).pipe(Effect.provide(layerFor(cloudflare, allocations)));
  });

  it.effect("gives concurrent links different victims", () => {
    const cloudflare = makeCloudflare({ dnsQuota: 3, evictionScans: 2 });
    const allocations = makeAllocations();
    return Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.makeUnsafe(NOW).epochMilliseconds);
      const provider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
      const seeded = yield* seed(cloudflare, allocations, [
        { environmentId: "env_a", downSince: "2026-05-01T00:00:00.000Z" },
        { environmentId: "env_b", downSince: "2026-05-02T00:00:00.000Z" },
        { environmentId: "env_c", downSince: "2026-05-03T00:00:00.000Z" },
      ]);

      const results = yield* Effect.all(
        [provider.provision(link("env_new_1")), provider.provision(link("env_new_2"))],
        { concurrency: "unbounded" },
      );

      expect(results.map((result) => result.runtime.tunnelId)).toHaveLength(2);
      expect(new Set(cloudflare.deletedTunnels)).toEqual(
        new Set([seeded.get("env_a"), seeded.get("env_b")]),
      );
      expect(cloudflare.deletedTunnels).toHaveLength(2);
      expect(cloudflare.missedLookups).toEqual([]);
      expect(cloudflare.tunnels.has(seeded.get("env_c")!)).toBe(true);
      expect(cloudflare.records.size).toBe(3);
    }).pipe(Effect.provide(layerFor(cloudflare, allocations)));
  });

  it.effect("fails with a capacity reason when no endpoint can be evicted", () => {
    const cloudflare = makeCloudflare({ dnsQuota: 3 });
    const allocations = makeAllocations();
    return Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.makeUnsafe(NOW).epochMilliseconds);
      const provider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
      yield* seed(cloudflare, allocations, [
        { environmentId: "env_up" },
        // A host without recovery could never come back.
        { environmentId: "env_legacy", downSince: "2026-05-01T00:00:00.000Z", recovery: false },
        // Down for less than the grace period: probably restarting.
        { environmentId: "env_restarting", downSince: "2026-06-02T11:58:00.000Z" },
      ]);

      const failure = yield* Effect.flip(provider.provision(link("env_new")));

      expect(failure).toMatchObject({
        _tag: "ManagedEndpointProvisioningFailed",
        stage: "ensure-dns-record",
        reason: "cloudflare-capacity-full",
      });
      expect(cloudflare.deletedTunnels).toEqual([]);
      expect(cloudflare.records.size).toBe(3);
    }).pipe(Effect.provide(layerFor(cloudflare, allocations)));
  });

  it.effect("evicts an idle endpoint when the account is out of tunnels", () => {
    const cloudflare = makeCloudflare({ dnsQuota: 100, tunnelLimit: 2 });
    const allocations = makeAllocations();
    return Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.makeUnsafe(NOW).epochMilliseconds);
      const provider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
      const seeded = yield* seed(cloudflare, allocations, [
        { environmentId: "env_up" },
        { environmentId: "env_idle", downSince: "2026-05-01T00:00:00.000Z" },
      ]);

      yield* provider.provision(link("env_new"));

      expect(cloudflare.deletedTunnels).toEqual([seeded.get("env_idle")]);
      expect(cloudflare.tunnels.size).toBe(2);
    }).pipe(Effect.provide(layerFor(cloudflare, allocations)));
  });

  it.effect("takes one victim per scan when a DNS delete fails", () => {
    const cloudflare = makeCloudflare({
      dnsQuota: 3,
      failRecordDeletes: new Set([`record-${expectedManagedHostname("env_ABC")}`]),
    });
    const allocations = makeAllocations();
    return Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.makeUnsafe(NOW).epochMilliseconds);
      const provider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
      const seeded = yield* seed(cloudflare, allocations, [
        { environmentId: "env_ABC", downSince: "2026-05-01T00:00:00.000Z" },
        { environmentId: "env_next", downSince: "2026-05-02T00:00:00.000Z" },
        { environmentId: "env_up" },
      ]);

      yield* provider.provision(link("env_new"));

      // The timed-out delete may have worked, so the link retried before taking another victim.
      expect(cloudflare.quotaRefusals()).toBe(2);
      expect(cloudflare.deletedTunnels).toEqual([seeded.get("env_ABC"), seeded.get("env_next")]);
    }).pipe(Effect.provide(layerFor(cloudflare, allocations)));
  });

  it.effect("keeps a paused DNS delete as the cause", () => {
    const cloudflare = makeCloudflare({ dnsQuota: 2, rateLimitRecordDeletes: true });
    const allocations = makeAllocations();
    return Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.makeUnsafe(NOW).epochMilliseconds);
      const provider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
      const seeded = yield* seed(cloudflare, allocations, [
        { environmentId: "env_a", downSince: "2026-05-01T00:00:00.000Z" },
        { environmentId: "env_b", downSince: "2026-05-02T00:00:00.000Z" },
      ]);

      const failure = yield* Effect.flip(provider.provision(link("env_new")));

      expect(ManagedEndpointProvider.cloudflareRetryAfterMillis(failure)).toBe(30_000);
      expect(cloudflare.deletedTunnels).toEqual([seeded.get("env_a")]);
    }).pipe(Effect.provide(layerFor(cloudflare, allocations)));
  });

  it.effect("takes the next victim when the first one's record was already gone", () => {
    const cloudflare = makeCloudflare({ dnsQuota: 3 });
    const allocations = makeAllocations();
    return Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.makeUnsafe(NOW).epochMilliseconds);
      const provider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
      const seeded = yield* seed(cloudflare, allocations, [
        { environmentId: "env_ABC", downSince: "2026-05-01T00:00:00.000Z" },
        { environmentId: "env_next", downSince: "2026-05-02T00:00:00.000Z" },
        { environmentId: "env_up" },
      ]);
      // Something else took the record and a different endpoint filled the slot.
      cloudflare.records.delete(`record-${expectedManagedHostname("env_ABC")}`);
      cloudflare.records.set("record-other", "other.t3code.test");

      yield* provider.provision(link("env_new"));

      expect(cloudflare.deletedTunnels).toEqual([seeded.get("env_ABC"), seeded.get("env_next")]);
      // Freeing the first victim's tunnel alone did not count, so one scan took the next one too.
      expect(cloudflare.quotaRefusals()).toBe(1);
    }).pipe(Effect.provide(layerFor(cloudflare, allocations)));
  });

  it.effect("stops evicting during a Cloudflare pause and keeps the pause as the cause", () => {
    const cloudflare = makeCloudflare({ dnsQuota: 2, rateLimitDeletes: true });
    const allocations = makeAllocations();
    return Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.makeUnsafe(NOW).epochMilliseconds);
      const provider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
      yield* seed(cloudflare, allocations, [
        { environmentId: "env_a", downSince: "2026-05-01T00:00:00.000Z" },
        { environmentId: "env_b", downSince: "2026-05-02T00:00:00.000Z" },
      ]);
      const claimsBefore = (yield* allocations.get({ userId: "user_ABC", environmentId: "env_b" }))
        ?.generation;

      const failure = yield* Effect.flip(provider.provision(link("env_new")));

      expect(ManagedEndpointProvider.cloudflareRetryAfterMillis(failure)).toBe(30_000);
      // The second candidate was never claimed.
      expect(
        (yield* allocations.get({ userId: "user_ABC", environmentId: "env_b" }))?.generation,
      ).toBe(claimsBefore);
    }).pipe(Effect.provide(layerFor(cloudflare, allocations)));
  });

  it.effect("a sweep frees the DNS record of a tunnel that is already gone", () => {
    const cloudflare = makeCloudflare({ dnsQuota: 3 });
    const allocations = makeAllocations();
    return Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.makeUnsafe(NOW).epochMilliseconds);
      const provider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
      const seeded = yield* seed(cloudflare, allocations, [
        { environmentId: "env_ABC", downSince: "2026-05-01T00:00:00.000Z" },
      ]);
      const tunnelId = seeded.get("env_ABC")!;
      cloudflare.tunnels.delete(tunnelId);

      const released = yield* provider.release({
        userId: "user_ABC",
        environmentId: "env_ABC",
        expectedTunnelId: tunnelId,
        expectedInactiveBefore: NOW,
        expectedStatus: "down",
      });

      expect(released).toBe(true);
      expect(cloudflare.records.size).toBe(0);
    }).pipe(Effect.provide(layerFor(cloudflare, allocations)));
  });
});
