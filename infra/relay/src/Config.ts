import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

export const ApnsEnvironment = Schema.Literals(["sandbox", "production"]);
export type ApnsEnvironment = typeof ApnsEnvironment.Type;

export const ManagedEndpointCleanupMode = Schema.Literals(["off", "dry-run", "enabled"]);
export type ManagedEndpointCleanupMode = typeof ManagedEndpointCleanupMode.Type;
const decodeManagedEndpointCleanupMode = Schema.decodeUnknownEffect(ManagedEndpointCleanupMode);

const RELAY_TUNNEL_CLEANUP_MODE = "RELAY_TUNNEL_CLEANUP_MODE";
const RELAY_LEGACY_TUNNEL_CLEANUP_MODE = "RELAY_LEGACY_TUNNEL_CLEANUP_MODE";

const cleanupModeConfig = (name: string) =>
  Config.String(name).pipe(
    Config.withDefault("off"),
    Config.map((value) => value.trim() || "off"),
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

const RELAY_LEGACY_TUNNEL_GRACE_MINUTES = "RELAY_LEGACY_TUNNEL_GRACE_MINUTES";

export const legacyTunnelGraceMinutesConfig = Config.option(
  Config.schema(
    Schema.NumberFromString.pipe(Schema.check(Schema.isInt(), Schema.isGreaterThan(0))),
    RELAY_LEGACY_TUNNEL_GRACE_MINUTES,
  ),
);

const decodePercent = Schema.decodeUnknownEffect(
  Schema.NumberFromString.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 100 }))),
);

const percentConfig = (name: string) =>
  Config.String(name).pipe(
    Config.withDefault("0"),
    // GitHub passes an unset variable as an empty string.
    Config.map((value) => value.trim() || "0"),
    Config.mapEffect((value) =>
      decodePercent(value).pipe(Effect.mapError((error) => new Config.ConfigError(error))),
    ),
  );

/** The share of accounts whose activity is also copied to activity objects. 0 turns that off. */
export const activityShadowPercentConfig = percentConfig("RELAY_ACTIVITY_SHADOW_PERCENT");
/** The share of accounts whose activity their object sends. Only accounts in shadow move. */
export const activityObjectsPercentConfig = percentConfig("RELAY_ACTIVITY_OBJECTS_PERCENT");

export interface ApnsCredentials {
  readonly teamId: string;
  readonly keyId: string;
  readonly privateKey: Redacted.Redacted<string>;
  readonly bundleId: string;
  readonly environment: ApnsEnvironment;
}

/**
 * `on` lets hosts and clients keep a presence socket open. `publish` also lets hosts send their
 * activity over it, once the account's object is the sender.
 */
export const presenceConfig = Config.String("RELAY_PRESENCE").pipe(
  Config.withDefault("off"),
  Config.map((value) => ({
    isEnabled: ["on", "publish"].includes(value.trim()),
    takesPublishes: value.trim() === "publish",
  })),
);

export interface PushCredentials {
  readonly apns: ApnsCredentials | null;
  readonly fcmServiceAccount: Redacted.Redacted<string> | undefined;
}

/** Both Workers send pushes, each with its own binding of these secrets. */
export const pushCredentialsConfig = Effect.gen(function* () {
  const apnsEnabled = yield* Config.Boolean("APNS_ENABLED").pipe(Config.withDefault(true));
  const apns: ApnsCredentials | null = apnsEnabled
    ? {
        environment: yield* Config.schema(ApnsEnvironment, "APNS_ENVIRONMENT"),
        teamId: yield* Config.String("APNS_TEAM_ID"),
        keyId: yield* Config.String("APNS_KEY_ID"),
        bundleId: yield* Config.String("APNS_BUNDLE_ID"),
        privateKey: yield* Config.Redacted("APNS_PRIVATE_KEY"),
      }
    : null;
  const fcmServiceAccount = Option.getOrUndefined(
    Option.filter(
      yield* Config.option(Config.Redacted("FCM_SERVICE_ACCOUNT")),
      (value) => Redacted.value(value).trim().length > 0,
    ),
  );
  return { apns, fcmServiceAccount } satisfies PushCredentials;
});

export interface T3ChatSettings {
  readonly baseUrl: string;
  // Shared with T3 Chat: signs link tokens and authenticates relay calls.
  readonly linkSecret: Redacted.Redacted<string>;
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
    /** Seals cached connector tokens. */
    readonly managedEndpointConnectorTokenKey: Redacted.Redacted<string>;
    readonly t3Chat?: T3ChatSettings;
    readonly activityShadowPercent?: number;
    readonly activityObjectsPercent?: number;
    readonly presenceEnabled?: boolean;
  }
>()("t3code-relay/Config/RelayConfiguration") {}

export const layer = (configuration: RelayConfiguration["Service"]) =>
  Layer.succeed(RelayConfiguration, RelayConfiguration.of(configuration));
