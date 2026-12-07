import {
  type EnvironmentCloudLinkStateResult,
  type EnvironmentCloudPreferencesRequest,
  type EnvironmentCloudRelayConfigResult,
} from "@t3tools/contracts";
import {
  RelayAuthInvalidError,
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
  RelayManagedEndpointRecoveryResponse,
  type RelayManagedEndpointRuntimeConfig,
  RelayOkResponse,
} from "@t3tools/contracts/relay";
import { withRelayClientTracing } from "@t3tools/shared/relayTracing";
import {
  decodeRelayJwt,
  normalizeRelayIssuer,
  RELAY_HEALTH_REQUEST_TYP,
  RELAY_HEALTH_RESPONSE_TYP,
  RELAY_LINK_PROOF_TYP,
  RELAY_MANAGED_TUNNEL_RECOVERY_TYP,
  RELAY_MINT_REQUEST_TYP,
  RELAY_MINT_RESPONSE_TYP,
  verifyRelayJwt,
} from "@t3tools/shared/relayJwt";
import { isSecureRelayUrl, normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Hex from "effect/encoding/Hex";
import * as Signature from "effect/crypto/Signature";
import * as Jwk from "effect/jose/Jwk";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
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
  CLOUD_CLI_RECONCILED_ENDPOINT_SECRET,
  type CliDesiredLinkMode,
  dropRevokedCloudLink,
  readCliDesiredCloudLink,
  readCliDesiredLinkMode,
  readCliReplaceRevokedLink,
  setCliDesiredCloudLink,
  setCliReplaceRevokedLink,
} from "./CliState.ts";
import * as CliTokenManager from "./CliTokenManager.ts";
import {
  CLOUD_ENDPOINT_CONFIRMED_ORIGIN,
  CLOUD_ENDPOINT_RUNTIME_CONFIG,
  CLOUD_LINK_REVOKED,
  CLOUD_LINK_REVOKED_CONFIRMED,
  CLOUD_LINKED_USER_ID,
  CLOUD_MINT_PUBLIC_KEY,
  decodeConfirmedOrigin,
  decodeRuntimeConfig,
  encodeConfirmedOriginJson,
  encodeEndpointRuntimeConfigJson,
  HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET,
  isCloudLinkConfirmedRevoked,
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
import {
  connectEndpointUrlRawConfig,
  normalizeConnectEndpointUrl,
  relayUrlConfig,
} from "./publicConfig.ts";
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
const LINK_STATUS_PROBE_UNSUPPORTED_SUPPRESSION = Duration.minutes(15);
const RELAY_CONFIG_FIELD_MESSAGES = {
  relayUrl: "Relay URL must be a secure absolute HTTPS URL.",
  relayIssuer: "Relay issuer must be a secure absolute HTTPS URL.",
  environmentCredential: "Relay environment credential is required.",
  cloudUserId: "Cloud user id is required.",
  cloudMintPublicKey: "Cloud mint public key must be a valid Ed25519 public key.",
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

export class CloudLinkEndpointUnavailableError extends Schema.TaggedError<CloudLinkEndpointUnavailableError>()(
  "CloudLinkEndpointUnavailableError",
  {
    reason: Schema.Literals(["runtime-not-started", "origin-unconfirmed"]),
    endpointRuntimeStatus: Schema.Unknown,
  },
) {
  override get message(): string {
    return this.reason === "runtime-not-started"
      ? "Managed endpoint runtime could not be started."
      : "Managed endpoint origin could not be confirmed.";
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
  "answer-health": "Could not answer cloud health request.",
  "issue-credential": "Could not issue cloud connection credential.",
  "check-link-status": "Could not check environment link status.",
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

const LinkChallengeSubjectJson = Schema.fromJsonString(
  Schema.Struct({
    sub: Schema.String,
  }),
);
const decodeLinkChallengeSubjectJson = Schema.decodeUnknownOption(LinkChallengeSubjectJson);

function decodeLinkChallengeSubject(challenge: string): string | null {
  const parts = challenge.split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  const decoded = Base64Url.decodeString(parts[1]);
  if (decoded._tag !== "Success") return null;
  const claims = decodeLinkChallengeSubjectJson(decoded.success);
  if (Option.isNone(claims) || claims.value.sub.trim().length === 0) return null;
  return claims.value.sub;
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
  return Jwk.importSpki(publicKey.replace(/\\n/g, "\n"), "EdDSA").pipe(
    Effect.asVoid,
    Effect.mapError(() => new CloudLinkRelayConfigInvalidError({ field: "cloudMintPublicKey" })),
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
  | { readonly action: "recover"; readonly origin: RelayManagedEndpointOrigin }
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
  | CloudLinkRelayConfigInvalidError
  | CloudLinkTunnelSupersededError;

type CloudLinkBackgroundError =
  | CloudLinkEndpointUnavailableError
  | CloudLinkInternalError
  | CloudLinkOriginInvalidError
  | EnvironmentAuth.ServerAuthInternalError
  | RelayRequestError
  | ServerSecretStore.SecretStoreError
  | Schema.SchemaError
  | PlatformError.PlatformError;

export type CloudLinkStatusCheckResult =
  | { readonly status: "active" }
  | { readonly status: "not_linked" }
  | { readonly status: "revoked" }
  | { readonly status: "idle" }
  | { readonly status: "unsupported" }
  | { readonly status: "unavailable" }
  | { readonly status: "superseded" };

type ManagedTunnelRegistration =
  | { readonly status: "not_linked" | "superseded" | "revoked" }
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
      options?: { readonly retryRuntimeFailures?: boolean },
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
    /** Cleans up revoked/unlinked cloud-connect access, then probes the relay when access is active. */
    readonly checkLinkStatus: (options?: {
      readonly ignoreIdleGate?: boolean;
    }) => Effect.Effect<
      CloudLinkStatusCheckResult,
      CloudLinkInternalError | EnvironmentAuth.ServerAuthInternalError
    >;
  }
>()("t3/cloud/CloudLink") {}

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const endpointRuntime = yield* ManagedEndpointRuntime.CloudManagedEndpointRuntime;
  const reachability = yield* ConnectReachability.ConnectReachability;
  const environmentAuth = yield* EnvironmentAuth.EnvironmentAuth;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const cliTokenManager = yield* CliTokenManager.CloudCliTokenManager;
  const httpClient = yield* HttpClient.HttpClient;
  const httpServer = yield* HttpServer.HttpServer;
  const awarenessRelay = yield* AgentAwarenessRelay.AgentAwarenessRelay;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const signature = yield* Signature.Signature;
  const signingKey = yield* EnvironmentSigningKey;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const managedPolicy = yield* ManagedPolicy.ManagedPolicy;
  const linkStateGenerationRef = yield* Ref.make(0);
  const unsupportedProbeUntilRef = yield* Ref.make<{
    readonly relayUrl: string;
    readonly untilMillis: number;
  } | null>(null);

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

  const resolveDirectManualEndpoint = Effect.gen(function* () {
    const configured = yield* connectEndpointUrlRawConfig.pipe(Effect.orElseSucceed(() => ""));
    const raw = configured.trim();
    if (!raw) return null;
    const normalized = normalizeConnectEndpointUrl(raw);
    if (normalized === null) {
      return yield* new CloudLinkOriginInvalidError({ origin: "endpoint" });
    }
    return yield* Effect.try({
      try: () => parseManagedEndpointLocalOrigin(normalized),
      catch: () => new CloudLinkOriginInvalidError({ origin: "endpoint" }),
    });
  });

  const makeCloudLinkProof = Effect.fn("environment.cloud.makeLinkProof")(function* (
    request: RelayLinkProofRequest,
  ) {
    if (!isSupportedLinkProviderKind(request)) {
      return yield* new CloudLinkOriginInvalidError({ origin: "endpoint" });
    }
    const directManualEndpoint =
      request.endpoint.providerKind === "manual" ? yield* resolveDirectManualEndpoint : null;
    const advertisedEndpoint = directManualEndpoint
      ? {
          httpBaseUrl: directManualEndpoint.httpBaseUrl,
          wsBaseUrl: directManualEndpoint.wsBaseUrl,
          providerKind: "manual" as const,
        }
      : request.endpoint;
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
      endpoint: advertisedEndpoint,
      origin,
      scopes: linkProofScopes(request),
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
      readonly startGeneration?: number;
    }) {
      return yield* endpointRuntime.withLinkStateLock(
        Effect.gen(function* () {
          const [currentConfig, currentRevoked] = yield* Effect.all([
            secrets.get(CLOUD_ENDPOINT_RUNTIME_CONFIG),
            secrets.get(CLOUD_LINK_REVOKED),
          ]);
          if (
            isCloudLinkConfirmedRevoked(currentRevoked) ||
            (input.startGeneration !== undefined &&
              (yield* Ref.get(linkStateGenerationRef)) !== input.startGeneration) ||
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
      readonly startGeneration?: number;
    },
    retryRuntimeFailures: boolean,
  ) => {
    const activate = activateManagedTunnel(input);
    return retryRuntimeFailures
      ? activate.pipe(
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
        const [runtimeBytes, markerBytes, revokedBytes] = yield* Effect.all([
          secrets.get(CLOUD_ENDPOINT_RUNTIME_CONFIG),
          secrets.get(CLOUD_ENDPOINT_CONFIRMED_ORIGIN),
          secrets.get(CLOUD_LINK_REVOKED),
        ]);
        if (isCloudLinkConfirmedRevoked(revokedBytes)) return false;
        if (Option.isNone(runtimeBytes)) return false;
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
      readonly requireConfirmedRevokedLink?: boolean;
      readonly preserveCliDesiredLink?: boolean;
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
      // Snapshot previous link state before dropRevokedCloudLink so active links still enforce
      // account mismatch while explicit replacement of a revoked link with another account works.
      const [previousRevoked, previousUserId, previousCredential, previousRelayUrl] =
        yield* Effect.all([
          secrets.get(CLOUD_LINK_REVOKED),
          secrets.get(CLOUD_LINKED_USER_ID),
          secrets.get(RELAY_ENVIRONMENT_CREDENTIAL_SECRET),
          secrets.get(RELAY_URL_SECRET),
        ]);
      const revocablePreviousLink =
        options?.requireConfirmedRevokedLink === true
          ? isCloudLinkConfirmedRevoked(previousRevoked)
          : Option.isSome(previousRevoked);
      const replacingRevokedLink = options?.replaceRevokedLink === true && revocablePreviousLink;
      if (!replacingRevokedLink) {
        yield* validateLinkedCloudUser(payload.cloudUserId);
      }
      const mustRevokePreviousConnectAccess =
        replacingRevokedLink ||
        Option.isNone(previousUserId) ||
        bytesToString(previousUserId.value) !== payload.cloudUserId ||
        Option.isNone(previousCredential) ||
        bytesToString(previousCredential.value) !== payload.environmentCredential;
      // Revoke old cloud-connect access before dropping CLOUD_LINK_REVOKED or writing the new
      // credentials so a cleanup failure leaves the revoked mark durable for retries.
      if (mustRevokePreviousConnectAccess) {
        yield* environmentAuth.revokeCloudConnectAccess();
      }
      if (replacingRevokedLink) {
        // The CLI token may belong to the old account. Release it before the drop so a failed
        // write leaves the revoked mark for a retry; a partial drop can leave no user id.
        if (
          options.preserveCliDesiredLink !== true &&
          Option.match(previousUserId, {
            onNone: () => true,
            onSome: (userId) => bytesToString(userId) !== payload.cloudUserId,
          })
        ) {
          yield* setCliDesiredCloudLink(false).pipe(withSecrets);
        }
        yield* dropRevokedCloudLink.pipe(withSecrets);
      }
      yield* validateLinkedCloudUser(payload.cloudUserId);
      const endpointRuntimeJson = payload.endpointRuntime
        ? yield* encodeEndpointRuntimeConfigJson(payload.endpointRuntime)
        : null;
      yield* endpointRuntime.applyConfig(null);
      yield* secrets.remove(CLOUD_ENDPOINT_CONFIRMED_ORIGIN);
      yield* secrets.remove(CLOUD_CLI_RECONCILED_ENDPOINT_SECRET);
      // Store runtime config last so partial writes cannot appear managed or respawn a stale tunnel.
      yield* secrets.remove(CLOUD_ENDPOINT_RUNTIME_CONFIG);

      // When switching relay origins, remove RELAY_URL_SECRET first and write it last after the
      // new credential so concurrent readers can never pair the new URL with the old credential.
      if (
        Option.isSome(previousRelayUrl) &&
        normalizeSecureRelayUrl(bytesToString(previousRelayUrl.value)) !==
          normalizeSecureRelayUrl(payload.relayUrl)
      ) {
        yield* secrets.remove(RELAY_URL_SECRET);
      }
      yield* secrets.set(
        RELAY_ISSUER_SECRET,
        stringToBytes(payload.relayIssuer ?? payload.relayUrl),
      );
      yield* secrets.set(
        RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
        stringToBytes(payload.environmentCredential),
      );
      yield* secrets.remove(CLOUD_LINK_REVOKED);
      yield* setCliReplaceRevokedLink(false).pipe(withSecrets);
      yield* secrets.set(CLOUD_MINT_PUBLIC_KEY, stringToBytes(payload.cloudMintPublicKey));
      yield* secrets.set(RELAY_URL_SECRET, stringToBytes(payload.relayUrl));
      yield* Ref.update(linkStateGenerationRef, (generation) => generation + 1);
      yield* Ref.set(unsupportedProbeUntilRef, null);
      if (endpointRuntimeJson !== null) {
        yield* secrets.set(CLOUD_ENDPOINT_RUNTIME_CONFIG, stringToBytes(endpointRuntimeJson));
      }
      // The linked user goes last: it marks a complete link that startup can recover. After a
      // partial write the machine stays unlinked, recovery skips it, and `--for` can ask again.
      yield* secrets.set(CLOUD_LINKED_USER_ID, stringToBytes(payload.cloudUserId));
      yield* awarenessRelay.requestCatchUp();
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
    challenge: string,
    managedTunnelsEnabled: boolean,
  ) =>
    makeCloudLinkProof({
      challenge,
      relayIssuer: relayUrl,
      endpoint: {
        httpBaseUrl: parsedOrigin.httpBaseUrl,
        wsBaseUrl: parsedOrigin.wsBaseUrl,
        providerKind: managedTunnelsEnabled ? "cloudflare_tunnel" : "manual",
      },
      origin: parsedOrigin.origin,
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
      },
      { lockHeld: true, ...options },
    );

  const reconcileDesiredCloudLinkWith = Effect.fn("environment.cloud.reconcileDesiredLinkWith")(
    function* (localOrigin: string, options?: { readonly replaceRevokedLink?: boolean }) {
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
      const directManualEndpoint = yield* resolveDirectManualEndpoint;
      const managedTunnelsEnabled = directManualEndpoint === null && mode !== "publish_only";
      const relayUrl = yield* requireRelayUrl;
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
      // Verify the authenticated account from the relay-issued challenge JWT before sending the
      // state-changing link POST so a mismatched CLI token cannot revoke an active owner's link.
      if (options?.replaceRevokedLink !== true) {
        const challengeSubject = decodeLinkChallengeSubject(challenge.challenge);
        if (challengeSubject !== null) {
          yield* validateLinkedCloudUser(challengeSubject);
        }
      }
      const advertisedEndpointHttpBaseUrl = directManualEndpoint
        ? directManualEndpoint.httpBaseUrl
        : parsedOrigin.httpBaseUrl;
      const proof = yield* directManualEndpoint
        ? makeCloudLinkProof({
            challenge: challenge.challenge,
            relayIssuer: relayUrl,
            endpoint: {
              httpBaseUrl: directManualEndpoint.httpBaseUrl,
              wsBaseUrl: directManualEndpoint.wsBaseUrl,
              providerKind: "manual",
            },
            origin: parsedOrigin.origin,
          })
        : makeLinkProof(parsedOrigin, relayUrl, challenge.challenge, managedTunnelsEnabled);
      const link = yield* relayClientRequest({
        url: `${relayUrl}/v1/client/environment-links`,
        token: token.accessToken,
        payload: {
          proof,
          notificationsEnabled: true,
          liveActivitiesEnabled: true,
          managedTunnelsEnabled,
        },
        schema: RelayEnvironmentLinkResponse,
        timeout: MANAGED_ENDPOINT_PROVISION_REQUEST_TIMEOUT,
      });
      yield* setCliDesiredCloudLink(true, mode).pipe(withSecrets);
      yield* applyCloudRelayConfig(
        {
          relayUrl,
          relayIssuer: link.relayIssuer,
          cloudUserId: link.cloudUserId,
          environmentCredential: link.environmentCredential,
          cloudMintPublicKey: link.cloudMintPublicKey,
          endpointRuntime: link.endpointRuntime,
        },
        {
          lockHeld: true,
          confirmedOrigin: parsedOrigin.origin,
          replaceRevokedLink: options?.replaceRevokedLink === true,
          requireConfirmedRevokedLink: true,
          preserveCliDesiredLink: true,
        },
      );
      yield* secrets.set(
        CLOUD_CLI_RECONCILED_ENDPOINT_SECRET,
        stringToBytes(advertisedEndpointHttpBaseUrl),
      );
      return mode;
    },
    Effect.catchIf(ServerSecretStore.isSecretStoreError, internalError("persist-desired-link")),
  );

  /**
   * Solely owns `withLinkStateLock`. Keeps credentials because unconfirmed 401s can stem from clock
   * skew, while confirmed revocations (`RelayAuthInvalidError`) also end all `cloud-connect`
   * sessions and unspent grants. Stale probes that race with a relink return false without marking.
   */
  const markLinkRevoked = (input: {
    readonly credential: string;
    readonly relayUrl?: string;
    readonly startGeneration?: number;
    readonly confirmed: boolean;
    readonly cause: unknown;
  }) =>
    endpointRuntime.withLinkStateLock(
      Effect.gen(function* () {
        if (
          input.startGeneration !== undefined &&
          (yield* Ref.get(linkStateGenerationRef)) !== input.startGeneration
        ) {
          return false;
        }
        const [currentCredential, currentRelayUrl, existingRevoked] = yield* Effect.all([
          secrets.get(RELAY_ENVIRONMENT_CREDENTIAL_SECRET),
          secrets.get(RELAY_URL_SECRET),
          secrets.get(CLOUD_LINK_REVOKED),
        ]);
        if (
          Option.isNone(currentCredential) ||
          bytesToString(currentCredential.value) !== input.credential
        ) {
          return false;
        }
        if (
          input.relayUrl !== undefined &&
          (Option.isNone(currentRelayUrl) ||
            normalizeSecureRelayUrl(bytesToString(currentRelayUrl.value)) !== input.relayUrl)
        ) {
          return false;
        }
        yield* Effect.logWarning(
          "T3 Connect no longer accepts this environment's link. Link it again to restore remote access.",
          { cause: input.cause, confirmed: input.confirmed },
        );
        const alreadyConfirmed = isCloudLinkConfirmedRevoked(existingRevoked);
        const nextRevokedValue =
          input.confirmed || alreadyConfirmed ? CLOUD_LINK_REVOKED_CONFIRMED : "true";
        yield* secrets.set(CLOUD_LINK_REVOKED, stringToBytes(nextRevokedValue));
        if (input.confirmed) {
          yield* Ref.update(linkStateGenerationRef, (generation) => generation + 1);
          yield* Ref.set(unsupportedProbeUntilRef, null);
          // Revoke sessions/grants before waiting on connector shutdown, and always clear
          // ManagedEndpointRuntime's desired config so an in-flight install cannot spawn later.
          yield* environmentAuth
            .revokeCloudConnectAccess()
            .pipe(Effect.ensuring(endpointRuntime.applyConfig(null)));
        }
        return true;
      }),
    );

  const checkLinkStatus: CloudLink["Service"]["checkLinkStatus"] = Effect.fn(
    "environment.cloud.checkLinkStatus",
  )(
    function* (options?: { readonly ignoreIdleGate?: boolean }) {
      const phase1 = yield* endpointRuntime.withLinkStateLock(
        Effect.gen(function* () {
          const [cloudUserId, relayUrlBytes, credentialBytes, revokedBytes] = yield* Effect.all([
            secrets.get(CLOUD_LINKED_USER_ID),
            secrets.get(RELAY_URL_SECRET),
            secrets.get(RELAY_ENVIRONMENT_CREDENTIAL_SECRET),
            secrets.get(CLOUD_LINK_REVOKED),
          ]);
          const confirmedRevoked = isCloudLinkConfirmedRevoked(revokedBytes);
          const unlinked =
            Option.isNone(cloudUserId) ||
            Option.isNone(relayUrlBytes) ||
            Option.isNone(credentialBytes);
          if (confirmedRevoked || unlinked) {
            yield* environmentAuth.revokeCloudConnectAccess();
            return confirmedRevoked
              ? ({ _tag: "done", result: { status: "revoked" } } as const)
              : ({ _tag: "done", result: { status: "not_linked" } } as const);
          }

          if (
            options?.ignoreIdleGate !== true &&
            !(yield* environmentAuth.hasActiveCloudConnectAccess())
          ) {
            return { _tag: "done", result: { status: "idle" } } as const;
          }

          const normalizedRelayUrl = normalizeSecureRelayUrl(bytesToString(relayUrlBytes.value));
          if (normalizedRelayUrl === null) {
            return { _tag: "done", result: { status: "unavailable" } } as const;
          }

          const nowMillis = yield* Clock.currentTimeMillis;
          const suppressed = yield* Ref.get(unsupportedProbeUntilRef);
          if (
            suppressed !== null &&
            suppressed.relayUrl === normalizedRelayUrl &&
            nowMillis < suppressed.untilMillis
          ) {
            return { _tag: "done", result: { status: "unsupported" } } as const;
          }

          return {
            _tag: "probe",
            relayUrl: normalizedRelayUrl,
            credential: bytesToString(credentialBytes.value),
            startGeneration: yield* Ref.get(linkStateGenerationRef),
          } as const;
        }),
      );
      if (phase1._tag === "done") {
        return phase1.result;
      }

      const environmentId = yield* environment.getEnvironmentId;
      const probeUrl = `${phase1.relayUrl}/v1/environments/${encodeURIComponent(environmentId)}/link`;
      const probeOutcome = yield* HttpClientRequest.get(probeUrl).pipe(
        HttpClientRequest.bearerToken(phase1.credential),
        httpClient.execute,
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        withRelayClientTracing,
        Effect.flatMap((response) =>
          Effect.gen(function* () {
            if (response.status === 200) {
              const body = yield* HttpClientResponse.schemaBodyJson(RelayOkResponse)(response).pipe(
                Effect.option,
              );
              return Option.isSome(body) && body.value.ok
                ? ({ _tag: "active" } as const)
                : ({ _tag: "unavailable" } as const);
            }
            if (response.status === 401) {
              const error = yield* HttpClientResponse.schemaBodyJson(RelayAuthInvalidError)(
                response,
              ).pipe(Effect.option);
              if (
                Option.isSome(error) &&
                (error.value.reason === "invalid_bearer" || error.value.reason === "not_authorized")
              ) {
                return { _tag: "revoked", error: error.value } as const;
              }
              return { _tag: "unavailable" } as const;
            }
            yield* response.text.pipe(Effect.ignore);
            if (response.status === 404 || response.status === 405) {
              return { _tag: "unsupported" } as const;
            }
            return { _tag: "unavailable" } as const;
          }),
        ),
        // Bound headers, JSON decode, and body drain together so a stalled body cannot hang polling.
        Effect.timeout("10 seconds"),
        Effect.orElseSucceed(() => ({ _tag: "unavailable" }) as const),
      );

      switch (probeOutcome._tag) {
        case "active":
          if (yield* readCliReplaceRevokedLink.pipe(withSecrets)) {
            yield* endpointRuntime.withLinkStateLock(
              Effect.gen(function* () {
                if ((yield* Ref.get(linkStateGenerationRef)) !== phase1.startGeneration) {
                  return;
                }
                yield* setCliReplaceRevokedLink(false).pipe(withSecrets);
              }),
            );
          }
          return { status: "active" } satisfies CloudLinkStatusCheckResult;
        case "unavailable":
          return { status: "unavailable" } satisfies CloudLinkStatusCheckResult;
        case "unsupported":
          yield* endpointRuntime.withLinkStateLock(
            Effect.gen(function* () {
              if ((yield* Ref.get(linkStateGenerationRef)) !== phase1.startGeneration) {
                return;
              }
              const nowMillis = yield* Clock.currentTimeMillis;
              yield* Ref.set(unsupportedProbeUntilRef, {
                relayUrl: phase1.relayUrl,
                untilMillis:
                  nowMillis + Duration.toMillis(LINK_STATUS_PROBE_UNSUPPORTED_SUPPRESSION),
              });
            }),
          );
          return { status: "unsupported" } satisfies CloudLinkStatusCheckResult;
        case "revoked": {
          // Do not hold withLinkStateLock here: markLinkRevoked solely owns it.
          const marked = yield* markLinkRevoked({
            credential: phase1.credential,
            relayUrl: phase1.relayUrl,
            startGeneration: phase1.startGeneration,
            confirmed: true,
            cause: probeOutcome.error,
          });
          return marked
            ? ({ status: "revoked" } satisfies CloudLinkStatusCheckResult)
            : ({ status: "superseded" } satisfies CloudLinkStatusCheckResult);
        }
      }
    },
    Effect.catchIf(ServerSecretStore.isSecretStoreError, internalError("check-link-status")),
  );

  const linkFromHostRequest = Effect.fn("environment.cloud.linkFromHostRequest")(
    function* (
      localOrigin: string,
      request: {
        readonly relayUrl: string;
        readonly requestId: string;
        readonly challenge: string;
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
          const proof = yield* makeLinkProof(
            parsedOrigin,
            request.relayUrl,
            request.challenge,
            true,
          );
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
    if (!(yield* readCliDesiredCloudLink.pipe(withSecrets))) {
      return null;
    }
    const hadReplaceRevokedLink = yield* readCliReplaceRevokedLink.pipe(withSecrets);
    // Check an existing stored link before reconciling even when idle so startup does not
    // recreate a link that was revoked on the relay while the server was stopped.
    const status = yield* checkLinkStatus({ ignoreIdleGate: true });
    if (status.status === "unavailable" || status.status === "superseded") {
      return yield* new RelayRequestError({
        rejection: "unavailable",
        description:
          "Could not verify the stored T3 Connect link status before reconciling. Retrying when the relay is available.",
      });
    }
    const replaceRevokedLink = yield* readCliReplaceRevokedLink.pipe(withSecrets);
    if (status.status === "revoked" && !replaceRevokedLink) {
      return null;
    }
    return yield* endpointRuntime.withLinkStateLock(
      Effect.gen(function* () {
        if (!(yield* readCliDesiredCloudLink.pipe(withSecrets))) {
          return null;
        }
        const allowReplaceRevoked = yield* readCliReplaceRevokedLink.pipe(withSecrets);
        const [
          revokedBytes,
          storedRelayUrlBytes,
          endpointRuntimeConfig,
          cloudMintPublicKey,
          reconciledEndpointBytes,
          mode,
          directManualEndpoint,
        ] = yield* Effect.all([
          secrets.get(CLOUD_LINK_REVOKED),
          secrets.get(RELAY_URL_SECRET),
          secrets.get(CLOUD_ENDPOINT_RUNTIME_CONFIG),
          secrets.get(CLOUD_MINT_PUBLIC_KEY),
          secrets.get(CLOUD_CLI_RECONCILED_ENDPOINT_SECRET),
          readCliDesiredLinkMode.pipe(withSecrets),
          resolveDirectManualEndpoint,
        ]);
        const confirmedRevoked = isCloudLinkConfirmedRevoked(revokedBytes);
        if (confirmedRevoked && !allowReplaceRevoked) {
          return null;
        }
        // Never replace or send a state-changing link POST on an unconfirmed revocation mark
        // (e.g. a recovery 401 from clock skew on an older relay lacking the status probe).
        if (allowReplaceRevoked && Option.isSome(revokedBytes) && !confirmedRevoked) {
          return null;
        }
        // An already-linked publish-only host confirmed active by the relay needs no re-POST
        // on ordinary startup once its mint key is present and relay/endpoint origins match.
        if (
          status.status === "active" &&
          mode === "publish_only" &&
          !hadReplaceRevokedLink &&
          Option.isNone(revokedBytes) &&
          Option.isNone(endpointRuntimeConfig) &&
          Option.isSome(cloudMintPublicKey) &&
          Option.isSome(reconciledEndpointBytes)
        ) {
          const configuredRelayUrl = yield* requireRelayUrl;
          const storedRelayUrl = Option.isSome(storedRelayUrlBytes)
            ? normalizeSecureRelayUrl(bytesToString(storedRelayUrlBytes.value))
            : null;
          const expectedEndpointHttpBaseUrl =
            directManualEndpoint !== null
              ? directManualEndpoint.httpBaseUrl
              : yield* Effect.try({
                  try: () => parseManagedEndpointLocalOrigin(localOrigin).httpBaseUrl,
                  catch: () => new CloudLinkOriginInvalidError({ origin: "local" }),
                });
          if (
            storedRelayUrl === configuredRelayUrl &&
            bytesToString(reconciledEndpointBytes.value) === expectedEndpointHttpBaseUrl
          ) {
            return mode;
          }
        }
        return yield* reconcileDesiredCloudLinkWith(localOrigin, {
          replaceRevokedLink: allowReplaceRevoked && confirmedRevoked,
        });
      }),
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
        : { ...claims, action: "recover" as const, origin: input.origin };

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

  const registerManagedTunnelRecovery = Effect.fn(
    "environment.cloud.registerManagedCloudTunnelRecovery",
  )(function* (localOrigin: string, options?: { readonly retryRuntimeFailures?: boolean }) {
    const initial = yield* endpointRuntime.withLinkStateLock(
      Effect.gen(function* () {
        const [runtimeConfig, relayUrl, cloudUserId, environmentCredential, revoked] =
          yield* Effect.all([
            secrets.get(CLOUD_ENDPOINT_RUNTIME_CONFIG),
            secrets.get(RELAY_URL_SECRET),
            secrets.get(CLOUD_LINKED_USER_ID),
            secrets.get(RELAY_ENVIRONMENT_CREDENTIAL_SECRET),
            secrets.get(CLOUD_LINK_REVOKED),
          ]);
        if (isCloudLinkConfirmedRevoked(revoked)) {
          return { _tag: "revoked" } as const;
        }
        if (
          Option.isNone(runtimeConfig) ||
          Option.isNone(relayUrl) ||
          Option.isNone(cloudUserId) ||
          Option.isNone(environmentCredential)
        ) {
          return { _tag: "not_linked" } as const;
        }
        return {
          _tag: "ready",
          runtimeConfig: runtimeConfig.value,
          relayUrl: relayUrl.value,
          cloudUserId: cloudUserId.value,
          environmentCredential: environmentCredential.value,
          startGeneration: yield* Ref.get(linkStateGenerationRef),
        } as const;
      }),
    );
    if (initial._tag === "revoked" || initial._tag === "not_linked") {
      return { status: initial._tag };
    }

    const config = Option.getOrNull(decodeRuntimeConfig(bytesToString(initial.runtimeConfig)));
    if (config?.providerKind !== "cloudflare_tunnel") {
      return { status: "not_linked" as const };
    }

    const parsedOrigin = yield* Effect.try({
      try: () => parseManagedEndpointLocalOrigin(localOrigin),
      catch: () => new CloudLinkOriginInvalidError({ origin: "local" }),
    });
    if (config.tunnelId === undefined) {
      return { status: "recovery_required" as const, config };
    }
    const origin = parsedOrigin.origin;
    const environmentId = yield* environment.getEnvironmentId;
    const relayUrlValue = bytesToString(initial.relayUrl);
    const normalizedRelayUrl = normalizeSecureRelayUrl(relayUrlValue);
    const cloudUserIdValue = bytesToString(initial.cloudUserId);
    const proof = yield* makeManagedTunnelRecoveryProof({
      action: "register",
      environmentId,
      cloudUserId: cloudUserIdValue,
      relayUrl: relayUrlValue,
      tunnelId: config.tunnelId,
      origin,
    });
    const credential = bytesToString(initial.environmentCredential);
    const registered = yield* relayClientRequest({
      url: `${relayUrlValue}/v1/environments/${encodeURIComponent(environmentId)}/tunnel/recovery`,
      token: credential,
      payload: {
        cloudUserId: cloudUserIdValue,
        tunnelId: config.tunnelId,
        origin,
        proof,
      },
      schema: RelayManagedEndpointRecoveryRegistrationResponse,
    }).pipe(
      Effect.catchTags({
        RelayRequestError: (error) =>
          error.rejection === "unauthorized"
            ? markLinkRevoked({
                credential,
                ...(normalizedRelayUrl !== null ? { relayUrl: normalizedRelayUrl } : {}),
                startGeneration: initial.startGeneration,
                // Recovery endpoints return 401 not_authorized for 60 s proof clock skew and
                // origin rejections too; only the bearer-only GET /link probe confirms revocation.
                confirmed: false,
                cause: error,
              }).pipe(
                Effect.map((marked) => (marked ? ("revoked" as const) : ("superseded" as const))),
              )
            : Effect.fail(error),
      }),
    );
    if (registered === "revoked" || registered === "superseded") {
      return { status: registered };
    }
    const clearResult = yield* endpointRuntime.withLinkStateLock(
      Effect.gen(function* () {
        if ((yield* Ref.get(linkStateGenerationRef)) !== initial.startGeneration) {
          return "superseded" as const;
        }
        const [currentCredential, currentRevoked] = yield* Effect.all([
          secrets.get(RELAY_ENVIRONMENT_CREDENTIAL_SECRET),
          secrets.get(CLOUD_LINK_REVOKED),
        ]);
        if (
          Option.isNone(currentCredential) ||
          bytesToString(currentCredential.value) !== credential
        ) {
          return "superseded" as const;
        }
        if (isCloudLinkConfirmedRevoked(currentRevoked)) {
          return "revoked" as const;
        }
        yield* secrets.remove(CLOUD_LINK_REVOKED);
        if (yield* readCliReplaceRevokedLink.pipe(withSecrets)) {
          yield* setCliReplaceRevokedLink(false).pipe(withSecrets);
        }
        return "ok" as const;
      }),
    );
    if (clearResult !== "ok") {
      return { status: clearResult };
    }
    if (registered.status === "recovery_required") {
      return { status: registered.status, config };
    }
    const endpointRuntimeStatus = yield* activateManagedTunnelWithRetry(
      {
        config,
        configJson: bytesToString(initial.runtimeConfig),
        origin,
        startGeneration: initial.startGeneration,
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
    options?: { readonly retryRuntimeFailures?: boolean },
  ) {
    const initial = yield* endpointRuntime.withLinkStateLock(
      Effect.gen(function* () {
        const [runtimeConfig, relayUrl, cloudUserId, environmentCredential, revoked] =
          yield* Effect.all([
            secrets.get(CLOUD_ENDPOINT_RUNTIME_CONFIG),
            secrets.get(RELAY_URL_SECRET),
            secrets.get(CLOUD_LINKED_USER_ID),
            secrets.get(RELAY_ENVIRONMENT_CREDENTIAL_SECRET),
            secrets.get(CLOUD_LINK_REVOKED),
          ]);
        if (
          isCloudLinkConfirmedRevoked(revoked) ||
          Option.isNone(runtimeConfig) ||
          Option.isNone(relayUrl) ||
          Option.isNone(cloudUserId) ||
          Option.isNone(environmentCredential)
        ) {
          return null;
        }
        return {
          runtimeConfig: runtimeConfig.value,
          relayUrl: relayUrl.value,
          cloudUserId: cloudUserId.value,
          environmentCredential: environmentCredential.value,
          startGeneration: yield* Ref.get(linkStateGenerationRef),
        };
      }),
    );
    if (initial === null) {
      return false;
    }
    if (expectedConfig !== undefined) {
      const current = Option.getOrNull(decodeRuntimeConfig(bytesToString(initial.runtimeConfig)));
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
    const relayUrlValue = bytesToString(initial.relayUrl);
    const normalizedRelayUrl = normalizeSecureRelayUrl(relayUrlValue);
    const cloudUserIdValue = bytesToString(initial.cloudUserId);
    const origin = parsedOrigin.origin;
    const proof = yield* makeManagedTunnelRecoveryProof({
      action: "recover",
      environmentId,
      cloudUserId: cloudUserIdValue,
      relayUrl: relayUrlValue,
      origin,
    });
    const credential = bytesToString(initial.environmentCredential);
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
        error.rejection === "unauthorized"
          ? markLinkRevoked({
              credential,
              ...(normalizedRelayUrl !== null ? { relayUrl: normalizedRelayUrl } : {}),
              startGeneration: initial.startGeneration,
              // Recovery endpoints return 401 not_authorized for 60 s proof clock skew and
              // origin rejections too; only the bearer-only GET /link probe confirms revocation.
              confirmed: false,
              cause: error,
            })
          : Effect.void,
      ),
    );
    if (recovered.endpointRuntime.providerKind !== "cloudflare_tunnel") {
      return yield* new CloudLinkInternalError({ operation: "unsupported-recovered-tunnel" });
    }

    const encoded = yield* encodeEndpointRuntimeConfigJson(recovered.endpointRuntime).pipe(
      Effect.mapError(
        (cause) => new CloudLinkInternalError({ operation: "persist-recovered-tunnel", cause }),
      ),
    );
    const stored = yield* endpointRuntime.withLinkStateLock(
      Effect.gen(function* () {
        const [currentConfig, currentRevoked] = yield* Effect.all([
          secrets.get(CLOUD_ENDPOINT_RUNTIME_CONFIG),
          secrets.get(CLOUD_LINK_REVOKED),
        ]);
        if (
          isCloudLinkConfirmedRevoked(currentRevoked) ||
          (yield* Ref.get(linkStateGenerationRef)) !== initial.startGeneration ||
          Option.isNone(currentConfig) ||
          bytesToString(currentConfig.value) !== bytesToString(initial.runtimeConfig)
        ) {
          return false;
        }
        yield* secrets.set(CLOUD_ENDPOINT_RUNTIME_CONFIG, stringToBytes(encoded));
        yield* secrets.remove(CLOUD_ENDPOINT_CONFIRMED_ORIGIN);
        yield* secrets.remove(CLOUD_LINK_REVOKED);
        if (yield* readCliReplaceRevokedLink.pipe(withSecrets)) {
          yield* setCliReplaceRevokedLink(false).pipe(withSecrets);
        }
        return true;
      }),
    );
    if (!stored) return false;
    const status = yield* activateManagedTunnelWithRetry(
      {
        config: recovered.endpointRuntime,
        configJson: encoded,
        origin,
        startGeneration: initial.startGeneration,
      },
      options?.retryRuntimeFailures === true,
    );
    return status !== null;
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
      latestReachability,
    ] = yield* Effect.all(
      [
        secrets.get(CLOUD_LINKED_USER_ID),
        secrets.get(RELAY_URL_SECRET),
        secrets.get(RELAY_ISSUER_SECRET),
        secrets.get(CLOUD_ENDPOINT_RUNTIME_CONFIG),
        secrets.get(PUBLISH_AGENT_ACTIVITY_SECRET),
        secrets.get(HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET),
        secrets.get(CLOUD_LINK_REVOKED),
        reachability.latest,
      ],
      { concurrency: 8 },
    );
    // The hostname arrives once cloudflared connects, before any check passes.
    const connector = Option.isSome(endpointRuntimeConfig)
      ? yield* endpointRuntime.inspectConnector
      : null;
    // A not-linked check predates the stored tunnel config; the next check replaces it.
    const currentReachability = Option.filter(
      latestReachability,
      (result) =>
        Option.isNone(endpointRuntimeConfig) ||
        !(result.status === "unreachable" && result.cause === "not_linked"),
    );
    return {
      linked: Option.isSome(cloudUserId),
      linkRevoked: Option.isSome(cloudUserId) && Option.isSome(revoked),
      cloudUserId: Option.isSome(cloudUserId) ? bytesToString(cloudUserId.value) : null,
      relayUrl: Option.isSome(relayUrl) ? bytesToString(relayUrl.value) : null,
      relayIssuer: Option.isSome(relayIssuer) ? bytesToString(relayIssuer.value) : null,
      managedTunnelActive: Option.isSome(endpointRuntimeConfig),
      publishAgentActivity: Option.isSome(publishAgentActivity)
        ? bytesToString(publishAgentActivity.value) === "true"
        : false,
      holdWebhooksWhileOffline:
        Option.isSome(holdWebhooks) && bytesToString(holdWebhooks.value) === "true",
      ...(Option.isSome(currentReachability) ? { reachability: currentReachability.value } : {}),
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
          yield* Effect.all(
            [
              secrets.remove(CLOUD_LINKED_USER_ID),
              secrets.remove(RELAY_URL_SECRET),
              secrets.remove(RELAY_ISSUER_SECRET),
              secrets.remove(RELAY_ENVIRONMENT_CREDENTIAL_SECRET),
              secrets.remove(CLOUD_MINT_PUBLIC_KEY),
              secrets.remove(CLOUD_ENDPOINT_RUNTIME_CONFIG),
              secrets.remove(CLOUD_ENDPOINT_CONFIRMED_ORIGIN),
              secrets.remove(CLOUD_CLI_RECONCILED_ENDPOINT_SECRET),
              secrets.remove(PUBLISH_AGENT_ACTIVITY_SECRET),
              secrets.remove(HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET),
              secrets.remove(CLOUD_LINK_REVOKED),
            ],
            { concurrency: 10 },
          );
          yield* setCliDesiredCloudLink(false).pipe(withSecrets);
          yield* Ref.update(linkStateGenerationRef, (generation) => generation + 1);
          yield* Ref.set(unsupportedProbeUntilRef, null);
          yield* environmentAuth.revokeCloudConnectAccess();
          return {
            hostRequest,
            result: { ok: true, endpointRuntimeStatus } satisfies EnvironmentCloudRelayConfigResult,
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
    Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, internalError("remove-relay-config")),
  );

  const pushHoldWebhooksWhileOffline = Effect.fn("CloudPreferences.pushHoldWebhooksWhileOffline")(
    function* (holdWebhooksWhileOffline: boolean) {
      const connection = yield* endpointRuntime.withLinkStateLock(
        readRelayConnection.pipe(withSecrets),
      );
      if (connection === null) {
        return yield* new CloudLinkNotLinkedError({});
      }
      const environmentId = yield* environment.getEnvironmentId;
      const client = yield* makeRelayEnvironmentClient(connection);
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
      yield* awarenessRelay.requestCatchUp();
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
          const client = yield* makeRelayEnvironmentClient(connection);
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
      const cloudMintPublicKey = yield* secrets
        .get(CLOUD_MINT_PUBLIC_KEY)
        .pipe(
          Effect.flatMap((bytes) =>
            Option.isSome(bytes)
              ? Effect.succeed(bytesToString(bytes.value))
              : Effect.fail(new EnvironmentAuth.ServerAuthCloudMintPublicKeyMissingError({})),
          ),
        );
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
      const proofOption = yield* verifyRelayJwt(RelayCloudEnvironmentHealthProofPayload, {
        publicKey: cloudMintPublicKey,
        token: request.proof,
        typ: RELAY_HEALTH_REQUEST_TYP,
        issuer: normalizeRelayIssuer(relayIssuer),
        audience: `t3-env:${environmentId}`,
      }).pipe(Effect.provideService(Signature.Signature, signature), Effect.option);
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
      // Serialized under withLinkStateLock (lock order: withLinkStateLock -> connectTrustLock)
      // so concurrent revocation cannot miss a newly minted credential or allow mints post-revoke.
      return yield* endpointRuntime.withLinkStateLock(
        Effect.gen(function* () {
          if (isCloudLinkConfirmedRevoked(yield* secrets.get(CLOUD_LINK_REVOKED))) {
            return yield* new CloudLinkProofRejectedError({ request: "mint" });
          }
          const cloudMintPublicKey = yield* secrets
            .get(CLOUD_MINT_PUBLIC_KEY)
            .pipe(
              Effect.flatMap((bytes) =>
                Option.isSome(bytes)
                  ? Effect.succeed(bytesToString(bytes.value))
                  : Effect.fail(new EnvironmentAuth.ServerAuthCloudMintPublicKeyMissingError({})),
              ),
            );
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
          const proofOption = yield* verifyRelayJwt(RelayCloudMintCredentialProofPayload, {
            publicKey: cloudMintPublicKey,
            token: request.proof,
            typ: RELAY_MINT_REQUEST_TYP,
            issuer: normalizeRelayIssuer(relayIssuer),
            audience: `t3-env:${environmentId}`,
          }).pipe(Effect.provideService(Signature.Signature, signature), Effect.option);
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
        }),
      );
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
      registerManagedTunnelRecovery: notLinked,
      recoverManagedTunnel: notStarted,
      startManagedTunnelIfOriginConfirmed: notStarted,
      releaseManagedTunnelOnShutdown,
      checkLinkStatus: notLinked,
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
    registerManagedTunnelRecovery,
    recoverManagedTunnel,
    startManagedTunnelIfOriginConfirmed,
    releaseManagedTunnelOnShutdown,
    checkLinkStatus,
  });
});

export const layer = Layer.effect(CloudLink, make);
