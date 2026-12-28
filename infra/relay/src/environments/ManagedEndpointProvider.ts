import * as CloudflareRetry from "@distilled.cloud/cloudflare/Retry";
import * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type {
  RelayManagedEndpoint,
  RelayManagedEndpointOrigin,
  RelayManagedEndpointRuntimeConfig,
} from "@t3tools/contracts/relay";

import * as RelayConfiguration from "../Config.ts";
import {
  managedEndpointDigestInput,
  managedEndpointForHostname,
  managedEndpointHostname,
  managedEndpointTunnelName,
  managedEndpointTunnelNamePrefix,
} from "../deploymentConfig.ts";
import * as CloudflareApiPause from "./CloudflareApiPause.ts";
import * as ManagedEndpointAllocations from "./ManagedEndpointAllocations.ts";
import * as ManagedEndpointConnectorTokens from "./ManagedEndpointConnectorTokens.ts";
import * as ManagedTunnelBinding from "./ManagedTunnelBinding.ts";
import * as ManagedTunnelLimits from "./ManagedTunnelLimits.ts";

export class ManagedEndpointProvisioningNotConfigured extends Schema.TaggedError<ManagedEndpointProvisioningNotConfigured>()(
  "ManagedEndpointProvisioningNotConfigured",
  {
    userId: Schema.String,
    environmentId: Schema.String,
    missingSettings: Schema.Array(
      Schema.Literals(["managedEndpointBaseDomain", "managedEndpointNamespace"]),
    ),
  },
) {
  override get message(): string {
    return `Managed endpoint provisioning is not configured for user '${this.userId}', environment '${this.environmentId}': missing ${this.missingSettings.join(", ")}`;
  }
}

const ManagedEndpointProvisioningStage = Schema.Literals([
  "derive-environment-hash",
  "check-tunnel-limit",
  "reserve-allocation",
  "ensure-tunnel",
  "validate-tunnel-response",
  "record-tunnel",
  "configure-tunnel",
  "ensure-dns-record",
  "record-dns",
  "get-tunnel-token",
  "mark-allocation-ready",
  "load-allocation",
  "verify-endpoint",
  "verify-tunnel",
  "sync-origin",
  "commit-link",
]);

const ManagedEndpointProvisioningFailureReason = Schema.Literals([
  "claim-lost",
  "endpoint-mismatch",
  "invalid-tunnel-response",
  "cloudflare-capacity-full",
]);

