import { msg } from "gt-i18n";
import { detailFromError, translatableDetail } from "../errors/translatable.ts";
import {
  type DesktopSshEnvironmentTarget,
  type EnvironmentId,
  type ExecutionEnvironmentDescriptor,
  proxySignInSupport,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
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
  PROXY_SESSION_PATH,
  PROXY_SESSION_REVOKE_PATH,
  requestRemoteProxySession,
  revokeRemoteProxySession,
} from "../authorization/remote.ts";
import { proxyCredential } from "../authorization/service.ts";
import {
  deriveWsBaseUrl,
  environmentEndpointUrl,
  normalizeHttpBaseUrl,
} from "../environment/endpoint.ts";
import { DESCRIPTOR_PATH, fetchRemoteEnvironmentDescriptor } from "../environment/descriptor.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  type ConnectionCatalogEntry,
  type ConnectionCredential,
  type ConnectionRoute,
  DpopConnectionCredential,
  type ProxyConnectionCredential,
  SshConnectionProfile,
  SshConnectionRegistration,
} from "./catalog.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import {
  beginGatewayProfile,
  commitGatewayProfile,
  discardGatewayProfile,
  GatewayAccess,
  type GatewayPlatform,
  gatewayRoute,
  gatewayRoutes,
  throughGatewayProfile,
  normalizeGatewayOrigin,
  presentGatewaySignIn,
  probeGateway,
} from "./gateway.ts";
import { mapRemoteDpopEnvironmentError, mapRemoteEnvironmentError } from "./errors.ts";
import {
  BearerConnectionTarget,
  ConnectionBlockedError,
  ConnectionTransientError,
  SshConnectionTarget,
  type ConnectionAttemptError,
} from "./model.ts";
import * as Persistence from "../platform/persistence.ts";
import * as EnvironmentRegistry from "./registry.ts";
import * as EnvironmentSupervisor from "./supervisor.ts";
import { executeConnectedEnvironmentHttpRequest } from "../state/environmentHttpAuth.ts";
import { orchestrationProtocolCompatibilityError } from "./compatibility.ts";
import {
  connectionRouteId,
  connectionRoutes,
  isRelayLearnedRoute,
  routeEntry,
  signsInThroughConnect,
  sshTargetKey,
} from "./routes.ts";

