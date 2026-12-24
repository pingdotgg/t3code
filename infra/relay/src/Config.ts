import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import {
  DEFAULT_SANDBOX_CONNECTION_RETENTION_DAYS,
  SandboxRetentionDays,
} from "@t3tools/contracts/sandbox";

export const ApnsEnvironment = Schema.Literals(["sandbox", "production"]);
export type ApnsEnvironment = typeof ApnsEnvironment.Type;

export const ManagedEndpointCleanupMode = Schema.Literals(["off", "dry-run", "enabled"]);
export type ManagedEndpointCleanupMode = typeof ManagedEndpointCleanupMode.Type;
const decodeManagedEndpointCleanupMode = Schema.decodeUnknownEffect(ManagedEndpointCleanupMode);

const RELAY_TUNNEL_CLEANUP_MODE = "RELAY_TUNNEL_CLEANUP_MODE";
const RELAY_LEGACY_TUNNEL_CLEANUP_MODE = "RELAY_LEGACY_TUNNEL_CLEANUP_MODE";

const cleanupModeConfig = (name: string, fallback: ManagedEndpointCleanupMode = "off") =>
  Config.String(name).pipe(
    Config.withDefault(fallback),
    Config.map((value) => value.trim() || fallback),
    Config.mapEffect((value) =>
      decodeManagedEndpointCleanupMode(value).pipe(
        Effect.mapError((error) => new Config.ConfigError(error)),
      ),
    ),
  );

export const managedEndpointCleanupModeConfig = cleanupModeConfig(RELAY_TUNNEL_CLEANUP_MODE);
export const legacyManagedEndpointCleanupModeConfig = cleanupModeConfig(
  RELAY_LEGACY_TUNNEL_CLEANUP_MODE,
);

// Reports without unlinking until a deploy opts in, so the first one shows what it would do.
export const sandboxLinkCleanupModeConfig = cleanupModeConfig(
  "RELAY_SANDBOX_LINK_CLEANUP_MODE",
  "dry-run",
);

const decodeSandboxLinkRetentionDays = Schema.decodeUnknownEffect(
  Schema.NumberFromString.pipe(Schema.decodeTo(SandboxRetentionDays)),
);

// Deploy CI passes an unset repository variable as "", which means the default.
export const sandboxLinkRetentionDaysConfig = Config.String(
  "RELAY_SANDBOX_LINK_RETENTION_DAYS",
).pipe(
  Config.withDefault(""),
  Config.mapEffect((value) =>
    value.trim() === ""
      ? Effect.succeed(DEFAULT_SANDBOX_CONNECTION_RETENTION_DAYS)
      : decodeSandboxLinkRetentionDays(value.trim()).pipe(
          Effect.mapError((error) => new Config.ConfigError(error)),
        ),
  ),
);

const RELAY_LEGACY_TUNNEL_GRACE_MINUTES = "RELAY_LEGACY_TUNNEL_GRACE_MINUTES";

export const legacyTunnelGraceMinutesConfig = Config.option(
  Config.schema(
    Schema.NumberFromString.pipe(Schema.check(Schema.isInt(), Schema.isGreaterThan(0))),
    RELAY_LEGACY_TUNNEL_GRACE_MINUTES,
  ),
);

export interface ApnsCredentials {
  readonly teamId: string;
  readonly keyId: string;
  readonly privateKey: Redacted.Redacted<string>;
  readonly bundleId: string;
  readonly environment: ApnsEnvironment;
}

export interface T3ChatSettings {
  readonly baseUrl: string;
  // Shared with T3 Chat: signs link tokens and authenticates relay calls.
  readonly linkSecret: Redacted.Redacted<string>;
}

/** A trusted service that links environments for listed accounts (auth/ServiceLink.ts). */
export interface ServiceLinkSettings {
  readonly secret: Redacted.Redacted<string>;
  /** Emails of the accounts it may act for, lowercased. */
  readonly users: ReadonlyArray<string>;
}

export class RelayConfiguration extends Context.Service<
  RelayConfiguration,
  {
    readonly relayIssuer: string;
    readonly apns: ApnsCredentials | null;
    readonly fcmServiceAccount?: Redacted.Redacted<string>;
    readonly clerkSecretKey: Redacted.Redacted<string>;
    readonly clerkPublishableKey: string;
    readonly clerkJwtAudience: string;
    /** Verifies Clerk `user.deleted` webhooks; unset leaves the webhook route disabled. */
    readonly clerkWebhookSigningSecret?: Redacted.Redacted<string>;
    readonly apnsDeliveryJobSigningSecret: Redacted.Redacted<string>;
    readonly cloudMintPrivateKey: Redacted.Redacted<string>;
    readonly cloudMintPublicKey: string;
    readonly managedEndpointBaseDomain: string | undefined;
    readonly managedEndpointNamespace: string | undefined;
    readonly managedEndpointCleanupMode?: ManagedEndpointCleanupMode;
    readonly legacyManagedEndpointCleanupMode?: ManagedEndpointCleanupMode;
    readonly legacyTunnelGraceMinutes?: number;
    /** Unlinks sandbox links unused for `sandboxLinkRetentionDays`; unset is `off`. */
    readonly sandboxLinkCleanupMode?: ManagedEndpointCleanupMode;
    readonly sandboxLinkRetentionDays?: number;
    /** Seals cached connector tokens. */
    readonly managedEndpointConnectorTokenKey: Redacted.Redacted<string>;
    readonly t3Chat?: T3ChatSettings;
    readonly serviceLink?: ServiceLinkSettings;
  }
>()("t3code-relay/Config/RelayConfiguration") {}

export const layer = (configuration: RelayConfiguration["Service"]) =>
  Layer.succeed(RelayConfiguration, RelayConfiguration.of(configuration));
