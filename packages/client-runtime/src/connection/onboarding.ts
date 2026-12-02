import { msg } from "gt-i18n";
import { detailFromError, translatableDetail } from "../errors/translatable.ts";
import type { DesktopSshEnvironmentTarget, EnvironmentId } from "@t3tools/contracts";
import { resolveRemotePairingTarget } from "@t3tools/shared/remote";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpClient from "effect/http/HttpClient";

import {
  bootstrapRemoteBearerSession,
  exchangeRemoteDpopAccessToken,
} from "../authorization/remote.ts";
import {
  deriveWsBaseUrl,
  environmentEndpointUrl,
  normalizeHttpBaseUrl,
} from "../environment/endpoint.ts";
import { fetchRemoteEnvironmentDescriptor } from "../environment/descriptor.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  type ConnectionCatalogEntry,
  type ConnectionCredential,
  DpopConnectionCredential,
  SshConnectionProfile,
  SshConnectionRegistration,
} from "./catalog.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import { mapRemoteDpopEnvironmentError, mapRemoteEnvironmentError } from "./errors.ts";
import {
  BearerConnectionTarget,
  type BoxAttachment,
  ConnectionBlockedError,
  SshConnectionTarget,
  type ConnectionAttemptError,
} from "./model.ts";
import * as Persistence from "../platform/persistence.ts";
import * as EnvironmentRegistry from "./registry.ts";
import { orchestrationProtocolCompatibilityError } from "./compatibility.ts";
import { connectionRoutes, routeEntry, sshTargetKey } from "./routes.ts";

export interface PairingConnectionInput {
  /** Set when the pairing reaches a cloud box, which is saved as its chat's, not a user environment. */
  readonly box?: BoxAttachment;
  readonly pairingUrl?: string;
  readonly host?: string;
  readonly pairingCode?: string;
  readonly expectedEnvironmentId?: EnvironmentId;
}

export interface SshConnectionInput {
  readonly target: DesktopSshEnvironmentTarget;
  readonly label?: string;
  readonly expectedEnvironmentId?: EnvironmentId;
}

export interface BearerConnectionUpdateInput {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly httpBaseUrl: string;
}

export class ConnectionOnboarding extends Context.Service<
  ConnectionOnboarding,
  {
    readonly registerPairing: (
      input: PairingConnectionInput,
    ) => Effect.Effect<
      EnvironmentId,
      ConnectionAttemptError | Persistence.ConnectionPersistenceError
    >;
    readonly registerSsh: (
      input: SshConnectionInput,
    ) => Effect.Effect<
      EnvironmentId,
      ConnectionAttemptError | Persistence.ConnectionPersistenceError
    >;
    readonly updateBearer: (
      input: BearerConnectionUpdateInput,
    ) => Effect.Effect<void, ConnectionAttemptError | Persistence.ConnectionPersistenceError>;
    /** Whether `host` answers this device as `environmentId`. Nothing is sent but the question. */
    readonly reaches: (input: {
      readonly host: string;
      readonly environmentId: EnvironmentId;
    }) => Effect.Effect<boolean>;
  }
>()("@t3tools/client-runtime/connection/onboarding/ConnectionOnboarding") {}

const resolvePairingTarget = Effect.fn("clientRuntime.connection.onboarding.resolvePairingTarget")(
  function* (input: PairingConnectionInput) {
    return yield* Effect.try({
      try: () => resolveRemotePairingTarget(input),
      catch: (cause) =>
        new ConnectionBlockedError({
          reason: "configuration",
          ...(cause instanceof Error
            ? detailFromError(cause)
            : translatableDetail(msg("The pairing details are invalid."))),
        }),
    });
  },
);

function bearerConnectionId(environmentId: EnvironmentId, httpBaseUrl: string): string {
  return `bearer:${environmentId}:${new URL(httpBaseUrl).origin}`;
}

function differentMachineError(label: string) {
  return new ConnectionBlockedError({
    reason: "configuration",
    ...translatableDetail(
      msg`That address reaches ${{ host: label }}, a different machine. Add it as its own environment instead.`,
    ),
  });
}

/**
 * Whether a pairing may only reach environments at addresses already saved for them. A box
 * pairing comes from its host, and the host may have listed the box before it had an address.
 */
