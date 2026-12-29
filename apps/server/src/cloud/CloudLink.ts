import type {
  EnvironmentCloudLinkStateResult,
  EnvironmentCloudTunnelRequest,
  EnvironmentCloudTunnelResult,
  EnvironmentCloudPreferencesRequest,
  EnvironmentCloudRelayConfigResult,
} from "@t3tools/contracts/environmentHttp";
import {
  RelayCloudEnvironmentHealthProofPayload,
  type RelayCloudEnvironmentHealthRequest,
  RelayCloudMintCredentialProofPayload,
  type RelayCloudMintCredentialRequest,
  type RelayEnvironmentConfigRequest,
  type RelayEnvironmentHealthResponse,
  type RelayEnvironmentHealthResponseProofPayload,
  type RelayEnvironmentLinkProof,
  type RelayEnvironmentLinkProofPayload,
  RelayEnvironmentLinkChallengeResponse,
  RelayEnvironmentLinkResponse,
  type RelayEnvironmentMintResponse,
  type RelayEnvironmentMintResponseProofPayload,
  type RelayLinkProofRequest,
  type RelayManagedEndpointOrigin,
  type RelayManagedEndpointRecoveryProofPayload,
  RelayManagedEndpointRecoveryRegistrationResponse,
  RELAY_ENVIRONMENT_ROUTE_LIMIT,
  RelayManagedEndpointRecoveryResponse,
  type RelayManagedEndpointRuntimeConfig,
  type RelayEnvironmentRoute,
  RelayOkResponse,
} from "@t3tools/contracts/relay";
import { withRelayClientTracing } from "@t3tools/shared/relayTracing";
import {
  decodeRelayJwt,
  importRelayMintPublicKey,
  normalizeRelayIssuer,
  RELAY_HEALTH_REQUEST_TYP,
  RELAY_HEALTH_RESPONSE_TYP,
  RELAY_LINK_PROOF_TYP,
  RELAY_MANAGED_TUNNEL_RECOVERY_TYP,
  RELAY_MINT_REQUEST_TYP,
  RELAY_MINT_RESPONSE_TYP,
} from "@t3tools/shared/relayJwt";
import { isSecureRelayUrl, normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Hex from "effect/encoding/Hex";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import type * as HttpClientError from "effect/http/HttpClientError";
import * as HttpServer from "effect/http/HttpServer";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as AgentAwarenessRelay from "../relay/AgentAwarenessRelay.ts";
import { makeRelayEnvironmentClient } from "../relay/relayEnvironmentClient.ts";
import { loopbackUrlHostForAddress } from "../startupAccess.ts";
import {
  CLOUD_CLI_LINK_REQUESTED_SECRET,
  type CliDesiredLinkMode,
  dropRevokedCloudLink,
  readCliDesiredCloudLink,
  readCliDesiredLinkMode,
  setCliDesiredCloudLink,
} from "./CliState.ts";
import * as CliTokenManager from "./CliTokenManager.ts";
import * as CloudMintKeys from "./CloudMintKeys.ts";
import {
  AGENT_ACTIVITY_PENDING_REMOVALS_SECRET,
  CLOUD_ACCESS_WITHOUT_TUNNEL,
  CLOUD_DIRECT_ACCESS,
  CLOUD_ENDPOINT_CONFIRMED_ORIGIN,
  CLOUD_ENDPOINT_RUNTIME_CONFIG,
  CLOUD_LINK_REVOKED,
  CLOUD_LINKED_USER_ID,
  CLOUD_MINT_KEY_MANIFEST,
  CLOUD_MINT_PUBLIC_KEY,
  decodeConfirmedOrigin,
  decodeRuntimeConfig,
  encodeConfirmedOriginJson,
  encodeEndpointRuntimeConfigJson,
  HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET,
  PUBLISH_AGENT_ACTIVITY_SECRET,
  readRelayConnection,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_ISSUER_SECRET,
  RELAY_URL_SECRET,
} from "./config.ts";
import { EnvironmentSigningKey } from "./environmentKeys.ts";
import * as HostEnrollment from "./HostEnrollment.ts";
import * as ConnectReachability from "./ConnectReachability.ts";
import * as ManagedEndpointRuntime from "./ManagedEndpointRuntime.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import { relayUrlConfig } from "./publicConfig.ts";
import {
  filterRelayResponse,
  relayRequestError,
  RelayRequestError,
  shouldRetryRelayRequest,
} from "./relayResponse.ts";
import {
  hasBoundedCloudProofLifetime,
  hasExactScope,
  isLoopbackEndpointOrigin,
  isSupportedLinkProviderKind,
  linkProofScopes,
  managedEndpointRuntimeConfigsMatch,
  parseManagedEndpointLocalOrigin,
} from "./linkChecks.ts";
import { desktopUpdateRestartPending, pendingUpdateHandoffExists } from "./updateHandoff.ts";

// Covers cloudflared falling back from QUIC to HTTP/2 on a network that blocks UDP.
const TUNNEL_CONNECT_TIMEOUT = Duration.seconds(45);

// A repeat only notices that the link was removed, so it stays rare: every host sends it. Without
// a tunnel nothing else notices, and until then the account's devices stay connected.
const ROUTES_REPEAT_INTERVAL_MS = Duration.toMillis(Duration.hours(6));
const ROUTES_REPEAT_INTERVAL_WITHOUT_TUNNEL_MS = Duration.toMillis(Duration.minutes(30));
const ROUTES_RETRY_MIN_MS = Duration.toMillis(Duration.minutes(1));
const ROUTES_RETRY_MAX_MS = Duration.toMillis(Duration.minutes(30));

const CLOUD_MINT_NONCE_PREFIX = "cloud-mint-nonce-";
const CLOUD_MINT_JTI_PREFIX = "cloud-mint-jti-";
const CLOUD_HEALTH_NONCE_PREFIX = "cloud-health-nonce-";
const CLOUD_HEALTH_JTI_PREFIX = "cloud-health-jti-";
export const CLOUD_REPLAY_MARKER_PREFIXES = [
  CLOUD_MINT_NONCE_PREFIX,
  CLOUD_MINT_JTI_PREFIX,
  CLOUD_HEALTH_NONCE_PREFIX,
  CLOUD_HEALTH_JTI_PREFIX,
] as const;
const MANAGED_ENDPOINT_PROVISION_REQUEST_TIMEOUT = Duration.minutes(2);
const RELAY_CONFIG_FIELD_MESSAGES = {
  relayUrl: "Relay URL must be a secure absolute HTTPS URL.",
  relayIssuer: "Relay issuer must be a secure absolute HTTPS URL.",
  environmentCredential: "Relay environment credential is required.",
  cloudUserId: "Cloud user id is required.",
  cloudMintPublicKey: "Cloud mint public key must be a valid Ed25519 or ML-DSA-65 public key.",
} as const;

export class CloudLinkRelayConfigInvalidError extends Schema.TaggedError<CloudLinkRelayConfigInvalidError>()(
  "CloudLinkRelayConfigInvalidError",
  {
    field: Schema.Literals([
      "relayUrl",
      "relayIssuer",
      "environmentCredential",
      "cloudUserId",
      "cloudMintPublicKey",
    ]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return RELAY_CONFIG_FIELD_MESSAGES[this.field];
  }
}

export class CloudLinkOriginInvalidError extends Schema.TaggedError<CloudLinkOriginInvalidError>()(
  "CloudLinkOriginInvalidError",
  { origin: Schema.Literals(["endpoint", "local"]) },
) {
  override get message(): string {
    return this.origin === "endpoint"
      ? "Invalid managed endpoint origin."
      : "Could not resolve local environment origin.";
  }
}

export class CloudLinkNotLinkedError extends Schema.TaggedError<CloudLinkNotLinkedError>()(
  "CloudLinkNotLinkedError",
  {},
) {
  override get message(): string {
    return "Link this environment to T3 Connect first.";
  }
}

export class CloudLinkAccountMismatchError extends Schema.TaggedError<CloudLinkAccountMismatchError>()(
  "CloudLinkAccountMismatchError",
  {},
) {
  override get message(): string {
    return "This environment is already linked to a different cloud account. Unlink it before switching accounts.";
  }
}

export class CloudLinkAuthorizationMissingError extends Schema.TaggedError<CloudLinkAuthorizationMissingError>()(
  "CloudLinkAuthorizationMissingError",
  {},
) {
  override get message(): string {
    return "Run `t3 connect link` to authorize this environment.";
  }
}

const SignedRelayRequest = Schema.Literals(["health", "mint"]);

export class CloudLinkProofRejectedError extends Schema.TaggedError<CloudLinkProofRejectedError>()(
  "CloudLinkProofRejectedError",
  { request: SignedRelayRequest },
) {
  override get message(): string {
    return `Invalid cloud ${this.request} request.`;
  }
}

export class CloudLinkProofUnavailableError extends Schema.TaggedError<CloudLinkProofUnavailableError>()(
  "CloudLinkProofUnavailableError",
  { request: SignedRelayRequest },
) {
  override get message(): string {
    return `Cloud ${this.request} request cannot be checked yet; retry later.`;
  }
}

export class CloudLinkProofReplayedError extends Schema.TaggedError<CloudLinkProofReplayedError>()(
  "CloudLinkProofReplayedError",
  { request: SignedRelayRequest },
) {
  override get message(): string {
    return `Cloud ${this.request} request was already consumed.`;
  }
}

export class CloudLinkTunnelSupersededError extends Schema.TaggedError<CloudLinkTunnelSupersededError>()(
  "CloudLinkTunnelSupersededError",
  {},
) {
  override get message(): string {
    return "The managed tunnel configuration changed during registration.";
  }
}

const ENDPOINT_UNAVAILABLE_MESSAGES = {
  "runtime-not-started": "Managed endpoint runtime could not be started.",
  "origin-unconfirmed": "Managed endpoint origin could not be confirmed.",
  "relay-client-missing": "This machine could not install cloudflared, which runs the tunnel.",
  "tunnel-not-connected": "The tunnel did not connect to Cloudflare, so no tunnel was changed.",
} as const;

export class CloudLinkEndpointUnavailableError extends Schema.TaggedError<CloudLinkEndpointUnavailableError>()(
  "CloudLinkEndpointUnavailableError",
  {
    reason: Schema.Literals([
      "runtime-not-started",
      "origin-unconfirmed",
      "relay-client-missing",
      "tunnel-not-connected",
    ]),
    endpointRuntimeStatus: Schema.Unknown,
  },
) {
  override get message(): string {
    return ENDPOINT_UNAVAILABLE_MESSAGES[this.reason];
  }
}

const INTERNAL_OPERATION_MESSAGES = {
  "relay-url-unconfigured":
    "T3CODE_RELAY_URL must be configured as a secure absolute HTTPS origin.",
  "generate-link-proof": "Could not generate environment link proof.",
  "persist-relay-config": "Could not persist environment relay configuration.",
  "register-endpoint-origin": "Could not register the managed endpoint origin.",
  "resolve-server-origin": "Could not resolve the local server origin.",
  "persist-desired-link": "Could not persist desired T3 Connect link state.",
  "sign-recovery-proof": "Could not sign the managed tunnel recovery request.",
  "unsupported-recovered-tunnel":
    "T3 Connect returned an unsupported managed tunnel configuration.",
  "persist-recovered-tunnel": "Could not persist the recovered managed tunnel configuration.",
  "read-relay-config": "Could not read environment relay configuration.",
  "remove-relay-config": "Could not remove environment relay configuration.",
  "update-live-activity-preference": "Could not update T3 Connect Live Activity preferences.",
  "update-webhook-settings": "Could not update T3 Connect webhook settings.",
  "read-preferences": "Could not read environment cloud preferences.",
  "persist-preferences": "Could not persist environment cloud preferences.",
  "set-tunnel": "Could not change this environment's T3 Connect tunnel.",
  "answer-health": "Could not answer cloud health request.",
  "issue-credential": "Could not issue cloud connection credential.",
} as const;

export class CloudLinkInternalError extends Schema.TaggedError<CloudLinkInternalError>()(
  "CloudLinkInternalError",
  {
    operation: Schema.Literals(
      Object.keys(INTERNAL_OPERATION_MESSAGES) as [
        keyof typeof INTERNAL_OPERATION_MESSAGES,
        ...Array<keyof typeof INTERNAL_OPERATION_MESSAGES>,
      ],
    ),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return INTERNAL_OPERATION_MESSAGES[this.operation];
  }
}

const internalError =
  (operation: CloudLinkInternalError["operation"]) =>
  (cause: unknown): Effect.Effect<never, CloudLinkInternalError> =>
    Effect.fail(new CloudLinkInternalError({ operation, cause }));

const isPermanentLinkError = Schema.is(
  Schema.Union([
    CloudLinkRelayConfigInvalidError,
    CloudLinkOriginInvalidError,
    CloudLinkNotLinkedError,
    CloudLinkAccountMismatchError,
    CloudLinkAuthorizationMissingError,
    CloudLinkProofRejectedError,
    CloudLinkProofReplayedError,
    CloudLinkProofUnavailableError,
    CloudLinkTunnelSupersededError,
  ]),
);

export const shouldRetryCloudLink = (error: unknown): boolean =>
  shouldRetryRelayRequest(error) &&
  !isPermanentLinkError(error) &&
  !(CliTokenManager.isCloudCliCredentialRefreshError(error) && error.requiresLogin);

const rollbackFailed = (cause: unknown) =>
  Effect.logWarning("Could not roll back a T3 Connect preference", { cause });

const requireRelayUrl = relayUrlConfig.pipe(
  Effect.mapError(
    (cause) => new CloudLinkInternalError({ operation: "relay-url-unconfigured", cause }),
  ),
);

function bytesToString(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

function stringToBytes(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

export function consumeCloudReplayGuards(input: {
  readonly secrets: ServerSecretStore.ServerSecretStore["Service"];
  readonly names: ReadonlyArray<string>;
  readonly value: Uint8Array;
}) {
  return Effect.forEach(
    input.names,
    (name) =>
      input.secrets.create(name, input.value).pipe(
        Effect.as(true),
        Effect.catchIf(ServerSecretStore.isSecretStoreError, (error) =>
          ServerSecretStore.isSecretAlreadyExistsError(error)
            ? Effect.succeed(false)
            : Effect.fail(error),
        ),
      ),
    { concurrency: input.names.length },
  ).pipe(Effect.map((created) => created.every(Boolean)));
}

function validateCloudMintPublicKey(
  publicKey: string,
): Effect.Effect<void, CloudLinkRelayConfigInvalidError> {
  return importRelayMintPublicKey(publicKey).pipe(
    Effect.asVoid,
    Effect.mapError(
      (cause) => new CloudLinkRelayConfigInvalidError({ field: "cloudMintPublicKey", cause }),
    ),
  );
}

function invalidRelayConfigField(
  payload: RelayEnvironmentConfigRequest,
): CloudLinkRelayConfigInvalidError["field"] | null {
  if (!isSecureRelayUrl(payload.relayUrl)) return "relayUrl";
  if (payload.relayIssuer !== undefined && !isSecureRelayUrl(payload.relayIssuer)) {
    return "relayIssuer";
  }
  if (payload.environmentCredential.trim().length === 0) return "environmentCredential";
  if (payload.cloudUserId.trim().length === 0) return "cloudUserId";
  return null;
}

function validateRelayConfigPayload(
  payload: RelayEnvironmentConfigRequest,
): Effect.Effect<void, CloudLinkRelayConfigInvalidError> {
  const field = invalidRelayConfigField(payload);
  return field === null
    ? Effect.void
    : Effect.fail(new CloudLinkRelayConfigInvalidError({ field }));
}

function normalizePemForSignedPayload(value: string): string {
  return value.trim();
}

type ManagedTunnelRecoveryProofInput = {
  readonly environmentId: RelayManagedEndpointRecoveryProofPayload["environmentId"];
  readonly cloudUserId: string;
  readonly relayUrl: string;
} & (
  | {
      readonly action: "register";
      readonly tunnelId: string;
      readonly origin: RelayManagedEndpointOrigin;
    }
  | {
      readonly action: "recover";
      readonly origin: RelayManagedEndpointOrigin;
      readonly dnsMissing: boolean;
    }
);

export type CloudLinkError =
  | CloudLinkAccountMismatchError
  | CloudLinkAuthorizationMissingError
  | CloudLinkEndpointUnavailableError
  | CloudLinkInternalError
  | CloudLinkNotLinkedError
  | CloudLinkOriginInvalidError
  | CloudLinkProofRejectedError
  | CloudLinkProofReplayedError
  | CloudLinkProofUnavailableError
  | CloudLinkRelayConfigInvalidError
  | CloudLinkTunnelSupersededError;

type CloudLinkBackgroundError =
  | CloudLinkEndpointUnavailableError
  | CloudLinkInternalError
  | CloudLinkOriginInvalidError
  | RelayRequestError
  | ServerSecretStore.SecretStoreError
  | Schema.SchemaError
  | PlatformError.PlatformError;

type ManagedTunnelRegistration =
  | { readonly status: "not_linked" | "superseded" | "revoked" | "tunnel_off" }
  | { readonly status: "recovery_required"; readonly config: RelayManagedEndpointRuntimeConfig }
  | {
      readonly status: "ready";
      readonly endpointRuntimeStatus: ManagedEndpointRuntime.CloudManagedEndpointRuntimeStatus;
    };

export class CloudLink extends Context.Service<
  CloudLink,
  {
    /** Signs the proof the relay asks for to link this environment, for this server's own origin. */
    readonly linkProof: (
      request: RelayLinkProofRequest,
    ) => Effect.Effect<
      RelayEnvironmentLinkProof,
      | CloudLinkOriginInvalidError
      | CloudLinkInternalError
      | EnvironmentAuth.ServerAuthInternalError
      | ManagedLimits.ManagedPolicyRefusedError
    >;
    readonly applyRelayConfig: (
      payload: RelayEnvironmentConfigRequest,
    ) => Effect.Effect<
      EnvironmentCloudRelayConfigResult,
      | CloudLinkAccountMismatchError
      | CloudLinkEndpointUnavailableError
      | CloudLinkInternalError
      | CloudLinkOriginInvalidError
      | CloudLinkRelayConfigInvalidError
      | CloudLinkTunnelSupersededError
      | EnvironmentAuth.ServerAuthInternalError
      | ManagedLimits.ManagedPolicyRefusedError
      | RelayRequestError
    >;
    readonly linkState: () => Effect.Effect<
      EnvironmentCloudLinkStateResult,
      CloudLinkInternalError
    >;
    readonly unlink: () => Effect.Effect<EnvironmentCloudRelayConfigResult, CloudLinkInternalError>;
    /**
     * Turns this environment's tunnel on or off without relinking. Off, devices still sign in over
     * LAN or Tailscale. On, the tunnel gets the same address it had before. With `handover` it
     * turns another machine's tunnel off once this one is connected, and otherwise leaves
     * everything as it was.
     */
    readonly setTunnel: (
      input: EnvironmentCloudTunnelRequest,
    ) => Effect.Effect<
      EnvironmentCloudTunnelResult,
      | CloudLinkEndpointUnavailableError
      | CloudLinkInternalError
      | CloudLinkNotLinkedError
      | CloudLinkOriginInvalidError
      | ManagedLimits.ManagedPolicyRefusedError
      | RelayRequestError
    >;
    /** Lets the account's devices in again after a restart. False when no link allows it. */
    readonly resumeDirectAccess: () => Effect.Effect<boolean, ServerSecretStore.SecretStoreError>;
    /**
     * Tells T3 Connect where devices reach this environment without a tunnel. Safe to call often:
     * it sends only changes, and repeats them a few times a day to notice a removed link.
     */
    readonly publishRoutes: (routes: ReadonlyArray<RelayEnvironmentRoute>) => Effect.Effect<void>;
    readonly updatePreferences: (
      input: EnvironmentCloudPreferencesRequest,
    ) => Effect.Effect<
      EnvironmentCloudLinkStateResult,
      CloudLinkNotLinkedError | CloudLinkInternalError | ManagedLimits.ManagedPolicyRefusedError
    >;
    readonly updateLiveActivityPreference: (
      enabled: boolean,
    ) => Effect.Effect<
      RelayOkResponse,
      CloudLinkInternalError | ManagedLimits.ManagedPolicyRefusedError
    >;
    readonly answerHealthRequest: (
      request: RelayCloudEnvironmentHealthRequest,
    ) => Effect.Effect<
      RelayEnvironmentHealthResponse,
      | CloudLinkProofRejectedError
      | CloudLinkProofReplayedError
      | CloudLinkProofUnavailableError
      | CloudLinkInternalError
      | EnvironmentAuth.ServerAuthInternalError
      | ManagedLimits.ManagedPolicyRefusedError
    >;
    readonly mintCredential: (
      request: RelayCloudMintCredentialRequest,
    ) => Effect.Effect<
      RelayEnvironmentMintResponse,
      | CloudLinkProofRejectedError
      | CloudLinkProofReplayedError
      | CloudLinkProofUnavailableError
      | CloudLinkInternalError
      | EnvironmentAuth.ServerAuthInternalError
      | ManagedLimits.ManagedPolicyRefusedError
    >;
    readonly reconcileDesiredLinkIfStillDesired: (
      localOrigin: string,
    ) => Effect.Effect<
      CliDesiredLinkMode | null,
      | CloudLinkBackgroundError
      | CloudLinkAccountMismatchError
      | CloudLinkAuthorizationMissingError
      | CloudLinkRelayConfigInvalidError
      | EnvironmentAuth.ServerAuthInternalError
      | CliTokenManager.CloudCliTokenManagerError
    >;
    /** Links with an approved host request's challenge. Returns false when the request is gone. */
    readonly linkFromHostRequest: (
      localOrigin: string,
      request: {
        readonly relayUrl: string;
        readonly requestId: string;
        readonly challenge: string;
        readonly directAccess?: boolean | undefined;
      },
    ) => Effect.Effect<
      boolean,
      | CloudLinkBackgroundError
      | CloudLinkAccountMismatchError
      | CloudLinkRelayConfigInvalidError
      | EnvironmentAuth.ServerAuthInternalError
      | ManagedLimits.ManagedPolicyRefusedError
    >;
    readonly registerManagedTunnelRecovery: (
      localOrigin: string,
      options?: { readonly retryRuntimeFailures?: boolean },
    ) => Effect.Effect<ManagedTunnelRegistration, CloudLinkBackgroundError>;
    readonly recoverManagedTunnel: (
      localOrigin: string,
      expectedConfig?: RelayManagedEndpointRuntimeConfig,
      options?: {
        readonly retryRuntimeFailures?: boolean;
        readonly onRelayRequest?: Effect.Effect<void>;
        readonly dnsMissing?: boolean;
      },
    ) => Effect.Effect<boolean, CloudLinkBackgroundError>;
    readonly startManagedTunnelIfOriginConfirmed: (
      localOrigin: string,
    ) => Effect.Effect<
      boolean,
      | CloudLinkEndpointUnavailableError
      | CloudLinkOriginInvalidError
      | ServerSecretStore.SecretStoreError
    >;
    readonly releaseManagedTunnelOnShutdown: () => Effect.Effect<
      boolean,
      | CloudLinkBackgroundError
      | CliTokenManager.CloudCliTokenManagerError
      | HttpClientError.HttpClientError
    >;
  }
>()("t3/cloud/CloudLink") {}

const make = Effect.fn("CloudLink.make")(function* (options?: {
  readonly requestAwarenessCatchUp?: () => Effect.Effect<void>;
  readonly forgetAwarenessLink?: Effect.Effect<void>;
}) {
  const serviceScope = yield* Scope.Scope;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const endpointRuntime = yield* ManagedEndpointRuntime.CloudManagedEndpointRuntime;
  const reachability = yield* ConnectReachability.ConnectReachability;
  const environmentAuth = yield* EnvironmentAuth.EnvironmentAuth;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const cliTokenManager = yield* CliTokenManager.CloudCliTokenManager;
  const httpClient = yield* HttpClient.HttpClient;
  const httpServer = yield* HttpServer.HttpServer;
  const requestAwarenessCatchUp = options?.requestAwarenessCatchUp ?? (() => Effect.void);
  const forgetAwarenessLink = options?.forgetAwarenessLink ?? Effect.void;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const mintKeys = yield* CloudMintKeys.CloudMintKeys;
  const signingKey = yield* EnvironmentSigningKey;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const managedPolicy = yield* ManagedPolicy.ManagedPolicy;

  // Relay-signed text must not name a file directly; a digest is also a fixed, safe length.
  // Untraced: it runs twice per proof inside the health and mint spans.
  const replayMarkerName = Effect.fnUntraced(function* (prefix: string, value: string) {
    const hash = yield* digest.digest(Digest.sha256, stringToBytes(value)).pipe(Effect.orDie);
    return `${prefix}${Hex.encode(hash)}`;
  });

  const withSecrets = Effect.provideService(ServerSecretStore.ServerSecretStore, secrets);
  const withRuntimeFiles = <A, E>(
    effect: Effect.Effect<A, E, ServerConfig.ServerConfig | FileSystem.FileSystem | Path.Path>,
  ) =>
    effect.pipe(
      Effect.provideService(ServerConfig.ServerConfig, config),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

  const validateLinkedCloudUser = (
    cloudUserId: string,
  ): Effect.Effect<void, EnvironmentAuth.ServerAuthInternalError | CloudLinkAccountMismatchError> =>
    secrets.get(CLOUD_LINKED_USER_ID).pipe(
      Effect.mapError(
        (cause) =>
          new EnvironmentAuth.ServerAuthLinkedCloudAccountVerificationError({
            cause,
          }),
      ),
      Effect.flatMap((existing) => {
        if (Option.isNone(existing)) {
          return Effect.void;
        }
        const existingCloudUserId = bytesToString(existing.value);
        return existingCloudUserId === cloudUserId
          ? Effect.void
          : Effect.fail(new CloudLinkAccountMismatchError({}));
      }),
    );

  const readInstalledCloudUserId: Effect.Effect<string, EnvironmentAuth.ServerAuthInternalError> =
    secrets.get(CLOUD_LINKED_USER_ID).pipe(
      Effect.mapError(
        (cause) =>
          new EnvironmentAuth.ServerAuthLinkedCloudAccountReadError({
            cause,
          }),
      ),
      Effect.flatMap((bytes) =>
        Option.isSome(bytes)
          ? Effect.succeed(bytesToString(bytes.value))
          : Effect.fail(new EnvironmentAuth.ServerAuthLinkedCloudAccountMissingError({})),
      ),
    );

  // The tunnel must reach this server, so the signed origin is its own loopback address, never the caller's.
  const serverLoopbackOrigin = Effect.gen(function* () {
    const address = httpServer.address;
    if (typeof address === "string" || !("port" in address)) {
      return yield* new CloudLinkInternalError({ operation: "resolve-server-origin" });
    }
    const { origin } = parseManagedEndpointLocalOrigin(
      `http://${loopbackUrlHostForAddress(address)}:${address.port}`,
    );
    if (!isLoopbackEndpointOrigin(origin)) {
      return yield* new CloudLinkOriginInvalidError({ origin: "local" });
    }
    return origin;
  });

  const makeCloudLinkProof = Effect.fn("environment.cloud.makeLinkProof")(function* (
    request: RelayLinkProofRequest,
  ) {
    if (!isSupportedLinkProviderKind(request)) {
      return yield* new CloudLinkOriginInvalidError({ origin: "endpoint" });
    }
    const origin = yield* serverLoopbackOrigin;
    const now = yield* DateTime.now;
    const nowSeconds = Math.floor(now.epochMilliseconds / 1_000);
    // Borrow only the relay clock; the relay still verifies and consumes the challenge.
    const issuedAt = yield* decodeRelayJwt(request.challenge).pipe(
      Effect.map(({ iat }) =>
        typeof iat === "number" && Number.isSafeInteger(iat) && iat > 0 ? iat : nowSeconds,
      ),
      Effect.orElseSucceed(() => nowSeconds),
    );
    const descriptor = yield* environment.getDescriptor;
    const payload = {
      iss: `t3-env:${descriptor.environmentId}`,
      aud: normalizeRelayIssuer(request.relayIssuer),
      sub: descriptor.environmentId,
      jti: yield* random.uuidV4(),
      iat: issuedAt,
      exp: issuedAt + 5 * 60,
      challenge: request.challenge,
      descriptor,
      environmentId: descriptor.environmentId,
      environmentPublicKey: normalizePemForSignedPayload(signingKey.publicKey),
      endpoint: request.endpoint,
      origin,
      scopes: linkProofScopes(request),
      mintKeyAlgorithms: yield* mintKeys.pinnableAlgorithms,
    } satisfies RelayEnvironmentLinkProofPayload;
    return yield* signingKey
      .sign({
        typ: RELAY_LINK_PROOF_TYP,
        payload,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new EnvironmentAuth.ServerAuthCloudLinkJwtSigningError({
              cause,
            }),
        ),
      );
  });

  const linkProof = Effect.fn("environment.cloud.linkProof")(
    function* (request: RelayLinkProofRequest) {
      return yield* makeCloudLinkProof(request);
    },
    Effect.catchIf(ServerSecretStore.isSecretStoreError, internalError("generate-link-proof")),
  );

  const activateManagedTunnel = Effect.fn("environment.cloud.activateManagedTunnel")(
    function* (input: {
      readonly config: RelayManagedEndpointRuntimeConfig;
      readonly configJson: string;
      readonly origin: RelayManagedEndpointOrigin;
    }) {
      return yield* endpointRuntime.withLinkStateLock(
        Effect.gen(function* () {
          const currentConfig = yield* secrets.get(CLOUD_ENDPOINT_RUNTIME_CONFIG);
          if (
            Option.isNone(currentConfig) ||
            bytesToString(currentConfig.value) !== input.configJson
          ) {
            return null;
          }
          const status = yield* endpointRuntime.applyConfig(input.config);
          if (status.status !== "running") {
            return yield* new CloudLinkEndpointUnavailableError({
              reason: "runtime-not-started",
              endpointRuntimeStatus: status,
            });
          }
          const marker = yield* encodeConfirmedOriginJson({
            config: input.config,
            origin: input.origin,
          });
          yield* secrets.set(CLOUD_ENDPOINT_CONFIRMED_ORIGIN, stringToBytes(marker));
          return status;
        }),
      );
    },
  );

  const activateManagedTunnelWithRetry = (
    input: {
      readonly config: RelayManagedEndpointRuntimeConfig;
      readonly configJson: string;
      readonly origin: RelayManagedEndpointOrigin;
    },
    retryRuntimeFailures: boolean,
  ) => {
    const activate = activateManagedTunnel(input);
    return retryRuntimeFailures
      ? activate.pipe(
          // oxlint-disable-next-line t3code/no-unbounded-retry -- startup recovery waits for a cloudflared that is missing or failed to spawn; the while predicate or interruption ends it
          Effect.retry({
            while: (error) =>
              error._tag === "CloudLinkEndpointUnavailableError" &&
              ManagedEndpointRuntime.isRetryableManagedEndpointRuntimeStatus(
                error.endpointRuntimeStatus,
              ),
            schedule: Schedule.exponential("1 second").pipe(
              Schedule.modifyDelay(({ duration }) =>
                Effect.succeed(Duration.min(duration, Duration.seconds(30))),
              ),
              Schedule.jittered,
            ),
          }),
        )
      : activate;
  };

  const startManagedTunnelIfOriginConfirmed = Effect.fn(
    "environment.cloud.startManagedCloudTunnelIfOriginConfirmed",
  )(function* (localOrigin: string) {
    const parsedOrigin = yield* Effect.try({
      try: () => parseManagedEndpointLocalOrigin(localOrigin),
      catch: () => new CloudLinkOriginInvalidError({ origin: "local" }),
    });
    return yield* endpointRuntime.withLinkStateLock(
      Effect.gen(function* () {
        const [runtimeBytes, markerBytes] = yield* Effect.all([
          secrets.get(CLOUD_ENDPOINT_RUNTIME_CONFIG),
          secrets.get(CLOUD_ENDPOINT_CONFIRMED_ORIGIN),
        ]);
        if (Option.isNone(runtimeBytes) || (yield* readDesiredMode) === "direct") return false;
        const config = Option.getOrNull(decodeRuntimeConfig(bytesToString(runtimeBytes.value)));
        if (config === null || config.providerKind !== "cloudflare_tunnel") return false;
        // The tunnel's ingress targets the origin the relay confirmed, and another process can
        // hold any other port, so only a confirmed match for this config and listener starts it.
        if (Option.isNone(markerBytes)) return false;
        const marker = Option.getOrNull(decodeConfirmedOrigin(bytesToString(markerBytes.value)));
        if (
          marker === null ||
          !managedEndpointRuntimeConfigsMatch(marker.config, config) ||
          marker.origin.localHttpHost !== parsedOrigin.origin.localHttpHost ||
          marker.origin.localHttpPort !== parsedOrigin.origin.localHttpPort
        ) {
          return false;
        }
        const status = yield* endpointRuntime.applyConfig(config);
        if (status.status !== "running") {
          return yield* new CloudLinkEndpointUnavailableError({
            reason: "runtime-not-started",
            endpointRuntimeStatus: status,
          });
        }
        return true;
      }),
    );
  });

  const applyCloudRelayConfig = Effect.fn("environment.cloud.applyRelayConfig")(function* (
    payload: RelayEnvironmentConfigRequest,
    options?: {
      readonly lockHeld?: boolean;
      readonly confirmedOrigin?: RelayManagedEndpointOrigin;
      readonly replaceRevokedLink?: boolean;
    },
  ) {
    const apply = Effect.gen(function* () {
      yield* validateRelayConfigPayload(payload);
      yield* validateCloudMintPublicKey(payload.cloudMintPublicKey);
      // Reject unsupported runtimes before they can stop a healthy tunnel.
      if (
        payload.endpointRuntime !== null &&
        payload.endpointRuntime.providerKind !== "cloudflare_tunnel"
      ) {
        return yield* new CloudLinkEndpointUnavailableError({
          reason: "runtime-not-started",
          endpointRuntimeStatus: {
            status: "unsupported",
            providerKind: payload.endpointRuntime.providerKind,
          },
        });
      }
      // Only an explicit link replaces a revoked one: a clock-skew 401 can mark a live link revoked.
      if (options?.replaceRevokedLink === true) {
        const [revoked, previousUserId] = yield* Effect.all([
          secrets.get(CLOUD_LINK_REVOKED),
          secrets.get(CLOUD_LINKED_USER_ID),
        ]);
        // The CLI token may belong to the old account. Release it before the drop so a failed
        // write leaves the revoked mark for a retry; a partial drop can leave no user id.
        if (
          Option.isSome(revoked) &&
          Option.match(previousUserId, {
            onNone: () => true,
            onSome: (userId) => bytesToString(userId) !== payload.cloudUserId,
          })
        ) {
          yield* setCliDesiredCloudLink(false).pipe(withSecrets);
        }
        // Uninterruptible so a dropped link cannot leave its owed activity behind.
        yield* dropRevokedCloudLink.pipe(
          withSecrets,
          Effect.tap((dropped) => (dropped ? forgetAwarenessLink : Effect.void)),
          Effect.uninterruptible,
        );
      }
      yield* validateLinkedCloudUser(payload.cloudUserId);
      const endpointRuntimeJson = payload.endpointRuntime
        ? yield* encodeEndpointRuntimeConfigJson(payload.endpointRuntime)
        : null;
      yield* endpointRuntime.applyConfig(null);
      yield* secrets.remove(CLOUD_ENDPOINT_CONFIRMED_ORIGIN);
      yield* secrets.remove(CLOUD_ENDPOINT_RUNTIME_CONFIG);

      // Written together, so mint key requests never send one relay the other's credential.
      yield* mintKeys.replaceLink(
        Effect.gen(function* () {
          // The old link goes first, so a failed or interrupted relink leaves the machine unlinked
          // rather than linked with the new URL and the old credential.
          yield* secrets.remove(CLOUD_LINKED_USER_ID);
          yield* secrets.remove(RELAY_ENVIRONMENT_CREDENTIAL_SECRET);
          yield* secrets.set(RELAY_URL_SECRET, stringToBytes(payload.relayUrl));
          yield* secrets.set(
            RELAY_ISSUER_SECRET,
            stringToBytes(payload.relayIssuer ?? payload.relayUrl),
          );
          // Before the credential, so an interrupted install can be renewed but not linked anew.
          yield* secrets.remove(CLOUD_CLI_LINK_REQUESTED_SECRET);
          yield* secrets.set(
            RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
            stringToBytes(payload.environmentCredential),
          );
          yield* secrets.remove(CLOUD_LINK_REVOKED);
          // Pin first: the followed manifest is bound to the old pin, so a failed write keeps it in force.
          yield* secrets.set(CLOUD_MINT_PUBLIC_KEY, stringToBytes(payload.cloudMintPublicKey));
          yield* secrets.remove(CLOUD_MINT_KEY_MANIFEST);
        }),
      );
      if (endpointRuntimeJson !== null) {
        yield* secrets.set(CLOUD_ENDPOINT_RUNTIME_CONFIG, stringToBytes(endpointRuntimeJson));
      }
      // The linked user goes last: it marks a complete link that startup can recover. After a
      // partial write the machine stays unlinked, recovery skips it, and `--for` can ask again.
      const directAccess = payload.directAccess ?? payload.endpointRuntime !== null;
      yield* directAccess
        ? secrets.set(
            CLOUD_DIRECT_ACCESS,
            stringToBytes(payload.endpointRuntime === null ? CLOUD_ACCESS_WITHOUT_TUNNEL : "true"),
          )
        : secrets.remove(CLOUD_DIRECT_ACCESS);
      // This link replaces what an earlier link command asked for, or startup would restore it.
      if (yield* readCliDesiredCloudLink.pipe(withSecrets)) {
        const access = payload.endpointRuntime === null ? "direct" : "managed";
        yield* setCliDesiredCloudLink(true, directAccess ? access : "publish_only").pipe(
          withSecrets,
        );
      }
      yield* secrets.set(CLOUD_LINKED_USER_ID, stringToBytes(payload.cloudUserId));
      yield* endpointRuntime.setAccessWanted(directAccess);
      yield* requestAwarenessCatchUp();
      if (payload.endpointRuntime === null || options?.confirmedOrigin === undefined) {
        return {
          ok: true,
          endpointRuntimeStatus: { status: "disabled" },
        } satisfies EnvironmentCloudRelayConfigResult;
      }
      const endpointRuntimeStatus = yield* endpointRuntime.applyConfig(payload.endpointRuntime);
      if (endpointRuntimeStatus.status !== "running") {
        return yield* new CloudLinkEndpointUnavailableError({
          reason: "runtime-not-started",
          endpointRuntimeStatus,
        });
      }
      const marker = yield* encodeConfirmedOriginJson({
        config: payload.endpointRuntime,
        origin: options.confirmedOrigin,
      });
      yield* secrets.set(CLOUD_ENDPOINT_CONFIRMED_ORIGIN, stringToBytes(marker));
      return { ok: true, endpointRuntimeStatus } satisfies EnvironmentCloudRelayConfigResult;
    });
    return yield* options?.lockHeld ? apply : endpointRuntime.withLinkStateLock(apply);
  });

  const relayClientRequest = <A>(input: {
    readonly url: string;
    /** Omitted for host-request calls, which a signed proof in the body authorizes. */
    readonly token?: string;
    readonly payload: unknown;
    readonly schema: Schema.Decoder<A>;
    readonly timeout?: Duration.Input;
  }) =>
    HttpClientRequest.post(input.url).pipe(
      (request) =>
        input.token === undefined ? request : HttpClientRequest.bearerToken(request, input.token),
      HttpClientRequest.bodyJson(input.payload),
      Effect.flatMap(httpClient.execute),
      Effect.flatMap(filterRelayResponse),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(input.schema)),
      Effect.timeout(input.timeout ?? "10 seconds"),
      Effect.mapError(relayRequestError),
      withRelayClientTracing,
    );

  const makeLinkProof = (
    parsedOrigin: ReturnType<typeof parseManagedEndpointLocalOrigin>,
    relayUrl: string,
    {
      challenge,
      directAccess,
    }: Pick<RelayEnvironmentLinkChallengeResponse, "challenge" | "directAccess">,
    mode: CliDesiredLinkMode,
  ) =>
    makeCloudLinkProof({
      challenge,
      relayIssuer: relayUrl,
      endpoint: {
        httpBaseUrl: parsedOrigin.httpBaseUrl,
        wsBaseUrl: parsedOrigin.wsBaseUrl,
        providerKind: mode === "managed" ? "cloudflare_tunnel" : "manual",
      },
      origin: parsedOrigin.origin,
      directAccess: directAccess === true && mode !== "publish_only",
    });

  /** Installs the credentials from a relay link response. The caller holds the link-state lock. */
  const installLink = (
    relayUrl: string,
    link: RelayEnvironmentLinkResponse,
    options: {
      readonly confirmedOrigin: RelayManagedEndpointOrigin;
      readonly replaceRevokedLink?: boolean;
    },
  ) =>
    applyCloudRelayConfig(
      {
        relayUrl,
        relayIssuer: link.relayIssuer,
        cloudUserId: link.cloudUserId,
        environmentCredential: link.environmentCredential,
        cloudMintPublicKey: link.cloudMintPublicKey,
        endpointRuntime: link.endpointRuntime,
        ...(link.directAccess === undefined ? {} : { directAccess: link.directAccess }),
      },
      { lockHeld: true, ...options },
    );

  const reconcileDesiredCloudLinkWith = Effect.fn("environment.cloud.reconcileDesiredLinkWith")(
    function* (localOrigin: string) {
      const parsedOrigin = yield* Effect.try({
        try: () => parseManagedEndpointLocalOrigin(localOrigin),
        catch: () => new CloudLinkOriginInvalidError({ origin: "local" }),
      });
      const token = yield* cliTokenManager.getExisting.pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.fail(new CloudLinkAuthorizationMissingError({})),
            onSome: Effect.succeed,
          }),
        ),
      );
      const mode = yield* readCliDesiredLinkMode.pipe(withSecrets);
      const managedTunnelsEnabled = mode === "managed";
      const relayUrl = yield* requireRelayUrl;
      const linkRequested = Option.isSome(yield* secrets.get(CLOUD_CLI_LINK_REQUESTED_SECRET));
      const wasLinked = Option.isSome(yield* secrets.get(RELAY_ENVIRONMENT_CREDENTIAL_SECRET));
      const challenge = yield* relayClientRequest({
        url: `${relayUrl}/v1/client/environment-link-challenges`,
        token: token.accessToken,
        payload: {
          notificationsEnabled: true,
          liveActivitiesEnabled: true,
          managedTunnelsEnabled,
        },
        schema: RelayEnvironmentLinkChallengeResponse,
      });
      const proof = yield* makeLinkProof(parsedOrigin, relayUrl, challenge, mode);
      const link = yield* relayClientRequest({
        url: `${relayUrl}/v1/client/environment-links`,
        token: token.accessToken,
        payload: {
          proof,
          notificationsEnabled: true,
          liveActivitiesEnabled: true,
          managedTunnelsEnabled,
          directAccessEnabled: challenge.directAccess === true && mode !== "publish_only",
          ...(wasLinked && !linkRequested ? { renewOnly: true } : {}),
        },
        schema: RelayEnvironmentLinkResponse,
        timeout: MANAGED_ENDPOINT_PROVISION_REQUEST_TIMEOUT,
      });
      // A machine that joins without a tunnel waits for the user to give it one. One that had a
      // tunnel and came back to a full account asks again on its next start.
      const joinedWithout = link.tunnelLimitReached !== undefined && linkRequested;
      const linkedMode = joinedWithout ? "direct" : mode;
      yield* installLink(relayUrl, link, {
        confirmedOrigin: parsedOrigin.origin,
        replaceRevokedLink: linkRequested,
      });
      // After the install, which forgets what the CLI asked for when it replaces another account's
      // link.
      yield* setCliDesiredCloudLink(true, linkedMode).pipe(withSecrets);
      if (link.tunnelLimitReached !== undefined) {
        yield* Effect.logWarning(
          "Linked to T3 Connect without a tunnel because the account has none left. Devices can connect over LAN or Tailscale.",
          { tunnelLimit: link.tunnelLimitReached },
        );
      }
      return linkedMode;
    },
    Effect.catchIf(ServerSecretStore.isSecretStoreError, internalError("persist-desired-link")),
  );

  const linkFromHostRequest = Effect.fn("environment.cloud.linkFromHostRequest")(
    function* (
      localOrigin: string,
      request: {
        readonly relayUrl: string;
        readonly requestId: string;
        readonly challenge: string;
        readonly directAccess?: boolean | undefined;
      },
    ) {
      const parsedOrigin = yield* Effect.try({
        try: () => parseManagedEndpointLocalOrigin(localOrigin),
        catch: () => new CloudLinkOriginInvalidError({ origin: "local" }),
      });
      return yield* endpointRuntime.withLinkStateLock(
        Effect.gen(function* () {
          // Unlink or cancel may have cleared the request since the poll.
          if (!(yield* HostEnrollment.isCurrentHostRequest(request.requestId).pipe(withSecrets))) {
            return false;
          }
          const proof = yield* makeLinkProof(parsedOrigin, request.relayUrl, request, "managed");
          const link = yield* relayClientRequest({
            url: `${request.relayUrl}/v1/host-requests/${encodeURIComponent(request.requestId)}/link`,
            payload: { proof },
            schema: RelayEnvironmentLinkResponse,
            timeout: MANAGED_ENDPOINT_PROVISION_REQUEST_TIMEOUT,
          });
          // Rechecks under the host-request lock: an unlink that finished during `/link` wins.
          return yield* HostEnrollment.activateHostRequest(
            request.requestId,
            installLink(request.relayUrl, link, {
              confirmedOrigin: parsedOrigin.origin,
              replaceRevokedLink: true,
            }),
          ).pipe(withSecrets);
        }),
      );
    },
    Effect.catchIf(ServerSecretStore.isSecretStoreError, internalError("persist-desired-link")),
  );

  const reconcileDesiredLinkIfStillDesired = Effect.fn(
    "environment.cloud.reconcileDesiredLinkIfStillDesired",
  )(function* (localOrigin: string) {
    const linked = yield* secrets.get(RELAY_ENVIRONMENT_CREDENTIAL_SECRET);
    return yield* endpointRuntime
      .withLinkStateLock(
        Effect.gen(function* () {
          if (!(yield* readCliDesiredCloudLink.pipe(withSecrets))) {
            return null;
          }
          return yield* reconcileDesiredCloudLinkWith(localOrigin);
        }),
      )
      .pipe(
        Effect.tapError(
          Effect.fnUntraced(function* (error) {
            if (error._tag !== "RelayRequestError" || error.rejection !== "link_removed") return;
            // Any other link finds out from its own credential, which holds even when the CLI is
            // signed in to another account.
            if ((yield* readCliDesiredLinkMode.pipe(withSecrets)) !== "publish_only") return;
            if (Option.isSome(linked)) yield* markLinkRevoked(bytesToString(linked.value), error);
          }),
        ),
      );
  });

  const makeManagedTunnelRecoveryProof = Effect.fn(
    "environment.cloud.makeManagedTunnelRecoveryProof",
  )(function* (input: ManagedTunnelRecoveryProofInput) {
    const configuredIssuer = yield* secrets.get(RELAY_ISSUER_SECRET);
    const now = yield* DateTime.now;
    const issuedAt = Math.floor(now.epochMilliseconds / 1_000);
    const claims = {
      iss: `t3-env:${input.environmentId}`,
      aud: normalizeRelayIssuer(
        Option.isSome(configuredIssuer) ? bytesToString(configuredIssuer.value) : input.relayUrl,
      ),
      sub: input.environmentId,
      jti: yield* random.uuidV4(),
      iat: issuedAt,
      exp: issuedAt + 60,
      environmentId: input.environmentId,
      cloudUserId: input.cloudUserId,
    };
    const payload =
      input.action === "register"
        ? {
            ...claims,
            action: "register" as const,
            tunnelId: input.tunnelId,
            origin: input.origin,
          }
        : {
            ...claims,
            action: "recover" as const,
            origin: input.origin,
            ...(input.dnsMissing ? { dnsMissing: true } : {}),
          };

    return yield* signingKey
      .sign({
        typ: RELAY_MANAGED_TUNNEL_RECOVERY_TYP,
        payload,
      })
      .pipe(
        Effect.mapError(
          (cause) => new CloudLinkInternalError({ operation: "sign-recovery-proof", cause }),
        ),
      );
  });

  /** Keep credentials: clock skew can cause 401s. A relink during the request returns false without marking; accepted registration clears the mark. */
  const markLinkRevoked = (credential: string, cause: RelayRequestError) =>
    endpointRuntime.withLinkStateLock(
      Effect.gen(function* () {
        const current = yield* secrets.get(RELAY_ENVIRONMENT_CREDENTIAL_SECRET);
        if (Option.isNone(current) || bytesToString(current.value) !== credential) {
          return false;
        }
        yield* Effect.logWarning(
          "T3 Connect no longer accepts this environment's link. Link it again to restore remote access.",
          { cause },
        );
        yield* secrets.set(CLOUD_LINK_REVOKED, stringToBytes("true"));
        yield* endpointRuntime.setAccessWanted(false);
        return true;
      }),
    );

  /** Whether the link, and its tunnel config when given, are still what a request started from. */
  const isLinkUnchanged = Effect.fnUntraced(function* (
    credential: string,
    configJson?: string | null,
  ) {
    const [currentCredential, currentConfig] = yield* Effect.all([
      secrets.get(RELAY_ENVIRONMENT_CREDENTIAL_SECRET),
      secrets.get(CLOUD_ENDPOINT_RUNTIME_CONFIG),
    ]);
    return (
      Option.isSome(currentCredential) &&
      bytesToString(currentCredential.value) === credential &&
      (configJson === undefined ||
        Option.getOrNull(Option.map(currentConfig, bytesToString)) === configJson)
    );
  });

  /**
   * Forgets a tunnel that was turned off. The link stays, so devices still connect directly. False
   * when another link or, with `configJson`, another tunnel has replaced it.
   */
  const dropTunnel = (credential: string, configJson?: string | null) =>
    endpointRuntime.withLinkStateLock(
      Effect.gen(function* () {
        if (!(yield* isLinkUnchanged(credential, configJson))) return false;
        yield* endpointRuntime.applyConfig(null);
        yield* secrets.set(CLOUD_DIRECT_ACCESS, stringToBytes(CLOUD_ACCESS_WITHOUT_TUNNEL));
        yield* secrets.remove(CLOUD_ENDPOINT_CONFIRMED_ORIGIN);
        yield* secrets.remove(CLOUD_ENDPOINT_RUNTIME_CONFIG);
        // Otherwise a CLI link asks for a tunnel again on the next start.
        yield* setDesiredTunnel(false);
        // The account forgot this machine's addresses when it got the tunnel, and needs them now.
        publishedRoutes = null;
        yield* endpointRuntime.setAccessWanted(true);
        return true;
      }),
    );

  const setDesiredTunnel = Effect.fn("environment.cloud.setDesiredTunnel")(function* (
    enabled: boolean,
  ) {
    if (!(yield* readCliDesiredCloudLink)) return;
    if ((yield* readCliDesiredLinkMode) === "publish_only") return;
    yield* setCliDesiredCloudLink(true, enabled ? "managed" : "direct");
  }, withSecrets);

  /** Saves and starts a tunnel the relay gave this link. False when the link changed meanwhile. */
  const installTunnel = Effect.fnUntraced(function* (input: {
    readonly credential: string;
    readonly previousConfig: Option.Option<Uint8Array>;
    readonly endpointRuntime: RelayManagedEndpointRuntimeConfig;
    readonly origin: RelayManagedEndpointOrigin;
    readonly retryRuntimeFailures: boolean;
  }) {
    if (input.endpointRuntime.providerKind !== "cloudflare_tunnel") {
      return yield* new CloudLinkInternalError({ operation: "unsupported-recovered-tunnel" });
    }
    const encoded = yield* encodeEndpointRuntimeConfigJson(input.endpointRuntime).pipe(
      Effect.mapError(
        (cause) => new CloudLinkInternalError({ operation: "persist-recovered-tunnel", cause }),
      ),
    );
    const previousConfig = Option.getOrNull(Option.map(input.previousConfig, bytesToString));
    const stored = yield* endpointRuntime.withLinkStateLock(
      Effect.gen(function* () {
        if (!(yield* isLinkUnchanged(input.credential, previousConfig))) return false;
        yield* secrets.set(CLOUD_ENDPOINT_RUNTIME_CONFIG, stringToBytes(encoded));
        yield* secrets.set(CLOUD_DIRECT_ACCESS, stringToBytes("true"));
        yield* secrets.remove(CLOUD_ENDPOINT_CONFIRMED_ORIGIN);
        yield* secrets.remove(CLOUD_LINK_REVOKED);
        yield* endpointRuntime.setAccessWanted(true);
        return true;
      }),
    );
    if (!stored) return false;
    const status = yield* activateManagedTunnelWithRetry(
      { config: input.endpointRuntime, configJson: encoded, origin: input.origin },
      input.retryRuntimeFailures,
    );
    return status !== null;
  });

  /** The mode a CLI link asked for, or null when the CLI asked for no link. */
  const readDesiredMode = Effect.gen(function* () {
    return (yield* readCliDesiredCloudLink) ? yield* readCliDesiredLinkMode : null;
  }).pipe(withSecrets);

  /** For a tunnel that `t3 connect tunnel off` turned off while the server was stopped. */
  const turnOffStoppedTunnel = Effect.suspend(() => setTunnel({ enabled: false })).pipe(
    Effect.as({ status: "tunnel_off" as const }),
    Effect.catchTags({
      CloudLinkNotLinkedError: () => Effect.succeed({ status: "not_linked" as const }),
    }),
  );

  const registerManagedTunnelRecovery = Effect.fn(
    "environment.cloud.registerManagedCloudTunnelRecovery",
  )(function* (localOrigin: string, options?: { readonly retryRuntimeFailures?: boolean }) {
    const [
      runtimeConfig,
      relayUrl,
      cloudUserId,
      environmentCredential,
      directAccess,
      revoked,
      linkRequested,
    ] = yield* Effect.all([
      secrets.get(CLOUD_ENDPOINT_RUNTIME_CONFIG),
      secrets.get(RELAY_URL_SECRET),
      secrets.get(CLOUD_LINKED_USER_ID),
      secrets.get(RELAY_ENVIRONMENT_CREDENTIAL_SECRET),
      secrets.get(CLOUD_DIRECT_ACCESS),
      secrets.get(CLOUD_LINK_REVOKED),
      secrets.get(CLOUD_CLI_LINK_REQUESTED_SECRET),
    ]);
    if (
      Option.isNone(relayUrl) ||
      Option.isNone(cloudUserId) ||
      Option.isNone(environmentCredential) ||
      (Option.isNone(runtimeConfig) && Option.isSome(linkRequested))
    ) {
      return { status: "not_linked" as const };
    }
    const mode = yield* readDesiredMode;
    // A clean stop forgets the tunnel but still counts on getting it back. A link from before
    // CLOUD_DIRECT_ACCESS always had one.
    const hadTunnel =
      Option.isSome(runtimeConfig) ||
      Option.getOrNull(Option.map(directAccess, bytesToString)) !== CLOUD_ACCESS_WITHOUT_TUNNEL;
    const turnedOffWhileStopped = mode === "direct" && hadTunnel;
    // Nothing links this one again, so the next address report can find out if it was removed.
    if (
      Option.isNone(revoked) &&
      Option.isNone(runtimeConfig) &&
      mode !== "managed" &&
      !turnedOffWhileStopped
    ) {
      return { status: Option.isNone(directAccess) ? "not_linked" : "tunnel_off" } as const;
    }

    const configJson = Option.getOrNull(Option.map(runtimeConfig, bytesToString));
    const config = configJson === null ? null : Option.getOrNull(decodeRuntimeConfig(configJson));
    if (configJson !== null && config?.providerKind !== "cloudflare_tunnel") {
      return { status: "not_linked" as const };
    }

    const parsedOrigin = yield* Effect.try({
      try: () => parseManagedEndpointLocalOrigin(localOrigin),
      catch: () => new CloudLinkOriginInvalidError({ origin: "local" }),
    });
    if (config !== null && config.tunnelId === undefined) {
      return { status: "recovery_required" as const, config };
    }
    // Without a tunnel this only asks whether the link and its tunnel are still on. No tunnel has
    // this ID, so the answer is never "ready".
    const tunnelId = config?.tunnelId ?? "released";
    const origin = parsedOrigin.origin;
    const environmentId = yield* environment.getEnvironmentId;
    const relayUrlValue = bytesToString(relayUrl.value);
    const cloudUserIdValue = bytesToString(cloudUserId.value);
    const proof = yield* makeManagedTunnelRecoveryProof({
      action: "register",
      environmentId,
      cloudUserId: cloudUserIdValue,
      relayUrl: relayUrlValue,
      tunnelId,
      origin,
    });
    const credential = bytesToString(environmentCredential.value);
    const registered = yield* relayClientRequest({
      url: `${relayUrlValue}/v1/environments/${encodeURIComponent(environmentId)}/tunnel/recovery`,
      token: credential,
      payload: {
        cloudUserId: cloudUserIdValue,
        tunnelId,
        origin,
        proof,
      },
      schema: RelayManagedEndpointRecoveryRegistrationResponse,
    }).pipe(
      Effect.catchTags({
        RelayRequestError: (error) =>
          error.rejection === "unauthorized"
            ? markLinkRevoked(credential, error).pipe(
                Effect.map((marked) => (marked ? ("revoked" as const) : ("superseded" as const))),
              )
            : Effect.fail(error),
      }),
    );
    if (registered === "revoked" || registered === "superseded") {
      const replaced = registered === "revoked" && Option.isSome(linkRequested);
      return { status: replaced ? "not_linked" : registered } as const;
    }
    const cleared = yield* endpointRuntime.withLinkStateLock(
      Effect.gen(function* () {
        if (!(yield* isLinkUnchanged(credential, configJson))) return false;
        yield* secrets.remove(CLOUD_LINK_REVOKED);
        // This link answers it, so it must not link the machine again after a later removal.
        yield* secrets.remove(CLOUD_CLI_LINK_REQUESTED_SECRET);
        if (Option.isNone(directAccess)) {
          yield* secrets.set(CLOUD_DIRECT_ACCESS, stringToBytes("true"));
        }
        yield* endpointRuntime.setAccessWanted(true);
        return true;
      }),
    );
    if (!cleared) {
      return { status: "superseded" as const };
    }
    if (turnedOffWhileStopped) return yield* turnOffStoppedTunnel;
    if (registered.status === "tunnel_off" && hadTunnel) {
      yield* dropTunnel(credential, configJson);
      return { status: registered.status };
    }
    if (config === null || configJson === null) {
      return { status: mode === "managed" ? "not_linked" : "tunnel_off" } as const;
    }
    if (registered.status !== "ready") {
      return { status: "recovery_required" as const, config };
    }
    const endpointRuntimeStatus = yield* activateManagedTunnelWithRetry(
      {
        config,
        configJson,
        origin,
      },
      options?.retryRuntimeFailures === true,
    );
    return endpointRuntimeStatus === null
      ? { status: "superseded" as const }
      : { status: "ready" as const, endpointRuntimeStatus };
  });

  const recoverManagedTunnel = Effect.fn("environment.cloud.recoverManagedCloudTunnel")(function* (
    localOrigin: string,
    expectedConfig?: RelayManagedEndpointRuntimeConfig,
    options?: {
      readonly retryRuntimeFailures?: boolean;
      readonly onRelayRequest?: Effect.Effect<void>;
      readonly dnsMissing?: boolean;
    },
  ) {
    const [runtimeConfig, relayUrl, cloudUserId, environmentCredential] = yield* Effect.all([
      secrets.get(CLOUD_ENDPOINT_RUNTIME_CONFIG),
      secrets.get(RELAY_URL_SECRET),
      secrets.get(CLOUD_LINKED_USER_ID),
      secrets.get(RELAY_ENVIRONMENT_CREDENTIAL_SECRET),
    ]);
    if (
      Option.isNone(runtimeConfig) ||
      Option.isNone(relayUrl) ||
      Option.isNone(cloudUserId) ||
      Option.isNone(environmentCredential)
    ) {
      return false;
    }
    if (expectedConfig !== undefined) {
      const current = Option.getOrNull(decodeRuntimeConfig(bytesToString(runtimeConfig.value)));
      if (
        current === null ||
        current.providerKind !== expectedConfig.providerKind ||
        current.connectorToken !== expectedConfig.connectorToken ||
        current.tunnelId !== expectedConfig.tunnelId ||
        current.tunnelName !== expectedConfig.tunnelName
      ) {
        return false;
      }
    }

    const parsedOrigin = yield* Effect.try({
      try: () => parseManagedEndpointLocalOrigin(localOrigin),
      catch: () => new CloudLinkOriginInvalidError({ origin: "local" }),
    });

    const environmentId = yield* environment.getEnvironmentId;
    const relayUrlValue = bytesToString(relayUrl.value);
    const cloudUserIdValue = bytesToString(cloudUserId.value);
    const origin = parsedOrigin.origin;
    const proof = yield* makeManagedTunnelRecoveryProof({
      action: "recover",
      environmentId,
      cloudUserId: cloudUserIdValue,
      relayUrl: relayUrlValue,
      origin,
      dnsMissing: options?.dnsMissing === true,
    });
    const credential = bytesToString(environmentCredential.value);
    if (options?.onRelayRequest !== undefined) {
      yield* options.onRelayRequest;
    }
    const recovered = yield* relayClientRequest({
      url: `${relayUrlValue}/v1/environments/${encodeURIComponent(environmentId)}/tunnel`,
      token: credential,
      payload: {
        cloudUserId: cloudUserIdValue,
        origin,
        proof,
      },
      schema: RelayManagedEndpointRecoveryResponse,
      timeout: MANAGED_ENDPOINT_PROVISION_REQUEST_TIMEOUT,
    }).pipe(
      Effect.tapError((error) =>
        error.rejection === "unauthorized" ? markLinkRevoked(credential, error) : Effect.void,
      ),
    );
    if (recovered.endpointRuntime === null) {
      yield* dropTunnel(credential, bytesToString(runtimeConfig.value));
      return false;
    }
    return yield* installTunnel({
      credential,
      previousConfig: runtimeConfig,
      endpointRuntime: recovered.endpointRuntime,
      origin,
      retryRuntimeFailures: options?.retryRuntimeFailures === true,
    });
  });

  const applyRelayConfig = Effect.fn("environment.cloud.relayConfig")(
    function* (payload: RelayEnvironmentConfigRequest) {
      const result = yield* applyCloudRelayConfig(payload, { replaceRevokedLink: true });
      if (payload.endpointRuntime?.providerKind === "cloudflare_tunnel") {
        const address = httpServer.address;
        if (typeof address === "string" || !("port" in address)) {
          return yield* new CloudLinkInternalError({ operation: "resolve-server-origin" });
        }
        const registration = yield* registerManagedTunnelRecovery(
          `http://${loopbackUrlHostForAddress(address)}:${address.port}`,
        ).pipe(
          Effect.retry({
            times: 2,
            while: (error) =>
              shouldRetryCloudLink(error) && error._tag !== "CloudLinkEndpointUnavailableError",
          }),
        );
        if (registration.status === "superseded") {
          return yield* new CloudLinkTunnelSupersededError({});
        }
        if (registration.status === "recovery_required") {
          yield* endpointRuntime.requestRecovery(registration.config);
        }
        if (registration.status !== "ready") {
          return yield* new CloudLinkEndpointUnavailableError({
            reason: "origin-unconfirmed",
            endpointRuntimeStatus: { status: "disabled" },
          });
        }
        return {
          ok: true,
          endpointRuntimeStatus: registration.endpointRuntimeStatus,
        } satisfies EnvironmentCloudRelayConfigResult;
      }
      return result;
    },
    Effect.catchIf(ServerSecretStore.isSecretStoreError, internalError("persist-relay-config")),
    Effect.catchTags({
      SchemaError: internalError("persist-relay-config"),
    }),
  );

  // Cloudflare bills provisioned tunnels even while environments are offline.
  const releaseManagedTunnelOnShutdown = Effect.fn(
    "environment.cloud.releaseManagedTunnelOnShutdown",
  )(function* () {
    const runtimeConfig = yield* secrets.get(CLOUD_ENDPOINT_RUNTIME_CONFIG);
    if (Option.isNone(runtimeConfig)) {
      return false;
    }
    // CLI authorization releases only CLI-desired managed links; web/mobile links recover by credential and expire through the relay reaper.
    if (
      !(yield* readCliDesiredCloudLink.pipe(withSecrets)) ||
      (yield* readCliDesiredLinkMode.pipe(withSecrets)) !== "managed"
    ) {
      return false;
    }
    // Update handoffs reuse the tunnel: replacing it adds 1-2 minutes of hostname propagation.
    if (
      (yield* withRuntimeFiles(desktopUpdateRestartPending)) ||
      (yield* withRuntimeFiles(pendingUpdateHandoffExists))
    ) {
      yield* Effect.logInfo("Keeping the managed tunnel across the update restart");
      return false;
    }
    const relayUrl = yield* requireRelayUrl.pipe(Effect.option);
    const installedRelayUrl = yield* secrets.get(RELAY_URL_SECRET);
    if (
      Option.isNone(relayUrl) ||
      Option.isNone(installedRelayUrl) ||
      normalizeSecureRelayUrl(bytesToString(installedRelayUrl.value)) !== relayUrl.value
    ) {
      return false;
    }
    const token = yield* cliTokenManager.getExisting;
    if (Option.isNone(token)) {
      return false;
    }
    const environmentId = yield* environment.getEnvironmentId;
    yield* endpointRuntime.applyConfig(null);
    const response = yield* HttpClientRequest.delete(
      `${relayUrl.value}/v1/client/environment-links/${encodeURIComponent(environmentId)}/tunnel`,
    ).pipe(
      HttpClientRequest.bearerToken(token.value.accessToken),
      httpClient.execute,
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.flatMap(filterRelayResponse),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(RelayOkResponse)),
      withRelayClientTracing,
    );
    // ok:false means concurrent provisioning owns the tunnel; preserve its config.
    if (!response.ok) {
      return false;
    }
    // Released tokens are dead; remove only this shutdown's config to preserve a fast restart's replacement.
    const storedConfig = yield* secrets.get(CLOUD_ENDPOINT_RUNTIME_CONFIG);
    if (
      Option.isSome(storedConfig) &&
      bytesToString(storedConfig.value) === bytesToString(runtimeConfig.value)
    ) {
      yield* secrets.remove(CLOUD_ENDPOINT_RUNTIME_CONFIG);
      yield* secrets.remove(CLOUD_ENDPOINT_CONFIRMED_ORIGIN);
    }
    return true;
  });

  const readCloudLinkState = Effect.fn("environment.cloud.readLinkState")(function* () {
    const [
      cloudUserId,
      relayUrl,
      relayIssuer,
      endpointRuntimeConfig,
      publishAgentActivity,
      holdWebhooks,
      revoked,
      directAccess,
    ] = yield* Effect.all(
      [
        secrets.get(CLOUD_LINKED_USER_ID),
        secrets.get(RELAY_URL_SECRET),
        secrets.get(RELAY_ISSUER_SECRET),
        secrets.get(CLOUD_ENDPOINT_RUNTIME_CONFIG),
        secrets.get(PUBLISH_AGENT_ACTIVITY_SECRET),
        secrets.get(HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET),
        secrets.get(CLOUD_LINK_REVOKED),
        secrets.get(CLOUD_DIRECT_ACCESS),
      ],
      { concurrency: 9 },
    );
    // The hostname arrives once cloudflared connects, before any check passes.
    const connector = Option.isSome(endpointRuntimeConfig)
      ? yield* endpointRuntime.inspectConnector
      : null;
    const latestReachability = yield* reachability.latest({
      configured: Option.isSome(endpointRuntimeConfig),
      connectorPid: connector?.pid ?? null,
    });
    return {
      linked: Option.isSome(cloudUserId),
      linkRevoked: Option.isSome(cloudUserId) && Option.isSome(revoked),
      cloudUserId: Option.isSome(cloudUserId) ? bytesToString(cloudUserId.value) : null,
      relayUrl: Option.isSome(relayUrl) ? bytesToString(relayUrl.value) : null,
      relayIssuer: Option.isSome(relayIssuer) ? bytesToString(relayIssuer.value) : null,
      managedTunnelActive: Option.isSome(endpointRuntimeConfig),
      directAccess:
        Option.isSome(cloudUserId) &&
        (Option.isSome(directAccess) || Option.isSome(endpointRuntimeConfig)),
      publishAgentActivity: Option.isSome(publishAgentActivity)
        ? bytesToString(publishAgentActivity.value) === "true"
        : false,
      holdWebhooksWhileOffline:
        Option.isSome(holdWebhooks) && bytesToString(holdWebhooks.value) === "true",
      ...(Option.isSome(latestReachability) ? { reachability: latestReachability.value } : {}),
      ...(connector?.hostname ? { tunnelHostname: connector.hostname } : {}),
    } satisfies EnvironmentCloudLinkStateResult;
  });

  const linkState = Effect.fn("environment.cloud.linkState")(
    function* () {
      return yield* readCloudLinkState();
    },
    Effect.catchIf(ServerSecretStore.isSecretStoreError, internalError("read-relay-config")),
  );

  const unlink = Effect.fn("environment.cloud.unlink")(
    function* () {
      const result = yield* endpointRuntime.withLinkStateLock(
        Effect.gen(function* () {
          // Drop any open host request under its lock so an in-flight approval cannot reinstall a link.
          const hostRequest = yield* HostEnrollment.withHostRequestLock(
            HostEnrollment.removeLocalHostRequestUnlocked(),
          ).pipe(withSecrets);
          const endpointRuntimeStatus = yield* endpointRuntime.applyConfig(null);
          yield* endpointRuntime.setAccessWanted(false);
          yield* Effect.all(
            [
              secrets.remove(CLOUD_LINKED_USER_ID),
              secrets.remove(RELAY_URL_SECRET),
              secrets.remove(RELAY_ISSUER_SECRET),
              secrets.remove(RELAY_ENVIRONMENT_CREDENTIAL_SECRET),
              // Pin before manifest: verification reads them in the other order (CloudMintKeys.ts).
              mintKeys.replaceLink(
                secrets
                  .remove(CLOUD_MINT_PUBLIC_KEY)
                  .pipe(Effect.andThen(secrets.remove(CLOUD_MINT_KEY_MANIFEST))),
              ),
              secrets.remove(CLOUD_ENDPOINT_RUNTIME_CONFIG),
              secrets.remove(CLOUD_ENDPOINT_CONFIRMED_ORIGIN),
              secrets.remove(CLOUD_DIRECT_ACCESS),
              secrets.remove(PUBLISH_AGENT_ACTIVITY_SECRET),
              secrets.remove(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET),
              secrets.remove(HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET),
              secrets.remove(CLOUD_LINK_REVOKED),
            ],
            { concurrency: 10 },
            // Also when the caller gives up: once the credential may be gone, its owed activity goes.
          ).pipe(Effect.ensuring(forgetAwarenessLink));
          yield* setCliDesiredCloudLink(false).pipe(withSecrets);
          return {
            hostRequest,
            result: {
              ok: true,
              endpointRuntimeStatus,
            } satisfies EnvironmentCloudRelayConfigResult,
          };
        }),
      );
      if (
        result.hostRequest !== null &&
        HostEnrollment.isActiveHostRequestStatus(result.hostRequest.status)
      ) {
        yield* HostEnrollment.cancelHostRequest(result.hostRequest).pipe(
          Effect.provideService(EnvironmentSigningKey, signingKey),
          Effect.provideService(ServerEnvironment.ServerEnvironmentIdentity, environment),
          Effect.provideService(SecureRandom.SecureRandom, random),
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.timeout("5 seconds"),
          Effect.ignore,
        );
      }
      return result.result;
    },
    Effect.catchIf(ServerSecretStore.isSecretStoreError, internalError("remove-relay-config")),
  );

  const tunnelLock = yield* Semaphore.make(1);
  const setTunnel = Effect.fn("environment.cloud.setTunnel")(
    function* ({ enabled, handover }: EnvironmentCloudTunnelRequest) {
      const state = yield* readCloudLinkState();
      const connection = yield* readRelayConnection.pipe(withSecrets);
      if (
        connection === null ||
        state.cloudUserId === null ||
        !state.directAccess ||
        state.linkRevoked
      ) {
        return yield* new CloudLinkNotLinkedError({});
      }
      if (enabled) {
        const failure = yield* endpointRuntime.prepareConnector;
        if (failure !== null) {
          return yield* new CloudLinkEndpointUnavailableError({
            reason: "relay-client-missing",
            endpointRuntimeStatus: failure,
          });
        }
      }
      const previousConfig = yield* secrets.get(CLOUD_ENDPOINT_RUNTIME_CONFIG);
      const origin = yield* serverLoopbackOrigin;
      const environmentId = yield* environment.getEnvironmentId;
      const client = yield* makeRelayEnvironmentClient(connection).pipe(
        Effect.provideService(HttpClient.HttpClient, httpClient),
      );
      const { cloudUserId } = state;
      const request = Effect.fnUntraced(function* (payload: EnvironmentCloudTunnelRequest) {
        const proof = yield* makeManagedTunnelRecoveryProof({
          action: "recover",
          environmentId,
          cloudUserId,
          relayUrl: connection.url,
          origin,
          dnsMissing: false,
        });
        return yield* client.server
          .setTunnel({
            params: { environmentId },
            payload: { cloudUserId, ...payload, origin, proof },
          })
          .pipe(
            Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
            Effect.timeout(MANAGED_ENDPOINT_PROVISION_REQUEST_TIMEOUT),
            Effect.catchTags({
              RelayEnvironmentLinkLimitExceededError: (error) =>
                Effect.succeed({ tunnelLimitReached: error.maxTunnels }),
              RelayAuthInvalidError: (error) =>
                Effect.fail(
                  new RelayRequestError({ rejection: "unauthorized", description: error.message }),
                ),
            }),
            Effect.mapError(relayRequestError),
            withRelayClientTracing,
          );
      });
      if (!enabled) {
        yield* request({ enabled });
        yield* dropTunnel(connection.environmentCredential);
        return { linkState: yield* readCloudLinkState() };
      }
      const wantedTunnel = (yield* readCliDesiredLinkMode.pipe(withSecrets)) === "managed";
      const giveUpTunnel = dropTunnel(connection.environmentCredential).pipe(
        Effect.orElseSucceed(() => true),
        Effect.flatMap((sameLink) =>
          sameLink
            ? request({ enabled: false }).pipe(
                Effect.ignore({ log: true }),
                Effect.andThen(wantedTunnel ? setDesiredTunnel(true) : Effect.void),
              )
            : Effect.void,
        ),
        Effect.ignore({ log: true }),
      );
      const limit = yield* Effect.gen(function* () {
        const changed = yield* request({ enabled, handover });
        if ("tunnelLimitReached" in changed) return changed;
        const installed =
          changed.endpointRuntime !== null &&
          (yield* installTunnel({
            credential: connection.environmentCredential,
            previousConfig,
            endpointRuntime: changed.endpointRuntime,
            origin,
            retryRuntimeFailures: false,
          }));
        if (
          installed &&
          (handover === undefined ||
            (yield* endpointRuntime.awaitConnected(TUNNEL_CONNECT_TIMEOUT)))
        ) {
          return null;
        }
        return yield* new CloudLinkEndpointUnavailableError({
          reason: "tunnel-not-connected",
          endpointRuntimeStatus: null,
        });
      }).pipe(
        // The relay can have turned it on even when its answer was lost, so nothing stays changed.
        Effect.tapError(() => (Option.isSome(previousConfig) ? Effect.void : giveUpTunnel)),
      );
      if (limit !== null) return { linkState: state, ...limit };
      yield* setDesiredTunnel(true);
      if (handover !== undefined) {
        yield* client.server
          .completeTunnelHandover({ params: { environmentId }, payload: { handover } })
          .pipe(
            Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
            Effect.timeout(MANAGED_ENDPOINT_PROVISION_REQUEST_TIMEOUT),
            Effect.mapError(relayRequestError),
            // For as long as the handover is good: nobody else turns the other tunnel off.
            Effect.retry({
              schedule: Schedule.exponential("1 second").pipe(
                Schedule.upTo({ duration: "9 minutes" }),
              ),
              while: shouldRetryRelayRequest,
            }),
            withRelayClientTracing,
          );
      }
      return { linkState: yield* readCloudLinkState() };
    },
    Effect.catchIf(ServerSecretStore.isSecretStoreError, internalError("set-tunnel")),
    Effect.catchTags({ SchemaError: internalError("set-tunnel") }),
    tunnelLock.withPermit,
    // A phone that locks drops its request, which must not leave this half done.
    Effect.forkIn(serviceScope),
    Effect.flatMap(Fiber.join),
  );

  const resumeDirectAccess = Effect.fn("environment.cloud.resumeDirectAccess")(function* () {
    const publishOnly =
      (yield* readCliDesiredCloudLink.pipe(withSecrets)) &&
      (yield* readCliDesiredLinkMode.pipe(withSecrets)) === "publish_only";
    const [cloudUserId, directAccess, tunnel, revoked] = yield* Effect.all([
      secrets.get(CLOUD_LINKED_USER_ID),
      secrets.get(CLOUD_DIRECT_ACCESS),
      secrets.get(CLOUD_ENDPOINT_RUNTIME_CONFIG),
      secrets.get(CLOUD_LINK_REVOKED),
    ]);
    // A link from before CLOUD_DIRECT_ACCESS has only its tunnel to show for it.
    const wanted =
      !publishOnly &&
      Option.isSome(cloudUserId) &&
      Option.isNone(revoked) &&
      (Option.isSome(directAccess) || Option.isSome(tunnel));
    yield* endpointRuntime.setAccessWanted(wanted);
    return wanted;
  });

  let publishedRoutes: { readonly key: string; readonly repeatAtMs: number } | null = null;
  let routesRetry = { key: "", atMs: 0, delayMs: 0 };

  const sendRoutes = Effect.fn("environment.cloud.publishRoutes")(function* (
    connection: { readonly url: string; readonly environmentCredential: string },
    routes: ReadonlyArray<RelayEnvironmentRoute>,
  ) {
    const environmentId = yield* environment.getEnvironmentId;
    const client = yield* makeRelayEnvironmentClient(connection).pipe(
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );
    return yield* client.server
      .publishRoutes({ params: { environmentId }, payload: { routes } })
      .pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.timeout("10 seconds"),
        withRelayClientTracing,
      );
  });

  // Untraced: it runs every minute and almost always has nothing to send.
  const publishRoutes = Effect.fnUntraced(
    function* (routes: ReadonlyArray<RelayEnvironmentRoute>) {
      const connection = yield* readRelayConnection.pipe(withSecrets);
      const revoked = yield* secrets.get(CLOUD_LINK_REVOKED);
      if (connection === null || Option.isSome(revoked)) return;
      // With a tunnel, a new device connects through it and learns the addresses from this machine.
      const access = Option.map(yield* secrets.get(CLOUD_DIRECT_ACCESS), bytesToString);
      const hasTunnel = Option.getOrNull(access) !== CLOUD_ACCESS_WITHOUT_TUNNEL;
      const shared =
        !hasTunnel && (yield* serverSettings.getSettings).shareConnectAddresses ? routes : [];
      const key = [
        connection.environmentCredential,
        ...shared.map(({ kind, httpBaseUrl }) => `${kind} ${httpBaseUrl}`),
      ].join("\n");
      const now = yield* Clock.currentTimeMillis;
      if (publishedRoutes?.key === key && now < publishedRoutes.repeatAtMs) return;
      if (routesRetry.key === key && now < routesRetry.atMs) return;
      const retryLater = () => {
        const delayMs = Math.min(
          routesRetry.key === key ? routesRetry.delayMs * 2 : ROUTES_RETRY_MIN_MS,
          ROUTES_RETRY_MAX_MS,
        );
        routesRetry = { key, atMs: now + delayMs, delayMs };
      };
      yield* sendRoutes(connection, shared.slice(0, RELAY_ENVIRONMENT_ROUTE_LIMIT)).pipe(
        Effect.map(({ ok }) => {
          // The relay found no link to save them on, but can take a while to refuse this
          // machine's credential, which is what marks the link removed.
          if (!ok) return retryLater();
          publishedRoutes = {
            key,
            repeatAtMs:
              now +
              (hasTunnel ? ROUTES_REPEAT_INTERVAL_MS : ROUTES_REPEAT_INTERVAL_WITHOUT_TUNNEL_MS),
          };
          routesRetry = { key: "", atMs: 0, delayMs: 0 };
        }),
        Effect.catch((cause) => {
          retryLater();
          return "_tag" in cause && cause._tag === "RelayAuthInvalidError"
            ? markLinkRevoked(
                connection.environmentCredential,
                new RelayRequestError({ rejection: "unauthorized", description: cause.message }),
              )
            : Effect.logWarning("Could not tell T3 Connect this machine's addresses", { cause });
        }),
      );
    },
    Effect.catchCause((cause) =>
      Cause.hasInterrupts(cause)
        ? Effect.interrupt
        : Effect.logWarning("Could not tell T3 Connect this machine's addresses", { cause }),
    ),
  );

  const pushHoldWebhooksWhileOffline = Effect.fn("CloudPreferences.pushHoldWebhooksWhileOffline")(
    function* (holdWebhooksWhileOffline: boolean) {
      const connection = yield* readRelayConnection.pipe(withSecrets);
      if (connection === null) {
        return yield* new CloudLinkNotLinkedError({});
      }
      const environmentId = yield* environment.getEnvironmentId;
      const client = yield* makeRelayEnvironmentClient(connection).pipe(
        Effect.provideService(HttpClient.HttpClient, httpClient),
      );
      yield* client.server
        .updateLinkPreferences({
          params: { environmentId },
          payload: { holdWebhooksWhileOffline },
        })
        .pipe(Effect.timeout("10 seconds"), Effect.catch(internalError("update-webhook-settings")));
    },
  );

  const savePreference = (name: string, value: boolean) =>
    secrets
      .set(name, stringToBytes(String(value)))
      .pipe(Effect.catch(internalError("persist-preferences")));

  const preferencesLock = yield* Semaphore.make(1);

  const savePreferences = Effect.fn("CloudPreferences.update")(
    function* (input: EnvironmentCloudPreferencesRequest) {
      // Read rollback targets before changing anything; failed reads must abort.
      const readCurrent = (name: string) =>
        secrets.get(name).pipe(Effect.catch(internalError("read-preferences")));
      const previousActivity = yield* readCurrent(PUBLISH_AGENT_ACTIVITY_SECRET);
      const previousHold = yield* readCurrent(HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET);
      yield* savePreference(PUBLISH_AGENT_ACTIVITY_SECRET, input.publishAgentActivity);
      if (input.holdWebhooksWhileOffline !== undefined) {
        const next = input.holdWebhooksWhileOffline;
        const previous = Option.match(previousHold, {
          onNone: () => false,
          onSome: (bytes) => bytesToString(bytes) === "true",
        });
        yield* pushHoldWebhooksWhileOffline(next).pipe(
          Effect.andThen(
            savePreference(HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET, next).pipe(
              Effect.tapError(() =>
                previous === next
                  ? Effect.void
                  : pushHoldWebhooksWhileOffline(previous).pipe(Effect.catch(rollbackFailed)),
              ),
            ),
          ),
          Effect.tapError(() =>
            Option.match(previousActivity, {
              onNone: () => secrets.remove(PUBLISH_AGENT_ACTIVITY_SECRET),
              onSome: (bytes) => secrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, bytes),
            }).pipe(Effect.catch(rollbackFailed)),
          ),
        );
      }
      yield* requestAwarenessCatchUp();
    },
    // Finish or roll back even if the client disconnects mid-update.
    Effect.uninterruptible,
    preferencesLock.withPermits(1),
  );

  const updatePreferences = Effect.fn("environment.cloud.preferences")(
    function* (input: EnvironmentCloudPreferencesRequest) {
      yield* savePreferences(input);
      return yield* readCloudLinkState();
    },
    Effect.catchIf(ServerSecretStore.isSecretStoreError, internalError("read-preferences")),
  );

  const updateLiveActivityPreference = Effect.fn("environment.cloud.updateLiveActivityPreference")(
    function* (liveActivitiesEnabled: boolean) {
      return yield* endpointRuntime.withLinkStateLock(
        Effect.gen(function* () {
          const connection = yield* readRelayConnection.pipe(withSecrets);
          const cloudUserId = yield* secrets.get(CLOUD_LINKED_USER_ID);
          const revoked = yield* secrets.get(CLOUD_LINK_REVOKED);
          if (connection === null || Option.isNone(cloudUserId) || Option.isSome(revoked)) {
            return { ok: false };
          }
          const environmentId = yield* environment.getEnvironmentId;
          const client = yield* makeRelayEnvironmentClient(connection).pipe(
            Effect.provideService(HttpClient.HttpClient, httpClient),
          );
          return yield* client.server
            .updateLiveActivityPreference({
              params: { environmentId },
              payload: { cloudUserId: bytesToString(cloudUserId.value), liveActivitiesEnabled },
            })
            .pipe(
              Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
              Effect.timeout("10 seconds"),
              Effect.catch(internalError("update-live-activity-preference")),
            );
        }),
      );
    },
    Effect.catchIf(
      ServerSecretStore.isSecretStoreError,
      internalError("update-live-activity-preference"),
    ),
  );

  const answerHealthRequest = Effect.fn("environment.cloud.health")(
    function* (request: RelayCloudEnvironmentHealthRequest) {
      const relayIssuer = yield* secrets
        .get(RELAY_ISSUER_SECRET)
        .pipe(
          Effect.flatMap((bytes) =>
            Option.isSome(bytes)
              ? Effect.succeed(bytesToString(bytes.value))
              : secrets
                  .get(RELAY_URL_SECRET)
                  .pipe(
                    Effect.flatMap((fallbackBytes) =>
                      Option.isSome(fallbackBytes)
                        ? Effect.succeed(bytesToString(fallbackBytes.value))
                        : Effect.fail(
                            new EnvironmentAuth.ServerAuthCloudRelayIssuerMissingError({}),
                          ),
                    ),
                  ),
          ),
        );
      const environmentId = yield* environment.getEnvironmentId;
      const linkedCloudUserId = yield* readInstalledCloudUserId;
      const now = yield* DateTime.now;
      const nowSeconds = Math.floor(now.epochMilliseconds / 1_000);
      const verified = yield* mintKeys.verify(RelayCloudEnvironmentHealthProofPayload, {
        token: request.proof,
        typ: RELAY_HEALTH_REQUEST_TYP,
        issuer: normalizeRelayIssuer(relayIssuer),
        audience: `t3-env:${environmentId}`,
      });
      if (verified._tag === "Unavailable") {
        return yield* new CloudLinkProofUnavailableError({ request: "health" });
      }
      const proofOption = CloudMintKeys.verifiedClaims(verified);
      if (
        Option.isNone(proofOption) ||
        proofOption.value.environmentId !== environmentId ||
        proofOption.value.sub !== linkedCloudUserId ||
        !hasBoundedCloudProofLifetime({ ...proofOption.value, nowSeconds }) ||
        !hasExactScope({ scopes: proofOption.value.scope, expected: "environment:status" })
      ) {
        return yield* new CloudLinkProofRejectedError({ request: "health" });
      }
      const proof = proofOption.value;

      const jtiSecretName = yield* replayMarkerName(CLOUD_HEALTH_JTI_PREFIX, proof.jti);
      const nonceSecretName = yield* replayMarkerName(CLOUD_HEALTH_NONCE_PREFIX, proof.nonce);
      const consumedReplayGuards = yield* consumeCloudReplayGuards({
        secrets,
        names: [jtiSecretName, nonceSecretName],
        value: stringToBytes(DateTime.formatIso(now)),
      });
      if (!consumedReplayGuards) {
        return yield* new CloudLinkProofReplayedError({ request: "health" });
      }

      const descriptor = yield* environment.getDescriptor;
      const responseExpiresAt = DateTime.add(now, { minutes: 5 });
      const responsePayload = {
        iss: `t3-env:${environmentId}`,
        aud: normalizeRelayIssuer(relayIssuer),
        sub: environmentId,
        jti: yield* random.uuidV4(),
        iat: nowSeconds,
        exp: Math.floor(responseExpiresAt.epochMilliseconds / 1_000),
        environmentId,
        requestNonce: proof.nonce,
        status: "online",
        descriptor,
        checkedAt: DateTime.formatIso(now),
      } satisfies RelayEnvironmentHealthResponseProofPayload;
      const responseProof = yield* signingKey
        .sign({
          typ: RELAY_HEALTH_RESPONSE_TYP,
          payload: responsePayload,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new EnvironmentAuth.ServerAuthCloudHealthJwtSigningError({
                cause,
              }),
          ),
        );
      return {
        environmentId,
        status: "online",
        descriptor,
        checkedAt: responsePayload.checkedAt,
        proof: responseProof,
      } satisfies RelayEnvironmentHealthResponse;
    },
    Effect.catchIf(ServerSecretStore.isSecretStoreError, internalError("answer-health")),
  );

  const mintCredential = Effect.fn("environment.cloud.mintCredential")(
    function* (request: RelayCloudMintCredentialRequest) {
      const relayIssuer = yield* secrets
        .get(RELAY_ISSUER_SECRET)
        .pipe(
          Effect.flatMap((bytes) =>
            Option.isSome(bytes)
              ? Effect.succeed(bytesToString(bytes.value))
              : secrets
                  .get(RELAY_URL_SECRET)
                  .pipe(
                    Effect.flatMap((fallbackBytes) =>
                      Option.isSome(fallbackBytes)
                        ? Effect.succeed(bytesToString(fallbackBytes.value))
                        : Effect.fail(
                            new EnvironmentAuth.ServerAuthCloudRelayIssuerMissingError({}),
                          ),
                    ),
                  ),
          ),
        );
      const environmentId = yield* environment.getEnvironmentId;
      const linkedCloudUserId = yield* readInstalledCloudUserId;
      const now = yield* DateTime.now;
      const nowSeconds = Math.floor(now.epochMilliseconds / 1_000);
      const verified = yield* mintKeys.verify(RelayCloudMintCredentialProofPayload, {
        token: request.proof,
        typ: RELAY_MINT_REQUEST_TYP,
        issuer: normalizeRelayIssuer(relayIssuer),
        audience: `t3-env:${environmentId}`,
      });
      if (verified._tag === "Unavailable") {
        return yield* new CloudLinkProofUnavailableError({ request: "mint" });
      }
      const proofOption = CloudMintKeys.verifiedClaims(verified);
      if (
        Option.isNone(proofOption) ||
        proofOption.value.environmentId !== environmentId ||
        proofOption.value.sub !== linkedCloudUserId ||
        proofOption.value.cnf.jkt !== proofOption.value.clientProofKeyThumbprint ||
        !hasBoundedCloudProofLifetime({ ...proofOption.value, nowSeconds }) ||
        !hasExactScope({ scopes: proofOption.value.scope, expected: "environment:connect" })
      ) {
        return yield* new CloudLinkProofRejectedError({ request: "mint" });
      }
      const proof = proofOption.value;

      const jtiSecretName = yield* replayMarkerName(CLOUD_MINT_JTI_PREFIX, proof.jti);
      const nonceSecretName = yield* replayMarkerName(CLOUD_MINT_NONCE_PREFIX, proof.nonce);
      const consumedReplayGuards = yield* consumeCloudReplayGuards({
        secrets,
        names: [jtiSecretName, nonceSecretName],
        value: stringToBytes(DateTime.formatIso(now)),
      });
      if (!consumedReplayGuards) {
        return yield* new CloudLinkProofReplayedError({ request: "mint" });
      }

      const settings = yield* serverSettings.getSettings.pipe(
        Effect.catch(internalError("issue-credential")),
      );
      const issued = yield* environmentAuth.issueConnectCredential({
        proofKeyThumbprint: proof.clientProofKeyThumbprint,
        requireApproval: settings.requireConnectDeviceApproval,
      });
      const responsePayload = {
        iss: `t3-env:${environmentId}`,
        aud: normalizeRelayIssuer(relayIssuer),
        sub: environmentId,
        jti: yield* random.uuidV4(),
        iat: nowSeconds,
        exp: Math.floor(issued.expiresAt.epochMilliseconds / 1_000),
        environmentId,
        clientProofKeyThumbprint: proof.clientProofKeyThumbprint,
        requestNonce: proof.nonce,
        credential: issued.credential,
      } satisfies RelayEnvironmentMintResponseProofPayload;
      const responseProof = yield* signingKey
        .sign({
          typ: RELAY_MINT_RESPONSE_TYP,
          payload: responsePayload,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new EnvironmentAuth.ServerAuthCloudMintJwtSigningError({
                cause,
              }),
          ),
        );
      return {
        credential: issued.credential,
        expiresAt: DateTime.formatIso(issued.expiresAt),
        proof: responseProof,
      } satisfies RelayEnvironmentMintResponse;
    },
    Effect.catchIf(ServerSecretStore.isSecretStoreError, internalError("issue-credential")),
  );

  if (!ManagedLimits.allowsConnect(managedPolicy)) {
    // Reading state and unlinking stay available so clients can show and leave the old link.
    yield* unlink().pipe(
      Effect.tap(() => Effect.logInfo("T3 Connect is off by managed policy; unlinked.")),
      Effect.catch((cause) =>
        Effect.logWarning("Failed to unlink T3 Connect turned off by managed policy", { cause }),
      ),
    );
    const refused = Effect.fn("CloudLink.refusedByPolicy")(function* () {
      return yield* ManagedLimits.refuseConnect(managedPolicy);
    });
    const notLinked = Effect.fn("CloudLink.notLinkedByPolicy")(() =>
      Effect.succeed({ status: "not_linked" as const }),
    );
    const notDesired = Effect.fn("CloudLink.notDesiredByPolicy")(() => Effect.succeed(null));
    const notStarted = Effect.fn("CloudLink.notStartedByPolicy")(() => Effect.succeed(false));
    return CloudLink.of({
      linkProof: refused,
      applyRelayConfig: refused,
      linkState,
      unlink,
      updatePreferences: refused,
      updateLiveActivityPreference: refused,
      answerHealthRequest: refused,
      mintCredential: refused,
      reconcileDesiredLinkIfStillDesired: notDesired,
      linkFromHostRequest: refused,
      setTunnel: refused,
      resumeDirectAccess: notStarted,
      publishRoutes: Effect.fn("CloudLink.notPublishedByPolicy")(() => Effect.void),
      registerManagedTunnelRecovery: notLinked,
      recoverManagedTunnel: notStarted,
      startManagedTunnelIfOriginConfirmed: notStarted,
      releaseManagedTunnelOnShutdown,
    });
  }

  return CloudLink.of({
    linkProof,
    applyRelayConfig,
    linkState,
    unlink,
    updatePreferences,
    updateLiveActivityPreference,
    answerHealthRequest,
    mintCredential,
    reconcileDesiredLinkIfStillDesired,
    linkFromHostRequest,
    setTunnel,
    resumeDirectAccess,
    publishRoutes,
    registerManagedTunnelRecovery,
    recoverManagedTunnel,
    startManagedTunnelIfOriginConfirmed,
    releaseManagedTunnelOnShutdown,
  });
});

export const layer = Layer.effect(
  CloudLink,
  Effect.flatMap(AgentAwarenessRelay.AgentAwarenessRelay, (awarenessRelay) =>
    make({
      requestAwarenessCatchUp: awarenessRelay.requestCatchUp,
      forgetAwarenessLink: awarenessRelay.forgetLink,
    }),
  ),
).pipe(Layer.provide(CloudMintKeys.layer));

export const layerWithAwarenessCatchUp = (
  requestAwarenessCatchUp: () => Effect.Effect<void> = () => Effect.void,
  forgetAwarenessLink: Effect.Effect<void> = Effect.void,
) =>
  Layer.effect(CloudLink, make({ requestAwarenessCatchUp, forgetAwarenessLink })).pipe(
    Layer.provide(CloudMintKeys.layer),
  );