export class ManagedEndpointProvisioningFailed extends Schema.TaggedError<ManagedEndpointProvisioningFailed>()(
  "ManagedEndpointProvisioningFailed",
  {
    stage: ManagedEndpointProvisioningStage,
    reason: Schema.optionalKey(ManagedEndpointProvisioningFailureReason),
    userId: Schema.String,
    environmentId: Schema.String,
    hostname: Schema.optionalKey(Schema.String),
    tunnelName: Schema.optionalKey(Schema.String),
    tunnelId: Schema.optionalKey(Schema.String),
    dnsRecordId: Schema.optionalKey(Schema.String),
    returnedTunnelName: Schema.optionalKey(Schema.String),
    returnedTunnelId: Schema.optionalKey(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Managed endpoint provisioning failed during '${this.stage}' for user '${this.userId}', environment '${this.environmentId}'`;
  }
}

const ManagedEndpointDeprovisioningStage = Schema.Literals([
  "load-allocation",
  "load-tunnel",
  "claim-release",
  "claim-deprovision",
  "delete-dns-record",
  "delete-tunnel",
  "disconnect-tunnel",
  "remove-allocation",
]);

export class ManagedEndpointDeprovisioningFailed extends Schema.TaggedError<ManagedEndpointDeprovisioningFailed>()(
  "ManagedEndpointDeprovisioningFailed",
  {
    stage: ManagedEndpointDeprovisioningStage,
    userId: Schema.String,
    environmentId: Schema.String,
    tunnelId: Schema.optionalKey(Schema.String),
    dnsRecordId: Schema.optionalKey(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Managed endpoint deprovisioning failed during '${this.stage}' for user '${this.userId}', environment '${this.environmentId}'`;
  }
}

export class ManagedEndpointOriginNotAllowed extends Schema.TaggedError<ManagedEndpointOriginNotAllowed>()(
  "ManagedEndpointOriginNotAllowed",
  {
    userId: Schema.String,
    environmentId: Schema.String,
    host: Schema.String,
    port: Schema.Number,
  },
) {
  override get message(): string {
    return `Managed endpoint origin '${this.host}:${this.port}' is not allowed for user '${this.userId}', environment '${this.environmentId}'`;
  }
}

export type ManagedEndpointProviderError =
  | ManagedEndpointProvisioningNotConfigured
  | ManagedEndpointProvisioningFailed
  | ManagedEndpointOriginNotAllowed
  | ManagedTunnelLimits.ManagedTunnelLimitExceeded;

export interface ManagedEndpointProvisioningResult {
  readonly endpoint: RelayManagedEndpoint;
  readonly runtime: RelayManagedEndpointRuntimeConfig;
  /** The allocation generation this result was read at; a link commits against it. */
  readonly generation: number;
}

export type ManagedEndpointOriginSyncResult = "ready" | "recovery_required";

export type ManagedEndpointDeprovisionTarget = ManagedEndpointAllocations.ManagedEndpointAllocation;

export interface ManagedEndpointReleaseInput {
  readonly userId: string;
  readonly environmentId: string;
  readonly expectedTunnelId?: string;
  readonly expectedInactiveBefore?: string;
  readonly expectedStatus?: "inactive" | "down";
  readonly markReleased?: boolean;
}

/** `kept` means concurrent provisioning or a live connector kept the tunnel. */
export type ManagedEndpointReleaseOutcome = "deleted" | "gone" | "kept";

export class ManagedEndpointProvider extends Context.Service<
  ManagedEndpointProvider,
  {
    readonly provision: (input: {
      readonly userId: string;
      readonly environmentId: string;
      readonly origin: RelayManagedEndpointOrigin;
      /**
       * Return a ready tunnel that already serves this origin with only a
       * liveness check and a fresh token, skipping ingress and DNS repair.
       */
      readonly reuseReadyTunnel?: boolean;
    }) => Effect.Effect<ManagedEndpointProvisioningResult, ManagedEndpointProviderError>;
    readonly reconcileOrigin: (input: {
      readonly userId: string;
      readonly environmentId: string;
      readonly tunnelId: string;
      readonly origin: RelayManagedEndpointOrigin;
      readonly endpoint: RelayManagedEndpoint;
    }) => Effect.Effect<ManagedEndpointOriginSyncResult, ManagedEndpointProviderError>;
    /** Capture before revocation so a concurrent relink's newer allocation survives deprovision. */
    readonly prepareDeprovision: (input: {
      readonly userId: string;
      readonly environmentId: string;
    }) => Effect.Effect<
      ManagedEndpointDeprovisionTarget | null,
      ManagedEndpointDeprovisioningFailed
    >;
    readonly deprovision: (input: {
      readonly userId: string;
      readonly environmentId: string;
      readonly target?: ManagedEndpointDeprovisionTarget | null;
      /** Drop a tunnel's live connectors instead of failing; only when no link uses the tunnel. */
      readonly forceDisconnect?: boolean;
    }) => Effect.Effect<boolean, ManagedEndpointDeprovisioningFailed>;
    /** True means the connector token is dead; false means concurrent provisioning kept its tunnel live. */
    readonly release: (
      input: ManagedEndpointReleaseInput,
    ) => Effect.Effect<boolean, ManagedEndpointDeprovisioningFailed>;
    /** Like `release`, but tells a deletion apart from a tunnel that was already gone. */
    readonly releaseWithOutcome: (
      input: ManagedEndpointReleaseInput,
    ) => Effect.Effect<ManagedEndpointReleaseOutcome, ManagedEndpointDeprovisioningFailed>;
  }
>()("t3code-relay/environments/ManagedEndpointProvider") {}

export interface ManagedEndpointTunnel {
  readonly id?: string | null | undefined;
  readonly name?: string | null | undefined;
  readonly status?: string | null | undefined;
  readonly createdAt?: string | null | undefined;
  readonly connsInactiveAt?: string | null | undefined;
  readonly deletedAt?: string | null | undefined;
}

export interface ManagedEndpointTunnelListRequest {
  readonly isDeleted: false;
  readonly name?: string;
  readonly includePrefix?: string;
  readonly status?: "inactive" | "down";
  readonly existedAt?: string;
  readonly wasInactiveAt?: string;
  readonly page?: number;
  readonly perPage?: number;
}

const ManagedEndpointTunnelClientOperation = Schema.Literals([
  "get",
  "list",
  "create",
  "put-configuration",
  "get-configuration",
  "get-token",
  "delete",
  "disconnect",
]);

export class ManagedEndpointTunnelClientError extends Schema.TaggedError<ManagedEndpointTunnelClientError>()(
  "ManagedEndpointTunnelClientError",
  {
    operation: ManagedEndpointTunnelClientOperation,
    tunnelName: Schema.optionalKey(Schema.String),
    tunnelId: Schema.optionalKey(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const target = this.tunnelId ?? this.tunnelName;
    return `Managed endpoint tunnel provider '${this.operation}' request failed${target === undefined ? "" : ` for '${target}'`}`;
  }
}

export class ManagedEndpointTunnelClient extends Context.Service<
  ManagedEndpointTunnelClient,
  {
    readonly get: (
      tunnelId: string,
    ) => Effect.Effect<ManagedEndpointTunnel, ManagedEndpointTunnelClientError>;
    readonly list: (
      request: ManagedEndpointTunnelListRequest,
      options?: { readonly timeout?: Duration.Input },
    ) => Effect.Effect<
      {
        readonly result: ReadonlyArray<ManagedEndpointTunnel>;
        readonly resultInfo?:
          | {
              readonly page?: number | null | undefined;
              readonly perPage?: number | null | undefined;
              readonly totalCount?: number | null | undefined;
            }
          | null
          | undefined;
      },
      ManagedEndpointTunnelClientError
    >;
    readonly create: (request: {
      readonly name: string;
      readonly configSrc: "cloudflare";
    }) => Effect.Effect<ManagedEndpointTunnel, ManagedEndpointTunnelClientError>;
    readonly putConfiguration: (
      tunnelId: string,
      config: {
        readonly ingress: Array<{
          readonly hostname?: string;
          readonly service: string;
        }>;
      },
    ) => Effect.Effect<unknown, ManagedEndpointTunnelClientError>;
    readonly getConfiguration: (tunnelId: string) => Effect.Effect<
      {
        readonly ingress: ReadonlyArray<{
          readonly hostname?: string | null | undefined;
          readonly path?: string | null | undefined;
          readonly service: string;
        }>;
      },
      ManagedEndpointTunnelClientError
    >;
    readonly getToken: (
      tunnelId: string,
    ) => Effect.Effect<string, ManagedEndpointTunnelClientError>;
    readonly delete: (tunnelId: string) => Effect.Effect<unknown, ManagedEndpointTunnelClientError>;
    /** Rotates the tunnel secret and drops its connectors, so a live host no longer blocks deletion. */
    readonly disconnect: (
      tunnelId: string,
    ) => Effect.Effect<void, ManagedEndpointTunnelClientError>;
  }
>()("t3code-relay/environments/ManagedEndpointProvider/ManagedEndpointTunnelClient") {}

export const layerTunnelClient = (client: ManagedEndpointTunnelClient["Service"]) =>
  Layer.succeed(ManagedEndpointTunnelClient, client);

interface ManagedEndpointCnameRecordInput {
  readonly type: "CNAME";
  readonly name: string;
  readonly content: string;
  readonly ttl: 1;
  readonly proxied: true;
}

const ManagedEndpointDnsClientOperation = Schema.Literals([
  "list-records",
  "create-record",
  "update-record",
  "delete-record",
]);

export class ManagedEndpointDnsClientError extends Schema.TaggedError<ManagedEndpointDnsClientError>()(
  "ManagedEndpointDnsClientError",
  {
    operation: ManagedEndpointDnsClientOperation,
    hostname: Schema.optionalKey(Schema.String),
    dnsRecordId: Schema.optionalKey(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const target = this.dnsRecordId ?? this.hostname;
    return `Managed endpoint DNS provider '${this.operation}' request failed${target === undefined ? "" : ` for '${target}'`}`;
  }
}

export class ManagedEndpointDnsClient extends Context.Service<
  ManagedEndpointDnsClient,
  {
    readonly listRecords: (
      hostname: string,
    ) => Effect.Effect<ReadonlyArray<{ readonly id: string }>, ManagedEndpointDnsClientError>;
    readonly createRecord: (
      request: ManagedEndpointCnameRecordInput,
    ) => Effect.Effect<{ readonly id: string }, ManagedEndpointDnsClientError>;
    readonly updateRecord: (
      dnsRecordId: string,
      request: ManagedEndpointCnameRecordInput,
    ) => Effect.Effect<unknown, ManagedEndpointDnsClientError>;
    readonly deleteRecord: (
      dnsRecordId: string,
    ) => Effect.Effect<unknown, ManagedEndpointDnsClientError>;
  }
>()("t3code-relay/environments/ManagedEndpointProvider/ManagedEndpointDnsClient") {}

export const layerDnsClient = (client: ManagedEndpointDnsClient["Service"]) =>
  Layer.succeed(ManagedEndpointDnsClient, client);

const requireCloudflareSettings = Effect.fnUntraced(function* (
  settings: RelayConfiguration.RelayConfiguration["Service"],
  input: { readonly userId: string; readonly environmentId: string },
) {
  const baseDomain = settings.managedEndpointBaseDomain;
  const namespace = settings.managedEndpointNamespace;
  const missingSettings: Array<"managedEndpointBaseDomain" | "managedEndpointNamespace"> = [];
  if (!baseDomain) {
    missingSettings.push("managedEndpointBaseDomain");
  }
  if (!namespace) {
    missingSettings.push("managedEndpointNamespace");
  }
  if (!baseDomain || !namespace) {
    return yield* new ManagedEndpointProvisioningNotConfigured({
      ...input,
      missingSettings,
    });
  }
  return {
    baseDomain,
    namespace,
  };
});

function formatOriginService(origin: RelayManagedEndpointOrigin): string {
  const host = origin.localHttpHost.includes(":")
    ? `[${origin.localHttpHost.replace(/^\[(.*)\]$/u, "$1")}]`
    : origin.localHttpHost;
  return `http://${host}:${origin.localHttpPort}`;
}

function normalizeHostname(hostname: string): string {
  return hostname
    .trim()
    .toLowerCase()
    .replace(/\.$/u, "")
    .replace(/^\[(.*)\]$/u, "$1");
}

function isLoopbackOrigin(origin: RelayManagedEndpointOrigin): boolean {
  const hostname = normalizeHostname(origin.localHttpHost);
  return (
    (hostname === "127.0.0.1" || hostname === "::1" || hostname === "localhost") &&
    Number.isInteger(origin.localHttpPort) &&
    origin.localHttpPort > 0 &&
    origin.localHttpPort <= 65_535
  );
}

function isManagedEndpointNotFound(cause: unknown): boolean {
  if (typeof cause !== "object" || cause === null) {
    return false;
  }
  if (
    "_tag" in cause &&
    (cause._tag === "NotFound" ||
      cause._tag === "TunnelNotFound" ||
      cause._tag === "RecordNotFound")
  ) {
    return true;
  }
  if ("status" in cause && cause.status === 404) {
    return true;
  }
  return "cause" in cause && isManagedEndpointNotFound(cause.cause);
}

/**
 * The kind of refusal when Cloudflare turned a record down as invalid or conflicting, or null for any
 * other failure. The SDK gives timeouts, rate limits, auth and server errors their own tags, even
 * when they arrive as a 400. Its own span has Cloudflare's message.
 */
function managedEndpointDnsRefusal(cause: unknown): string | null {
  if (typeof cause !== "object" || cause === null || !("_tag" in cause)) {
    return null;
  }
  switch (cause._tag) {
    case "BadRequest":
    case "Conflict":
    case "DnsRecordAlreadyExists":
      return cause._tag;
    default:
      return null;
  }
}

export class CloudflareApiPaused extends Schema.TaggedError<CloudflareApiPaused>()(
  "CloudflareApiPaused",
  { retryAfterMillis: Schema.Number },
) {
  override get message(): string {
    return `Cloudflare API calls are paused for ${this.retryAfterMillis}ms after a rate limit`;
  }
}

export function isCloudflareRateLimited(cause: unknown): boolean {
  if (typeof cause !== "object" || cause === null) {
    return false;
  }
  if (
    "_tag" in cause &&
    (cause._tag === "TooManyRequests" ||
      cause._tag === "CloudflareRateLimited" ||
      cause._tag === "CloudflareApiPaused")
  ) {
    return true;
  }
  if ("status" in cause && cause.status === 429) {
    return true;
  }
  return "cause" in cause && isCloudflareRateLimited(cause.cause);
}

const CLOUDFLARE_DEFAULT_RATE_LIMIT_PAUSE = Duration.seconds(30);
const CLOUDFLARE_MAX_RATE_LIMIT_PAUSE = Duration.minutes(2);

function cloudflareRateLimitPauseMillis(cause: unknown): number {
  const retryAfter =
    typeof cause === "object" && cause !== null && "retryAfter" in cause
      ? cause.retryAfter
      : undefined;
  const pause = Duration.isDuration(retryAfter) ? retryAfter : CLOUDFLARE_DEFAULT_RATE_LIMIT_PAUSE;
  return Duration.toMillis(Duration.min(pause, CLOUDFLARE_MAX_RATE_LIMIT_PAUSE));
}

/**
 * How long a caller should wait before retrying, when `cause` is a Cloudflare
 * rate limit or a call refused during the pause that follows one.
 */
export function cloudflareRetryAfterMillis(cause: unknown): number | undefined {
  for (let current = cause, depth = 0; depth < 8; depth++) {
    if (typeof current !== "object" || current === null) return undefined;
    if ("_tag" in current && current._tag === "CloudflareApiPaused") {
      const retryAfterMillis: unknown = Reflect.get(current, "retryAfterMillis");
      return typeof retryAfterMillis === "number" ? retryAfterMillis : undefined;
    }
    if (
      ("_tag" in current &&
        (current._tag === "TooManyRequests" || current._tag === "CloudflareRateLimited")) ||
      ("status" in current && current.status === 429)
    ) {
      return cloudflareRateLimitPauseMillis(current);
    }
    if (!("cause" in current)) return undefined;
    current = current.cause;
  }
  return undefined;
}

// The SDK's default policy sleeps through Retry-After inside the request, which
// held every caller until its timeout and kept the account over its limit.
// Rate limits surface at once instead; other transient failures still retry.
const withoutRateLimitRetries: CloudflareRetry.Factory = (lastError) => {
  const defaults = CloudflareRetry.makeDefault(lastError);
  return {
    ...defaults,
    while: (error) => !isCloudflareRateLimited(error) && (defaults.while?.(error) ?? false),
  };
};

// Every isolate rereads the shared pause at most this often, so a quiet
// period costs one query per isolate rather than one per Cloudflare call.
const CLOUDFLARE_PAUSE_REFRESH_MILLIS = 5_000;

/**
 * The rate limit is account-wide, so once one call is rejected every other
 * call is too, from any isolate. Failing them without a request leaves the
 * account room to recover instead of extending the limit.
 */
const makeCloudflareApiGate = (alchemyRuntimeContext: Alchemy.BaseRuntimeContext) => {
  let pausedUntilMillis = 0;
  let checkedAtMillis = Number.NEGATIVE_INFINITY;
  return (pause: CloudflareApiPause.CloudflareApiPause["Service"]) => {
    const recordRateLimit = Effect.fn("relay.cloudflare_api_pause.rate_limited")(function* (
      cause: unknown,
    ) {
      const pauseMillis = cloudflareRateLimitPauseMillis(cause);
      const until = (yield* Clock.currentTimeMillis) + pauseMillis;
      pausedUntilMillis = Math.max(pausedUntilMillis, until);
      yield* Effect.annotateCurrentSpan({ "relay.cloudflare.pause_ms": pauseMillis });
      yield* pause.pauseUntil(until);
    });
    return <A, E>(
      call: Effect.Effect<A, E, Alchemy.RuntimeContext>,
      timeout: Duration.Input = "8 seconds",
    ): Effect.Effect<A, E | CloudflareApiPaused | Cause.TimeoutError> =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        if (now >= pausedUntilMillis && now - checkedAtMillis >= CLOUDFLARE_PAUSE_REFRESH_MILLIS) {
          checkedAtMillis = now;
          // Read first: a 429 recorded while the read is in flight must win.
          const shared = yield* pause.pausedUntilMillis;
          pausedUntilMillis = Math.max(pausedUntilMillis, shared);
        }
        // A paused call never reaches Cloudflare, so it leaves no 429 behind.
        // Its own span keeps a storm visible to the rate-limit monitors.
        if (now < pausedUntilMillis) {
          return yield* new CloudflareApiPaused({ retryAfterMillis: pausedUntilMillis - now }).pipe(
            Effect.withSpan("relay.cloudflare_api_pause.rejected"),
          );
        }
        return yield* call.pipe(
          Effect.provideService(CloudflareRetry.Retry, withoutRateLimitRetries),
          Effect.timeout(timeout),
          Effect.tapError((cause) =>
            isCloudflareRateLimited(cause) ? recordRateLimit(cause) : Effect.void,
          ),
          Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext),
        );
      });
  };
};