export interface PairingConnectionInput {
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

export interface DirectPairingInput {
  readonly environmentId: EnvironmentId;
  /** A route T3 Connect found (`isRelayLearnedRoute`). */
  readonly routeId: string;
}

export interface GatewaySignInInput {
  /** The machine's address: an HTTPS origin, with or without the scheme. */
  readonly host: string;
  readonly expectedEnvironmentId?: EnvironmentId;
}

/**
 * A machine that answered through its gateway and is not saved yet. Complete it with a grant
 * or cancel it; either way the person started it and nothing else may.
 */
export interface GatewaySignIn {
  readonly profileId: string;
  readonly httpBaseUrl: string;
  /**
   * Whether a gateway asked for its sign-in on the way. False when the machine answered by
   * itself: it needs no gateway route, and an ordinary pairing reaches it.
   */
  readonly signedIn: boolean;
  readonly environmentId: EnvironmentId;
  readonly label: string;
  /** What the machine takes: a pairing code, its gateway's identity, or either. */
  readonly proxySignIn: ReturnType<typeof proxySignInSupport>;
  readonly expectedEnvironmentId?: EnvironmentId;
}

export interface GatewayResumeInput {
  readonly environmentId: EnvironmentId;
  /** Set once the person has agreed to use this machine as someone else. */
  readonly acceptAnotherAccount?: boolean;
}

/**
 * `another-account`: the gateway signed in a different person than the saved session belongs
 * to. Nothing was saved; ask, then resume again with `acceptAnotherAccount`.
 * `signed-out`: this device signed out of the route, which removed its sign-in. Add the
 * machine again with `beginGateway`, naming its environment.
 */
export type GatewayResumeOutcome = "resumed" | "cancelled" | "another-account" | "signed-out";

export type GatewayGrant =
  | { readonly kind: "proxy" }
  | { readonly kind: "pairing"; readonly pairingCode: string };

export interface BearerConnectionUpdateInput {
  readonly environmentId: EnvironmentId;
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
    /**
     * Pairs this device with an address T3 Connect found, using a code the host mints over the
     * live Connect session and binds to this device's key. The host lists the new session like
     * any paired device; a T3 Connect sign-out removes it from this device.
     */
    readonly pairDirectly: (
      input: DirectPairingInput,
    ) => Effect.Effect<void, ConnectionAttemptError | Persistence.ConnectionPersistenceError>;
    /**
     * Reaches a machine behind a company gateway, showing the gateway's sign-in when it asks
     * for one. None when the person closed that view. Nothing is saved and no T3 credential
     * is sent until `completeGateway`.
     */
    readonly beginGateway: (
      input: GatewaySignInInput,
    ) => Effect.Effect<Option.Option<GatewaySignIn>, ConnectionAttemptError>;
    /**
     * Gets a T3 session with `grant` and saves the route with its sign-in. None when that
     * would take the machine over from someone signed in on it: nothing was saved; ask, then
     * complete again with `acceptAnotherAccount`, which clears what this device stored for them.
     */
    readonly completeGateway: (
      signIn: GatewaySignIn,
      grant: GatewayGrant,
      options?: { readonly acceptAnotherAccount?: boolean },
    ) => Effect.Effect<
      Option.Option<EnvironmentId>,
      ConnectionAttemptError | Persistence.ConnectionPersistenceError
    >;
    /** Forgets a sign-in that was not completed, and what the gateway stored for it. */
    readonly cancelGateway: (signIn: GatewaySignIn) => Effect.Effect<void>;
    /**
     * Signs in again on a saved gateway route whose sign-in ended, in the same profile, and
     * reconnects. Only for a person who asked: it can put the gateway's sign-in on screen.
     */
    readonly resumeGateway: (
      input: GatewayResumeInput,
    ) => Effect.Effect<
      GatewayResumeOutcome,
      ConnectionAttemptError | Persistence.ConnectionPersistenceError
    >;
    /**
     * Switches a gateway route off and removes its sign-in, its T3 credential and what it
     * cached. `revoked`: the host was told. `signInRemoved`: the platform deleted the gateway's
     * sign-in; the profile sweep retries it. Other apps' company sign-in is untouched.
     */
    readonly signOutGateway: (
      environmentId: EnvironmentId,
      /** `removing`: the environment is being removed, which clears what it can and goes on. */
      options?: { readonly removing?: boolean },
    ) => Effect.Effect<
      { readonly revoked: boolean; readonly signInRemoved: boolean },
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
  if (input.expectedEnvironmentId === undefined) {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    yield* registry.assertKnownAddress({ ...route, profile: Option.some(route.profile) });
  }
  const compatibilityError = orchestrationProtocolCompatibilityError(descriptor);
  // An outdated server is still saved so it can be updated from this client.
  if (compatibilityError !== null && compatibilityError.serverUpdateRequired !== true) {
    return yield* compatibilityError;
  }
  // A key-bound session renews itself, but only on a host that can renew it. The proof is made
  // before the one-time code is sent, so a device that cannot sign keeps the code for bearer.
  const signer = yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner);
  const dpopProof =
    descriptor.capabilities.accessTokenRenewal === true && Option.isSome(signer)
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
  const knownAddressOnly = input.expectedEnvironmentId === undefined;
  if (!(yield* registry.register(registration, { knownAddressOnly }))) {
    return registration.target.environmentId;
  }
  yield* registry.setCompatibility(registration.target.environmentId, null);
  yield* registry
    .setEnabled(registration.target.environmentId, true)
    .pipe(Effect.catchTags({ EnvironmentNotRegisteredError: () => Effect.void }));
  return registration.target.environmentId;
});

const gatewayUnsupportedError = () =>
  new ConnectionBlockedError({
    reason: "unsupported",
    ...translatableDetail(msg("This app cannot sign in through an organization's gateway.")),
    hop: "device",
  });

const notAnEnvironmentError = () =>
  new ConnectionBlockedError({
    reason: "configuration",
    ...translatableDetail(
      msg("The sign-in finished, but this address did not answer as a T3 Code environment."),
    ),
  });

/** Asks the address who it is through a profile, showing the gateway's sign-in if it asks. */
const reachThroughGateway = Effect.fn("clientRuntime.connection.onboarding.reachThroughGateway")(
  function* (platform: GatewayPlatform, profileId: string, httpBaseUrl: string) {
    const first = yield* probeGateway(httpBaseUrl).pipe(throughGatewayProfile(platform, profileId));
    if (first._tag === "Environment") {
      return Option.some({ descriptor: first.descriptor, signedIn: false });
    }
    const outcome = yield* presentGatewaySignIn(
      platform,
      profileId,
      environmentEndpointUrl(httpBaseUrl, DESCRIPTOR_PATH),
    );
    if (outcome === "cancelled") return Option.none();
    const second = yield* probeGateway(httpBaseUrl).pipe(
      throughGatewayProfile(platform, profileId),
    );
    if (second._tag === "Environment") {
      return Option.some({ descriptor: second.descriptor, signedIn: true });
    }
    return yield* notAnEnvironmentError();
  },
);