function knownAddressOnly(input: PairingConnectionInput): boolean {
  return input.expectedEnvironmentId === undefined && input.box === undefined;
}

export const preparePairingRegistration = Effect.fn(
  "clientRuntime.connection.onboarding.preparePairingRegistration",
)(function* (input: PairingConnectionInput) {
  const target = yield* resolvePairingTarget(input);
  const presentation = yield* ClientCapabilities.ClientPresentation;
  const descriptor = yield* fetchRemoteEnvironmentDescriptor({
    httpBaseUrl: target.httpBaseUrl,
  }).pipe(Effect.mapError(mapRemoteEnvironmentError));
  // Checked before redeeming the one-time code, so a wrong link is not spent.
  if (
    input.expectedEnvironmentId !== undefined &&
    descriptor.environmentId !== input.expectedEnvironmentId
  ) {
    return yield* differentMachineError(descriptor.label);
  }
  const connectionId = bearerConnectionId(descriptor.environmentId, target.httpBaseUrl);
  const route = {
    target: new BearerConnectionTarget({
      environmentId: descriptor.environmentId,
      label: descriptor.label,
      connectionId,
      ...(input.box === undefined ? {} : { box: input.box }),
    }),
    profile: new BearerConnectionProfile({
      connectionId,
      environmentId: descriptor.environmentId,
      label: descriptor.label,
      httpBaseUrl: target.httpBaseUrl,
      wsBaseUrl: target.wsBaseUrl,
    }),
  };
  // The registry checks again under its lease; this early check keeps a refused code unspent.
  // Optional because box pairing runs inside the registry's own layer, always with an expected id.
  const registry = yield* Effect.serviceOption(EnvironmentRegistry.EnvironmentRegistry);
  if (knownAddressOnly(input) && Option.isSome(registry)) {
    yield* registry.value.assertKnownAddress({ ...route, profile: Option.some(route.profile) });
  }
  const compatibilityError = orchestrationProtocolCompatibilityError(descriptor);
  // An outdated server is still saved so it can be updated from this client.
  if (compatibilityError !== null && compatibilityError.serverUpdateRequired !== true) {
    return yield* compatibilityError;
  }
  // A key-bound session renews itself, but only on a host that can renew it. The proof is made
  // before the one-time code is sent, so a device that cannot sign keeps the code for bearer.
  const signer = yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner);
  // Box pairings stay bearer: the Namespace gateway strips the DPoP header before the box sees it.
  const dpopProof =
    input.box === undefined &&
    descriptor.capabilities.accessTokenRenewal === true &&
    Option.isSome(signer)
      ? yield* signer.value
          .createProof({
            method: "POST",
            url: environmentEndpointUrl(target.httpBaseUrl, "/oauth/token"),
          })
          .pipe(Effect.option)
      : Option.none<string>();
  if (Option.isSome(dpopProof)) {
    const access = yield* exchangeRemoteDpopAccessToken({
      httpBaseUrl: target.httpBaseUrl,
      credential: target.credential,
      clientMetadata: presentation.metadata,
      dpopProof: dpopProof.value,
    }).pipe(
      // A rejected pairing code carries no DPoP reason; only a reported DPoP failure gets its hint.
      Effect.mapError((error) =>
        error._tag === "EnvironmentAuthInvalidError" && error.dpopFailureReason !== undefined
          ? mapRemoteDpopEnvironmentError(error, "direct")
          : mapRemoteEnvironmentError(error),
      ),
    );
    return new BearerConnectionRegistration({
      ...route,
      credential: new DpopConnectionCredential({
        accessToken: access.access_token,
        expiresAtEpochMs: (yield* Clock.currentTimeMillis) + access.expires_in * 1_000,
      }),
    });
  }
  const access = yield* bootstrapRemoteBearerSession({
    httpBaseUrl: target.httpBaseUrl,
    credential: target.credential,
    clientMetadata: presentation.metadata,
  }).pipe(Effect.mapError(mapRemoteEnvironmentError));

  return new BearerConnectionRegistration({
    ...route,
    credential: new BearerConnectionCredential({
      token: access.access_token,
    }),
  });
});