/**
 * Cloudflare refuses to delete a tunnel while a connector is still attached,
 * either one that has not finished draining or another runtime still serving
 * the tunnel.
 */
function isManagedEndpointTunnelInUse(cause: unknown): boolean {
  if (typeof cause !== "object" || cause === null) {
    return false;
  }
  if (
    "message" in cause &&
    typeof cause.message === "string" &&
    cause.message.includes("has active connections")
  ) {
    return true;
  }
  return "cause" in cause && isManagedEndpointTunnelInUse(cause.cause);
}

function cloudflareErrorDetails(cause: unknown): ReadonlyArray<{ code: unknown; message: string }> {
  const details: Array<{ code: unknown; message: string }> = [];
  const visit = (current: unknown, depth: number): void => {
    if (typeof current !== "object" || current === null || depth > 8) return;
    const message = "message" in current ? current.message : undefined;
    details.push({
      code: "code" in current ? current.code : undefined,
      message: typeof message === "string" ? message : "",
    });
    if ("errors" in current && Array.isArray(current.errors)) {
      for (const entry of current.errors) visit(entry, depth + 1);
    }
    if ("cause" in current) visit(current.cause, depth + 1);
  };
  visit(cause, 0);
  return details;
}

// Cloudflare code 81045, "Record quota exceeded.": the zone holds its plan's maximum DNS records.
export function isDnsRecordQuotaExceeded(cause: unknown): boolean {
  return cloudflareErrorDetails(cause).some(
    ({ code, message }) => code === 81045 || /record quota exceeded/iu.test(message),
  );
}

// Cloudflare documents the account tunnel limit but not the error it returns, so match its words.
// Only a failed create reaches this, which keeps unrelated tunnel errors out.
export function isTunnelLimitReached(cause: unknown): boolean {
  if (isCloudflareRateLimited(cause)) return false;
  return cloudflareErrorDetails(cause).some(
    ({ message }) =>
      /tunnel/iu.test(message) && /limit|quota|maximum|exceed|too many/iu.test(message),
  );
}

const isTunnelClientError = Schema.is(ManagedEndpointTunnelClientError);

/** The provisioning step Cloudflare refused because the zone or account is full. */
function isCloudflareCapacityFailure(failure: ManagedEndpointProviderError): boolean {
  if (failure._tag !== "ManagedEndpointProvisioningFailed") return false;
  return (
    (failure.stage === "ensure-dns-record" && isDnsRecordQuotaExceeded(failure.cause)) ||
    (failure.stage === "ensure-tunnel" &&
      isTunnelClientError(failure.cause) &&
      failure.cause.operation === "create" &&
      isTunnelLimitReached(failure.cause))
  );
}

// Matches the reaper's grace for down tunnels, so a host that is only restarting keeps its slot.
const EVICTION_MIN_DOWN_MINUTES = 5;
const EVICTION_LIST_PAGE_SIZE = 100;
// Ten pages cover the default 1,000-tunnel account limit.
const EVICTION_LIST_PAGE_LIMIT = 10;
const EVICTION_LIST_TIMEOUT = "30 seconds";
// Each lost eviction race or slot taken by a concurrent link costs one retry.
const MAX_CAPACITY_EVICTIONS = 3;
// Victims whose record was already gone free nothing in the zone; bound how many one scan takes.
const MAX_RELEASES_WITHOUT_RECORD = 2;

type ManagedEndpointClientError = ManagedEndpointTunnelClientError | ManagedEndpointDnsClientError;

const ignoreNotFound = <A>(
  effect: Effect.Effect<A, ManagedEndpointClientError>,
): Effect.Effect<void, ManagedEndpointClientError> =>
  effect.pipe(
    Effect.asVoid,
    Effect.catchTags({
      ManagedEndpointTunnelClientError: (error) =>
        isManagedEndpointNotFound(error.cause) ? Effect.void : Effect.fail(error),
      ManagedEndpointDnsClientError: (error) =>
        isManagedEndpointNotFound(error.cause) ? Effect.void : Effect.fail(error),
    }),
  );