const beginGatewaySignIn = Effect.fn("clientRuntime.connection.onboarding.beginGateway")(function* (
  input: GatewaySignInInput,
) {
  const platform = yield* Effect.fromOption(yield* GatewayAccess, gatewayUnsupportedError);
  const origin = yield* Effect.fromOption(
    normalizeGatewayOrigin(input.host),
    () =>
      new ConnectionBlockedError({
        reason: "configuration",
        ...translatableDetail(
          msg("Enter the machine's HTTPS address, without a path or a pairing code."),
        ),
      }),
  );
  const httpBaseUrl = normalizeHttpBaseUrl(origin);
  // The profile and its cleanup are taken in one step: an interruption while the platform is
  // still creating it waits for its id, so that it can be discarded.
  const [profileId, reached] = yield* Effect.uninterruptibleMask((restore) =>
    Effect.flatMap(beginGatewayProfile(platform, origin), (profileId) =>
      restore(reachThroughGateway(platform, profileId, httpBaseUrl)).pipe(
        // Interruption included: a closed dialog leaves no profile behind.
        Effect.onExit((exit) =>
          Exit.isSuccess(exit) && Option.isSome(exit.value)
            ? Effect.void
            : discardGatewayProfile(platform, profileId),
        ),
        Effect.map((reached) => [profileId, reached] as const),
      ),
    ),
  );
  if (Option.isNone(reached)) return Option.none<GatewaySignIn>();
  const { descriptor, signedIn } = reached.value;
  const signIn: GatewaySignIn = {
    profileId,
    httpBaseUrl,
    signedIn,
    environmentId: descriptor.environmentId,
    label: descriptor.label,
    proxySignIn: proxySignInSupport(descriptor.capabilities),
    ...(input.expectedEnvironmentId === undefined
      ? {}
      : { expectedEnvironmentId: input.expectedEnvironmentId }),
  };
  // Checked before any T3 credential travels: a saved route must still reach its machine,
  // and a new address must not claim a machine saved from another one.
  const connectionId = bearerConnectionId(descriptor.environmentId, httpBaseUrl);
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const compatibility = orchestrationProtocolCompatibilityError(descriptor);
  const refusal =
    input.expectedEnvironmentId !== undefined &&
    descriptor.environmentId !== input.expectedEnvironmentId
      ? differentMachineError(descriptor.label)
      : ((input.expectedEnvironmentId !== undefined
          ? null
          : yield* registry
              .assertKnownAddress({
                target: new BearerConnectionTarget({
                  environmentId: descriptor.environmentId,
                  label: descriptor.label,
                  connectionId,
                }),
                profile: Option.some(
                  new BearerConnectionProfile({
                    connectionId,
                    environmentId: descriptor.environmentId,
                    label: descriptor.label,
                    httpBaseUrl,
                    wsBaseUrl: deriveWsBaseUrl(httpBaseUrl),
                  }),
                ),
              })
              .pipe(Effect.as(null), Effect.catch(Effect.succeed))) ??
        // An outdated server is still saved, so it can be updated from this client.
        (compatibility?.serverUpdateRequired === true ? null : compatibility));
  if (refusal !== null) {
    yield* discardGatewayProfile(platform, profileId);
    return yield* refusal;
  }
  return Option.some(signIn);
});

const signedByThisDevice = (
  input: Parameters<ManagedRelay.ManagedRelayDpopSigner["Service"]["createProof"]>[0],
) =>
  Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner).pipe(
    Effect.flatMap(Effect.fromOption),
    Effect.flatMap((signer) => signer.createProof(input)),
    Effect.mapError(
      () =>
        new ConnectionBlockedError({
          reason: "configuration",
          ...translatableDetail(msg("This device could not sign the sign-in request.")),
          hop: "device",
        }),
    ),
  );

/** Asks the host for a session for whoever its gateway signed in, bound to this device's key. */
const requestProxyCredential = Effect.fn(
  "clientRuntime.connection.onboarding.requestProxyCredential",
)(function* (machine: { readonly httpBaseUrl: string; readonly environmentId: EnvironmentId }) {
  const proof = yield* signedByThisDevice({
    method: "POST",
    url: environmentEndpointUrl(machine.httpBaseUrl, PROXY_SESSION_PATH),
  });
  const presentation = yield* ClientCapabilities.ClientPresentation;
  const session = yield* requestRemoteProxySession({
    httpBaseUrl: machine.httpBaseUrl,
    environmentId: machine.environmentId,
    ...(presentation.metadata === undefined ? {} : { clientMetadata: presentation.metadata }),
    dpopProof: proof,
  }).pipe(Effect.mapError((error) => mapRemoteDpopEnvironmentError(error, "direct")));
  return proxyCredential({
    accessToken: session.access_token,
    issuedAtEpochMs: yield* Clock.currentTimeMillis,
    expiresInSeconds: session.expires_in,
    resumeUntilEpochMs: session.resumeUntil.epochMilliseconds,
    sessionId: session.sessionId,
    principalId: session.principalId,
  });
});