const registerPairingConnection = Effect.fn(
  "clientRuntime.connection.onboarding.registerPairingConnection",
)(function* (input: PairingConnectionInput) {
  const registration = yield* preparePairingRegistration(input);
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  if (!(yield* registry.register(registration, { knownAddressOnly: knownAddressOnly(input) }))) {
    return registration.target.environmentId;
  }
  yield* registry.setCompatibility(registration.target.environmentId, null);
  yield* registry
    .setEnabled(registration.target.environmentId, true)
    .pipe(Effect.catchTags({ EnvironmentNotRegisteredError: () => Effect.void }));
  return registration.target.environmentId;
});

const REACHABILITY_TIMEOUT_MS = 6_000;

const reachesEnvironment = Effect.fn("clientRuntime.connection.onboarding.reachesEnvironment")(
  function* (input: { readonly host: string; readonly environmentId: EnvironmentId }) {
    const httpBaseUrl = yield* Effect.try({
      try: () => normalizeHttpBaseUrl(input.host),
      catch: () =>
        new ConnectionBlockedError({
          reason: "configuration",
          ...translatableDetail(msg("The environment URL is invalid.")),
        }),
    });
    const descriptor = yield* fetchRemoteEnvironmentDescriptor({
      httpBaseUrl,
      timeoutMs: REACHABILITY_TIMEOUT_MS,
    });
    return descriptor.environmentId === input.environmentId;
  },
  Effect.orElseSucceed(() => false),
);

const isBearerProfile = Schema.is(BearerConnectionProfile);

const updateBearerConnection = Effect.fn(
  "clientRuntime.connection.onboarding.updateBearerConnection",
)(function* (input: BearerConnectionUpdateInput) {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const credentials = yield* ConnectionCredentialStore.ConnectionCredentialStore;
  const saved = (yield* SubscriptionRef.get(registry.entries)).get(input.environmentId);
  const route =
    saved === undefined
      ? undefined
      : connectionRoutes(saved).find(
          (candidate) => candidate.target._tag === "BearerConnectionTarget",
        );
  const entry = saved === undefined || route === undefined ? saved : routeEntry(saved, route);
  const credential =
    entry?.target._tag === "BearerConnectionTarget"
      ? yield* credentials.get(entry.target.connectionId)
      : Option.none();
  const registration = yield* prepareBearerConnectionUpdate({
    input,
    entry: Option.fromUndefinedOr(entry),
    credential,
  });
  yield* registry.register(registration, { useRegistrationLabel: true });
});

export const prepareBearerConnectionUpdate = Effect.fn(
  "clientRuntime.connection.onboarding.prepareBearerConnectionUpdate",
)(function* (options: {
  readonly input: BearerConnectionUpdateInput;
  readonly entry: Option.Option<ConnectionCatalogEntry>;
  readonly credential: Option.Option<ConnectionCredential>;
}) {
  const entry = Option.getOrNull(options.entry);
  if (
    entry === undefined ||
    entry === null ||
    entry.target._tag !== "BearerConnectionTarget" ||
    Option.isNone(entry.profile) ||
    !isBearerProfile(entry.profile.value)
  ) {
    return yield* new ConnectionBlockedError({
      reason: "configuration",
      ...translatableDetail(msg("Only saved bearer environments can be edited.")),
    });
  }

  const credential = options.credential;
  if (Option.isNone(credential)) {
    return yield* new ConnectionBlockedError({
      reason: "authentication",
      ...translatableDetail(msg("The saved bearer credential is unavailable.")),
    });
  }

  const label = options.input.label.trim();
  if (label === "") {
    return yield* new ConnectionBlockedError({
      reason: "configuration",
      ...translatableDetail(msg("Environment label cannot be empty.")),
    });
  }
  const httpBaseUrl = yield* Effect.try({
    try: () => normalizeHttpBaseUrl(options.input.httpBaseUrl),
    catch: (cause) =>
      new ConnectionBlockedError({
        reason: "configuration",
        ...(cause instanceof Error
          ? detailFromError(cause)
          : translatableDetail(msg("The environment URL is invalid."))),
      }),
  });
  const connectionId = entry.target.connectionId;
  return new BearerConnectionRegistration({
    target: new BearerConnectionTarget({
      environmentId: options.input.environmentId,
      label,
      connectionId,
    }),
    profile: new BearerConnectionProfile({
      connectionId,
      environmentId: options.input.environmentId,
      label,
      httpBaseUrl,
      wsBaseUrl: deriveWsBaseUrl(httpBaseUrl),
    }),
    credential: credential.value,
  });
});

