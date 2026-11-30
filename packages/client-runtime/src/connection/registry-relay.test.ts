import { EnvironmentId, ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts";
import type { RelayEnvironmentStatusResponse } from "@t3tools/contracts/relay";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ClientCapabilities from "../platform/capabilities.ts";
import * as Persistence from "../platform/persistence.ts";
import * as RelayEnvironmentDiscovery from "../relay/discovery.ts";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
} from "./catalog.ts";
import * as Connectivity from "./connectivity.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import * as ConnectionDriver from "./driver.ts";
import { watchDiscoveredCompatibility } from "./layer.ts";
import { BearerConnectionTarget, RelayConnectionTarget } from "./model.ts";
import * as ConnectionProfileStore from "./profileStore.ts";
import { PullRequestRoutingPermissions } from "./pullRequestRoutingPermissions.ts";
import * as EnvironmentRegistry from "./registry.ts";
import * as ConnectionWakeups from "./wakeups.ts";

const relay = new RelayConnectionTarget({
  environmentId: EnvironmentId.make("recovered-relay"),
  label: "Recovered host",
});
const secondRelay = new RelayConnectionTarget({
  environmentId: EnvironmentId.make("second-relay"),
  label: "Second host",
});

const registryLayer = EnvironmentRegistry.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      Layer.mock(Persistence.ConnectionTargetStore)({
        list: Effect.succeed([relay, secondRelay]),
        listDisabled: Effect.succeed([relay.environmentId, secondRelay.environmentId]),
      }),
      Layer.mock(Persistence.ConnectionRegistrationStore)({
        register: () => Effect.void,
        setRoutes: () => Effect.void,
      }),
      Layer.mock(Persistence.EnvironmentCacheStore)({}),
      Layer.mock(Persistence.EnvironmentOwnedDataCleanup)({}),
      Layer.mock(ConnectionProfileStore.ConnectionProfileStore)({ get: () => Effect.succeedNone }),
      ConnectionCredentialStore.layerMemory(),
      Layer.mock(PullRequestRoutingPermissions)({ forget: () => Effect.void }),
      Connectivity.layer({ status: Effect.succeed("online"), changes: Stream.never }),
      ConnectionWakeups.layer({ changes: Stream.never }),
      Layer.mock(ConnectionDriver.ConnectionDriver)({}),
      Layer.mock(ClientCapabilities.SshEnvironmentGateway)({}),
    ),
  ),
);

function outdatedStatus(target: RelayConnectionTarget) {
  const { environmentId, label } = target;
  const endpoint = {
    httpBaseUrl: "https://relay.example.test",
    wsBaseUrl: "wss://relay.example.test",
    providerKind: "manual" as const,
  };
  const checkedAt = "2026-09-15T00:00:00Z";
  const status: RelayEnvironmentStatusResponse = {
    environmentId,
    endpoint,
    status: "online",
    checkedAt,
    descriptor: {
      environmentId,
      label,
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.1",
      orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION - 1,
      capabilities: { repositoryIdentity: true, serverSelfUpdate: "boot-service" },
    },
  };
  return {
    environment: { environmentId, label, endpoint, linkedAt: checkedAt },
    availability: "online" as const,
    status: Option.some(status),
    error: Option.none(),
  };
}

it.effect("fallback edits preserve the recovered relay host's compatibility", () =>
  Effect.gen(function* () {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const { environmentId, label } = relay;
    const state =
      yield* SubscriptionRef.make<RelayEnvironmentDiscovery.RelayEnvironmentDiscoveryState>({
        ...RelayEnvironmentDiscovery.EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE,
        environments: new Map([[environmentId, outdatedStatus(relay)]]),
      });
    yield* watchDiscoveredCompatibility().pipe(
      Effect.provideService(RelayEnvironmentDiscovery.RelayEnvironmentDiscovery, {
        state,
        refresh: Effect.void,
      }),
      Effect.forkScoped,
    );
    const waitForBlock = (id: EnvironmentId) =>
      SubscriptionRef.changes(registry.entries).pipe(
        Stream.filter((entries) => entries.get(id)?.serverUpdateRequired === true),
        Stream.runHead,
      );
    yield* waitForBlock(environmentId);
    yield* registry.setCompatibility(environmentId, {
      readStatus: RelayEnvironmentDiscovery.readEnvironmentStatus(state, environmentId),
    });

    const connectionId = "direct-fallback";
    yield* registry.register(
      new BearerConnectionRegistration({
        target: new BearerConnectionTarget({ environmentId, connectionId, label }),
        profile: new BearerConnectionProfile({
          environmentId,
          connectionId,
          label,
          httpBaseUrl: "https://direct.example.test",
          wsBaseUrl: "wss://direct.example.test",
        }),
        credential: new BearerConnectionCredential({ token: "token" }),
      }),
    );
    yield* registry.removeRoute(environmentId, connectionId);

    yield* SubscriptionRef.update(state, (current) => ({
      ...current,
      environments: new Map(current.environments).set(
        secondRelay.environmentId,
        outdatedStatus(secondRelay),
      ),
    }));
    yield* waitForBlock(secondRelay.environmentId);
    expect(
      (yield* SubscriptionRef.get(registry.entries)).get(environmentId)?.unsupportedReason,
    ).toBeUndefined();
  }).pipe(Effect.provide(registryLayer)),
);