const revokeProxyCredential = Effect.fn(
  "clientRuntime.connection.onboarding.revokeProxyCredential",
)(function* (httpBaseUrl: string, credential: ProxyConnectionCredential) {
  const dpopProof = yield* signedByThisDevice({
    method: "POST",
    url: environmentEndpointUrl(httpBaseUrl, PROXY_SESSION_REVOKE_PATH),
    accessToken: credential.accessToken,
  });
  yield* revokeRemoteProxySession({
    httpBaseUrl,
    accessToken: credential.accessToken,
    dpopProof,
  });
});

const gatewayRegistration = Effect.fn("clientRuntime.connection.onboarding.gatewayRegistration")(
  function* (signIn: GatewaySignIn, grant: GatewayGrant) {
    if (signIn.proxySignIn === "update-needed") {
      return yield* new ConnectionBlockedError({
        reason: "unsupported",
        ...translatableDetail(msg("Update T3 Code on this device to sign in to this environment.")),
        hop: "device",
      });
    }
    if (grant.kind === "pairing") {
      if (signIn.proxySignIn === "required") {
        return yield* new ConnectionBlockedError({
          reason: "permission",
          ...translatableDetail(
            msg("This environment only accepts sign-in through your organization."),
          ),
          hop: "server",
          failureCause: "proxy_required",
        });
      }
      const paired = yield* preparePairingRegistration({
        host: signIn.httpBaseUrl,
        pairingCode: grant.pairingCode,
        expectedEnvironmentId: signIn.environmentId,
      });
      return new BearerConnectionRegistration({
        target: paired.target,
        credential: paired.credential,
        profile: new BearerConnectionProfile({
          ...paired.profile,
          gateway: { profileId: signIn.profileId, grant: "pairing" },
        }),
      });
    }
    if (signIn.proxySignIn === "none") {
      return yield* new ConnectionBlockedError({
        reason: "configuration",
        ...translatableDetail(msg("This environment needs a pairing code.")),
        hop: "server",
      });
    }
    const connectionId = bearerConnectionId(signIn.environmentId, signIn.httpBaseUrl);
    return new BearerConnectionRegistration({
      target: new BearerConnectionTarget({
        environmentId: signIn.environmentId,
        label: signIn.label,
        connectionId,
      }),
      profile: new BearerConnectionProfile({
        connectionId,
        environmentId: signIn.environmentId,
        label: signIn.label,
        httpBaseUrl: signIn.httpBaseUrl,
        wsBaseUrl: deriveWsBaseUrl(signIn.httpBaseUrl),
        gateway: { profileId: signIn.profileId, grant: "proxy" },
      }),
      credential: yield* requestProxyCredential(signIn),
    });
  },
);