const provisionSshRegistration = Effect.fn(
  "clientRuntime.connection.onboarding.prepareSshRegistration",
)(function* (input: SshConnectionInput) {
  const gateway = yield* ClientCapabilities.SshEnvironmentGateway;
  const provisioned = yield* gateway.provision(input.target, input.expectedEnvironmentId);
  const connectionId = `ssh:${provisioned.environmentId}:${sshTargetKey(provisioned.bootstrap.target)}`;
  const label = input.label?.trim() || provisioned.label || provisioned.bootstrap.target.alias;

  const registration = new SshConnectionRegistration({
    target: new SshConnectionTarget({
      environmentId: provisioned.environmentId,
      label,
      connectionId,
    }),
    profile: new SshConnectionProfile({
      connectionId,
      environmentId: provisioned.environmentId,
      label,
      target: provisioned.bootstrap.target,
    }),
    credential: new BearerConnectionCredential({ token: provisioned.bearerToken }),
  });
  return {
    registration,
    finishTunnelClaim: provisioned.finishTunnelClaim,
    sshTunnelClaim: provisioned.bootstrap.tunnelClaim,
  };
});

export const prepareSshRegistration = (input: SshConnectionInput) =>
  provisionSshRegistration(input).pipe(Effect.map(({ registration }) => registration));

const registerSshConnection = Effect.fn(
  "clientRuntime.connection.onboarding.registerSshConnection",
)(function* (input: SshConnectionInput) {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const { registration, finishTunnelClaim, sshTunnelClaim } = yield* restore(
        provisionSshRegistration(input),
      );
      const { environmentId, label } = registration.target;
      // Once the write starts, its outcome must decide whether the tunnel is retained.
      const registered = yield* Effect.gen(function* () {
        if (
          input.expectedEnvironmentId !== undefined &&
          environmentId !== input.expectedEnvironmentId
        ) {
          return yield* differentMachineError(label);
        }
        return yield* registry.register(registration, {
          knownAddressOnly: input.expectedEnvironmentId === undefined,
          ...(sshTunnelClaim === undefined ? {} : { sshTunnelClaim }),
        });
      }).pipe(
        Effect.onExit(
          (exit) => finishTunnelClaim?.(Exit.isSuccess(exit) && exit.value) ?? Effect.void,
        ),
      );
      if (registered) {
        yield* registry.setCompatibility(environmentId, null);
        yield* registry
          .setEnabled(environmentId, true)
          .pipe(Effect.catchTags({ EnvironmentNotRegisteredError: () => Effect.void }));
      }
      return environmentId;
    }),
  );
});

/** @public */
export const make = Effect.gen(function* () {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const presentation = yield* ClientCapabilities.ClientPresentation;
  const httpClient = yield* HttpClient.HttpClient;
  const ssh = yield* ClientCapabilities.SshEnvironmentGateway;
  const credentials = yield* ConnectionCredentialStore.ConnectionCredentialStore;

  // Provisioning retains the delegated onboarding operation spans.
  return ConnectionOnboarding.of({
    registerPairing: Effect.fnUntraced(
      function* (input) {
        return yield* registerPairingConnection(input);
      },
      Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry),
      Effect.provideService(ClientCapabilities.ClientPresentation, presentation),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    ),
    registerSsh: Effect.fnUntraced(
      function* (input) {
        return yield* registerSshConnection(input);
      },
      Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry),
      Effect.provideService(ClientCapabilities.SshEnvironmentGateway, ssh),
    ),
    updateBearer: Effect.fnUntraced(
      function* (input) {
        return yield* updateBearerConnection(input);
      },
      Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry),
      Effect.provideService(ConnectionCredentialStore.ConnectionCredentialStore, credentials),
    ),
    reaches: Effect.fnUntraced(
      function* (input) {
        return yield* reachesEnvironment(input);
      },
      Effect.provideService(HttpClient.HttpClient, httpClient),
    ),
  });
});

export const layer = Layer.effect(ConnectionOnboarding, make);