const make = Effect.gen(function* () {
  const config = yield* RelayConfiguration.RelayConfiguration;
  const digest = yield* Digest.Digest;
  const tunnels = yield* ManagedEndpointTunnelClient;
  const dns = yield* ManagedEndpointDnsClient;
  const allocations = yield* ManagedEndpointAllocations.ManagedEndpointAllocations;
  const tunnelLimits = yield* ManagedTunnelLimits.ManagedTunnelLimits;
  const connectorTokens = yield* ManagedEndpointConnectorTokens.ManagedEndpointConnectorTokens;

  const updateExistingDnsRecords = Effect.fnUntraced(function* (
    records: ReadonlyArray<{ readonly id: string }>,
    preferredDnsRecordId: string | null,
    dnsRecord: ManagedEndpointCnameRecordInput,
  ) {
    const keptRecord = records.find((record) => record.id === preferredDnsRecordId) ?? records[0];
    if (keptRecord === undefined) {
      return null;
    }
    yield* Effect.forEach(
      records,
      (record) =>
        record.id === keptRecord.id ? Effect.void : ignoreNotFound(dns.deleteRecord(record.id)),
      { discard: true },
    );
    yield* dns.updateRecord(keptRecord.id, dnsRecord);
    return keptRecord.id;
  });

  const ensureDnsRecord = Effect.fnUntraced(function* (
    hostname: string,
    preferredDnsRecordId: string | null,
    dnsRecord: ManagedEndpointCnameRecordInput,
  ) {
    if (preferredDnsRecordId !== null) {
      const checkpointedRecordUpdated = yield* dns
        .updateRecord(preferredDnsRecordId, dnsRecord)
        .pipe(
          Effect.as(true),
          Effect.catchTags({
            ManagedEndpointDnsClientError: (error) =>
              isManagedEndpointNotFound(error.cause) ? Effect.succeed(false) : Effect.fail(error),
          }),
        );
      if (checkpointedRecordUpdated) {
        return preferredDnsRecordId;
      }
    }
    // Listing takes about a second and can outlast the whole request, so it waits until Cloudflare
    // refuses the record. An attempt that was cut off after creating it causes that.
    return yield* dns.createRecord(dnsRecord).pipe(
      Effect.map((record) => record.id),
      Effect.catchTags({
        ManagedEndpointDnsClientError: (createError) =>
          Effect.gen(function* () {
            const refusal = managedEndpointDnsRefusal(createError.cause);
            if (refusal === null || isDnsRecordQuotaExceeded(createError.cause)) {
              return yield* createError;
            }
            yield* Effect.annotateCurrentSpan({
              "relay.managed_endpoint.dns_create_refusal": refusal,
            });
            let records = yield* dns.listRecords(hostname);
            for (let attempt = 0; records.length === 0 && attempt < 4; attempt++) {
              yield* Effect.sleep("200 millis");
              records = yield* dns.listRecords(hostname);
            }
            yield* Effect.annotateCurrentSpan({
              "relay.managed_endpoint.dns_record_found": records.length > 0,
            });
            return records;
          }).pipe(
            Effect.flatMap((records) =>
              records.length > 0
                ? updateExistingDnsRecords(records, preferredDnsRecordId, dnsRecord)
                : Effect.fail(createError),
            ),
            Effect.filterOrFail(
              (dnsRecordId) => dnsRecordId !== null,
              () => createError,
            ),
          ),
      }),
    );
  });

  // Hosts ask for recovery whenever their connector cannot register, mostly
  // for local reasons a fresh provision cannot fix. Those requests outnumber
  // every other Cloudflare caller, so a tunnel that is ready for the same
  // origin costs two reads instead of a full provision.
  const reuseReadyTunnel = Effect.fnUntraced(function* (
    allocation: ManagedEndpointAllocations.ManagedEndpointAllocation,
    origin: RelayManagedEndpointOrigin,
  ) {
    const { tunnelId } = allocation;
    if (
      tunnelId === null ||
      allocation.readyAt === null ||
      allocation.dnsRecordId === null ||
      allocation.tunnelReleasedAt !== null ||
      allocation.origin?.localHttpHost !== origin.localHttpHost ||
      allocation.origin.localHttpPort !== origin.localHttpPort
    ) {
      return Option.none<ManagedEndpointProvisioningResult>();
    }
    const failed = (
      stage: "verify-tunnel" | "get-tunnel-token",
      cause: ManagedEndpointTunnelClientError,
    ) =>
      new ManagedEndpointProvisioningFailed({
        userId: allocation.userId,
        environmentId: allocation.environmentId,
        stage,
        hostname: allocation.hostname,
        tunnelName: allocation.tunnelName,
        tunnelId,
        cause,
      });
    const recorded = yield* tunnels.get(tunnelId).pipe(
      Effect.asSome,
      Effect.catchTags({
        ManagedEndpointTunnelClientError: (cause) =>
          isManagedEndpointNotFound(cause.cause)
            ? Effect.succeedNone
            : Effect.fail(failed("verify-tunnel", cause)),
      }),
    );
    if (Option.isNone(recorded) || recorded.value.deletedAt) {
      return Option.none<ManagedEndpointProvisioningResult>();
    }
    const cachedToken = yield* connectorTokens.open(tunnelId, allocation.connectorToken);
    let connectorToken: string;
    if (Option.isSome(cachedToken)) {
      connectorToken = cachedToken.value;
    } else {
      connectorToken = yield* tunnels
        .getToken(tunnelId)
        .pipe(Effect.mapError((cause) => failed("get-tunnel-token", cause)));
      const sealed = yield* connectorTokens.seal(tunnelId, connectorToken);
      if (Option.isSome(sealed)) {
        // The token is already in hand; a failed cache fill only costs a fetch next time.
        yield* allocations
          .recordConnectorToken({
            userId: allocation.userId,
            environmentId: allocation.environmentId,
            tunnelId,
            generation: allocation.generation,
            connectorToken: sealed.value,
          })
          .pipe(
            Effect.catchTags({
              ManagedEndpointAllocationPersistenceError: (error) =>
                Effect.logWarning("Could not cache connector token", error),
            }),
          );
      }
    }
    yield* Effect.annotateCurrentSpan({
      "relay.managed_endpoint.reused_ready_tunnel": true,
      "relay.managed_endpoint.connector_token_cached": Option.isSome(cachedToken),
    });
    return Option.some<ManagedEndpointProvisioningResult>({
      endpoint: managedEndpointForHostname(allocation.hostname),
      runtime: {
        providerKind: "cloudflare_tunnel",
        connectorToken,
        tunnelId,
        tunnelName: allocation.tunnelName,
      },
      generation: allocation.generation,
    });
  });

  const prepareDeprovision = Effect.fn("relay.managed_endpoint_provider.prepare_deprovision")(
    function* (input: { readonly userId: string; readonly environmentId: string }) {
      return yield* allocations.get(input).pipe(
        Effect.mapError(
          (cause) =>
            new ManagedEndpointDeprovisioningFailed({
              ...input,
              stage: "load-allocation",
              cause,
            }),
        ),
      );
    },
  );

  const reconcileOrigin = Effect.fn("relay.managed_endpoint_provider.reconcile_origin")(
    function* (input: {
      readonly userId: string;
      readonly environmentId: string;
      readonly tunnelId: string;
      readonly origin: RelayManagedEndpointOrigin;
      readonly endpoint: RelayManagedEndpoint;
    }) {
      if (!isLoopbackOrigin(input.origin)) {
        return yield* new ManagedEndpointOriginNotAllowed({
          userId: input.userId,
          environmentId: input.environmentId,
          host: input.origin.localHttpHost,
          port: input.origin.localHttpPort,
        });
      }
      const allocation = yield* allocations.get(input).pipe(
        Effect.mapError(
          (cause) =>
            new ManagedEndpointProvisioningFailed({
              ...input,
              stage: "load-allocation",
              cause,
            }),
        ),
      );
      if (
        allocation === null ||
        allocation.tunnelId !== input.tunnelId ||
        allocation.dnsRecordId === null ||
        allocation.readyAt === null
      ) {
        return "recovery_required";
      }
      const cf = yield* requireCloudflareSettings(config, input);
      const recordedEndpoint = ManagedEndpointAllocations.resolveReadyManagedEndpoint({
        allocation,
        baseDomain: cf.baseDomain,
      });
      if (
        recordedEndpoint === null ||
        recordedEndpoint.httpBaseUrl !== input.endpoint.httpBaseUrl ||
        recordedEndpoint.wsBaseUrl !== input.endpoint.wsBaseUrl ||
        recordedEndpoint.providerKind !== input.endpoint.providerKind
      ) {
        return yield* new ManagedEndpointProvisioningFailed({
          ...input,
          stage: "verify-endpoint",
          reason: "endpoint-mismatch",
          hostname: allocation.hostname,
        });
      }
      const verifyTunnel = <A>(read: Effect.Effect<A, ManagedEndpointTunnelClientError>) =>
        read.pipe(
          Effect.asSome,
          Effect.catchTags({
            ManagedEndpointTunnelClientError: (cause) =>
              isManagedEndpointNotFound(cause.cause)
                ? Effect.succeedNone
                : Effect.fail(
                    new ManagedEndpointProvisioningFailed({
                      userId: input.userId,
                      environmentId: input.environmentId,
                      stage: "verify-tunnel",
                      tunnelId: input.tunnelId,
                      cause,
                    }),
                  ),
          }),
        );
      const originService = formatOriginService(input.origin);
      const shouldCheckConfiguration =
        allocation.origin?.localHttpHost === input.origin.localHttpHost &&
        allocation.origin.localHttpPort === input.origin.localHttpPort;
      // Released records retain tunnel ids; verify Cloudflare still has the tunnel before reconnecting.
      const [recorded, configurationResult] = yield* Effect.all(
        [
          verifyTunnel(tunnels.get(input.tunnelId)),
          shouldCheckConfiguration
            ? Effect.result(verifyTunnel(tunnels.getConfiguration(input.tunnelId)))
            : Effect.succeed(Result.succeed(Option.none())),
        ],
        { concurrency: "unbounded" },
      );
      if (Option.isNone(recorded) || recorded.value.deletedAt) {
        return "recovery_required";
      }
      if (shouldCheckConfiguration) {
        // Live ingress can drift from the recorded origin; only a matching rule skips the rewrite.
        if (Result.isFailure(configurationResult)) {
          return yield* configurationResult.failure;
        }
        const configuration = configurationResult.success;
        if (Option.isNone(configuration)) {
          return "recovery_required";
        }
        const hostname = normalizeHostname(allocation.hostname);
        // Cloudflare routes by the first matching rule, so an earlier wildcard or catch-all wins.
        const rule = configuration.value.ingress.find((entry) => {
          if (entry.hostname == null) return true;
          const candidate = normalizeHostname(entry.hostname);
          return (
            candidate === hostname ||
            (candidate.startsWith("*.") && hostname.endsWith(candidate.slice(1)))
          );
        });
        // A path-restricted rule leaves other paths to later rules, so it cannot prove routing.
        if (rule?.service === originService && !rule.path) {
          return "ready";
        }
      }

      const updated = yield* allocations
        .withClaimedTunnel(
          {
            userId: input.userId,
            environmentId: input.environmentId,
            tunnelId: input.tunnelId,
            generation: allocation.generation,
          },
          tunnels
            .putConfiguration(input.tunnelId, {
              ingress: [
                { hostname: allocation.hostname, service: originService },
                { service: "http_status:404" },
              ],
            })
            .pipe(
              Effect.as("configured" as const),
              Effect.catchTags({
                ManagedEndpointTunnelClientError: (error) =>
                  isManagedEndpointNotFound(error.cause)
                    ? Effect.succeed("missing" as const)
                    : Effect.fail(error),
              }),
              Effect.filterOrElse(
                (result): result is "missing" => result === "missing",
                () =>
                  allocations
                    .markReady({
                      ...input,
                      generation: allocation.generation,
                    })
                    .pipe(
                      Effect.map((updated) =>
                        updated === null ? ("stale" as const) : ("configured" as const),
                      ),
                    ),
              ),
            ),
        )
        .pipe(
          Effect.mapError(
            (cause) =>
              new ManagedEndpointProvisioningFailed({
                ...input,
                stage: "sync-origin",
                cause,
              }),
          ),
        );
      if (Option.isNone(updated) || updated.value === "stale") {
        return yield* new ManagedEndpointProvisioningFailed({
          ...input,
          stage: "sync-origin",
          reason: "claim-lost",
        });
      }
      return updated.value === "configured" ? "ready" : "recovery_required";
    },
  );

  const deprovision: ManagedEndpointProvider["Service"]["deprovision"] = Effect.fn(
    "relay.managed_endpoint_provider.deprovision",
  )(function* (input) {
    yield* Effect.annotateCurrentSpan({
      "relay.user_id": input.userId,
      "relay.environment_id": input.environmentId,
    });
    const allocation = input.target === undefined ? yield* prepareDeprovision(input) : input.target;
    if (allocation === null) {
      return true;
    }
    const claimedGeneration = yield* allocations
      .claimDeprovision({
        userId: input.userId,
        environmentId: input.environmentId,
        generation: allocation.generation,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ManagedEndpointDeprovisioningFailed({
              ...input,
              stage: "claim-deprovision",
              ...(allocation.tunnelId === null ? {} : { tunnelId: allocation.tunnelId }),
              ...(allocation.dnsRecordId === null ? {} : { dnsRecordId: allocation.dnsRecordId }),
              cause,
            }),
        ),
      );
    if (claimedGeneration === null) {
      return false;
    }
    const tunnelId = allocation.tunnelId;
    let tunnelDeleted = false;
    let tunnelDisconnected = false;
    const deprovision = Effect.gen(function* () {
      const dnsRecordId = allocation.dnsRecordId;
      if (dnsRecordId !== null) {
        yield* ignoreNotFound(dns.deleteRecord(dnsRecordId)).pipe(
          Effect.mapError(
            (cause) =>
              new ManagedEndpointDeprovisioningFailed({
                ...input,
                stage: "delete-dns-record",
                dnsRecordId,
                cause,
              }),
          ),
        );
      }
      if (tunnelId !== null) {
        const deleteTunnel = Effect.suspend(() => ignoreNotFound(tunnels.delete(tunnelId))).pipe(
          Effect.mapError(
            (cause) =>
              new ManagedEndpointDeprovisioningFailed({
                ...input,
                stage: "delete-tunnel",
                tunnelId,
                cause,
              }),
          ),
        );
        yield* deleteTunnel.pipe(
          Effect.catchTags({
            ManagedEndpointDeprovisioningFailed: (failure) =>
              input.forceDisconnect === true && isManagedEndpointTunnelInUse(failure.cause)
                ? Effect.suspend(() => {
                    tunnelDisconnected = true;
                    return tunnels.disconnect(tunnelId);
                  }).pipe(
                    Effect.mapError(
                      (cause) =>
                        new ManagedEndpointDeprovisioningFailed({
                          ...input,
                          stage: "disconnect-tunnel",
                          tunnelId,
                          cause,
                        }),
                    ),
                    Effect.andThen(deleteTunnel),
                  )
                : Effect.fail(failure),
          }),
        );
        tunnelDeleted = true;
      }
      return yield* allocations
        .removeClaimed({
          userId: input.userId,
          environmentId: input.environmentId,
          generation: claimedGeneration,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new ManagedEndpointDeprovisioningFailed({
                ...input,
                stage: "remove-allocation",
                ...(allocation.tunnelId === null ? {} : { tunnelId: allocation.tunnelId }),
                ...(allocation.dnsRecordId === null ? {} : { dnsRecordId: allocation.dnsRecordId }),
                cause,
              }),
          ),
        );
    });
    if (tunnelId === null) {
      return yield* deprovision;
    }
    const removed = yield* allocations
      .withClaimedTunnel(
        {
          userId: input.userId,
          environmentId: input.environmentId,
          tunnelId,
          generation: claimedGeneration,
        },
        deprovision,
      )
      .pipe(
        Effect.catchTags({
          ManagedEndpointAllocationPersistenceError: (cause) =>
            Effect.fail(
              new ManagedEndpointDeprovisioningFailed({
                ...input,
                stage: "claim-deprovision",
                tunnelId,
                cause,
              }),
            ),
        }),
        // The rollback keeps the deleted tunnel's id; mark it released so the tunnel limit stops
        // counting it. onError also covers an interrupted unlink, which rolls back the same way.
        // A disconnect rotated the secret, so the claim also drops any token a recovery cached
        // after reading the claimed generation.
        Effect.onError(() =>
          tunnelDeleted || tunnelDisconnected
            ? allocations
                .claimRelease({
                  userId: input.userId,
                  environmentId: input.environmentId,
                  tunnelId,
                  generation: claimedGeneration,
                  markReleased: tunnelDeleted,
                })
                .pipe(
                  Effect.catch((error) =>
                    Effect.logWarning(
                      "Failed to re-claim a managed tunnel after a failed deprovision",
                      {
                        userId: input.userId,
                        environmentId: input.environmentId,
                        tunnelId,
                        error: error.message,
                      },
                    ),
                  ),
                )
            : Effect.void,
        ),
      );
    return Option.getOrElse(removed, () => false);
  });

  interface ReleaseDnsOutcome {
    dnsRecord: "none" | "freed" | "missing" | "failed";
    dnsError?: ManagedEndpointDnsClientError;
  }
  // `dnsOutcome` tells an eviction whether the zone actually got a DNS record back.
  const releaseWithOutcome = Effect.fn("relay.managed_endpoint_provider.release")(function* (
    input: ManagedEndpointReleaseInput,
    dnsOutcome?: ReleaseDnsOutcome,
  ): Effect.fn.Return<ManagedEndpointReleaseOutcome, ManagedEndpointDeprovisioningFailed> {
    yield* Effect.annotateCurrentSpan({
      "relay.user_id": input.userId,
      "relay.environment_id": input.environmentId,
    });
    const allocation = yield* allocations.get(input).pipe(
      Effect.mapError(
        (cause) =>
          new ManagedEndpointDeprovisioningFailed({
            ...input,
            stage: "load-allocation",
            cause,
          }),
      ),
    );
    const tunnelId = allocation?.tunnelId ?? null;
    if (allocation === null || tunnelId === null) {
      return "gone";
    }
    if (input.expectedTunnelId !== undefined && input.expectedTunnelId !== tunnelId) {
      return "kept";
    }
    // A sweep or eviction that lost the race to another one must not count the tunnel as its own.
    if (input.expectedStatus !== undefined && allocation.tunnelReleasedAt !== null) {
      return "kept";
    }
    // Claim before deleting: concurrent provisioning can advance the generation and reuse the tunnel.
    const claimedGeneration = yield* allocations
      .claimRelease({
        userId: input.userId,
        environmentId: input.environmentId,
        tunnelId,
        generation: allocation.generation,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ManagedEndpointDeprovisioningFailed({
              ...input,
              stage: "claim-release",
              tunnelId,
              cause,
            }),
        ),
      );
    if (claimedGeneration === null) {
      return "kept";
    }
    const confirmTunnelGone = (
      failure: ManagedEndpointDeprovisioningFailed,
    ): Effect.Effect<void, ManagedEndpointDeprovisioningFailed> =>
      tunnels.get(tunnelId).pipe(
        Effect.andThen(Effect.fail(failure)),
        Effect.catchTags({
          ManagedEndpointTunnelClientError: (lookupFailure) =>
            isManagedEndpointNotFound(lookupFailure.cause) ? Effect.void : Effect.fail(failure),
        }),
      );
    const deleteTunnel = ignoreNotFound(tunnels.delete(tunnelId)).pipe(
      Effect.mapError(
        (cause) =>
          new ManagedEndpointDeprovisioningFailed({
            ...input,
            stage: "delete-tunnel",
            tunnelId,
            cause,
          }),
      ),
    );
    let tunnelAlreadyGone = false;
    if (input.expectedInactiveBefore !== undefined && input.expectedStatus !== undefined) {
      const expectedStatus = input.expectedStatus;
      const inactiveBefore = input.expectedInactiveBefore;
      const currentTunnel = yield* tunnels.get(tunnelId).pipe(
        Effect.asSome,
        Effect.catchTags({
          ManagedEndpointTunnelClientError: (cause) =>
            isManagedEndpointNotFound(cause.cause)
              ? Effect.succeedNone
              : Effect.fail(
                  new ManagedEndpointDeprovisioningFailed({
                    ...input,
                    stage: "load-tunnel",
                    tunnelId,
                    cause,
                  }),
                ),
        }),
      );
      // A tunnel that is already gone still owes its DNS record, so it goes through the claim below.
      tunnelAlreadyGone = Option.isNone(currentTunnel);
      if (Option.isSome(currentTunnel)) {
        const inactiveAt =
          expectedStatus === "down"
            ? currentTunnel.value.connsInactiveAt
            : currentTunnel.value.createdAt;
        if (
          currentTunnel.value.id !== tunnelId ||
          currentTunnel.value.status !== expectedStatus ||
          typeof inactiveAt !== "string"
        ) {
          return "kept";
        }
        const inactiveTime = DateTime.make(inactiveAt);
        const cutoff = DateTime.make(inactiveBefore);
        if (
          Option.isNone(inactiveTime) ||
          Option.isNone(cutoff) ||
          inactiveTime.value.epochMilliseconds > cutoff.value.epochMilliseconds
        ) {
          return "kept";
        }
      }
    }
    const released = yield* allocations
      .withClaimedTunnel(
        {
          userId: input.userId,
          environmentId: input.environmentId,
          tunnelId,
          generation: claimedGeneration,
        },
        Effect.gen(function* () {
          const finalGeneration = yield* allocations
            .claimRelease({
              userId: input.userId,
              environmentId: input.environmentId,
              tunnelId,
              generation: claimedGeneration,
              ...(input.markReleased === true ? { markReleased: true } : {}),
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new ManagedEndpointDeprovisioningFailed({
                    ...input,
                    stage: "claim-release",
                    tunnelId,
                    cause,
                  }),
              ),
            );
          if (finalGeneration === null) {
            return false;
          }
          // A timed-out deletion may have succeeded; confirm Cloudflare state before rolling back the claim.
          yield* deleteTunnel.pipe(
            Effect.catchTags({
              ManagedEndpointDeprovisioningFailed: (failure) =>
                isManagedEndpointTunnelInUse(failure.cause)
                  ? Effect.fail(failure)
                  : confirmTunnelGone(failure),
            }),
          );
          // The zone caps DNS records, so a released endpoint gives its record back too. The
          // allocation keeps the stale id: provisioning recreates a missing record on recovery.
          const dnsRecordId = allocation.dnsRecordId;
          if (dnsRecordId !== null) {
            const dnsRecord = yield* dns.deleteRecord(dnsRecordId).pipe(
              Effect.as("freed" as const),
              Effect.catch((error) => {
                if (isManagedEndpointNotFound(error.cause))
                  return Effect.succeed("missing" as const);
                if (dnsOutcome !== undefined) dnsOutcome.dnsError = error;
                return Effect.logWarning(
                  "Failed to delete a released managed endpoint's DNS record",
                  {
                    userId: input.userId,
                    environmentId: input.environmentId,
                    dnsRecordId,
                    error: error.message,
                  },
                ).pipe(Effect.as("failed" as const));
              }),
            );
            if (dnsOutcome !== undefined) dnsOutcome.dnsRecord = dnsRecord;
          }
          return true;
        }),
      )
      .pipe(
        Effect.catchTags({
          // Return false only after the refused deletion rolls back the release marker.
          ManagedEndpointDeprovisioningFailed: (failure) =>
            isManagedEndpointTunnelInUse(failure.cause)
              ? Effect.succeedSome(false)
              : Effect.fail(failure),
          ManagedEndpointAllocationPersistenceError: (cause) =>
            Effect.fail(
              new ManagedEndpointDeprovisioningFailed({
                ...input,
                stage: "claim-release",
                tunnelId,
                cause,
              }),
            ),
        }),
      );
    // Keep the allocation recorded so offline environments stay authorized and report offline, not unauthorized.
    if (!Option.getOrElse(released, () => false)) return "kept";
    return tunnelAlreadyGone ? "gone" : "deleted";
  });
  const release: ManagedEndpointProvider["Service"]["release"] = Effect.fnUntraced(
    function* (input) {
      return (yield* releaseWithOutcome(input)) !== "kept";
    },
  );

  const provisionOnce = Effect.fnUntraced(function* (
    input: Parameters<ManagedEndpointProvider["Service"]["provision"]>[0],
  ) {
    if (!isLoopbackOrigin(input.origin)) {
      return yield* new ManagedEndpointOriginNotAllowed({
        userId: input.userId,
        environmentId: input.environmentId,
        host: input.origin.localHttpHost,
        port: input.origin.localHttpPort,
      });
    }
    const cf = yield* requireCloudflareSettings(config, input);
    const environmentHash = yield* digest
      .digest(
        Digest.sha256,
        new TextEncoder().encode(
          managedEndpointDigestInput(cf.namespace, input.userId, input.environmentId),
        ),
      )
      .pipe(
        Effect.map(Hex.encode),
        Effect.mapError(
          (cause) =>
            new ManagedEndpointProvisioningFailed({
              userId: input.userId,
              environmentId: input.environmentId,
              stage: "derive-environment-hash",
              cause,
            }),
        ),
      );
    const requestedHostname = managedEndpointHostname(cf.namespace, cf.baseDomain, environmentHash);
    const requestedTunnelName = managedEndpointTunnelName(cf.namespace, environmentHash);
    const reserveAllocation = allocations
      .reserve({
        userId: input.userId,
        environmentId: input.environmentId,
        hostname: requestedHostname,
        tunnelName: requestedTunnelName,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ManagedEndpointProvisioningFailed({
              userId: input.userId,
              environmentId: input.environmentId,
              stage: "reserve-allocation",
              hostname: requestedHostname,
              tunnelName: requestedTunnelName,
              cause,
            }),
        ),
      );
    const allocation = yield* tunnelLimits
      .withCapacity({ userId: input.userId, environmentId: input.environmentId }, reserveAllocation)
      .pipe(
        Effect.catchTags({
          ManagedTunnelLimitPersistenceError: (cause) =>
            Effect.fail(
              new ManagedEndpointProvisioningFailed({
                userId: input.userId,
                environmentId: input.environmentId,
                stage: "check-tunnel-limit",
                hostname: requestedHostname,
                tunnelName: requestedTunnelName,
                cause,
              }),
            ),
        }),
      );
    const { hostname, tunnelName } = allocation;

    if (input.reuseReadyTunnel === true) {
      const reused = yield* reuseReadyTunnel(allocation, input.origin);
      if (Option.isSome(reused)) {
        return reused.value;
      }
    }

    const tunnelResponse = yield* tunnels.list({ name: tunnelName, isDeleted: false }).pipe(
      Effect.map((tunnels) => tunnels.result),
      Effect.map(Arr.findFirst((tunnel) => tunnel.name === tunnelName)),
      Effect.flatMap(
        Option.match({
          onSome: (tunnel) => Effect.succeed(tunnel),
          onNone: () => tunnels.create({ name: tunnelName, configSrc: "cloudflare" }),
        }),
      ),
      Effect.mapError(
        (cause) =>
          new ManagedEndpointProvisioningFailed({
            userId: input.userId,
            environmentId: input.environmentId,
            stage: "ensure-tunnel",
            hostname,
            tunnelName,
            cause,
          }),
      ),
    );
    if (!tunnelResponse.id || tunnelResponse.name !== tunnelName) {
      return yield* new ManagedEndpointProvisioningFailed({
        userId: input.userId,
        environmentId: input.environmentId,
        stage: "validate-tunnel-response",
        reason: "invalid-tunnel-response",
        hostname,
        tunnelName,
        ...(tunnelResponse.id ? { returnedTunnelId: tunnelResponse.id } : {}),
        ...(tunnelResponse.name ? { returnedTunnelName: tunnelResponse.name } : {}),
      });
    }
    const tunnel = { id: tunnelResponse.id, name: tunnelResponse.name };
    const tunnelGeneration = yield* allocations
      .recordTunnel({
        userId: input.userId,
        environmentId: input.environmentId,
        tunnelId: tunnel.id,
        generation: allocation.generation,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ManagedEndpointProvisioningFailed({
              userId: input.userId,
              environmentId: input.environmentId,
              stage: "record-tunnel",
              hostname,
              tunnelName,
              tunnelId: tunnel.id,
              cause,
            }),
        ),
      );
    if (tunnelGeneration === null) {
      // A newer provision can adopt this tunnel by name after our claim fails; leave it available.
      return yield* new ManagedEndpointProvisioningFailed({
        userId: input.userId,
        environmentId: input.environmentId,
        stage: "record-tunnel",
        reason: "claim-lost",
        hostname,
        tunnelName,
        tunnelId: tunnel.id,
      });
    }

    const dnsRecord = {
      type: "CNAME",
      name: hostname,
      content: `${tunnel.id}.cfargotunnel.com`,
      ttl: 1,
      proxied: true,
    } as const;

    const provisionedTunnel = yield* allocations
      .withClaimedTunnel(
        {
          userId: input.userId,
          environmentId: input.environmentId,
          tunnelId: tunnel.id,
          generation: tunnelGeneration,
        },
        Effect.gen(function* () {
          const [, dnsRecordId, connectorToken] = yield* Effect.all(
            [
              tunnels
                .putConfiguration(tunnel.id, {
                  ingress: [
                    {
                      hostname,
                      service: formatOriginService(input.origin),
                    },
                    { service: "http_status:404" },
                  ],
                })
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new ManagedEndpointProvisioningFailed({
                        userId: input.userId,
                        environmentId: input.environmentId,
                        stage: "configure-tunnel",
                        hostname,
                        tunnelName,
                        tunnelId: tunnel.id,
                        cause,
                      }),
                  ),
                ),
              ensureDnsRecord(hostname, allocation.dnsRecordId, dnsRecord).pipe(
                Effect.mapError(
                  (cause) =>
                    new ManagedEndpointProvisioningFailed({
                      userId: input.userId,
                      environmentId: input.environmentId,
                      stage: "ensure-dns-record",
                      hostname,
                      tunnelName,
                      tunnelId: tunnel.id,
                      ...(allocation.dnsRecordId === null
                        ? {}
                        : { dnsRecordId: allocation.dnsRecordId }),
                      cause,
                    }),
                ),
              ),
              tunnels.getToken(tunnel.id).pipe(
                Effect.mapError(
                  (cause) =>
                    new ManagedEndpointProvisioningFailed({
                      userId: input.userId,
                      environmentId: input.environmentId,
                      stage: "get-tunnel-token",
                      hostname,
                      tunnelName,
                      tunnelId: tunnel.id,
                      cause,
                    }),
                ),
              ),
            ],
            { concurrency: "unbounded" },
          );
          const dnsGeneration = yield* allocations
            .recordDns({
              userId: input.userId,
              environmentId: input.environmentId,
              dnsRecordId,
              tunnelId: tunnel.id,
              generation: tunnelGeneration,
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new ManagedEndpointProvisioningFailed({
                    userId: input.userId,
                    environmentId: input.environmentId,
                    stage: "record-dns",
                    hostname,
                    tunnelName,
                    tunnelId: tunnel.id,
                    dnsRecordId,
                    cause,
                  }),
              ),
            );
          if (dnsGeneration === null) {
            return yield* new ManagedEndpointProvisioningFailed({
              userId: input.userId,
              environmentId: input.environmentId,
              stage: "record-dns",
              reason: "claim-lost",
              hostname,
              tunnelName,
              tunnelId: tunnel.id,
              dnsRecordId,
            });
          }
          return { dnsRecordId, dnsGeneration, connectorToken };
        }),
      )
      .pipe(
        Effect.catchTags({
          ManagedEndpointAllocationPersistenceError: (cause) =>
            Effect.fail(
              new ManagedEndpointProvisioningFailed({
                userId: input.userId,
                environmentId: input.environmentId,
                stage: "configure-tunnel",
                hostname,
                tunnelName,
                tunnelId: tunnel.id,
                cause,
              }),
            ),
        }),
      );
    if (Option.isNone(provisionedTunnel)) {
      return yield* new ManagedEndpointProvisioningFailed({
        userId: input.userId,
        environmentId: input.environmentId,
        stage: "configure-tunnel",
        reason: "claim-lost",
        hostname,
        tunnelName,
        tunnelId: tunnel.id,
      });
    }
    const { dnsRecordId, dnsGeneration, connectorToken } = provisionedTunnel.value;
    const sealedConnectorToken = yield* connectorTokens.seal(tunnel.id, connectorToken);
    const readyGeneration = yield* allocations
      .markReady({
        userId: input.userId,
        environmentId: input.environmentId,
        tunnelId: tunnel.id,
        generation: dnsGeneration,
        origin: input.origin,
        connectorToken: Option.getOrNull(sealedConnectorToken),
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ManagedEndpointProvisioningFailed({
              userId: input.userId,
              environmentId: input.environmentId,
              stage: "mark-allocation-ready",
              hostname,
              tunnelName,
              tunnelId: tunnel.id,
              dnsRecordId,
              cause,
            }),
        ),
      );
    if (readyGeneration === null) {
      return yield* new ManagedEndpointProvisioningFailed({
        userId: input.userId,
        environmentId: input.environmentId,
        stage: "mark-allocation-ready",
        reason: "claim-lost",
        hostname,
        tunnelName,
        tunnelId: tunnel.id,
        dnsRecordId,
      });
    }

    return {
      endpoint: managedEndpointForHostname(hostname),
      runtime: {
        providerKind: "cloudflare_tunnel",
        connectorToken,
        tunnelId: tunnel.id,
        tunnelName: tunnel.name,
      },
      generation: readyGeneration,
    } satisfies ManagedEndpointProvisioningResult;
  });

  // Releases the recoverable endpoint down longest; its host recreates tunnel and DNS on wake.
  // Release claims the generation and rechecks the tunnel is still down, so concurrent
  // evictions never share a victim and a host that just reconnected is skipped.
  const evictIdleEndpoint = Effect.fn("relay.managed_endpoint_provider.evict_idle_endpoint")(
    function* (input: {
      readonly userId: string;
      readonly environmentId: string;
      readonly namespace: string;
      readonly needsDnsRecord: boolean;
    }) {
      const now = yield* DateTime.now;
      const cutoff = DateTime.subtract(now, { minutes: EVICTION_MIN_DOWN_MINUTES });
      const cutoffIso = DateTime.formatIso(cutoff);
      const prefix = managedEndpointTunnelNamePrefix(input.namespace);
      const down: Array<{
        readonly id: string;
        readonly name: string;
        readonly downSince: number;
      }> = [];
      for (let page = 1; page <= EVICTION_LIST_PAGE_LIMIT; page++) {
        const response = yield* tunnels.list(
          {
            isDeleted: false,
            includePrefix: prefix,
            status: "down",
            existedAt: cutoffIso,
            wasInactiveAt: cutoffIso,
            page,
            perPage: EVICTION_LIST_PAGE_SIZE,
          },
          { timeout: EVICTION_LIST_TIMEOUT },
        );
        for (const tunnel of response.result) {
          const downSince = DateTime.make(tunnel.connsInactiveAt ?? "");
          if (
            typeof tunnel.id === "string" &&
            typeof tunnel.name === "string" &&
            tunnel.name.startsWith(prefix) &&
            tunnel.status === "down" &&
            Option.isSome(downSince) &&
            downSince.value.epochMilliseconds <= cutoff.epochMilliseconds
          ) {
            down.push({
              id: tunnel.id,
              name: tunnel.name,
              downSince: downSince.value.epochMilliseconds,
            });
          }
        }
        if (response.result.length < EVICTION_LIST_PAGE_SIZE) break;
      }
      down.sort((left, right) => left.downSince - right.downSince);
      const owners = new Map(
        (yield* allocations.listByTunnelNames(down.map((tunnel) => tunnel.name))).map((owner) => [
          owner.tunnelName,
          owner,
        ]),
      );
      let considered = 0;
      let releasedWithoutRecord = 0;
      for (const tunnel of down) {
        const owner = owners.get(tunnel.name);
        if (
          owner === undefined ||
          owner.tunnelId !== tunnel.id ||
          owner.tunnelReleasedAt !== null ||
          !owner.recoveryEnabled ||
          (input.needsDnsRecord && owner.dnsRecordId === null) ||
          (owner.userId === input.userId && owner.environmentId === input.environmentId)
        ) {
          continue;
        }
        considered += 1;
        const outcome: ReleaseDnsOutcome = { dnsRecord: "none" };
        const released = yield* releaseWithOutcome(
          {
            userId: owner.userId,
            environmentId: owner.environmentId,
            expectedTunnelId: tunnel.id,
            expectedInactiveBefore: cutoffIso,
            expectedStatus: "down",
            // Marking the claim makes a concurrent eviction of the same endpoint give up.
            markReleased: true,
          },
          outcome,
        ).pipe(
          Effect.map((result) => result !== "kept"),
          // A rate limit stays an error: every further candidate would claim its row, then hit the pause.
          Effect.catchIf(
            (error) => !isCloudflareRateLimited(error),
            (error) =>
              Effect.logWarning("Failed to evict an idle managed endpoint", {
                tunnelId: tunnel.id,
                error: error.message,
              }).pipe(Effect.as(false)),
          ),
        );
        if (released && input.needsDnsRecord && outcome.dnsRecord === "failed") {
          if (outcome.dnsError !== undefined && isCloudflareRateLimited(outcome.dnsError)) {
            return yield* outcome.dnsError;
          }
          // A timed-out delete may still have freed the record, so let the link retry, but take no
          // more victims here: a failing DNS API would otherwise cost every idle host its tunnel.
          return true;
        }
        if (released && input.needsDnsRecord && outcome.dnsRecord !== "freed") {
          if (++releasedWithoutRecord >= MAX_RELEASES_WITHOUT_RECORD) break;
          continue;
        }
        if (released) {
          yield* Effect.annotateCurrentSpan({
            "relay.managed_endpoint.evicted_tunnel_id": tunnel.id,
            "relay.managed_endpoint.evicted_down_minutes": Math.floor(
              (now.epochMilliseconds - tunnel.downSince) / 60_000,
            ),
          });
          yield* Effect.logInfo("Evicted an idle managed endpoint to free Cloudflare capacity", {
            userId: owner.userId,
            environmentId: owner.environmentId,
            tunnelId: tunnel.id,
            downMinutes: Math.floor((now.epochMilliseconds - tunnel.downSince) / 60_000),
          });
          return true;
        }
      }
      yield* Effect.annotateCurrentSpan({
        "relay.managed_endpoint.eviction_down_tunnels": down.length,
        "relay.managed_endpoint.eviction_candidates": considered,
      });
      return false;
    },
  );

  const provision: ManagedEndpointProvider["Service"]["provision"] = Effect.fn(
    "relay.managed_endpoint_provider.provision",
  )(function* (input) {
    yield* Effect.annotateCurrentSpan({
      "relay.user_id": input.userId,
      "relay.environment_id": input.environmentId,
      "relay.managed_endpoint.origin_host": input.origin.localHttpHost,
      "relay.managed_endpoint.origin_port": input.origin.localHttpPort,
    });
    for (let evictions = 0; ; evictions++) {
      const attempt = yield* Effect.result(provisionOnce(input));
      if (Result.isSuccess(attempt)) {
        return attempt.success;
      }
      const failure = attempt.failure;
      if (
        failure._tag !== "ManagedEndpointProvisioningFailed" ||
        !isCloudflareCapacityFailure(failure)
      ) {
        return yield* failure;
      }
      const evicted =
        evictions < MAX_CAPACITY_EVICTIONS &&
        (yield* evictIdleEndpoint({
          userId: input.userId,
          environmentId: input.environmentId,
          namespace: (yield* requireCloudflareSettings(config, input)).namespace,
          needsDnsRecord: failure.stage === "ensure-dns-record",
        }).pipe(
          Effect.catch((error) =>
            // Keep a rate limit as the cause so the caller gets Retry-After instead of retrying now.
            isCloudflareRateLimited(error)
              ? Effect.fail(
                  new ManagedEndpointProvisioningFailed({
                    stage: failure.stage,
                    userId: failure.userId,
                    environmentId: failure.environmentId,
                    ...(failure.hostname === undefined ? {} : { hostname: failure.hostname }),
                    ...(failure.tunnelName === undefined ? {} : { tunnelName: failure.tunnelName }),
                    ...(failure.tunnelId === undefined ? {} : { tunnelId: failure.tunnelId }),
                    cause: error,
                  }),
                )
              : Effect.logWarning("Failed to look for an idle managed endpoint to evict", {
                  error: error.message,
                }).pipe(Effect.as(false)),
          ),
        ));
      yield* Effect.annotateCurrentSpan({ "relay.managed_endpoint.capacity_evictions": evictions });
      if (!evicted) {
        // Every endpoint holding a slot is connected, recently down, or cannot recover.
        return yield* new ManagedEndpointProvisioningFailed({
          stage: failure.stage,
          reason: "cloudflare-capacity-full",
          userId: failure.userId,
          environmentId: failure.environmentId,
          ...(failure.hostname === undefined ? {} : { hostname: failure.hostname }),
          ...(failure.tunnelName === undefined ? {} : { tunnelName: failure.tunnelName }),
          ...(failure.tunnelId === undefined ? {} : { tunnelId: failure.tunnelId }),
          cause: failure.cause,
        });
      }
    }
  });

  return ManagedEndpointProvider.of({
    prepareDeprovision,
    reconcileOrigin,
    deprovision,
    release,
    releaseWithOutcome: Effect.fn("ManagedEndpointProvider.releaseWithOutcome")(function* (
      input: ManagedEndpointReleaseInput,
    ) {
      return yield* releaseWithOutcome(input);
    }),
    provision,
  });
});