const completeGatewaySignIn = Effect.fn("clientRuntime.connection.onboarding.completeGateway")(
  function* (
    signIn: GatewaySignIn,
    grant: GatewayGrant,
    options?: { readonly acceptAnotherAccount?: boolean },
  ) {
    const platform = yield* Effect.fromOption(yield* GatewayAccess, gatewayUnsupportedError);
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const credentials = yield* ConnectionCredentialStore.ConnectionCredentialStore;
    const accepted = options?.acceptAnotherAccount === true;
    const replaced = Option.getOrUndefined(
      yield* credentials.get(bearerConnectionId(signIn.environmentId, signIn.httpBaseUrl)),
    );
    // A pairing code names nobody, so taking a signed-in route's place it counts as someone
    // else. The exchange spends the code, so this is asked before it is sent.
    const pairsOverSignIn =
      grant.kind === "pairing" && replaced?._tag === "ProxyConnectionCredential";
    if (pairsOverSignIn && !accepted) return Option.none<EnvironmentId>();
    // The T3 exchange rides the same sign-in the person just completed.
    const registration = yield* gatewayRegistration(signIn, grant).pipe(
      throughGatewayProfile(platform, signIn.profileId),
    );
    const environmentId = registration.target.environmentId;
    const next = registration.credential;
    const endIssuedSession =
      next._tag === "ProxyConnectionCredential"
        ? revokeProxyCredential(signIn.httpBaseUrl, next).pipe(
            throughGatewayProfile(platform, signIn.profileId),
            Effect.ignore,
          )
        : Effect.void;
    // One machine, one person: whoever else is signed in on any of its routes hands it over.
    const lastAccount =
      next._tag === "ProxyConnectionCredential"
        ? yield* routesOfAnotherAccount(environmentId, next.principalId)
        : pairsOverSignIn
          ? yield* routesOfAnotherAccount(environmentId, null)
          : [];
    if (lastAccount.length > 0) {
      // Nobody agreed to take the machine over, so the session issued for that is ended.
      if (!accepted) {
        yield* endIssuedSession;
        return Option.none<EnvironmentId>();
      }
      // What the last one left here is cleared first, or nothing is saved and the session
      // just issued is ended.
      yield* handOverToAnotherAccount(
        environmentId,
        lastAccount.filter(
          (route) => connectionRouteId(route.target) !== connectionRouteId(registration.target),
        ),
      ).pipe(Effect.tapError(() => endIssuedSession));
    }
    // Route, credential and profile are saved together or not at all.
    const registered = yield* Effect.uninterruptible(
      registry
        .register(registration, { knownAddressOnly: signIn.expectedEnvironmentId === undefined })
        .pipe(
          Effect.tap((saved) =>
            saved
              ? commitGatewayProfile(platform, signIn.httpBaseUrl, signIn.profileId)
              : discardGatewayProfile(platform, signIn.profileId),
          ),
        ),
    );
    if (!registered) {
      // Not saved, so the session issued for it is of no use to anyone. Its profile is gone.
      yield* endIssuedSession;
      return yield* new ConnectionBlockedError({
        reason: "configuration",
        ...translatableDetail(
          msg("This app already manages this environment, so the address was not added."),
        ),
        hop: "device",
      });
    }
    yield* registry.setCompatibility(environmentId, null);
    yield* registry
      .setEnabled(environmentId, true)
      .pipe(Effect.catchTags({ EnvironmentNotRegisteredError: () => Effect.void }));
    return Option.some(environmentId);
  },
);

const savedGatewayRoute = Effect.fn("clientRuntime.connection.onboarding.savedGatewayRoute")(
  function* (environmentId: EnvironmentId) {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const saved = (yield* SubscriptionRef.get(registry.entries)).get(environmentId);
    const route = saved === undefined ? undefined : gatewayRoute(saved);
    if (route !== undefined) return route;
    return yield* new ConnectionBlockedError({
      reason: "configuration",
      ...translatableDetail(
        msg("This environment is not reached through an organization's gateway."),
      ),
      hop: "device",
    });
  },
);

const forgetPrivateData = Effect.fn("clientRuntime.connection.onboarding.forgetPrivateData")(
  function* (environmentId: EnvironmentId) {
    const cache = yield* Persistence.EnvironmentCacheStore;
    const ownedData = yield* Persistence.EnvironmentOwnedDataCleanup;
    // Not best effort: whoever uses this machine next must not find the last person's data.
    const cleared =
      (yield* cache.clear(environmentId).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      )) && (yield* ownedData.clear(environmentId));
    if (cleared) return;
    return yield* new ConnectionBlockedError({
      reason: "configuration",
      ...translatableDetail(
        msg("Could not clear what this device stored for this environment. Try again."),
      ),
      hop: "device",
    });
  },
);

/**
 * The saved gateway routes of a machine that someone other than `principalId` is signed in on.
 * For null, every route anyone is signed in on.
 */
const routesOfAnotherAccount = Effect.fn(
  "clientRuntime.connection.onboarding.routesOfAnotherAccount",
)(function* (environmentId: EnvironmentId, principalId: string | null) {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const credentials = yield* ConnectionCredentialStore.ConnectionCredentialStore;
  const saved = (yield* SubscriptionRef.get(registry.entries)).get(environmentId);
  const found: Array<ConnectionRoute> = [];
  for (const route of saved === undefined ? [] : connectionRoutes(saved)) {
    const profile = Option.getOrUndefined(route.profile);
    if (profile?._tag !== "BearerConnectionProfile" || profile.gateway === undefined) continue;
    const credential = Option.getOrUndefined(yield* credentials.get(profile.connectionId));
    if (
      credential?._tag === "ProxyConnectionCredential" &&
      credential.principalId !== principalId
    ) {
      found.push(route);
    }
  }
  return found;
});

/**
 * Before another person takes over a saved machine. Stops the last one's service, clears what
 * they left while nothing of it runs, and removes `theirRoutes`, which still sign in as them.
 * Leaves the machine off; if the clearing fails, it is back as it was.
 */
const handOverToAnotherAccount = Effect.fn(
  "clientRuntime.connection.onboarding.handOverToAnotherAccount",
)(function* (environmentId: EnvironmentId, theirRoutes: ReadonlyArray<ConnectionRoute>) {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const setEnabled = (enabled: boolean) =>
    registry
      .setEnabled(environmentId, enabled)
      .pipe(Effect.catchTags({ EnvironmentNotRegisteredError: () => Effect.void }));
  const wasOn = (yield* SubscriptionRef.get(registry.entries)).get(environmentId)?.enabled === true;
  yield* setEnabled(false);
  // Cleared only once their service has stopped and saved what it still had to. If that
  // fails, a machine this switched off is switched back on; one that was off stays off.
  yield* registry
    .restart(environmentId, forgetPrivateData(environmentId))
    .pipe(Effect.tapError(() => (wasOn ? Effect.ignore(setEnabled(true)) : Effect.void)));
  yield* Effect.forEach(
    theirRoutes,
    (route) =>
      registry.removeRoute(environmentId, connectionRouteId(route.target)).pipe(
        Effect.catchTags({
          EnvironmentNotRegisteredError: () => Effect.void,
          PlatformEnvironmentRemovalError: () => Effect.void,
        }),
      ),
    { discard: true },
  );
});

const resumeGatewaySignIn = Effect.fn("clientRuntime.connection.onboarding.resumeGateway")(
  function* (input: GatewayResumeInput) {
    const platform = yield* Effect.fromOption(yield* GatewayAccess, gatewayUnsupportedError);
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const credentials = yield* ConnectionCredentialStore.ConnectionCredentialStore;
    const { profile, gateway } = yield* savedGatewayRoute(input.environmentId);
    // Signing out removed the route's sign-in and its credential. There is nothing to resume.
    if (gateway.signedOut === true || Option.isNone(yield* credentials.get(profile.connectionId))) {
      return "signed-out" as const;
    }
    let handedOver = false;
    const outcome = yield* Effect.gen(function* () {
      let probe = yield* probeGateway(profile.httpBaseUrl);
      if (probe._tag === "SignInRequired") {
        const shown = yield* presentGatewaySignIn(
          platform,
          gateway.profileId,
          environmentEndpointUrl(profile.httpBaseUrl, DESCRIPTOR_PATH),
        );
        if (shown === "cancelled") return "cancelled" as const;
        probe = yield* probeGateway(profile.httpBaseUrl);
      }
      if (probe._tag !== "Environment") return yield* notAnEnvironmentError();
      // Before any T3 credential travels: the address must still be the saved machine.
      if (probe.descriptor.environmentId !== input.environmentId) {
        return yield* differentMachineError(probe.descriptor.label);
      }
      // A paired route keeps its pairing; only the gateway's sign-in had lapsed.
      if (gateway.grant === "pairing") return "resumed" as const;
      const previous = Option.getOrUndefined(yield* credentials.get(profile.connectionId));
      const next = yield* requestProxyCredential(profile);
      if (
        previous?._tag === "ProxyConnectionCredential" &&
        previous.principalId !== next.principalId
      ) {
        if (input.acceptAnotherAccount !== true) {
          // Nobody asked to become this person, so the session issued for them is ended.
          yield* revokeProxyCredential(profile.httpBaseUrl, next).pipe(Effect.ignore);
          return "another-account" as const;
        }
        handedOver = true;
        // What the last person left on this device is not the next person's to see. If it
        // cannot be cleared, the session just issued for the next one is ended and none saved.
        const theirs = yield* routesOfAnotherAccount(input.environmentId, next.principalId);
        yield* handOverToAnotherAccount(
          input.environmentId,
          theirs.filter((route) => connectionRouteId(route.target) !== profile.connectionId),
        ).pipe(
          Effect.tapError(() =>
            revokeProxyCredential(profile.httpBaseUrl, next).pipe(Effect.ignore),
          ),
        );
      }
      yield* credentials.put(profile.connectionId, next).pipe(
        // After a hand-over the machine is off, cleared, and still holds the last person's
        // credential. Left like that it offers no way on, so it ends signed out: their
        // credential goes, the new session is ended, and the row offers to sign in.
        Effect.tapError(() =>
          handedOver
            ? Effect.all(
                [
                  Effect.ignore(revokeProxyCredential(profile.httpBaseUrl, next)),
                  Effect.ignore(credentials.remove(profile.connectionId)),
                  Effect.ignore(registry.markGatewaySignedOut(input.environmentId)),
                ],
                { discard: true },
              )
            : Effect.void,
        ),
      );
      return "resumed" as const;
    }).pipe(throughGatewayProfile(platform, gateway.profileId));
    if (outcome === "resumed") {
      // On again after a hand-over, which left it off. Otherwise this changes nothing.
      yield* registry
        .setEnabled(input.environmentId, true)
        .pipe(Effect.catchTags({ EnvironmentNotRegisteredError: () => Effect.void }));
      yield* registry.retryNow(input.environmentId);
    }
    return outcome;
  },
);