export const layer = Layer.effect(ManagedEndpointProvider, make);

export const layerCloudflareClients = (
  tunnelClient: ManagedTunnelBinding.ManagedTunnelClient,
  dnsClient: Cloudflare.DNS.ReadWriteDnsClient,
  alchemyRuntimeContext: Alchemy.BaseRuntimeContext,
) => {
  // Created once per isolate so its cached pause survives layer rebuilds.
  const cloudflare = makeCloudflareApiGate(alchemyRuntimeContext);
  return Layer.unwrap(
    Effect.gen(function* () {
      const pause = yield* CloudflareApiPause.CloudflareApiPause;
      const random = yield* SecureRandom.SecureRandom;
      const gate = cloudflare(pause);
      return Layer.mergeAll(
        layerTunnelClient({
          get: (tunnelId) =>
            gate(tunnelClient.get(tunnelId)).pipe(
              Effect.mapError(
                (cause) =>
                  new ManagedEndpointTunnelClientError({
                    operation: "get",
                    tunnelId,
                    cause,
                  }),
              ),
            ),
          list: (request, options) =>
            gate(tunnelClient.list(request), options?.timeout).pipe(
              Effect.mapError(
                (cause) =>
                  new ManagedEndpointTunnelClientError({
                    operation: "list",
                    ...(request.name === undefined ? {} : { tunnelName: request.name }),
                    cause,
                  }),
              ),
            ),
          create: (request) =>
            gate(tunnelClient.create(request)).pipe(
              Effect.mapError(
                (cause) =>
                  new ManagedEndpointTunnelClientError({
                    operation: "create",
                    tunnelName: request.name,
                    cause,
                  }),
              ),
            ),
          putConfiguration: (tunnelId, config) =>
            gate(tunnelClient.putConfiguration(tunnelId, config)).pipe(
              Effect.mapError(
                (cause) =>
                  new ManagedEndpointTunnelClientError({
                    operation: "put-configuration",
                    tunnelId,
                    cause,
                  }),
              ),
            ),
          getConfiguration: (tunnelId) =>
            gate(tunnelClient.getConfiguration(tunnelId)).pipe(
              Effect.map(({ config }) => ({ ingress: config?.ingress ?? [] })),
              // Cloudflare reports a tunnel without remote configuration as code 1055, not 404.
              Effect.catchTags({
                TunnelConfigurationNotFound: () => Effect.succeed({ ingress: [] }),
              }),
              Effect.mapError(
                (cause) =>
                  new ManagedEndpointTunnelClientError({
                    operation: "get-configuration",
                    tunnelId,
                    cause,
                  }),
              ),
            ),
          getToken: (tunnelId) =>
            gate(tunnelClient.getToken(tunnelId)).pipe(
              Effect.mapError(
                (cause) =>
                  new ManagedEndpointTunnelClientError({
                    operation: "get-token",
                    tunnelId,
                    cause,
                  }),
              ),
            ),
          delete: (tunnelId) =>
            gate(tunnelClient.delete(tunnelId)).pipe(
              Effect.mapError(
                (cause) =>
                  new ManagedEndpointTunnelClientError({
                    operation: "delete",
                    tunnelId,
                    cause,
                  }),
              ),
            ),
          disconnect: (tunnelId) =>
            random.randomBytes(32).pipe(
              Effect.flatMap((secret) =>
                gate(tunnelClient.disconnect(tunnelId, Base64.encode(secret))),
              ),
              Effect.mapError(
                (cause) =>
                  new ManagedEndpointTunnelClientError({
                    operation: "disconnect",
                    tunnelId,
                    cause,
                  }),
              ),
            ),
        }),
        layerDnsClient({
          listRecords: (hostname) =>
            gate(dnsClient.listDnsRecords({ search: hostname })).pipe(
              Effect.map((response) =>
                response.result.filter(
                  (record): record is typeof record & { readonly id: string } =>
                    typeof record.id === "string" &&
                    normalizeHostname(record.name) === normalizeHostname(hostname),
                ),
              ),
              Effect.mapError(
                (cause) =>
                  new ManagedEndpointDnsClientError({
                    operation: "list-records",
                    hostname,
                    cause,
                  }),
              ),
            ),
          createRecord: (request) =>
            gate(dnsClient.createDnsRecord(request)).pipe(
              Effect.map((response) => ({ id: response.id })),
              Effect.mapError(
                (cause) =>
                  new ManagedEndpointDnsClientError({
                    operation: "create-record",
                    hostname: request.name,
                    cause,
                  }),
              ),
            ),
          updateRecord: (dnsRecordId, request) =>
            gate(dnsClient.updateDnsRecord(dnsRecordId, request)).pipe(
              Effect.mapError(
                (cause) =>
                  new ManagedEndpointDnsClientError({
                    operation: "update-record",
                    hostname: request.name,
                    dnsRecordId,
                    cause,
                  }),
              ),
            ),
          deleteRecord: (dnsRecordId) =>
            gate(dnsClient.deleteDnsRecord(dnsRecordId)).pipe(
              Effect.mapError(
                (cause) =>
                  new ManagedEndpointDnsClientError({
                    operation: "delete-record",
                    dnsRecordId,
                    cause,
                  }),
              ),
            ),
        }),
      );
    }),
  );
};