const signOutGatewayRoute = Effect.fn("clientRuntime.connection.onboarding.signOutGateway")(
  function* (environmentId: EnvironmentId, options?: { readonly removing?: boolean }) {
    const platform = yield* Effect.fromOption(yield* GatewayAccess, gatewayUnsupportedError);
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const credentials = yield* ConnectionCredentialStore.ConnectionCredentialStore;
    yield* savedGatewayRoute(environmentId);
    // Off first, so subscriptions and renewal stop before the session they use is ended.
    yield* registry
      .setEnabled(environmentId, false)
      .pipe(Effect.catchTags({ EnvironmentNotRegisteredError: () => Effect.void }));
    // Before anything that cannot be repeated: if this fails, signing out can be tried again.
    // The service is stopped for it, so nothing it still had to save lands after the clearing.
    // A removal does its own clearing afterwards, so here it only has to get to the host.
    yield* registry
      .restart(environmentId, forgetPrivateData(environmentId))
      .pipe(options?.removing === true ? Effect.ignore : (strict) => strict);
    // Every gateway route of the machine is marked signed out, so each one's session,
    // credential and sign-in goes. Only a proxy session can end itself; a paired one is
    // revoked on the host.
    const saved = (yield* SubscriptionRef.get(registry.entries)).get(environmentId);
    const routes = saved === undefined ? [] : gatewayRoutes(saved);
    const ended = yield* Effect.forEach(routes, ({ profile, gateway }) =>
      Effect.gen(function* () {
        const credential = Option.getOrUndefined(yield* credentials.get(profile.connectionId));
        const revoked =
          credential?._tag === "ProxyConnectionCredential"
            ? yield* revokeProxyCredential(profile.httpBaseUrl, credential).pipe(
                throughGatewayProfile(platform, gateway.profileId),
                Effect.as(true),
                Effect.orElseSucceed(() => false),
              )
            : false;
        yield* credentials.remove(profile.connectionId);
        return revoked;
      }),
    );
    yield* registry.markGatewaySignedOut(environmentId);
    const removed = yield* Effect.forEach(routes, ({ gateway }) =>
      discardGatewayProfile(platform, gateway.profileId),
    );
    return { revoked: ended.every(Boolean), signInRemoved: removed.every(Boolean) };
  },
);

const DIRECT_PAIRING_REQUEST_TIMEOUT_MS = 8_000;

/** Whether a host can bind a pairing code to this device's key and renew what it redeems. */
export function supportsDirectPairing(
  descriptor: Pick<ExecutionEnvironmentDescriptor, "capabilities"> | undefined,
): boolean {
  return (
    descriptor?.capabilities.sessionKeyPairing === true &&
    descriptor.capabilities.accessTokenRenewal === true
  );
}

const directPairingError = (detail: string) =>
  new ConnectionBlockedError({ reason: "configuration", ...translatableDetail(detail) });

const pairDirectlyConnection = Effect.fn("clientRuntime.connection.onboarding.pairDirectly")(
  function* (input: DirectPairingInput) {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const generation = yield* registry.relayGeneration;
    const saved = (yield* SubscriptionRef.get(registry.entries)).get(input.environmentId);
    const savedRoutes = saved === undefined ? [] : connectionRoutes(saved);
    const route = savedRoutes.find(
      (candidate) => connectionRouteId(candidate.target) === input.routeId,
    );
    const learned = route === undefined ? null : Option.getOrNull(route.profile);
    if (
      route === undefined ||
      !isRelayLearnedRoute(route) ||
      learned?._tag !== "BearerConnectionProfile"
    ) {
      return yield* directPairingError(
        msg("Only an address T3 Connect found can be paired directly."),
      );
    }
    const mintCode = Effect.gen(function* () {
      const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
      const prepared = Option.getOrNull(yield* SubscriptionRef.get(supervisor.prepared));
      if (prepared === null) {
        return yield* new ConnectionTransientError({
          reason: "endpoint-unavailable",
          ...translatableDetail(msg("Connect to this environment before pairing directly.")),
        });
      }
      const active = savedRoutes.find(
        (candidate) => connectionRouteId(candidate.target) === connectionRouteId(prepared.target),
      );
      if (!signsInThroughConnect(active)) {
        return yield* directPairingError(
          msg("Connect to this environment through T3 Connect before pairing directly."),
        );
      }
      if (!supportsDirectPairing(prepared.descriptor)) {
        return yield* directPairingError(
          msg("Update T3 Code on this environment to pair directly."),
        );
      }
      return yield* executeConnectedEnvironmentHttpRequest({
        group: "auth",
        method: "POST",
        url: (urls) => urls.pairingCredential(),
        timeoutMs: DIRECT_PAIRING_REQUEST_TIMEOUT_MS,
        request: ({ client, headers }) =>
          client.pairingCredential({ headers, payload: { bindToSessionKey: true } }),
      }).pipe(
        Effect.mapError(
          (cause) =>
            new ConnectionTransientError({
              reason: "remote-unavailable",
              ...translatableDetail(
                msg`The environment could not issue a pairing code: ${{ cause: cause.message }}`,
              ),
            }),
        ),
      );
    });
    const issued = yield* registry.run(input.environmentId, mintCode).pipe(
      Effect.catchTags({
        EnvironmentNotRegisteredError: () =>
          Effect.fail(directPairingError(msg("This environment is no longer saved."))),
      }),
    );
    const revokeUnusedCode = registry
      .run(
        input.environmentId,
        executeConnectedEnvironmentHttpRequest({
          group: "auth",
          method: "POST",
          url: (urls) => urls.revokePairingLink(),
          timeoutMs: DIRECT_PAIRING_REQUEST_TIMEOUT_MS,
          request: ({ client, headers }) =>
            client.revokePairingLink({ headers, payload: { id: issued.id } }),
        }),
      )
      .pipe(Effect.ignore);
    // The code is redeemed only after the address answers as this environment.
    const paired = yield* preparePairingRegistration({
      host: learned.httpBaseUrl,
      pairingCode: issued.credential,
      expectedEnvironmentId: input.environmentId,
    }).pipe(Effect.tapError(() => revokeUnusedCode));
    if (paired.credential._tag !== "DpopConnectionCredential") {
      return yield* directPairingError(msg("This device could not sign the pairing request."));
    }
    const registration = new BearerConnectionRegistration({
      target: paired.target,
      credential: paired.credential,
      profile: new BearerConnectionProfile({
        ...paired.profile,
        ...(learned.network === undefined ? {} : { network: learned.network }),
        pairedOver: "t3-connect",
      }),
    });
    const directPairing = { generation, routeId: input.routeId };
    if (!(yield* registry.register(registration, { directPairing }))) {
      return yield* directPairingError(msg("You signed out of T3 Connect while pairing."));
    }
  },
);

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
  yield* registry.register(registration);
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

  // The server names itself, so a new address keeps the saved name.
  const label = entry.target.label;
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
      ...(entry.profile.value.pairedOver === undefined
        ? {}
        : { pairedOver: entry.profile.value.pairedOver }),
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
  const gateway = yield* GatewayAccess;

  const cache = yield* Persistence.EnvironmentCacheStore;
  const gatewayLocks = yield* KeyedLock.make<EnvironmentId>();
  const provideGatewayServices = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(GatewayAccess, gateway),
      Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry),
      Effect.provideService(ClientCapabilities.ClientPresentation, presentation),
      Effect.provideService(ConnectionCredentialStore.ConnectionCredentialStore, credentials),
      Effect.provideService(Persistence.EnvironmentCacheStore, cache),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );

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
    pairDirectly: Effect.fnUntraced(
      function* (input) {
        return yield* pairDirectlyConnection(input);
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
    beginGateway: Effect.fnUntraced(
      function* (input) {
        return yield* beginGatewaySignIn(input);
      },
      Effect.provideService(GatewayAccess, gateway),
      Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    ),
    // One at a time for a machine: a sign-in still finishing must not save a session after a
    // sign-out for the same machine has run.
    completeGateway: Effect.fnUntraced(function* (signIn, grant, options) {
      return yield* gatewayLocks.withLock(
        signIn.environmentId,
        completeGatewaySignIn(signIn, grant, options),
      );
    }, provideGatewayServices),
    cancelGateway: Effect.fn("ConnectionOnboarding.cancelGateway")(function* (signIn) {
      if (Option.isSome(gateway)) yield* discardGatewayProfile(gateway.value, signIn.profileId);
    }),
    resumeGateway: Effect.fnUntraced(function* (input) {
      return yield* gatewayLocks.withLock(input.environmentId, resumeGatewaySignIn(input));
    }, provideGatewayServices),
    signOutGateway: Effect.fnUntraced(function* (environmentId, options) {
      return yield* gatewayLocks.withLock(
        environmentId,
        signOutGatewayRoute(environmentId, options),
      );
    }, provideGatewayServices),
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
